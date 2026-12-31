import type {
  ComponentRegistry,
  FoldEvent,
  FoldLogEntry,
  FoldState,
} from "@_89/fold";
import type {
  EpistemicAccessContext,
  EpistemicEventStamp,
  ForgottenMemory,
  MemoryCandidate,
  MemoryCandidateEvidence,
  MemoryCandidateDecision,
  MemoryCandidateView,
  MemoryFeedbackRecord,
  PersonalMemory,
  RecallRequest,
  RecalledMemory,
  SemanticMemoryCandidate,
} from "@_89/fold-epistemic";
import type {
  TrajectoryRunRecord,
  TrajectoryTaskReport,
  TrajectoryTreeRecord,
} from "@_89/fold-trajectory";
import type { FleetSessionSnapshot, OrphanRecoveryAction } from "@_89/fold-fleet";
import type { TerminalSensorContext } from "@_89/fold-activity";
import type {
  DriveEventContext,
  DriveSystemSnapshot,
  Intention,
  IntentionDecline,
  SurfacedCandidate,
} from "@_89/fold-drives";
import type {
  TranscriptArtifact,
  TranscriptChunk,
  TranscriptEventContext,
  TranscriptImportBundle,
  TranscriptProject,
  TranscriptRun,
  TranscriptSource,
} from "@_89/fold-transcript";

export type FoldSdkAccessContext = EpistemicAccessContext;

export interface TranscriptEvidenceOrigin {
  readonly reference: MemoryCandidateEvidence;
  readonly sourceOccurrenceId: string;
  readonly recordRanges?: readonly { readonly start: number; readonly end: number }[];
  readonly independenceKey: string;
  /** Canonical source equivalence is verified; descriptive ranges are not private-byte attestation. */
  readonly verified: boolean;
}

/** Delivery order is independent of canonical event time. Decimal strings preserve bigint precision. */
export interface FoldDeliveryCursor {
  readonly version: 2;
  readonly sequence: string;
}

/** Legacy offsets migrate by replaying from delivery origin, never by guessing a sequence. */
export type FoldConsumerCursor = FoldDeliveryCursor | FoldSdkCursor;

export interface FoldCommandReceipt {
  readonly commandId: string;
  readonly request: unknown;
  readonly result: unknown;
  readonly entries: readonly FoldLogEntry[];
  readonly revision: string;
}

export interface FoldCommitOptions {
  readonly expectedRevision: string;
  readonly command: Omit<FoldCommandReceipt, "entries" | "revision">;
}

/** Derived read state bound to the exact immutable ingestion snapshot and current access. */
export interface FoldSdkProjectionCheckpoint {
  readonly formatVersion: 2;
  readonly projection: string;
  readonly stateVersion: string;
  readonly sourceRevision: string;
  readonly ingestionSequence: string;
  readonly accessDigest: string;
  readonly configurationDigest: string;
  readonly through: FoldSdkCursor;
  readonly state: unknown;
}
export type FoldSdkProjectionCheckpointKey = Pick<FoldSdkProjectionCheckpoint, "projection" | "stateVersion" | "sourceRevision" | "accessDigest" | "configurationDigest">;

export interface FoldSdkStore {
  /** Entries and all nested values are frozen; unchanged snapshots retain object identity. */
  readonly immutableSnapshots?: boolean;
  readProjectionCheckpoint?(key: FoldSdkProjectionCheckpointKey): Promise<FoldSdkProjectionCheckpoint | undefined>;
  writeProjectionCheckpoint?(checkpoint: FoldSdkProjectionCheckpoint): Promise<boolean>;
  eventById?(eventId: string): Promise<FoldLogEntry | undefined>;
  systemProjection?(access: FoldSdkAccessContext, include: "canon" | "canon+draft"): Promise<FoldSdkSystemProjection>;
  readonly stableReads?: boolean;
  readonly requireDurableCommands?: boolean;
  /** Reused raw event object references never change content; enables envelope reuse. */
  readonly immutableEventReferences?: boolean;
  read(options?: { readonly missing?: "error" | "empty" }): Promise<{
    readonly entries: readonly FoldLogEntry[];
    readonly revision?: string;
  }>;
  append(entry: FoldLogEntry): Promise<void>;
  appendMany?(entries: readonly FoldLogEntry[]): Promise<void>;
  appendValidated?(entry: FoldLogEntry): Promise<"appended" | "unchanged">;
  appendManyValidated?(entries: readonly FoldLogEntry[]): Promise<void>;
  revision?(): Promise<string>;
  /** Atomic compare-and-swap, including the retry receipt. */
  commit?(entries: readonly FoldLogEntry[], options: FoldCommitOptions): Promise<FoldCommandReceipt>;
  commandReceipt?(commandId: string): Promise<FoldCommandReceipt | undefined>;
}

