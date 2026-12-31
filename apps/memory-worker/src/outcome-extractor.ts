import { createHash } from "node:crypto";

import type { FoldEvent, JsonValue } from "@_89/fold";
import type { MemoryCandidateEvidence } from "@_89/fold-epistemic";
import type { TranscriptRun } from "@_89/fold-transcript";
import { taskEvidenceRecordsFromEvent } from "@_89/fold-trajectory";

import { deterministicCandidateId as deterministicId, timestampFor } from "./extraction-source.js";
import type { ExtractedCandidate, VaultMessage } from "./types.js";

export const OUTCOME_EXTRACTOR = { kind: "rule", id: "outcome-grounded-memory", version: "3" } as const;

export interface NormalizedErrorSignature {
  readonly errorClass: string;
  readonly signature: string;
  readonly fingerprint: string;
}

export interface BlockerObservation {
  readonly projectId?: string;
  readonly runId: string;
  readonly sourceKey: string;
  readonly sessionKey: string;
  readonly transcript?: boolean;
  readonly eventId: string;
  readonly turnId?: string;
  readonly toolName?: string;
  readonly errorClass: string;
  readonly errorSignature: string;
  readonly errorFingerprint: string;
  readonly atMs: number;
}

function sha256Short(value: string, length = 16): string {
  return createHash("sha256").update(value).digest("hex").slice(0, length);
}

function jsonObject(value: JsonValue | undefined): Record<string, JsonValue> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value : undefined;
}

function optionalText(value: JsonValue | undefined): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

/** Require an unambiguous project for every turn used in an outcome claim. */
function outcomeProject(run: TranscriptRun, message: VaultMessage): string | undefined {
  if ((message.projectPath ?? run.cwd)?.includes("/.claude-mem/observer-sessions")) return undefined;
  if (run.segments.length === 0) {
    // A vault path may disprove the run's ownership, but it cannot assign a different project.
    return message.projectPath === undefined || message.projectPath === run.cwd ? run.projectId : undefined;
  }
  const at = Date.parse(message.at ?? "");
  const possible = run.segments.filter((segment) =>
    (!message.projectPath || !segment.cwd || message.projectPath === segment.cwd) &&
    (!Number.isFinite(at) || ((!segment.startedAt || Date.parse(segment.startedAt) <= at) &&
      (!segment.endedAt || at < Date.parse(segment.endedAt)))));
  const ids = new Set(possible.map((segment) => segment.projectId));
  return ids.size === 1 ? possible[0]?.projectId : undefined;
}

function dedupeEvidence(items: readonly MemoryCandidateEvidence[]): MemoryCandidateEvidence[] {
  const seen = new Map<string, MemoryCandidateEvidence>();
  for (const item of items) {
    const key = JSON.stringify([item.eventId, item.projectId ?? null, item.runId ?? null, item.turnId ?? null, item.relation ?? "supports"]);
    if (!seen.has(key)) seen.set(key, item);
  }
  return [...seen.values()];
}

function sanitizeLineForSignature(line: string): string {
  return line
    .replace(/\/(?:Users|home|var|tmp|private\/var)\/[^\s:'"`)\]]+/g, "<path>")
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "<uuid>")
    .replace(/\b\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)?\b/g, "<timestamp>")
    .replace(/:\d+:\d+\b/g, ":<line>:<col>")
    .replace(/\bline \d+\b/gi, "line <n>")
    .replace(/\b0x[0-9a-f]+\b/gi, "<hex>")
    .replace(/\b[0-9a-f]{16,64}\b/gi, "<hash>")
    .replace(/\s+/g, " ")
    .trim();
}

