import { withPrivateRootWrites } from "@_89/super-brain-importer";
import { CaptureReceiptQueue, receiptEncryptionKey, type CaptureReceipt } from "./receipts.js";
import { createHash } from "node:crypto";
import { basename, relative, resolve } from "node:path";

import {
  makeSensorLifecycleEvent,
  makeTerminalObservationEvent,
  type TerminalObservation,
  type TerminalSensorContext,
} from "@_89/fold-activity";
import type { JsonValue } from "@_89/fold";
import { trajectoryInputSchema, type AttemptRevisionRef, type TrajectoryInput, type TrajectoryTreeRecord } from "@_89/fold-trajectory";
import { RecordAnonymizer, redactJsonValue } from "@_89/super-brain-importer";

import { normalizeHookEvidence, normalizeTaskAcceptance, repositoryRevisionId } from "./evidence.js";
import { refreshProject, resolveProject } from "./project.js";
import { captureRepositorySnapshot } from "./repository-snapshot.js";
import { captureAttemptContext, captureRuntimeObservation, nativeRuntimeObservation } from "./runtime.js";
import { readExposedReasoningDelta } from "./reasoning.js";
import { mergeRecoveredSteps, recoverCapturedSteps } from "./recovery.js";
import {
  DurableSpool,
  HookVault,
  SessionStepStore,
  StateStore,
  TranscriptSnapshotStore,
} from "./storage.js";
import type {
  CaptureConfig,
  CapturedStep,
  CaptureSession,
  CaptureState,
  HookSource,
  HookAuthority,
  SpoolJob,
  StoredHookArtifact,
  TrajectoryFinalizationReason,
  VaultArtifact,
} from "./types.js";

const TRANSCRIPT_DELTA_MAX_BYTES = 8 * 1024 * 1024;
const HOOK_RETRY_WINDOW_MS = 30_000;