export interface FoldSdkCursor {
  readonly t: number;
  readonly eventId: string;
}

/** Transport position, distinct from a source-time replay/projection cursor. */
export interface FoldIngestionCursor {
  readonly kind: "ingestion";
  readonly sequence: string;
}

export interface FoldSdkReadOptions {
  readonly include?: "canon" | "canon+draft";
  readonly cursor?: FoldSdkCursor;
}

export interface FoldSdkListOptions extends FoldSdkReadOptions {
  readonly kinds?: readonly string[];
}

export interface FoldSdkProjectOptions extends FoldSdkReadOptions {
  readonly components?: ComponentRegistry;
}

export interface FoldSdkProjection {
  readonly entries: readonly FoldLogEntry[];
  readonly state: FoldState;
}

export interface FoldSdkSystemProjection {
  readonly state: FoldState;
  readonly appliedEventCount: number;
  readonly appliedChangeCount: number;
}

export type FoldEventAccessDenialReason =
  | "workspace-mismatch"
  | "creator-mismatch"
  | "space-inaccessible";

export type FoldEventAccessDecision =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly reason: FoldEventAccessDenialReason };

export interface MemoryMutationResult {
  readonly event: FoldEvent;
  readonly memory: PersonalMemory;
}

export interface MemoryForgetResult {
  readonly event: FoldEvent;
  readonly forgotten: ForgottenMemory;
}

export interface MemoryFeedbackResult {
  readonly event: FoldEvent;
  readonly feedback: MemoryFeedbackRecord;
}

export interface MemoryCandidateMutationResult {
  readonly event: FoldEvent;
  readonly candidate: MemoryCandidate;
}

export interface MemoryCandidateAcceptanceResult {
  readonly decisionEvent: FoldEvent;
  readonly memoryEvent: FoldEvent;
  readonly decision: Extract<MemoryCandidateDecision, { readonly kind: "accepted" }>;
  readonly memory: PersonalMemory;
}

export interface MemoryCandidateAcceptanceInput {
  readonly decisionStamp: EpistemicEventStamp;
  readonly memoryStamp: EpistemicEventStamp;
  readonly candidateId: string;
  readonly memoryId: string;
}

export interface MemoryCandidateRejectionResult {
  readonly event: FoldEvent;
  readonly decision: Extract<MemoryCandidateDecision, { readonly kind: "rejected" }>;
}

export interface MemoryCandidateListOptions {
  readonly status?: MemoryCandidateView["status"];
  readonly projectIds?: readonly string[];
  readonly offset?: number;
  readonly limit?: number;
}

export interface MemoryPageCursor {
  readonly createdAt: number;
  readonly memoryId: string;
}

export interface MemoryPage {
  readonly memories: readonly RecalledMemory[];
  readonly total: number;
  readonly nextCursor?: MemoryPageCursor;
}

export type MemoryRankingKind = "lexical" | "semantic";

export interface MemoryRankerDescriptor {
  readonly id: string;
  readonly kind: MemoryRankingKind;
}

export interface MemoryRankingDocument {
  readonly memoryId: string;
  readonly source: string;
  readonly summary: string;
  readonly content: PersonalMemory["content"];
  readonly tags: readonly string[];
  readonly entities: PersonalMemory["entities"];
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly revision: number;
}

export interface MemoryEmbeddingRequestOptions { readonly signal?: AbortSignal; readonly timeoutMs?: number }