const ERROR_PATTERNS: readonly { readonly errorClass: string; readonly regex: RegExp }[] = [
  { errorClass: "TypeScriptError", regex: /\berror\s+(TS\d{4})\s*:\s*([^\n]+)/i },
  { errorClass: "NodeSystemError", regex: /\b(ENOENT|EACCES|EPERM|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EADDRINUSE|EISDIR|ENOTDIR|ERR_[A-Z0-9_]+)\b[^\n]*/ },
  { errorClass: "TypeError", regex: /\b(TypeError)\s*:\s*([^\n]+)/ },
  { errorClass: "ReferenceError", regex: /\b(ReferenceError)\s*:\s*([^\n]+)/ },
  { errorClass: "SyntaxError", regex: /\b(SyntaxError)\s*:\s*([^\n]+)/ },
  { errorClass: "RangeError", regex: /\b(RangeError)\s*:\s*([^\n]+)/ },
  { errorClass: "AssertionError", regex: /\b(AssertionError(?:\s*\[[^\]]+\])?)\s*:\s*([^\n]+)/ },
  { errorClass: "DatabaseError", regex: /\b(?:PostgresError|DatabaseError|SQLITE_[A-Z0-9_]+|relation "[^"]+" does not exist|duplicate key value violates unique constraint)[^\n]*/i },
  { errorClass: "HttpError", regex: /\b(?:HTTP|status)\s+(4\d\d|5\d\d)\b[^\n]*/i },
  { errorClass: "TestFailure", regex: /(?:^|\n)\s*(?:FAIL|×|✗)\s+([^\n]+)/ },
  { errorClass: "RuntimeError", regex: /\b([A-Z][A-Za-z0-9]*Error)\s*:\s*([^\n]+)/ },
  { errorClass: "CommandFailure", regex: /\b(?:exit(?:ed)?\s+(?:with\s+)?(?:code|status)\s+[1-9]\d*|command failed)[^\n]*/i },
];

/** Extracts a deterministic, path/timestamp-normalized error signature from tool/CI failure output. */
export function normalizeErrorSignature(text: string): NormalizedErrorSignature | undefined {
  const trimmed = text.trim();
  if (trimmed.length === 0) return undefined;
  for (const { errorClass, regex } of ERROR_PATTERNS) {
    const match = trimmed.match(regex);
    if (match === null) continue;
    const raw = (match[0] ?? "").trim();
    const cleaned = sanitizeLineForSignature(raw).slice(0, 220);
    if (cleaned.length < 4) continue;
    const canonical = `${errorClass.toLowerCase()}::${cleaned.toLowerCase()}`;
    const signature = errorClass === "NodeSystemError" || errorClass === "TypeScriptError" ? match[1]! : errorClass;
    return { errorClass, signature, fingerprint: sha256Short(canonical, 16) };
  }
  return undefined;
}

const CONVERSATIONAL_NOISE_PATTERNS: readonly RegExp[] = [
  /^(?:hi|hey|hello|thanks|thank you|ok|okay|sure|great|awesome|cool|nice|got it|sounds good|lgtm|looks good|makes sense|haha|lol|yep|yeah|nope|no worries)\b[.!?,\s]*$/i,
  /^(?:let me|i(?:'m| am|'ll| will) (?:check|look|read|run|inspect|try|open|search|test|verify|start|continue)|working on|checking|looking at)\b/i,
  /\b(?:maybe we should|we could probably|might be nice to|sometime later|just wondering|quick question|what do you think)\b/i,
];

/** Returns true for ungrounded conversational chatter, narration, or speculation. */
export function isConversationalNoise(text: string): boolean {
  const cleaned = text.replace(/\s+/g, " ").trim();
  if (cleaned.length === 0) return true;
  if (cleaned.length < 24 && !/\b(?:error|fail|fix|revert|reject|block|must not)\b/i.test(cleaned)) return true;
  return CONVERSATIONAL_NOISE_PATTERNS.some((pattern) => pattern.test(cleaned));
}

function isFailureToolMessage(message: VaultMessage): boolean {
  return message.role === "tool" && message.result === "failure";
}