function object(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function bounded(value: string, length = 500): string {
  return value.length <= length ? value : `${value.slice(0, length - 3)}...`;
}

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function privateDigest(privacy: RecordAnonymizer, kind: string, value: string): string {
  return privacy.policy === "none" ? hash(value) : privacy.digest(kind, value);
}

function sessionKey(source: HookSource, sessionId: string): string {
  return `${source}:${sessionId}`;
}

function agentName(source: HookSource): string {
  if (source === "claude-code") return "claude-code";
  if (source === "codex") return "codex";
  return source;
}

function hookName(payload: Record<string, unknown>): string { return normalizeHookEvidence(payload).name; }

function nativeSessionId(payload: Record<string, unknown>): string | undefined {
  return text(payload.session_id) ?? text(payload.sessionId) ?? text(payload.conversation_id);
}

function transcriptPath(payload: Record<string, unknown>): string | undefined {
  return text(payload.transcript_path) ?? text(payload.transcriptPath) ?? text(payload.rollout_path);
}

function toolName(payload: Record<string, unknown>): string { return normalizeHookEvidence(payload).tool; }
function toolUseId(payload: Record<string, unknown>): string | undefined { return normalizeHookEvidence(payload).toolUseId; }
function toolInput(payload: Record<string, unknown>): Record<string, unknown> { return normalizeHookEvidence(payload).toolInput; }

function canonicalPath(path: string, root: string): string {
  const absolute = resolve(root, path);
  const local = relative(root, absolute);
  return local.length > 0 && !local.startsWith("..") ? local : basename(absolute);
}

function changedPaths(payload: Record<string, unknown>, root: string): string[] {
  const input = toolInput(payload);
  const values = [input.file_path, input.path, input.notebook_path, input.target_file]
    .flatMap((value) => Array.isArray(value) ? value : [value])
    .filter((value): value is string => typeof value === "string" && value.trim().length > 0)
    .map((value) => canonicalPath(value, root));
  return [...new Set(values)];
}

function pagesOf<T>(values: readonly T[], size: number): readonly (readonly T[])[] {
  if (values.length === 0) return [[]];
  return Array.from({ length: Math.ceil(values.length / size) }, (_, index) => values.slice(index * size, (index + 1) * size));
}

function stamp(artifact: VaultArtifact, index: number, label: string) {
  const id = `capture-${artifact.eventTime.toString().padStart(13, "0")}-${index.toString().padStart(3, "0")}-${label}-${artifact.id.slice(0, 12)}`;
  return { id, t: artifact.eventTime, observedAt: artifact.receivedAt };
}

function eventStamp(artifact: VaultArtifact, index: number, label: string) {
  const value = stamp(artifact, index, label);
  return { id: value.id, t: value.t, worldDate: value.observedAt.slice(0, 10) };
}

function stepFor(session: CaptureSession, input: Omit<CapturedStep, "id" | "stepNumber">): CaptureSession {
  const stepNumber = session.steps.length + 1;
  const { usage: _usage, usageInterpretation: _interpretation, usageScope: _scope, ...runtime } = session.runtime ?? {};
  return {
    ...session,
    steps: [...session.steps, { ...(session.runtime === undefined ? {} : { runtime: runtime as NonNullable<CaptureSession["runtime"]> }), ...(session.context === undefined ? {} : { context: session.context }), ...input, id: `step-${stepNumber}`, stepNumber }],
  };
}

function traceStep(step: CapturedStep, privacy: RecordAnonymizer): TrajectoryInput["steps"][number] {
  return {
    id: step.id,
    stepNumber: step.stepNumber,
    role: step.role,
    content: privacy.text(step.content),
    ...(step.toolName === undefined ? {} : { toolName: step.toolName }),
    ...(step.artifactId === undefined ? {} : { artifactId: step.artifactId }),
    ...(step.eventId === undefined ? {} : { eventId: step.eventId }),
    ...(step.turnId === undefined ? {} : { turnId: privacy.alias("turn", step.turnId) }),
    ...(step.startedAt === undefined ? {} : { startedAt: step.startedAt }),
    ...(step.durationMs === undefined ? {} : { durationMs: step.durationMs }),
    ...(step.runtime === undefined ? {} : { runtime: step.runtime }),
    ...(step.context === undefined ? {} : { context: step.context }),
  };
}

function pendingToolKey(payload: Record<string, unknown>): string {
  return toolUseId(payload) ?? `${toolName(payload)}:unpaired`;
}

function withoutVerifiedOutcome(session: CaptureSession): CaptureSession {
  const {
    acceptance: _acceptance,
    lastVerification: _lastVerification,
    explicitOutcome: _explicitOutcome,
    outcomeEvidence: _outcomeEvidence,
    reviewText: _reviewText,
    ...remaining
  } = session;
  return remaining;
}

function completedResponse(step: CapturedStep): boolean {
  return step.role === "model_output" && (step.content === "Agent completed a response" || step.content.startsWith("Agent response failed"));
}

function promptStart(step: CapturedStep): boolean {
  return step.role === "decision" && step.content === "User submitted a task prompt";
}

function currentUnitSteps(session: CaptureSession): readonly CapturedStep[] {
  const start = session.currentUnitStartStepNumber ??
    ((session.completedUnitCount ?? 0) === 0 ? 1 : undefined);
  if (start === undefined) return [];
  return session.steps.slice(Math.max(0, start - 1), session.currentUnitEndStepNumber).map((step, index) => ({
    ...step,
    id: `step-${index + 1}`,
    stepNumber: index + 1,
  }));
}

function completeCurrentUnit(session: CaptureSession): CaptureSession {
  const {
    currentUnitStartStepNumber: _start,
    currentUnitEndStepNumber: _end,
    manifest: _manifest,
    startSourceRevisionId: _startRevision,
    ...remaining
  } = session;
  return {
    ...remaining,
    evaluationUnitVersion: 2,
    completedUnitCount: (session.completedUnitCount ?? 0) + 1,
    finalizedThroughStepNumber: session.steps.length,
  };
}

function migrateEvaluationUnits(session: CaptureSession): CaptureSession {
  if (session.evaluationUnitVersion === 2) return session;
  const completed = session.steps.filter(completedResponse);
  const lastCompleted = completed.at(-1)?.stepNumber ?? 0;
  const openPrompt = [...session.steps].reverse().find((step) =>
    promptStart(step) && step.stepNumber > lastCompleted
  );
  const {
    evaluationUnitVersion: _version,
    currentUnitStartStepNumber: _start,
    currentUnitEndStepNumber: _end,
    completedUnitCount: _completed,
    finalizedThroughStepNumber: _finalizedThrough,
    ...base
  } = session;
  return {
    ...base,
    evaluationUnitVersion: 2,
    completedUnitCount: 0,
    ...(openPrompt === undefined ? {} : { currentUnitStartStepNumber: openPrompt.stepNumber }),
  };
}

interface ClosedEvaluationUnit {
  readonly startStepNumber: number;
  readonly endStepNumber: number;
  readonly reason: "stop" | "prompt-boundary";
  readonly boundaryStep: CapturedStep;
  readonly promptStep?: CapturedStep;
}

function closedEvaluationUnits(session: CaptureSession): readonly ClosedEvaluationUnit[] {
  const after = session.finalizedThroughStepNumber ?? 0;
  let start: number | undefined;
  let prompt: CapturedStep | undefined;
  let lastBoundary = after;
  const units: ClosedEvaluationUnit[] = [];
  for (const step of session.steps) {
    if (step.stepNumber <= after) continue;
    if (promptStart(step)) {
      if (start !== undefined && step.stepNumber > start) {
        units.push({
          startStepNumber: start,
          endStepNumber: step.stepNumber - 1,
          reason: "prompt-boundary",
          boundaryStep: step,
          ...(prompt === undefined ? {} : { promptStep: prompt }),
        });
        lastBoundary = step.stepNumber - 1;
      }
      start = step.stepNumber;
      prompt = step;
      continue;
    }
    if (!completedResponse(step)) continue;
    const unitStart = start ?? lastBoundary + 1;
    if (unitStart <= step.stepNumber) {
      units.push({
        startStepNumber: unitStart,
        endStepNumber: step.stepNumber,
        reason: "stop",
        boundaryStep: step,
        ...(prompt === undefined ? {} : { promptStep: prompt }),
      });
    }
    lastBoundary = step.stepNumber;
    start = undefined;
    prompt = undefined;
  }
  return units;
}

function eventTimeFromStep(step: CapturedStep): number | undefined {
  const match = /^capture-(\d{13})-/.exec(step.eventId ?? "");
  if (match === null) return undefined;
  const value = Number(match[1]);
  return Number.isSafeInteger(value) ? value : undefined;
}

function trajectoryTaskId(session: CaptureSession, privacy: RecordAnonymizer): string {
  const projectId = privacy.alias("project", session.project.id);
  const sessionId = privacy.alias("session", session.sessionId);
  return session.comparisonKey === undefined
    ? `capture-session-v2:${session.source}:${sessionId}`
    : `capture-task-v2:${projectId}:${session.comparisonKey}`;
}

function sharedNodeId(step: {
  readonly stepNumber: number;
  readonly nodeKind: CapturedStep["nodeKind"] | "outcome";
  readonly role: CapturedStep["role"];
  readonly content: string;
  readonly toolName?: string;
}): string {
  const semantic = hash(JSON.stringify([step.nodeKind, step.role, step.toolName ?? "", step.content])).slice(0, 16);
  return `node-${step.stepNumber.toString().padStart(4, "0")}-${semantic}`;
}

export class CaptureEngine {
  private state: CaptureState = { version: 1, lastEventTime: -1, seenArtifacts: [], sessions: {} };
  private chain: Promise<unknown> = Promise.resolve();
  private stagedJobs: SpoolJob[] | undefined;
  private blockedReceiptId: string | undefined;
  private receiptArtifact: VaultArtifact | undefined;

  constructor(
    readonly config: CaptureConfig,
    readonly stateStore: StateStore,
    readonly vault: HookVault,
    readonly spool: DurableSpool,
    readonly privacy = new RecordAnonymizer("none"),
    readonly stepStore = new SessionStepStore(config.stateRoot),
    readonly transcriptSnapshots = new TranscriptSnapshotStore(config.stateRoot, {
      reasoningPolicy: config.reasoningPolicy,
      retainEncryptedReasoning: config.retainEncryptedReasoning,
    }),
  ) {}

  async initialize(): Promise<void> {
    return withPrivateRootWrites([this.config.stateRoot, this.config.vaultRoot], "capture", async () => {
    await new CaptureReceiptQueue(this, await receiptEncryptionKey(this.config)).restorePrepared();
    this.state = await this.stateStore.load();
    await this.stepStore.initialize();
    await this.spool.initialize();
    const sessions = { ...this.state.sessions };
    let changed = false;
    for (const [key, session] of Object.entries(sessions)) {
      let hydrated = await this.stepStore.synchronize(session);
      if ((hydrated.truncatedStepCount ?? 0) > 0) {
        const artifacts = await this.vault.sessionArtifacts(hydrated.source, hydrated.sessionId);
        const recovered = mergeRecoveredSteps(hydrated.steps, recoverCapturedSteps(artifacts));
        if (recovered.recoveredCount > 0) {
          hydrated = await this.stepStore.replace(hydrated, recovered.steps);
          const remaining = Math.max(0, (session.truncatedStepCount ?? 0) - recovered.recoveredCount);
          const { truncatedStepCount: _truncated, ...withoutTruncation } = hydrated;
          hydrated = {
            ...withoutTruncation,
            ...(remaining === 0 ? {} : { truncatedStepCount: remaining }),
            recoveredStepCount: (session.recoveredStepCount ?? 0) + recovered.recoveredCount,
          };
        }
      }
      hydrated = migrateEvaluationUnits(hydrated);
      hydrated = await this.backfillCompletedUnits(hydrated);
      sessions[key] = hydrated;
      if (
        session.steps.length > 0 ||
        hydrated.stepCount !== session.stepCount ||
        hydrated.truncatedStepCount !== session.truncatedStepCount ||
        hydrated.currentUnitStartStepNumber !== session.currentUnitStartStepNumber ||
        hydrated.completedUnitCount !== session.completedUnitCount ||
        hydrated.finalizedThroughStepNumber !== session.finalizedThroughStepNumber ||
        hydrated.evaluationUnitVersion !== session.evaluationUnitVersion
      ) changed = true;
      if (session.source !== "unknown") continue;
      const concrete = Object.values(sessions).filter((candidate) =>
        candidate.source !== "unknown" && candidate.sessionId === session.sessionId
      );
      if (concrete.length === 1) {
        delete sessions[key];
        changed = true;
      }
    }
    this.state = { ...this.state, sessions };
    if (changed) {
      await this.saveState();
    }
  
    });
  }

  private saveState(): Promise<void> {
    return this.stagedJobs === undefined ? this.stateStore.save(this.state) : Promise.resolve();
  }

  private enqueueJob(job: SpoolJob): Promise<void> {
    if (this.stagedJobs !== undefined) { this.stagedJobs.push(job); return Promise.resolve(); }
    return this.spool.enqueue(job);
  }

  processReceipt(receipt: CaptureReceipt, prepare: (prepared: NonNullable<CaptureReceipt["prepared"]>) => Promise<void>): Promise<void> {
    const operation = this.chain.then(() => withPrivateRootWrites([this.config.stateRoot, this.config.vaultRoot], "capture", async () => {
      if (this.blockedReceiptId !== undefined && this.blockedReceiptId !== receipt.occurrence.id) throw new Error("an earlier receipt commit must be recovered first");
      let prepared = receipt.prepared;
      if (prepared === undefined) {
        const previous = this.state;
        this.stagedJobs = [];
        this.receiptArtifact = receipt.artifact;
        try {
          await this.ingestInternal(receipt.occurrence.source, receipt.occurrence.payload, receipt.authority);
          const changedSessionKeys = Object.keys(this.state.sessions).filter(key => this.state.sessions[key] !== previous.sessions[key]);
          const changed = new Set(changedSessionKeys);
          prepared = { state: { ...this.state, sessions: Object.fromEntries(Object.entries(this.state.sessions).map(([key, session]) => [key,
            changed.has(key) ? session : { ...session, steps: [], stepCount: session.steps.length },
          ])) }, jobs: this.stagedJobs, changedSessionKeys };
          await prepare(prepared);
          this.blockedReceiptId = receipt.occurrence.id;
        } catch (error) {
          this.state = previous;
          throw error;
        } finally {
          this.stagedJobs = undefined;
          this.receiptArtifact = undefined;
        }
      }
      this.blockedReceiptId = receipt.occurrence.id;
      // The prepared receipt is the durable commit record. Replaying materialization is idempotent.
      const changed = prepared.changedSessionKeys === undefined ? undefined : new Set(prepared.changedSessionKeys);
      for (const [key, session] of Object.entries(prepared.state.sessions)) {
        if (changed === undefined || changed.has(key)) await this.stepStore.replace(session, session.steps);
      }
      await this.stateStore.save(prepared.state, prepared.changedSessionKeys);
      // Unchanged journals are already durable. Preserve their live hydrated steps; startup
      // recovery loads them from disk after finishing the prepared commit.
      this.state = changed === undefined ? prepared.state : { ...prepared.state,
        sessions: Object.fromEntries(Object.entries(prepared.state.sessions).map(([key, session]) => [key,
          changed.has(key) ? session : { ...session, steps: this.state.sessions[key]?.steps ?? [] },
        ])) };
      for (const job of prepared.jobs) await this.spool.enqueue(job);
      this.blockedReceiptId = undefined;
    }));
    this.chain = operation.catch(() => undefined);
    return operation;
  }

  eventWatermark(): number { return this.state.lastEventTime; }

  snapshot(): {
    readonly activeSessions: number;
    readonly knownSessions: number;
    readonly unfinishedSessions: number;
    readonly staleSessions: number;
    readonly receivedHooks: number;
    readonly duplicateHooks: number;
    readonly lastHookAt?: string;
    readonly truncatedSteps: number;
    readonly finalizedSessions: number;
    readonly finalizedUnits: number;
    readonly oldestUnfinishedAgeMs?: number;
  } {
    const sessions = Object.values(this.state.sessions);
    const now = Date.now();
    const unfinishedAges = sessions
      .filter((session) => !session.finalized)
      .map((session) => now - Date.parse(session.lastSeenAt))
      .filter((age) => Number.isFinite(age) && age >= 0);
    return {
      activeSessions: sessions.filter((session) => session.active).length,
      knownSessions: sessions.length,
      unfinishedSessions: sessions.filter((session) => !session.finalized).length,
      staleSessions: sessions.filter((session) =>
        !session.finalized && now - Date.parse(session.lastSeenAt) >= this.config.orphanAfterMs
      ).length,
      receivedHooks: this.state.receivedHooks ?? 0,
      duplicateHooks: this.state.duplicateHooks ?? 0,
      ...(this.state.lastHookAt === undefined ? {} : { lastHookAt: this.state.lastHookAt }),
      truncatedSteps: sessions.reduce((total, session) => total + (session.truncatedStepCount ?? 0), 0),
      finalizedSessions: sessions.filter((session) => session.finalized).length,
      finalizedUnits: sessions.reduce((total, session) => total + (session.completedUnitCount ?? 0), 0),
      ...(unfinishedAges.length === 0 ? {} : { oldestUnfinishedAgeMs: Math.max(...unfinishedAges) }),
    };
  }

  ingest(source: HookSource, payloadInput: unknown, authority?: HookAuthority): Promise<{ readonly artifactId: string }> {
    const operation = this.chain.then(() => withPrivateRootWrites([this.config.stateRoot, this.config.vaultRoot], "capture", async () => {
      if (this.blockedReceiptId !== undefined) throw new Error("capture receipt recovery is pending");
      return this.ingestInternal(source, payloadInput, authority);
    }));
    this.chain = operation.catch(() => undefined);
    return operation;
  }

  heartbeat(nowMs = Date.now()): Promise<void> {
    const operation = this.chain.then(() => withPrivateRootWrites([this.config.stateRoot, this.config.vaultRoot], "capture", async () => this.blockedReceiptId === undefined ? this.heartbeatInternal(nowMs) : undefined));
    this.chain = operation.catch(() => undefined);
    return operation;
  }

  private async nextArtifact(source: HookSource, payload: unknown, authority?: HookAuthority): Promise<VaultArtifact> {
    const eventTime = Math.max(Date.now(), this.state.lastEventTime + 1);
    this.state = { ...this.state, lastEventTime: eventTime };
    await this.saveState();
    return this.vault.store(source, payload, eventTime, {
      ...(this.receiptArtifact?.receiptId === undefined ? {} : { receiptId: this.receiptArtifact.receiptId }),
      ...(authority === undefined ? {} : { authority }),
    });
  }

  private context(session: CaptureSession): TerminalSensorContext {
    const sessionId = this.privacy.alias("session", session.sessionId);
    return {
      sensor: this.config.sensorId,
      sessionId,
      heartbeatWindowMs: this.config.heartbeatWindowMs,
      capture: {
        scope: { workspace: this.config.workspaceId },
        identity: {
          agent: session.agent,
          task: `capture-session:${session.source}:${sessionId}`,
          repo: this.privacy.alias("project", session.project.id),
          branch: this.privacy.alias("branch", session.project.branch),
          session: sessionId,
          runtime: session.source,
          project: this.privacy.alias("project-name", session.project.name),
          anonymization: this.config.anonymizationPolicy,
          reasoning: this.config.reasoningPolicy,
          ...(session.comparisonKey === undefined ? {} : { comparison: session.comparisonKey }),
          ...(session.model === undefined ? {} : { model: session.model }),
          ...(session.harnessVersion === undefined ? {} : { harnessVersion: session.harnessVersion }),
          ...(session.permissionMode === undefined ? {} : { permissionMode: session.permissionMode }),
          ...(session.currentTurnId === undefined ? {} : { turn: this.privacy.alias("turn", session.currentTurnId) }),
          ...(session.project.head === undefined
            ? {}
            : { gitHead: privateDigest(this.privacy, "git-head", session.project.head) }),
          ...(session.project.worktreeDigest === undefined
            ? {}
            : { worktree: privateDigest(this.privacy, "worktree", session.project.worktreeDigest) }),
        },
      },
    };
  }

  private async enqueueEvent(event: ReturnType<typeof makeSensorLifecycleEvent>): Promise<void> {
    const job: SpoolJob = {
      version: 1,
      kind: "event",
      id: event.id,
      createdAt: new Date().toISOString(),
      event,
    };
    await this.enqueueJob(job);
  }

  private async observe(
    session: CaptureSession,
    artifact: VaultArtifact,
    index: number,
    observation: TerminalObservation,
    causedBy: readonly string[] | undefined = session.lastEventId === undefined ? undefined : [session.lastEventId],
  ): Promise<CaptureSession> {
    const privateObservation: TerminalObservation = {
      ...observation,
      ...(observation.data === undefined
        ? {}
        : { data: {
          ...this.privacy.value(observation.data) as Readonly<Record<string, JsonValue>>,
          // These identifiers already name canonical entities; re-aliasing breaks the acceptance join.
          ...(observation.data.acceptance === undefined ? {} : { acceptance: observation.data.acceptance }),
        } }),
      ...(observation.output === undefined ? {} : { output: this.privacy.text(observation.output) }),
    };
    const event = makeTerminalObservationEvent(
      this.context(session),
      stamp(artifact, index, "observation"),
      privateObservation,
      causedBy,
    );
    await this.enqueueEvent(event);
    return { ...session, lastEventId: event.id };
  }

  private async ensureSession(
    source: HookSource,
    payload: Record<string, unknown>,
    artifact: VaultArtifact,
  ): Promise<{
    readonly key: string;
    readonly session: CaptureSession;
    readonly resumed: boolean;
    readonly created: boolean;
  }> {
    const sessionId = nativeSessionId(payload);
    if (sessionId === undefined) throw new TypeError("hook payload requires session_id");
    const key = sessionKey(source, sessionId);
    let existing = this.state.sessions[key];
    if (existing === undefined && source !== "unknown") {
      const provisionalKey = sessionKey("unknown", sessionId);
      const provisional = this.state.sessions[provisionalKey];
      if (provisional !== undefined && !provisional.finalized) {
        const sessions = { ...this.state.sessions };
        delete sessions[provisionalKey];
        existing = { ...provisional, source, agent: agentName(source) };
        this.state = { ...this.state, sessions };
      }
    }
    const observedTranscriptPath = transcriptPath(payload);
    const observedModel = text(payload.model);
    const observedHarnessVersion = text(payload.client_version) ?? text(payload.clientVersion) ?? text(payload.harness_version);
    const observedPermissionMode = text(payload.permission_mode) ?? text(payload.permissionMode);
    const observedTurnId = text(payload.turn_id) ?? text(payload.turnId);
    const runtime = captureRuntimeObservation(source, payload);
    const context = captureAttemptContext(payload);
    if (existing !== undefined) {
      const resumed = !existing.active && !existing.finalized;
      return {
        key,
        resumed,
        created: false,
        session: {
          ...existing,
          active: !existing.finalized,
          lastSeenAt: artifact.receivedAt,
          runtime,
          ...(context === undefined ? {} : { context }),
          ...(observedTranscriptPath === undefined ? {} : { transcriptPath: observedTranscriptPath }),
          ...(observedModel === undefined ? {} : { model: observedModel }),
          ...(observedHarnessVersion === undefined ? {} : { harnessVersion: observedHarnessVersion }),
          ...(observedPermissionMode === undefined ? {} : { permissionMode: observedPermissionMode }),
          ...(observedTurnId === undefined ? {} : { currentTurnId: observedTurnId }),
        },
      };
    }
    const project = await resolveProject(text(payload.cwd), text(payload.git_branch) ?? text(payload.branch));
    let session: CaptureSession = {
      sessionId,
      source,
      agent: agentName(source),
      startedAt: artifact.receivedAt,
      project,
      runtime,
      ...(context === undefined ? {} : { context }),
      ...(observedTranscriptPath === undefined ? {} : { transcriptPath: observedTranscriptPath }),
      ...(observedModel === undefined ? {} : { model: observedModel }),
      ...(observedHarnessVersion === undefined ? {} : { harnessVersion: observedHarnessVersion }),
      ...(observedPermissionMode === undefined ? {} : { permissionMode: observedPermissionMode }),
      ...(observedTurnId === undefined ? {} : { currentTurnId: observedTurnId }),
      steps: [],
      evaluationUnitVersion: 2,
      completedUnitCount: 0,
      finalized: false,
      active: true,
      lastSeenAt: artifact.receivedAt,
    };
    session = stepFor(session, {
      nodeKind: "observation",
      role: "decision",
      content: "Coding-agent session started",
      artifactId: artifact.id,
    });
    return { key, session, resumed: false, created: true };
  }

  private async ingestInternal(source: HookSource, payloadInput: unknown, authority?: HookAuthority): Promise<{ readonly artifactId: string }> {
    const payload = object(redactJsonValue(payloadInput, { retainEncryptedContent: this.config.reasoningPolicy === "include" && this.config.retainEncryptedReasoning }).value);
    if (payload === undefined) throw new TypeError("hook payload must be a JSON object");
    if (hookName(payload) === "HumanDecision" && authority === undefined) throw new TypeError("human decisions require authenticated operator authority");
    const artifact = this.receiptArtifact ?? await this.nextArtifact(source, payload, authority);
    this.state = { ...this.state, lastEventTime: Math.max(this.state.lastEventTime, artifact.eventTime) };
    const previousArtifactTime = this.state.seenArtifactTimes?.[artifact.id];
    if (
      artifact.receiptId === undefined && previousArtifactTime !== undefined &&
      artifact.eventTime - previousArtifactTime <= HOOK_RETRY_WINDOW_MS
    ) {
      this.state = {
        ...this.state,
        duplicateHooks: (this.state.duplicateHooks ?? 0) + 1,
        lastHookAt: artifact.receivedAt,
      };
      await this.saveState();
      return { artifactId: artifact.id };
    }
    this.state = {
      ...this.state,
      receivedHooks: (this.state.receivedHooks ?? 0) + 1,
      lastHookAt: artifact.receivedAt,
    };
    await this.saveState();
    const ensured = await this.ensureSession(source, payload, artifact);
    let session: CaptureSession = {
      ...ensured.session,
      observedEventCount: (ensured.session.observedEventCount ?? 0) + 1,
    };
    let index = 0;
    if (ensured.created || ensured.resumed || hookName(payload) === "SessionStart") {
      await this.enqueueEvent(makeSensorLifecycleEvent(
        this.context(session),
        stamp(artifact, index++, "lifecycle"),
        "online",
        ensured.resumed ? "Session observed after capture daemon restart" : undefined,
      ));
    }

    const name = hookName(payload);
    if (name !== "UserPromptSubmit" && session.manifest === undefined && !session.finalized && (session.currentUnitStartStepNumber !== undefined || (session.completedUnitCount ?? 0) === 0)) {
      session = await this.beginAttempt(session, payload, artifact);
    }
    if (name !== "UserPromptSubmit" && session.runtime?.usage !== undefined) session = await this.captureReportedRuntime(session, artifact, index++);
    if (name === "UserPromptSubmit") {
      if (session.currentUnitStartStepNumber !== undefined && currentUnitSteps(session).length > 0) {
        const abandoned = withoutVerifiedOutcome(session);
        if (await this.enqueueTrajectory(abandoned, artifact, index, "prompt-boundary")) {
          index += 2;
          session = completeCurrentUnit(abandoned);
        }
      }
      const prompt = text(payload.prompt) ?? text(payload.user_prompt) ?? "";
      const explicitTaskKey = text(payload.task_key) ?? text(payload.taskId) ?? text(payload.comparison_key);
      const normalizedPrompt = prompt.trim().toLocaleLowerCase().replace(/\s+/g, " ");
      const comparisonKey = explicitTaskKey !== undefined
        ? `task-${privateDigest(this.privacy, "task-key", explicitTaskKey).slice(0, 24)}`
        : normalizedPrompt.length === 0
          ? undefined
          : `prompt-${privateDigest(this.privacy, "prompt", normalizedPrompt).slice(0, 24)}`;
      const {
        comparisonKey: _comparisonKey,
        taskKey: _taskKey,
        steeringIntentionIds: _steeringIntentionIds,
        currentUnitStartStepNumber: _currentUnitStart,
        context: _context,
        manifest: _manifest,
        startSourceRevisionId: _startRevision,
        ...resetSession
      } = withoutVerifiedOutcome(session);
      session = {
        ...resetSession,
        currentUnitStartStepNumber: resetSession.steps.length + 1,
        ...(comparisonKey === undefined ? {} : { comparisonKey }),
        ...(explicitTaskKey === undefined ? {} : { taskKey: bounded(explicitTaskKey, 500) }),
        ...(captureAttemptContext(payload) === undefined ? {} : { context: captureAttemptContext(payload)! }),
      };
      session = await this.beginAttempt(session, payload, artifact);
      if (session.runtime?.usage !== undefined) session = await this.captureReportedRuntime(session, artifact, index++);
      session = await this.observe(session, artifact, index++, {
        kind: "prompt_submitted",
        data: {
          artifactId: artifact.id,
          characters: prompt.length,
          ...(session.currentTurnId === undefined ? {} : { turnId: session.currentTurnId }),
          ...(comparisonKey === undefined ? {} : { comparisonKey }),
        },
      });
      session = stepFor(session, {
        nodeKind: "observation",
        role: "decision",
        content: "User submitted a task prompt",
        artifactId: artifact.id,
        eventId: session.lastEventId!,
        ...(session.currentTurnId === undefined ? {} : { turnId: session.currentTurnId }),
      });
    } else if (name === "PreToolUse") {
      const tool = toolName(payload);
      // Starting a mutation invalidates any verdict recorded for the previous revision.
      if (/edit|write|patch|notebook/i.test(tool)) session = withoutVerifiedOutcome(session);
      const verification = normalizeHookEvidence(payload).verification;
      session = await this.observe(session, artifact, index++, {
        kind: "tool_running",
        data: {
          toolName: tool,
          artifactId: artifact.id,
          startedAt: artifact.receivedAt,
          ...(session.currentTurnId === undefined ? {} : { turnId: session.currentTurnId }),
          ...(toolUseId(payload) === undefined ? {} : { toolUseId: toolUseId(payload)! }),
          ...(verification === undefined ? {} : { category: verification }),
        },
      });
      session = {
        ...session,
        pendingTools: {
          ...(session.pendingTools ?? {}),
          [pendingToolKey(payload)]: {
            artifactId: artifact.id,
            startedAt: artifact.receivedAt,
            eventTime: artifact.eventTime,
            toolName: tool,
            eventId: session.lastEventId!,
          },
        },
      };
      session = stepFor(session, {
        nodeKind: "action",
        role: "tool_call",
        content: `Invoke ${tool}`,
        toolName: tool,
        artifactId: artifact.id,
        eventId: session.lastEventId!,
        startedAt: artifact.receivedAt,
        ...(session.currentTurnId === undefined ? {} : { turnId: session.currentTurnId }),
      });
    } else if (name === "HermesStep") {
      const tools = Array.isArray(payload.tool_names)
        ? payload.tool_names.filter((value): value is string => typeof value === "string" && value.trim().length > 0)
        : [];
      const iteration = typeof payload.iteration === "number" && Number.isFinite(payload.iteration)
        ? payload.iteration
        : undefined;
      for (const rawTool of tools) {
        const tool = bounded(rawTool.trim(), 200);
        session = await this.observe(session, artifact, index++, {
          kind: "tool_running",
          data: {
            toolName: tool,
            source: "hermes-agent-step",
            artifactId: artifact.id,
            ...(iteration === undefined ? {} : { iteration }),
          },
        });
        session = stepFor(session, {
          nodeKind: "action",
          role: "tool_call",
          content: `Hermes invoked ${tool}`,
          toolName: tool,
          artifactId: artifact.id,
          eventId: session.lastEventId!,
        });
      }
    } else if (name === "PostToolUse" || name === "PostToolUseFailure") {
      const tool = toolName(payload);
      const normalized = normalizeHookEvidence(payload);
      const success = normalized.result === "success";
      const verification = normalized.verification;
      const key = pendingToolKey(payload);
      const pending = session.pendingTools?.[key];
      const durationMs = pending === undefined ? undefined : Math.max(0, artifact.eventTime - pending.eventTime);
      session = await this.observe(session, artifact, index++, {
        kind: "tool_result",
        data: {
          toolName: tool,
          status: normalized.result === "unknown" ? "unknown" : normalized.resultLabel,
          artifactId: artifact.id,
          ...(durationMs === undefined ? {} : { durationMs }),
          ...(session.currentTurnId === undefined ? {} : { turnId: session.currentTurnId }),
          ...(toolUseId(payload) === undefined ? {} : { toolUseId: toolUseId(payload)! }),
        },
      }, pending === undefined ? undefined : [pending.eventId]);
      if (session.pendingTools !== undefined) {
        const { [key]: _completed, ...remaining } = session.pendingTools;
        session = { ...session, pendingTools: remaining };
      }
      session = stepFor(session, {
        nodeKind: "observation",
        role: "tool_call_response",
        content: `${tool} ${normalized.resultLabel}`,
        toolName: tool,
        artifactId: artifact.id,
        eventId: session.lastEventId!,
        ...(pending === undefined ? {} : { startedAt: pending.startedAt }),
        ...(durationMs === undefined ? {} : { durationMs }),
        ...(session.currentTurnId === undefined ? {} : { turnId: session.currentTurnId }),
      });
      const beforeProject = session.project;
      const refreshedProject = await refreshProject(beforeProject);
      const repositoryChanged = refreshedProject.head !== beforeProject.head ||
        refreshedProject.worktreeDigest !== beforeProject.worktreeDigest;
      session = { ...session, project: refreshedProject };
      const paths = [...new Set([
        ...changedPaths(payload, session.project.root),
        ...(repositoryChanged ? refreshedProject.changedPaths ?? [] : []),
      ])];
      const mutatingTool = /edit|write|patch|notebook/i.test(tool) || repositoryChanged;
      if (mutatingTool) session = withoutVerifiedOutcome(session);
      if (repositoryChanged || (mutatingTool && (success || paths.length > 0))) {
        const pathPages = pagesOf(paths, 200);
        for (const [pathPage, pagePaths] of pathPages.entries()) {
          session = await this.observe(session, artifact, index++, {
            kind: repositoryChanged ? "repository_changed" : "file_changed",
            data: {
              toolName: tool,
              paths: [...pagePaths],
              pathPage: pathPage + 1,
              pathPageCount: pathPages.length,
              pathCount: paths.length,
              artifactId: artifact.id,
              toolResult: normalized.result,
              ...(beforeProject.head === undefined ? {} : { headBefore: beforeProject.head }),
              ...(refreshedProject.head === undefined ? {} : { headAfter: refreshedProject.head }),
              ...(beforeProject.worktreeDigest === undefined ? {} : { worktreeBefore: beforeProject.worktreeDigest }),
              ...(refreshedProject.worktreeDigest === undefined ? {} : { worktreeAfter: refreshedProject.worktreeDigest }),
              ...(refreshedProject.dirty === undefined ? {} : { dirty: refreshedProject.dirty }),
              ...(session.currentTurnId === undefined ? {} : { turnId: session.currentTurnId }),
            },
          });
        }
      }
      if (verification !== undefined) {
        session = await this.observe(session, artifact, index++, {
          kind: "verification_result",
          data: {
            category: verification,
            status: normalized.result,
            ...(repositoryRevisionId(refreshedProject) === undefined ? {} : { revisionId: repositoryRevisionId(refreshedProject)! }),
            toolName: tool,
            artifactId: artifact.id,
            ...(durationMs === undefined ? {} : { durationMs }),
            ...(session.currentTurnId === undefined ? {} : { turnId: session.currentTurnId }),
          },
        });
        session = {
          ...stepFor(session, {
            nodeKind: "observation",
            role: "tool_call_response",
            content: `${verification} verification ${normalized.verificationLabel}`,
            toolName: tool,
            artifactId: artifact.id,
            eventId: session.lastEventId!,
            ...(pending === undefined ? {} : { startedAt: pending.startedAt }),
            ...(durationMs === undefined ? {} : { durationMs }),
            ...(session.currentTurnId === undefined ? {} : { turnId: session.currentTurnId }),
          }),
          checks: [...(session.checks ?? []), { category: verification, result: normalized.result,
            artifactId: artifact.id, eventId: session.lastEventId!,
            ...(repositoryRevisionId(refreshedProject) === undefined ? {} : { revisionId: repositoryRevisionId(refreshedProject)! }) }],
        };
      }
    } else if (name === "FileChanged") {
      const rawPath = text(payload.file_path);
      session = await this.observe(session, artifact, index++, {
        kind: "file_changed",
        data: {
          artifactId: artifact.id,
          ...(rawPath === undefined ? {} : { paths: [canonicalPath(rawPath, session.project.root)] }),
          ...(text(payload.event) === undefined ? {} : { event: text(payload.event)! }),
        },
      });
      session = withoutVerifiedOutcome(session);
    } else if (name === "PermissionRequest" || name === "Notification") {
      session = await this.observe(session, artifact, index++, {
        kind: "blocking_prompt",
        data: {
          requestType: name,
          ...(text(payload.tool_name) === undefined ? {} : { toolName: bounded(text(payload.tool_name)!, 200) }),
          artifactId: artifact.id,
        },
      });
      session = stepFor(session, {
        nodeKind: "observation",
        role: "decision",
        content: "Agent requested operator attention",
        artifactId: artifact.id,
        eventId: session.lastEventId!,
        ...(session.currentTurnId === undefined ? {} : { turnId: session.currentTurnId }),
      });
    } else if (name === "ReasoningCheckpoint") {
      const summary = text(payload.summary);
      if (summary === undefined) throw new TypeError("reasoning checkpoint requires summary");
      const confidence = typeof payload.confidence === "number" && Number.isFinite(payload.confidence)
        ? Math.max(0, Math.min(1, payload.confidence))
        : undefined;
      const data: Record<string, JsonValue> = {
        summary: bounded(summary, 2_000),
        artifactId: artifact.id,
        ...(confidence === undefined ? {} : { confidence }),
      };
      for (const field of ["hypothesis", "evidence", "decision"] as const) {
        const value = text(payload[field]);
        if (value !== undefined) data[field] = bounded(value, 2_000);
      }
      session = await this.observe(session, artifact, index++, { kind: "reasoning_checkpoint", data });
      session = stepFor(session, {
        nodeKind: text(payload.decision) === undefined ? "observation" : "decision",
        role: "model_thought",
        content: bounded(summary, 2_000),
        artifactId: artifact.id,
        eventId: session.lastEventId!,
        ...(session.currentTurnId === undefined ? {} : { turnId: session.currentTurnId }),
      });
    } else if (name === "HumanDecision") {
      session = { ...session, project: await refreshProject(session.project) };
      const summary = text(payload.summary);
      const suppliedAcceptance = object(payload.acceptance);
      // Existing local operators may submit the private Git fingerprint; canonical joins use the projected ID.
      const acceptanceInput = suppliedAcceptance !== undefined && suppliedAcceptance.revisionId === repositoryRevisionId(session.project)
        ? { ...suppliedAcceptance, revisionId: this.publicRevisionId(session.project) } : suppliedAcceptance;
      const acceptance = normalizeTaskAcceptance(acceptanceInput, authority, {
        taskId: trajectoryTaskId(session, this.privacy),
        attemptId: this.attemptId(session),
        ...(this.publicRevisionId(session.project) === undefined ? {} : { revisionId: this.publicRevisionId(session.project)! }),
        artifactId: artifact.id,
        ...(session.manifest?.task.acceptanceCriteria === undefined ? {} : { criterionIds: session.manifest.task.acceptanceCriteria.map(({ id }) => id) }),
      });
      const verdict = acceptance?.verdict;
      if (summary === undefined) throw new TypeError("human decision requires summary");
      session = await this.observe(session, artifact, index++, {
        kind: "human_decision",
        data: {
          summary: bounded(summary, 2_000),
          artifactId: artifact.id,
          authority: { ...authority! },
          ...(acceptance === undefined ? {} : { acceptance: JSON.parse(JSON.stringify(acceptance)) as JsonValue }),
          ...(verdict === undefined ? {} : { verdict }),
          ...(typeof payload.confidence === "number" && Number.isFinite(payload.confidence)
            ? { confidence: Math.max(0, Math.min(1, payload.confidence)) }
            : {}),
        },
      });
      const confidence = typeof payload.confidence === "number"
        ? Math.max(0, Math.min(1, payload.confidence))
        : undefined;
      session = {
        ...stepFor(session, {
          nodeKind: "decision",
          role: "decision",
          content: bounded(summary, 2_000),
          artifactId: artifact.id,
          eventId: session.lastEventId!,
          ...(session.currentTurnId === undefined ? {} : { turnId: session.currentTurnId }),
        }),
        ...(verdict === undefined ? {} : {
          acceptance: { ...acceptance!, eventId: session.lastEventId! },
          explicitOutcome: verdict,
          outcomeEvidence: { kind: "operator-verdict", eventId: session.lastEventId!, artifactId: artifact.id },
          reviewText: `VERDICT: ${verdict === "success" ? "approve" : "reject"}${confidence === undefined ? "" : `\nCONFIDENCE: ${confidence}`}`,
        }),
      };
    } else if (name === "SteeringApplied") {
      const intentionIds = Array.isArray(payload.intention_ids)
        ? payload.intention_ids
            .filter((value): value is string => typeof value === "string" && value.trim().length > 0)
            .map((value) => bounded(value.trim(), 500))
        : [];
      if (intentionIds.length === 0) throw new TypeError("steering application requires intention_ids");
      session = await this.observe(session, artifact, index++, {
        kind: "steering_applied",
        data: {
          intentionIds,
          artifactId: artifact.id,
          ...(session.currentTurnId === undefined ? {} : { turnId: session.currentTurnId }),
        },
      });
      session = {
        ...stepFor(session, {
          nodeKind: "decision",
          role: "decision",
          content: "Operator steering applied",
          artifactId: artifact.id,
          eventId: session.lastEventId!,
          ...(session.currentTurnId === undefined ? {} : { turnId: session.currentTurnId }),
        }),
        steeringIntentionIds: [...new Set([...(session.steeringIntentionIds ?? []), ...intentionIds])],
      };
    } else if (name === "Stop" || name === "StopFailure") {
      const runtime = await this.captureNativeRuntime(session, artifact, index);
      session = runtime.session;
      index = runtime.nextIndex;
      const reasoning = await this.captureExposedReasoning(session, artifact, index);
      session = reasoning.session;
      index = reasoning.nextIndex;
      const failed = name === "StopFailure";
      const assistantMessage = text(payload.last_assistant_message) ?? text(payload.lastAssistantMessage) ?? "";
      session = await this.observe(session, artifact, index++, {
        kind: "task_complete",
        data: {
          artifactId: artifact.id,
          status: failed ? "failure" : "completed",
          ...(text(payload.error_type) === undefined ? {} : { errorType: text(payload.error_type)! }),
          outputCharacters: assistantMessage.length,
          ...(assistantMessage.length === 0
            ? {}
            : { outputHash: privateDigest(this.privacy, "output", assistantMessage) }),
          ...(session.currentTurnId === undefined ? {} : { turnId: session.currentTurnId }),
        },
      });
      session = stepFor(session, {
        nodeKind: "observation",
        role: "model_output",
        content: failed ? `Agent response failed${text(payload.error_type) === undefined ? "" : `: ${text(payload.error_type)!}`}` : "Agent completed a response",
        artifactId: artifact.id,
        eventId: session.lastEventId!,
        ...(session.currentTurnId === undefined ? {} : { turnId: session.currentTurnId }),
      });
      if (failed) {
        session = {
          ...session,
          explicitOutcome: "failure",
          outcomeEvidence: { kind: "harness-error", eventId: session.lastEventId!, artifactId: artifact.id },
        };
      }
      if (await this.enqueueTrajectory(session, artifact, index, "stop")) {
        index += 2;
        session = completeCurrentUnit(session);
      }
    } else if (name === "SessionEnd") {
      const reasoning = await this.captureExposedReasoning(session, artifact, index);
      session = reasoning.session;
      index = reasoning.nextIndex;
      await this.enqueueEvent(makeSensorLifecycleEvent(
        this.context(session),
        stamp(artifact, index++, "lifecycle"),
        "offline",
        text(payload.reason) === undefined ? undefined : bounded(text(payload.reason)!, 500),
      ));
      if (!session.finalized) {
        if (await this.enqueueTrajectory(session, artifact, index, "session-end")) {
          index += 2;
          session = completeCurrentUnit(session);
        }
        await this.enqueueTranscript(session, artifact);
      }
      session = { ...session, active: false, finalized: true, finalizationReason: "session-end" };
    } else if (name !== "SessionStart") {
      if (name === "PreCompact") {
        const reasoning = await this.captureExposedReasoning(session, artifact, index);
        session = reasoning.session;
        index = reasoning.nextIndex;
      }
      const data: Record<string, JsonValue> = { hookEvent: name, artifactId: artifact.id };
      for (const field of [
        "agent_id", "agent_type", "task_id", "task_subject", "trigger", "reason", "error_type",
        "source", "new_model", "old_model", "permission_mode", "notification_type", "mcp_server_name",
      ]) {
        const value = text(payload[field]);
        if (value !== undefined) data[field] = this.privacy.text(value);
      }
      session = await this.observe(session, artifact, index++, { kind: "harness_event", data });
      const switchedModel = text(payload.new_model);
      if (name === "PostModelSwitch" && switchedModel !== undefined) session = { ...session, model: switchedModel };
      if (name === "PreCompact" || name === "Handoff") {
        const lineage = [...(session.context?.lineage ?? []), { kind: name === "PreCompact" ? "compaction" as const : "handoff" as const, eventId: session.lastEventId!, artifact: { artifactId: artifact.id, kind: "context" as const }, ...(session.currentTurnId === undefined ? {} : { previousTurnId: this.privacy.alias("turn", session.currentTurnId) }) }].slice(-100);
        session = { ...session, context: { ...session.context, lineage } };
        session = stepFor(session, { nodeKind: "observation", role: "decision", content: name === "PreCompact" ? "Harness context compaction observed" : "Harness handoff observed", artifactId: artifact.id, eventId: session.lastEventId! });
      }
    }

    const eventsSinceSnapshot = (session.observedEventCount ?? 0) - (session.lastTreeSnapshotEventCount ?? 0);
    if (
      name !== "SessionEnd" &&
      name !== "Stop" &&
      session.currentUnitStartStepNumber !== undefined &&
      this.config.treeSnapshotEveryEvents > 0 &&
      session.comparisonKey !== undefined &&
      eventsSinceSnapshot >= this.config.treeSnapshotEveryEvents
    ) {
      const reasoning = await this.captureExposedReasoning(session, artifact, index);
      session = reasoning.session;
      index = reasoning.nextIndex;
      await this.enqueueTreeSnapshot(session, artifact, index);
      session = { ...session, lastTreeSnapshotEventCount: session.observedEventCount ?? 0 };
    }

    if (this.stagedJobs === undefined) session = await this.stepStore.synchronize(session);
    const retryCutoff = artifact.eventTime - HOOK_RETRY_WINDOW_MS;
    const seenArtifactTimes = Object.fromEntries([
      ...Object.entries(this.state.seenArtifactTimes ?? {}).filter(([, eventTime]) => eventTime >= retryCutoff),
      [artifact.id, artifact.eventTime],
    ]);
    const seenArtifacts = Object.keys(seenArtifactTimes);
    this.state = {
      ...this.state,
      seenArtifacts,
      seenArtifactTimes,
      sessions: { ...this.state.sessions, [ensured.key]: session },
    };
    await this.saveState();
    return { artifactId: artifact.id };
  }

  private async captureReportedRuntime(session: CaptureSession, artifact: VaultArtifact, index: number): Promise<CaptureSession> {
    const next = await this.observe(session, artifact, index, { kind: "harness_event", data: { hookEvent: "HookRuntime", artifactId: artifact.id, runtime: JSON.parse(JSON.stringify(session.runtime)) as JsonValue } });
    return stepFor(next, { nodeKind: "observation", role: "decision", content: "Hook runtime usage reported", artifactId: artifact.id, eventId: next.lastEventId!, runtime: session.runtime!, ...(session.currentTurnId === undefined ? {} : { turnId: session.currentTurnId }) });
  }

  private async captureNativeRuntime(session: CaptureSession, artifact: VaultArtifact, index: number): Promise<{ readonly session: CaptureSession; readonly nextIndex: number }> {
    if (session.transcriptPath === undefined || !["codex", "claude-code"].includes(session.source)) return { session, nextIndex: index };
    try {
      const delta = await readExposedReasoningDelta(session.transcriptPath, session.source, session.runtimeCursor ?? 0, { maxBytes: TRANSCRIPT_DELTA_MAX_BYTES });
      const observations = delta.records.flatMap((record) => { const value = nativeRuntimeObservation(session.source, record); return value === undefined ? [] : [value]; });
      let next: CaptureSession = { ...session, runtimeCursor: delta.cursor }; let nextIndex = index;
      for (const observed of observations.slice(0, 100)) {
        const runtimeArtifact = await this.vault.store(session.source, { hook_event_name: "NativeRuntime", session_id: session.sessionId,
          runtime: observed.runtime, ...(observed.turnId === undefined ? {} : { turn_id: observed.turnId }), startCursor: delta.startCursor, endCursor: delta.cursor,
        }, artifact.eventTime, { ...(artifact.receiptId === undefined ? {} : { receiptId: artifact.receiptId }) });
        next = { ...next, ...(observed.runtime.modelId === undefined ? {} : { model: observed.runtime.modelId }) };
        next = await this.observe(next, artifact, nextIndex++, { kind: "harness_event", data: { hookEvent: "NativeRuntime", artifactId: runtimeArtifact.id, runtime: JSON.parse(JSON.stringify(observed.runtime)) as JsonValue } });
        next = stepFor(next, { nodeKind: "observation", role: "decision", content: "Native runtime metadata observed", artifactId: runtimeArtifact.id, eventId: next.lastEventId!, runtime: observed.runtime, ...(observed.turnId === undefined ? {} : { turnId: observed.turnId }) });
      }
      if (observations.length > 100 || (delta.malformedRecords ?? 0) > 0) next = await this.observe(next, artifact, nextIndex++, { kind: "harness_event", data: { hookEvent: "NativeRuntimeCoverage", artifactId: artifact.id, excludedMetadataRecords: Math.max(0, observations.length - 100), malformedRecords: delta.malformedRecords ?? 0 } });
      return { session: next, nextIndex };
    } catch {
      // A missing/changing native file cannot erase independently durable hook evidence.
      const next = await this.observe(session, artifact, index, { kind: "harness_event", data: { hookEvent: "NativeRuntimeCoverage", artifactId: artifact.id, status: "unavailable" } });
      return { session: next, nextIndex: index + 1 };
    }
  }

  private async captureExposedReasoning(
    session: CaptureSession,
    artifact: VaultArtifact,
    index: number,
  ): Promise<{ readonly session: CaptureSession; readonly nextIndex: number }> {
    if (
      this.config.reasoningPolicy !== "include" ||
      session.transcriptPath === undefined ||
      (session.source !== "claude-code" && session.source !== "codex")
    ) {
      return { session, nextIndex: index };
    }
    const seen = new Set(session.seenReasoningIds ?? []);
    let next: CaptureSession = session;
    let nextIndex = index;
    while (true) {
      let delta: Awaited<ReturnType<typeof readExposedReasoningDelta>>;
      try {
        delta = await readExposedReasoningDelta(
          session.transcriptPath,
          session.source,
          next.reasoningCursor ?? 0,
          { maxBytes: TRANSCRIPT_DELTA_MAX_BYTES },
        );
      } catch {
        break;
      }
      const previousCursor = next.reasoningCursor ?? 0;
      const fresh = delta.items.filter(({ id }) => !seen.has(id));
      fresh.forEach(({ id }) => seen.add(id));
      next = {
        ...next,
        reasoningCursor: delta.cursor,
        seenReasoningIds: [...seen].slice(-5_000),
      };
      if (delta.records.length === 0) break;
      const summaries = fresh.map((item) => ({
        id: this.privacy.alias("reasoning-record", item.id),
        text: this.privacy.text(item.text),
      }));
      if (delta.reasoningRecords.length === 0 && summaries.length === 0) {
        if (delta.cursor <= previousCursor) break;
        continue;
      }
      const reasoningArtifact = await this.vault.store(session.source, {
        hook_event_name: "TranscriptDelta",
        session_id: session.sessionId,
        transcript_path: session.transcriptPath,
        start_cursor: delta.startCursor,
        end_cursor: delta.cursor,
        record_count: delta.reasoningRecords.length,
        records: delta.reasoningRecords,
        summaries,
      }, artifact.eventTime + nextIndex, {
        ...(artifact.receiptId === undefined ? {} : { receiptId: artifact.receiptId }),
      });
      if (this.config.reasoningTreePolicy === "summaries") {
        for (const summary of summaries) {
          next = await this.observe(next, artifact, nextIndex++, {
            kind: "reasoning_observed",
            data: {
              summary: summary.text,
              artifactId: reasoningArtifact.id,
              sourceRecordId: summary.id,
              ...(next.currentTurnId === undefined ? {} : { turnId: next.currentTurnId }),
            },
          });
          next = stepFor(next, {
            nodeKind: "observation",
            role: "model_thought",
            content: summary.text,
            artifactId: reasoningArtifact.id,
            eventId: next.lastEventId!,
            ...(next.currentTurnId === undefined ? {} : { turnId: next.currentTurnId }),
          });
        }
      }
      if (delta.cursor <= previousCursor) break;
    }
    return { session: next, nextIndex };
  }

  private async backfillCompletedUnits(session: CaptureSession): Promise<CaptureSession> {
    const units = closedEvaluationUnits(session);
    if (units.length === 0) return session;
    // Step journals already identify the only artifacts needed for this backfill. Scanning
    // the entire historical vault per session can prevent a large installation from starting.
    const artifactsById = new Map<string, StoredHookArtifact>();
    for (const id of new Set(units.flatMap(unit => [unit.promptStep?.artifactId, unit.boundaryStep.artifactId]))) {
      if (id === undefined) continue;
      const artifact = await this.vault.sessionArtifact(session.source, session.sessionId, id);
      if (artifact !== undefined) artifactsById.set(id, artifact);
    }
    let completedUnitCount = session.completedUnitCount ?? 0;
    let finalizedThroughStepNumber = session.finalizedThroughStepNumber;
    for (const unit of units) {
      const promptArtifact = unit.promptStep?.artifactId === undefined
        ? undefined
        : artifactsById.get(unit.promptStep.artifactId);
      const promptPayload = promptArtifact?.payload;
      const promptText = promptPayload === undefined
        ? undefined
        : text(promptPayload.prompt) ?? text(promptPayload.user_prompt);
      const explicitTaskKey = promptPayload === undefined
        ? undefined
        : text(promptPayload.task_key) ?? text(promptPayload.taskId) ?? text(promptPayload.comparison_key);
      const normalizedPrompt = promptText?.trim().toLocaleLowerCase().replace(/\s+/g, " ");
      const comparisonKey = explicitTaskKey !== undefined
        ? `task-${privateDigest(this.privacy, "task-key", explicitTaskKey).slice(0, 24)}`
        : normalizedPrompt === undefined || normalizedPrompt.length === 0
          ? undefined
          : `prompt-${privateDigest(this.privacy, "prompt", normalizedPrompt).slice(0, 24)}`;
      const steps = session.steps.slice(unit.startStepNumber - 1, unit.endStepNumber);
      // Legacy labels/check prose carry no independently authenticated acceptance.
      // An explicit harness failure at the unit boundary remains attributable failure evidence.
      const failedBoundary = unit.boundaryStep.artifactId === undefined
        ? undefined : artifactsById.get(unit.boundaryStep.artifactId);
      const harnessFailure = failedBoundary !== undefined && hookName(failedBoundary.payload) === "StopFailure" && unit.boundaryStep.eventId !== undefined;
      const {
        comparisonKey: _comparisonKey,
        taskKey: _taskKey,
        currentUnitStartStepNumber: _currentUnitStart,
        currentUnitEndStepNumber: _currentUnitEnd,
        ...baseSession
      } = withoutVerifiedOutcome(session);
      const scoped: CaptureSession = {
        ...baseSession,
        currentUnitStartStepNumber: unit.startStepNumber,
        currentUnitEndStepNumber: unit.endStepNumber,
        completedUnitCount,
        ...(comparisonKey === undefined ? {} : { comparisonKey }),
        ...(explicitTaskKey === undefined ? {} : { taskKey: bounded(explicitTaskKey, 500) }),
        ...(harnessFailure ? {
          explicitOutcome: "failure" as const,
          outcomeEvidence: { kind: "harness-error" as const, eventId: unit.boundaryStep.eventId!, artifactId: failedBoundary!.id },
        } : {}),
      };
      const storedBoundary = unit.boundaryStep.artifactId === undefined
        ? undefined
        : artifactsById.get(unit.boundaryStep.artifactId);
      const eventTime = eventTimeFromStep(unit.boundaryStep) ?? storedBoundary?.eventTime ?? Date.parse(session.lastSeenAt);
      const safeEventTime = (Number.isFinite(eventTime) ? eventTime : Date.now()) +
        completedUnitCount + 1;
      const artifact: VaultArtifact = {
        id: unit.boundaryStep.artifactId ?? hash(`backfill:${session.source}:${session.sessionId}:${unit.endStepNumber}`),
        eventTime: safeEventTime,
        receivedAt: new Date(safeEventTime).toISOString(),
        path: "",
      };
      if (await this.enqueueTrajectory(scoped, artifact, 0, unit.reason)) {
        completedUnitCount += 1;
        finalizedThroughStepNumber = unit.endStepNumber;
      }
    }
    return {
      ...session,
      evaluationUnitVersion: 2,
      completedUnitCount,
      ...(finalizedThroughStepNumber === undefined ? {} : { finalizedThroughStepNumber }),
    };
  }

  private treeFor(
    session: CaptureSession,
    outcome?: "success" | "failure" | "unknown",
  ): TrajectoryTreeRecord["tree"] {
    const taskId = trajectoryTaskId(session, this.privacy);
    const unitSteps = currentUnitSteps(session);
    const steps = unitSteps.length > 0 ? unitSteps : [{
      id: "step-1",
      stepNumber: 1,
      nodeKind: "observation" as const,
      role: "decision" as const,
      content: "Coding-agent session observed",
    }];
    const finalStepId = `step-${steps.length + 1}`;
    const projectedSteps = [
      ...steps.map((step) => ({ ...step, content: this.privacy.text(step.content) })),
      ...(outcome === undefined ? [] : [{
        id: finalStepId,
        stepNumber: steps.length + 1,
        nodeKind: "outcome" as const,
        role: "model_output" as const,
        content: outcome === "unknown" ? "Outcome not verified" : `Outcome ${outcome}`,
      }]),
    ];
    const nodes: TrajectoryTreeRecord["tree"]["nodes"] = [
      ...projectedSteps.map((step) => ({
        id: sharedNodeId(step),
        kind: step.nodeKind,
        label: bounded(step.content),
      })),
    ];
    return {
      taskId,
      rootNodeId: nodes[0]!.id,
      nodes,
      edges: nodes.slice(1).map((node, edgeIndex) => ({
        id: `edge-${hash(`${nodes[edgeIndex]!.id}\0${node.id}`).slice(0, 20)}`,
        sourceId: nodes[edgeIndex]!.id,
        targetId: node.id,
        label: "next observed step",
      })),
    };
  }

  private captureIdentity(
    session: CaptureSession,
    finalizationReason?: TrajectoryFinalizationReason,
  ): Readonly<Record<string, string>> {
    return {
      agent: session.agent,
      session: this.privacy.alias("session", session.sessionId),
      repo: this.privacy.alias("project", session.project.id),
      branch: this.privacy.alias("branch", session.project.branch),
      runtime: session.source,
      project: this.privacy.alias("project-name", session.project.name),
      anonymization: this.config.anonymizationPolicy,
      reasoning: this.config.reasoningPolicy,
      sensor: this.config.sensorId,
      fingerprintStatus: session.project.fingerprintStatus ?? "unavailable",
      ...(session.project.fingerprintReason === undefined ? {} : { fingerprintReason: session.project.fingerprintReason }),
      ...(this.publicRevisionId(session.project) === undefined ? {} : { revision: this.publicRevisionId(session.project)! }),
      ...(session.model === undefined ? { modelObservation: "unavailable" } : { modelObservation: "reported" }),
      ...(session.project.head === undefined
        ? {}
        : { gitHead: privateDigest(this.privacy, "git-head", session.project.head) }),
      ...(session.project.worktreeDigest === undefined
        ? {}
        : { worktree: privateDigest(this.privacy, "worktree", session.project.worktreeDigest) }),
      ...(session.harnessVersion === undefined ? {} : { harnessVersion: session.harnessVersion }),
      ...((session.truncatedStepCount ?? 0) === 0 ? {} : { truncatedSteps: String(session.truncatedStepCount) }),
      ...((session.recoveredStepCount ?? 0) === 0 ? {} : { recoveredSteps: String(session.recoveredStepCount) }),
      ...((finalizationReason ?? session.finalizationReason) === undefined
        ? {}
        : { finalizationReason: (finalizationReason ?? session.finalizationReason)! }),
      ...(session.comparisonKey === undefined ? {} : { comparison: session.comparisonKey }),
      ...((session.steeringIntentionIds?.length ?? 0) === 0
        ? {}
        : {
            steeringIntentions: session.steeringIntentionIds!
              .map((id) => this.privacy.alias("intention", id))
              .join(","),
          }),
      ...(session.currentUnitStartStepNumber === undefined
        ? {}
        : { unitStartStep: String(session.currentUnitStartStepNumber) }),
      unit: String((session.completedUnitCount ?? 0) + 1),
    };
  }

  private async enqueueTreeSnapshot(
    session: CaptureSession,
    artifact: VaultArtifact,
    index: number,
  ): Promise<void> {
    const tree = this.treeFor(session);
    const job: SpoolJob = {
      version: 1,
      kind: "trajectory-tree",
      id: `capture-${artifact.eventTime.toString().padStart(13, "0")}-${index.toString().padStart(3, "0")}-tree-snapshot-${artifact.id.slice(0, 12)}`,
      createdAt: artifact.receivedAt,
      treeStamp: eventStamp(artifact, index, "trajectory-tree-snapshot"),
      tree,
      captureIdentity: {
        ...this.captureIdentity(session),
        snapshot: "true",
        observedEvents: String(session.observedEventCount ?? 0),
      },
    };
    await this.enqueueJob(job);
  }

  private async enqueueTranscript(session: CaptureSession, artifact: VaultArtifact): Promise<void> {
    if (
      session.transcriptPath === undefined ||
      (session.source !== "claude-code" && session.source !== "codex")
    ) return;
    let path = session.transcriptPath;
    let ownedSnapshot = false;
    try {
      path = await this.transcriptSnapshots.store(session.source, session.transcriptPath, session.sessionId);
      ownedSnapshot = true;
    } catch (error) {
      const missing = (error as NodeJS.ErrnoException).code === "ENOENT";
      const changing = error instanceof Error && error.message.includes("changed while");
      if (!missing && !changing) throw error;
    }
    await this.enqueueJob({
      version: 1,
      kind: "transcript",
      id: `capture-${artifact.eventTime.toString().padStart(13, "0")}-950-transcript-${artifact.id.slice(0, 12)}`,
      createdAt: artifact.receivedAt,
      notBefore: new Date(artifact.eventTime + (ownedSnapshot ? 0 : 2_000)).toISOString(),
      deadlineAt: new Date(artifact.eventTime + (ownedSnapshot ? 7 * 24 * 60 * 60_000 : 30 * 60_000)).toISOString(),
      source: session.source,
      path,
      nativeSessionId: session.sessionId,
      originalPath: session.transcriptPath,
      ...(ownedSnapshot ? { ownedSnapshot: true as const } : {}),
    });
  }

  private attemptId(session: CaptureSession): string {
    return `trajectory:${session.source}:${this.privacy.alias("session", session.sessionId)}:unit-${(session.completedUnitCount ?? 0) + 1}`;
  }

  private publicRevisionId(project: CaptureSession["project"]): string | undefined {
    const source = repositoryRevisionId(project);
    return source === undefined ? undefined : `revision:${privateDigest(this.privacy, "repository-revision", source)}`;
  }

  /** Operator-visible canonical IDs, refreshed immediately before a revision-bound decision. */
  acceptanceContext(source: HookSource, sessionId: string): Promise<{ readonly taskId: string; readonly attemptId: string; readonly revisionId?: string; readonly fingerprintStatus: "available" | "unavailable" }> {
    return this.chain.then(async () => {
      const session = this.state.sessions[sessionKey(source, sessionId)];
      if (session === undefined || session.finalized) throw new TypeError("active capture session not found");
      const project = await refreshProject(session.project); const revisionId = this.publicRevisionId(project);
      return { taskId: trajectoryTaskId(session, this.privacy), attemptId: this.attemptId(session), fingerprintStatus: revisionId === undefined ? "unavailable" : "available", ...(revisionId === undefined ? {} : { revisionId }) };
    });
  }

  private async revisionReference(session: CaptureSession, artifact: VaultArtifact): Promise<AttemptRevisionRef> {
    const revisionId = this.publicRevisionId(session.project); const sourceRevisionId = repositoryRevisionId(session.project);
    if (revisionId === undefined || sourceRevisionId === undefined) return { fingerprintStatus: "unavailable", reconstruction: "unavailable" };
    const snapshot = await captureRepositorySnapshot(this.config, session.project, { sourceRevisionId, publicRevisionId: revisionId, capturedAt: artifact.receivedAt });
    if (snapshot.reason === "repository-changing" || snapshot.reason === "repository-unavailable") return { fingerprintStatus: "unavailable", reconstruction: "unavailable" };
    return { fingerprintStatus: "available", revisionId, reconstruction: snapshot.reconstruction,
      ...(snapshot.artifactId === undefined ? {} : { snapshot: { artifactId: snapshot.artifactId, kind: "repository-snapshot" as const, ...(snapshot.byteLength === undefined ? {} : { byteLength: snapshot.byteLength }) } }) };
  }

  private async beginAttempt(session: CaptureSession, payload: Record<string, unknown>, artifact: VaultArtifact): Promise<CaptureSession> {
    const project = await refreshProject(session.project); session = { ...session, project };
    const taskId = trajectoryTaskId(session, this.privacy);
    const criteria = Array.isArray(payload.acceptance_criteria) ? payload.acceptance_criteria.slice(0, 100).flatMap((item) => {
      const criterion = object(item); const id = text(criterion?.id); const description = text(criterion?.description);
      return id === undefined ? [] : [{ id: bounded(id, 500), ...(description === undefined ? {} : { description: this.privacy.text(bounded(description, 2_000)) }) }];
    }) : undefined;
    const inputs = Array.isArray(payload.inputs) ? payload.inputs.slice(0, 100).flatMap((value) => {
      const id = text(object(value)?.artifactId); return id === undefined ? [] : [{ artifactId: bounded(id, 500), kind: "input" as const }];
    }) : undefined;
    const goal = text(payload.task_goal);
    const specification = { prompt: text(payload.prompt) ?? text(payload.user_prompt), goal, acceptanceCriteria: criteria, inputs, sourceVersion: text(payload.task_version) };
    const hasSpecification = Object.values(specification).some((value) => value !== undefined);
    const stored = hasSpecification ? await this.vault.store("unknown", { hook_event_name: "TaskSpecification", ...specification }, artifact.eventTime) : undefined;
    const taskVersion = `task-version:${privateDigest(this.privacy, "task-version", JSON.stringify(specification))}`;
    const startRevision = await this.revisionReference(session, artifact);
    const sourceRevisionId = repositoryRevisionId(project);
    return { ...session, ...(sourceRevisionId === undefined ? {} : { startSourceRevisionId: sourceRevisionId }), manifest: {
      version: 1, task: { version: 1, taskId, taskVersion,
        ...(goal === undefined ? {} : { goal: this.privacy.text(bounded(goal, 2_000)) }), ...(criteria === undefined ? {} : { acceptanceCriteria: criteria }), ...(inputs === undefined ? {} : { inputs }),
        ...(stored === undefined ? {} : { specification: { artifactId: stored.id, kind: "task-spec" } }) },
      attempt: { version: 1, attemptId: this.attemptId(session), taskId, taskVersion, startedAt: artifact.receivedAt, startRevision,
        ...(session.context === undefined ? {} : { context: session.context }),
        ...(text(payload.parent_attempt_id) === undefined ? {} : { parentAttemptId: bounded(text(payload.parent_attempt_id)!, 500) }),
        ...(text(payload.condition_id) === undefined ? {} : { conditionId: this.privacy.alias("condition", text(payload.condition_id)!) }) },
    } };
  }

  private async enqueueTrajectory(
    session: CaptureSession,
    artifact: VaultArtifact,
    index: number,
    finalizationReason?: TrajectoryFinalizationReason,
  ): Promise<boolean> {
    const steps = currentUnitSteps(session);
    if (steps.length === 0) return false;
    session = { ...session, project: await refreshProject(session.project) };
    const acceptance = session.acceptance;
    const finalRevision = session.manifest === undefined ? undefined : await this.revisionReference(session, artifact);
    const finalRevisionId = session.manifest === undefined ? this.publicRevisionId(session.project) : finalRevision?.revisionId;
    const hasPendingTools = Object.keys(session.pendingTools ?? {}).length > 0;
    const accepted = acceptance !== undefined && acceptance.taskId === trajectoryTaskId(session, this.privacy) &&
      acceptance.attemptId === this.attemptId(session) && acceptance.revisionId === finalRevisionId
      ? acceptance.verdict : undefined;
    // A success verdict cannot cover tool calls that have not reported a result yet.
    const outcome = accepted !== undefined && !(accepted === "success" && hasPendingTools)
      ? accepted : session.explicitOutcome === "failure" ? "failure" : "unknown";
    const tree = this.treeFor(session, outcome);
    const taskId = tree.taskId;
    const finalStepId = `step-${steps.length + 1}`;
    const allSteps: TrajectoryInput["steps"] = [
      ...steps.map((step) => traceStep(step, this.privacy)),
      {
        id: finalStepId,
        stepNumber: steps.length + 1,
        role: "model_output",
        content: outcome === "unknown"
          ? `${finalizationReason === "stop" || finalizationReason === "prompt-boundary" ? "Turn" : "Session"} ended without a verified outcome`
          : `Evaluation outcome: ${outcome}`,
        artifactId: artifact.id,
        ...(session.currentTurnId === undefined ? {} : { turnId: this.privacy.alias("turn", session.currentTurnId) }),
      },
    ];
    const assignments: TrajectoryInput["assignments"] = Object.fromEntries(
      allSteps.map((step, stepIndex) => [step.id, {
        kind: "mapped" as const,
        nodeId: tree.nodes[stepIndex]!.id,
        method: { kind: "rule" as const, id: "super-brain-capture/v1", basis: "structural" as const, confidence: 1 },
      }]),
    );
    const manifest = session.manifest === undefined ? undefined : { ...session.manifest, attempt: { ...session.manifest.attempt,
      ...(finalRevision === undefined ? {} : { finalRevision }), ...(session.context === undefined ? {} : { context: session.context }),
      ...(acceptance === undefined || acceptance.eventId === undefined || acceptance.revisionId !== finalRevision?.revisionId ? {} : { acceptance: { version: 1 as const, taskId: acceptance.taskId, attemptId: acceptance.attemptId, revisionId: acceptance.revisionId, verdict: acceptance.verdict, eventId: acceptance.eventId, artifactId: acceptance.artifactId, ...(acceptance.criterionIds === undefined ? {} : { criterionIds: acceptance.criterionIds }) } }),
    } };
    const input: TrajectoryInput = {
      id: this.attemptId(session),
      taskId,
      model: {
        id: session.model ?? "unreported",
      },
      outcome,
      ...(outcome === "unknown" || session.outcomeEvidence === undefined ? {} : { outcomeEvidence: session.outcomeEvidence }),
      steps: allSteps,
      assignments,
      ...(manifest === undefined ? {} : { manifest }),
      ...(outcome === "unknown" || session.reviewText === undefined ? {} : { reviewText: session.reviewText }),
    };
    trajectoryInputSchema.parse(input);
    const captureIdentity = { ...this.captureIdentity(session, finalizationReason), ...(artifact.receiptId === undefined ? {} : { receiptId: artifact.receiptId }) };
    const job: SpoolJob = {
      version: 1,
      kind: "trajectory",
      id: `capture-${artifact.eventTime.toString().padStart(13, "0")}-900-trajectory-${artifact.id.slice(0, 12)}`,
      createdAt: artifact.receivedAt,
      treeStamp: eventStamp(artifact, index, "trajectory-tree"),
      runStamp: eventStamp(artifact, index + 1, "trajectory-run"),
      tree,
      input,
      captureIdentity,
      ...(manifest === undefined ? {} : { privateRevisionBinding: {
        ...(session.startSourceRevisionId === undefined ? {} : { startSourceRevisionId: session.startSourceRevisionId }),
        ...(manifest.attempt.startRevision.revisionId === undefined ? {} : { startPublicRevisionId: manifest.attempt.startRevision.revisionId }),
        ...(repositoryRevisionId(session.project) === undefined ? {} : { finalSourceRevisionId: repositoryRevisionId(session.project)! }),
        ...(finalRevision?.revisionId === undefined ? {} : { finalPublicRevisionId: finalRevision.revisionId }),
      } }),
    };
    await this.enqueueJob(job);
    return true;
  }

  private async heartbeatInternal(nowMs: number): Promise<void> {
    for (const [key, session] of Object.entries(this.state.sessions)) {
      if (session.finalized) continue;
      const lastSeen = Date.parse(session.lastSeenAt);
      if (Number.isFinite(lastSeen) && nowMs - lastSeen >= this.config.orphanAfterMs) {
        await this.finalizeOrphan(key, session, nowMs);
        continue;
      }
      // Liveness is established by received hooks; an idle timer cannot attest host activity.
    }
    await this.saveState();
  }

  private async finalizeOrphan(key: string, sessionInput: CaptureSession, nowMs: number): Promise<void> {
    const eventTime = Math.max(nowMs, this.state.lastEventTime + 1);
    const receivedAt = new Date(eventTime).toISOString();
    const artifact: VaultArtifact = {
      id: hash(`orphan:${key}:${sessionInput.lastSeenAt}`),
      receivedAt,
      eventTime,
      path: "",
    };
    let session: CaptureSession = {
      ...withoutVerifiedOutcome(sessionInput),
      active: false,
      finalized: true,
      finalizationReason: "orphan-timeout" as const,
    };
    this.state = { ...this.state, lastEventTime: eventTime };
    const reasoning = await this.captureExposedReasoning(session, artifact, 0);
    session = { ...reasoning.session, active: false, finalized: true, finalizationReason: "orphan-timeout" };
    let index = reasoning.nextIndex;
    session = await this.observe(session, artifact, index++, {
      kind: "harness_event", data: { hookEvent: "CaptureTimeout", liveness: "unknown",
        reason: `No hook observed for ${this.config.orphanAfterMs}ms` },
    });
    if (await this.enqueueTrajectory(session, artifact, index, "orphan-timeout")) {
      session = completeCurrentUnit(session);
    }
    await this.enqueueTranscript(session, artifact);
    this.state = { ...this.state, sessions: { ...this.state.sessions, [key]: session } };
  }
}