export interface MemoryEmbeddingProvider {
  readonly descriptor: {
    readonly id: string;
    readonly dimensions: number;
  };
  embed(inputs: readonly string[], options?: MemoryEmbeddingRequestOptions): Promise<readonly (readonly number[])[]>;
  close?(): Promise<void>;
}

export interface MemoryRankingRequest {
  readonly signal?: AbortSignal;
  readonly organizationId?: string;
  readonly workspaceId: string;
  readonly query: string;
  readonly documents: readonly MemoryRankingDocument[];
  readonly limit: number;
}

export interface MemoryRankingResult { readonly candidates: readonly SemanticMemoryCandidate[]; readonly ranking: MemoryRankerDescriptor }

export interface MemoryRanker {
  readonly descriptor: MemoryRankerDescriptor;
  rank(request: MemoryRankingRequest): Promise<readonly SemanticMemoryCandidate[]>;
  rankWithMetadata?(request: MemoryRankingRequest): Promise<MemoryRankingResult>;
}

export type RankedMemoryRecallRequest = Omit<RecallRequest, "candidates"> & {
  readonly query: string;
};

export interface RankedMemoryRecallResult {
  readonly feedback?: { readonly basis: "requester-latest-judgment-tiebreak-v1"; readonly items: readonly { readonly memoryId: string; readonly memoryRevision: number; readonly preference: number }[] };
  readonly memories: readonly RecalledMemory[];
  readonly ranking: MemoryRankerDescriptor & {
    readonly corpusSize: number;
  };
}

export interface TrajectoryTreeMutationResult {
  readonly event: FoldEvent;
  readonly record: TrajectoryTreeRecord;
}

export interface TrajectoryMutationResult {
  readonly event: FoldEvent;
  readonly record: TrajectoryRunRecord;
}

export interface TrajectoryTaskSummary {
  readonly taskId: string;
  readonly tree: TrajectoryTreeRecord["tree"];
  readonly trajectoryCount: number;
  readonly successCount: number;
  readonly failureCount: number;
  readonly unknownCount: number;
  readonly lastRecordedAt: number;
}

export interface ActivityMutationResult {
  readonly event: FoldEvent;
}

export interface FoldSdkTranscriptContext extends TranscriptEventContext {
  readonly access: FoldSdkAccessContext;
}

export interface TranscriptImportOptions {
  readonly importId: string;
  readonly importedAt: number;
}

export interface TranscriptImportResult {
  readonly events: readonly FoldEvent[];
  readonly run: TranscriptRun;
}

export interface TranscriptProjectSummary {
  readonly project: TranscriptProject;
  readonly runCount: number;
  readonly lastRunAt?: string;
}

export interface TranscriptRunFilters {
  readonly projectId?: string;
  readonly source?: TranscriptSource;
}

export interface TranscriptRunDetail {
  /** Present only on a read that verified the run, artifact and chunks for this audience. */
  readonly publicationSource?: { readonly eventId: string; readonly scope: FoldEvent["capture"]["scope"] };
  readonly run: TranscriptRun;
  readonly artifact: TranscriptArtifact;
  readonly projects: readonly TranscriptProject[];
  readonly chunks: readonly TranscriptChunk[];
}

export interface FoldSdkActivityContext extends TerminalSensorContext {
  readonly access: FoldSdkAccessContext;
}

export interface FoldSdkSteeringContext extends DriveEventContext {
  readonly access: FoldSdkAccessContext;
}

export interface FleetReadModel {
  readonly rebuiltAt: string;
  readonly sessions: readonly FleetSessionSnapshot[];
  readonly recoveryActions: readonly OrphanRecoveryAction[];
}

export interface SteeringSnapshot {
  readonly actorId: string;
  readonly pendingCandidates: readonly SurfacedCandidate[];
  readonly intentions: readonly Intention[];
  readonly recentDeclines: readonly IntentionDecline[];
  readonly driveSample?: DriveSystemSnapshot;
}

export interface SteeringMutationResult {
  readonly event: FoldEvent;
  readonly steering: SteeringSnapshot;
}

export type { TrajectoryTaskReport };
export type {
  TranscriptArtifact,
  TranscriptChunk,
  TranscriptImportBundle,
  TranscriptProject,
  TranscriptRun,
  TranscriptSource,
};