const TRANSCRIPT_CORRECTION_RE = /\b(?:correction\s*:|rejected\s*:|pr review(?: rejected| feedback)?\s*:|do not\b.{3,120}\binstead\b|don't\b.{3,120}\binstead\b|never\b.{3,120}\binstead\b|wrong approach\b|that(?:'s| is) wrong\b|revert that\b|stop doing\b|no,\s*(?:use|keep|preserve|never|don't|do not)\b)/i;

/**
 * Extracts strictly outcome-grounded memory candidates from a transcript's message sequence:
 *  (a) Failure -> verified fix transitions (error signature + intervening fix + passing verification)
 *  (b) Explicit transcript-role corrections grounded against a preceding assistant/tool turn
 * Rejects ungrounded conversational chatter, speculation, and unresolved failures.
 */
export function extractOutcomeGroundedTranscriptCandidates(
  run: TranscriptRun,
  runEventId: string,
  messages: readonly VaultMessage[],
): ExtractedCandidate[] {
  const candidates: ExtractedCandidate[] = [];
  const emittedFixKeys = new Set<string>();

  // (a) Failure -> verified fix transitions
  for (let i = 0; i < messages.length; i += 1) {
    const failure = messages[i]!;
    const check = failure.operation;
    if (check?.kind !== "check" || !isFailureToolMessage(failure)) continue;
    const parsedSig = normalizeErrorSignature(failure.text);
    const projectId = outcomeProject(run, failure);
    if (!parsedSig || projectId === undefined) continue;
    const following = messages.slice(i + 1, i + 16);
    const nextCheck = following.findIndex((item) => item.operation?.kind === "check" && item.operation.key === check.key);
    if (nextCheck < 0) continue;
    const passMsg = following[nextCheck]!;
    const window = following.slice(0, nextCheck + 1);
    if (passMsg.result !== "success" || window.some((item) => outcomeProject(run, item) !== projectId || item.projectPath !== failure.projectPath)) continue;
    const intervening = following.slice(0, nextCheck).filter((item) => item.operation?.kind === "edit" && item.result === "success");
    if (intervening.length === 0) continue;
    const dedupeKey = `${projectId ?? ""}\0${parsedSig.fingerprint}\0${passMsg.turnId}`;
    if (emittedFixKeys.has(dedupeKey)) continue;
    emittedFixKeys.add(dedupeKey);

    const fixTurnIds = [...new Set(intervening.map((m) => m.turnId))];
    const evidence = dedupeEvidence([
      { eventId: runEventId, runId: run.id, turnId: failure.turnId, relation: "supports", ...(projectId === undefined ? {} : { projectId }) },
      ...fixTurnIds.map((turnId) => ({ eventId: runEventId, runId: run.id, turnId, relation: "supports" as const, ...(projectId === undefined ? {} : { projectId }) })),
      { eventId: runEventId, runId: run.id, turnId: passMsg.turnId, relation: "supports", ...(projectId === undefined ? {} : { projectId }) },
    ]);

    const summary = `${check.name} passed after an edit following ${parsedSig.signature}`.slice(0, 500);
    const identity = `${OUTCOME_EXTRACTOR.version}\0failure-fix\0${run.id}\0${parsedSig.fingerprint}\0${failure.turnId}\0${passMsg.turnId}`;

    candidates.push({
      id: deterministicId(timestampFor(run, passMsg), identity),
      projectIds: projectId === undefined ? [] : [projectId],
      applicability: projectId === undefined ? { kind: "unresolved" } : { kind: "projects", projectIds: [projectId] },
      source: "outcome-failure-verified-fix",
      summary,
      content: {
        kind: "failure-verified-fix",
        errorClass: parsedSig.errorClass,
        errorSignature: parsedSig.signature,
        errorFingerprint: parsedSig.fingerprint,
        verificationTool: check.name,
        provenance: {
          basis: "derived",
          posture: "verified-transition",
          sourceEventIds: [runEventId],
          runId: run.id,
          failureTurnId: failure.turnId,
          fixTurnIds,
          verificationTurnId: passMsg.turnId,
          extractor: OUTCOME_EXTRACTOR,
        },
      },
      tags: [...new Set(["outcome-grounded", "failure-verified-fix", "derived", parsedSig.errorClass.toLowerCase()])],
      evidence,
      confidence: 0.86,
      salience: 0.88,
      extractor: OUTCOME_EXTRACTOR,
    });
  }

  // (b) Explicit transcript-role corrections grounded against a preceding assistant/tool output
  for (let i = 1; i < messages.length; i += 1) {
    const message = messages[i]!;
    if (message.role !== "user") continue;
    const cleaned = message.text.replace(/```[\s\S]*?```/g, " ").replace(/\s+/g, " ").trim();
    if (cleaned.length < 28 || cleaned.length > 1_200 || isConversationalNoise(cleaned)) continue;
    if (!TRANSCRIPT_CORRECTION_RE.test(cleaned)) continue;

    // Must be grounded against a concrete preceding assistant/tool action in the run.
    const preceding = messages.slice(Math.max(0, i - 3), i).reverse().find((m) => m.role === "assistant" || m.role === "tool");
    if (preceding === undefined) continue;

    const projectId = outcomeProject(run, message);
    if (projectId === undefined || outcomeProject(run, preceding) !== projectId || preceding.projectPath !== message.projectPath) continue;
    const evidence = dedupeEvidence([
      { eventId: runEventId, runId: run.id, turnId: preceding.turnId, relation: "supports", ...(projectId === undefined ? {} : { projectId }) },
      { eventId: runEventId, runId: run.id, turnId: message.turnId, relation: "supports", ...(projectId === undefined ? {} : { projectId }) },
    ]);
    const summary = `Transcript user correction: ${cleaned}`.slice(0, 500);
    const identity = `${OUTCOME_EXTRACTOR.version}\0transcript-user-correction\0${run.id}\0${message.turnId}\0${cleaned.toLowerCase()}`;

    candidates.push({
      id: deterministicId(timestampFor(run, message), identity),
      projectIds: projectId === undefined ? [] : [projectId],
      applicability: projectId === undefined ? { kind: "unresolved" } : { kind: "projects", projectIds: [projectId] },
      source: "outcome-transcript-user-correction",
      summary,
      content: {
        kind: "transcript-user-correction",
        correction: cleaned,
        correctedRole: preceding.role,
        ...(preceding.toolName === undefined ? {} : { correctedTool: preceding.toolName }),
        provenance: {
          basis: "derived",
          posture: "transcript-user-correction",
          transcriptRole: message.role,
          sourceEventIds: [runEventId],
          runId: run.id,
          precedingTurnId: preceding.turnId,
          correctionTurnId: message.turnId,
          extractor: OUTCOME_EXTRACTOR,
        },
      },
      tags: ["outcome-grounded", "transcript-user-correction", "derived"],
      evidence,
      confidence: 0.82,
      salience: 0.9,
      extractor: OUTCOME_EXTRACTOR,
    });
  }

  return candidates;
}

/** Extracts normalized tool/verification failure observations from a transcript run for cross-run blocker detection. */
export function extractFailureObservationsFromTranscript(
  run: TranscriptRun,
  runEventId: string,
  messages: readonly VaultMessage[],
  sourceFamily?: string,
): BlockerObservation[] {
  if (!sourceFamily?.trim() || !run.nativeId.trim()) return [];
  const observations: BlockerObservation[] = [];
  const seenInRun = new Set<string>();
  for (const message of messages) {
    if (!isFailureToolMessage(message)) continue;
    const parsed = normalizeErrorSignature(message.text);
    if (parsed === undefined) continue;
    const projectId = outcomeProject(run, message);
    if (projectId === undefined) continue;
    const runKey = `${projectId ?? ""}\0${parsed.fingerprint}`;
    if (seenInRun.has(runKey)) continue;
    seenInRun.add(runKey);
    observations.push({
      ...(projectId === undefined ? {} : { projectId }),
      runId: run.id,
      transcript: true,
      sessionKey: JSON.stringify([run.source, run.nativeId]),
      sourceKey: sourceFamily,
      eventId: runEventId,
      turnId: message.turnId,
      ...(message.operation?.kind === "check" ? { toolName: message.operation.name } : {}),
      errorClass: parsed.errorClass,
      errorSignature: parsed.signature,
      errorFingerprint: parsed.fingerprint,
      atMs: timestampFor(run, message),
    });
  }
  return observations;
}

/** Extracts normalized failure observations from canonical Fold events (outcomes and terminal observations). */
export function extractFailureObservationsFromEvent(event: FoldEvent): BlockerObservation[] {
  const observations: BlockerObservation[] = [];
  const projectId = event.capture.identity?.repo;
  const runId = event.capture.identity?.session ?? event.capture.identity?.run;

  if (!projectId || event.capture.scope.creator !== undefined) return [];

  if (event.kind === "trajectory.outcome-recorded") {
    for (const record of taskEvidenceRecordsFromEvent(event)) {
      if (record.recordType !== "outcome" || record.input.result !== "failure") continue;
      const label = `${record.input.kind}:${record.input.taskId}`;
      const errorClass = record.input.kind === "ci" ? "CiFailure" : record.input.kind === "pull-request" ? "PullRequestFailure" : "CheckFailure";
      const signature = `${record.input.kind} failure on task ${record.input.taskId}`;
      observations.push({
        ...(projectId === undefined ? {} : { projectId }),
        runId: record.input.attemptId,
        sourceKey: record.input.attemptId,
        sessionKey: record.input.attemptId,
        eventId: event.id,
        toolName: record.input.source?.providerId ?? record.input.kind,
        errorClass,
        errorSignature: signature,
        errorFingerprint: sha256Short(`${errorClass.toLowerCase()}::${label.toLowerCase()}`, 16),
        atMs: event.at.t,
      });
    }
  }

  if (event.kind === "terminal.observation" && runId !== undefined) {
    for (const change of event.changes) {
      if (change.verb !== "create" || change.nodeKind !== "x.fold.activity-observation") continue;
      const obs = optionalText(change.after.observation);
      if (obs !== "tool_result" && obs !== "command_result" && obs !== "check_result") continue;
      const data = jsonObject(change.after.data);
      const status = optionalText(data?.result) ?? optionalText(data?.status);
      const rawText = optionalText(data?.error) ?? optionalText(data?.output) ?? optionalText(data?.summary) ?? "";
      if (status !== "failure" && status !== "failed" && status !== "error") continue;
      const turnId = optionalText(data?.turnId) ?? event.capture.identity?.turn;
      const label = optionalText(data?.tool) ?? optionalText(data?.toolName);
      const toolName = label && /^[a-zA-Z_][a-zA-Z0-9_.-]{0,63}$/.test(label) ? label : undefined;
      const parsed = normalizeErrorSignature(rawText) ?? (toolName ? {
        errorClass: "ToolFailure", signature: toolName, fingerprint: sha256Short(JSON.stringify(["tool", toolName])),
      } : undefined);
      if (!parsed) continue;
      observations.push({
        ...(projectId === undefined ? {} : { projectId }),
        runId,
        sourceKey: runId,
        sessionKey: runId,
        eventId: event.id,
        ...(turnId === undefined ? {} : { turnId }),
        ...(toolName === undefined ? {} : { toolName }),
        errorClass: parsed.errorClass,
        errorSignature: parsed.signature,
        errorFingerprint: parsed.fingerprint,
        atMs: event.at.t,
      });
    }
  }

  return observations;
}

/**
 * (c) Mines recurring blocker / tool-failure patterns across distinct runs.
 * Single-run transient failures are never promoted; recurrence across >= minRuns distinct runs is required.
 */
export function extractRecurringBlockerCandidates(
  observations: readonly BlockerObservation[],
  options: { readonly minRuns?: number } = {},
): ExtractedCandidate[] {
  const minRuns = options.minRuns ?? 2;
  if (!Number.isInteger(minRuns) || minRuns < 2 || minRuns > 50) {
    throw new TypeError("minRuns must be an integer within [2, 50]");
  }
  const buckets = new Map<string, BlockerObservation[]>();
  for (const obs of observations) {
    if (!obs.sourceKey?.trim() || !obs.sessionKey?.trim()) continue;
    const key = JSON.stringify([obs.transcript === true, obs.projectId, obs.errorFingerprint]);
    const list = buckets.get(key) ?? [];
    list.push(obs);
    buckets.set(key, list);
  }

  const candidates: ExtractedCandidate[] = [];
  for (const [, group] of buckets) {
    const sorted = [...group].sort((a, b) => a.atMs - b.atMs || a.eventId.localeCompare(b.eventId));
    // Reimports of one artifact and repeated errors in one session supply one witness.
    const independent = new Map<string, BlockerObservation>();
    const seenRuns = new Set<string>();
    for (const item of sorted) {
      if (independent.has(item.sourceKey) || seenRuns.has(item.sessionKey)) continue;
      independent.set(item.sourceKey, item);
      seenRuns.add(item.sessionKey);
    }
    const cited = [...independent.values()].slice(-100);
    if (cited.length < minRuns) continue;
    const distinctRunIds = cited.map((item) => item.runId);
    const latest = cited.at(-1)!;
    const projectId = latest.projectId;
    const tools = [...new Set(cited.flatMap((item) => item.toolName === undefined ? [] : [item.toolName]))].sort();
    const sourceEventIds = [...new Set(cited.map((item) => item.eventId))];
    const evidence = dedupeEvidence(
      cited.map((item) => ({
        eventId: item.eventId,
        ...(item.transcript ? { runId: item.runId } : {}),
        relation: "supports" as const,
        ...(item.turnId === undefined ? {} : { turnId: item.turnId }),
        ...(item.projectId === undefined ? {} : { projectId: item.projectId }),
      })),
    ).slice(0, 100);

    const confidence = Math.min(0.92, Number((0.72 + 0.05 * (distinctRunIds.length - 2)).toFixed(2)));
    const salience = Math.min(0.95, Number((0.80 + 0.04 * (distinctRunIds.length - 2)).toFixed(2)));
    const summary = `Recurring ${latest.errorClass} across ${distinctRunIds.length} runs: ${latest.errorSignature}`.slice(0, 500);
    const identity = `${OUTCOME_EXTRACTOR.version}\0recurring-blocker\0${projectId ?? ""}\0${latest.errorFingerprint}`;

    candidates.push({
      id: deterministicId(latest.atMs, identity),
      projectIds: projectId === undefined ? [] : [projectId],
      applicability: projectId === undefined ? { kind: "unresolved" } : { kind: "projects", projectIds: [projectId] },
      source: "outcome-recurring-blocker",
      summary,
      content: {
        kind: "recurring-blocker",
        errorClass: latest.errorClass,
        errorSignature: latest.errorSignature,
        errorFingerprint: latest.errorFingerprint,
        distinctRunCount: distinctRunIds.length,
        ...(tools.length === 0 ? {} : { tools }),
        provenance: {
          basis: "derived",
          posture: "cross-run-pattern",
          runIds: distinctRunIds,
          sourceEventIds,
          extractor: OUTCOME_EXTRACTOR,
        },
      },
      tags: [...new Set(["outcome-grounded", "recurring-blocker", "derived", latest.errorClass.toLowerCase()])],
      evidence,
      confidence,
      salience,
      extractor: OUTCOME_EXTRACTOR,
    });
  }

  return candidates;
}

/** Derive proposals from schema-validated human interventions and repository outcomes. */
export function extractOutcomeGroundedEventCandidates(
  event: FoldEvent,
): ExtractedCandidate[] {
  const candidates: ExtractedCandidate[] = [];
  const projectId = event.capture.identity?.repo;
  const spaceId = event.capture.scope.space;
  if (event.capture.scope.creator !== undefined) return [];
  const baseScope = {
    ...(spaceId === undefined ? {} : { spaceId }),
    projectIds: projectId === undefined ? [] : [projectId],
    applicability: projectId === undefined
      ? ({ kind: "unresolved" } as const)
      : ({ kind: "projects", projectIds: [projectId] } as const),
  };

  if (event.kind === "trajectory.intervention-recorded") {
    for (const record of taskEvidenceRecordsFromEvent(event)) {
      if (record.recordType !== "intervention" || record.authority.kind !== "human") continue;
      if (!["correction", "constraint", "rejection"].includes(record.input.kind)) continue;
      const sourceEventIds = [...new Set([event.id, record.input.sourceEventId])];
      const evidence = dedupeEvidence(
        sourceEventIds.map((eventId) => ({
          eventId,
          relation: "supports" as const,
          ...(eventId === event.id && projectId !== undefined ? { projectId } : {}),
        })),
      );
      const summary = `Human ${record.input.kind} on task ${record.input.taskId} (attempt ${record.input.attemptId}${record.input.revisionId ? `, revision ${record.input.revisionId}` : ""})`.slice(0, 500);
      candidates.push({
        id: deterministicId(event.at.t, `${OUTCOME_EXTRACTOR.version}\0intervention\0${event.id}\0${record.input.id}`),
        ...baseScope,
        source: "outcome-human-correction",
        summary,
        content: {
          kind: "human-intervention",
          interventionKind: record.input.kind,
          taskId: record.input.taskId,
          attemptId: record.input.attemptId,
          ...(record.input.revisionId === undefined ? {} : { revisionId: record.input.revisionId }),
          ...(record.input.artifact === undefined ? {} : { artifactId: record.input.artifact.artifactId }),
          provenance: {
            basis: "derived",
            posture: "human-attested",
            actorId: record.authority.principalId,
            sourceEventIds,
            extractor: OUTCOME_EXTRACTOR,
          },
        },
        tags: ["outcome-grounded", "human-correction", record.input.kind, "derived"],
        evidence,
        confidence: 0.92,
        salience: 0.94,
        extractor: OUTCOME_EXTRACTOR,
      });
    }
  }

  if (event.kind === "trajectory.outcome-recorded") {
    for (const record of taskEvidenceRecordsFromEvent(event)) {
      if (record.recordType !== "outcome") continue;

      const isPullRequestFailure = record.input.kind === "pull-request" && record.input.result === "failure";
      const isRevert = record.input.kind === "revert" && record.input.result === "success";
      if (isPullRequestFailure || isRevert) {
        const sourceEventIds = [...new Set([event.id, ...(record.input.sourceEventId === undefined ? [] : [record.input.sourceEventId])])];
        const evidence = dedupeEvidence(
          sourceEventIds.map((eventId) => ({
            eventId,
            relation: "supports" as const,
            ...(eventId === event.id && projectId !== undefined ? { projectId } : {}),
          })),
        );
        const label = isRevert ? "Revert" : "Failed pull request";
        const summary = `${label} on task ${record.input.taskId} (attempt ${record.input.attemptId}, revision ${record.input.revisionId})`.slice(0, 500);
        candidates.push({
          id: deterministicId(event.at.t, `${OUTCOME_EXTRACTOR.version}\0outcome-rejection\0${event.id}\0${record.input.id}`),
          ...baseScope,
          source: "outcome-repository-result",
          summary,
          content: {
            kind: isRevert ? "revert" : "pull-request-failure",
            outcomeKind: record.input.kind,
            result: record.input.result,
            taskId: record.input.taskId,
            attemptId: record.input.attemptId,
            revisionId: record.input.revisionId,
            ...(record.input.source === undefined ? {} : {
              providerId: record.input.source.providerId,
              deliveryId: record.input.source.deliveryId,
              ...(record.input.source.externalId === undefined ? {} : { externalId: record.input.source.externalId }),
            }),
            provenance: {
              basis: "derived",
              posture: record.authority.kind === "human" ? "human-attested" : "integration-attested",
              actorId: record.actorId,
              sourceEventIds,
              extractor: OUTCOME_EXTRACTOR,
            },
          },
          tags: ["outcome-grounded", isRevert ? "revert" : "pull-request-failure", "derived"],
          evidence,
          confidence: 0.88,
          salience: 0.92,
          extractor: OUTCOME_EXTRACTOR,
        });
      }

    }
  }
  return candidates;
}

/** Bounded cross-run blocker tracker for worker ingestion loops. */
export class RecurringBlockerTracker {
  private readonly observations: BlockerObservation[] = [];
  private readonly seenKeys = new Set<string>();
  constructor(private readonly maxObservations = 2_000, private readonly minRuns = 2) {}

  observe(items: readonly BlockerObservation[]): ExtractedCandidate[] {
    const touchedFingerprints = new Set<string>();
    for (const item of items) {
      const key = `${item.projectId ?? ""}\0${item.runId}\0${item.errorFingerprint}\0${item.eventId}`;
      touchedFingerprints.add(`${item.projectId ?? ""}\0${item.errorFingerprint}`);
      if (this.seenKeys.has(key)) continue;
      this.seenKeys.add(key);
      this.observations.push(item);
      if (this.observations.length > this.maxObservations) {
        const evicted = this.observations.shift()!;
        this.seenKeys.delete(`${evicted.projectId ?? ""}\0${evicted.runId}\0${evicted.errorFingerprint}\0${evicted.eventId}`);
      }
    }
    if (touchedFingerprints.size === 0) return [];
    const relevant = this.observations.filter((obs) => touchedFingerprints.has(`${obs.projectId ?? ""}\0${obs.errorFingerprint}`));
    return extractRecurringBlockerCandidates(relevant, { minRuns: this.minRuns });
  }
}
