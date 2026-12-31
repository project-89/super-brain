import type { RecallProvenance } from "@_89/super-brain-client";

interface RecallContext {
  readonly taskId?: string;
  readonly sessionId?: string;
}

type TrackedRecall = Pick<RecallProvenance, "subject" | "ranking" | "provider" | "items"> & RecallContext;
interface Selection { readonly memoryId: string; readonly revision?: number | undefined; readonly rank?: number | undefined }

/** One bounded metadata ledger per MCP connection. Only delivered items are selectable. */
export class RecallSessionTracker {
  private readonly recalls = new Map<string, TrackedRecall>();

  constructor(private readonly maxRecalls = 64) {
    if (!Number.isInteger(maxRecalls) || maxRecalls < 1 || maxRecalls > 1000) throw new TypeError("Invalid recall capacity");
  }

  record(provenance: RecallProvenance | undefined, context: RecallContext = {}): void {
    if (provenance === undefined) return;
    const { recallId, subject, ranking, provider, items } = provenance;
    this.recalls.delete(recallId);
    if (items.length === 0) return;
    this.recalls.set(recallId, { subject, ranking, ...(provider === undefined ? {} : { provider }), items, ...context });
    if (this.recalls.size > this.maxRecalls) this.recalls.delete(this.recalls.keys().next().value!);
  }

  resolveFeedbackTargets(recallId: string, input: { memoryIds?: readonly string[]; memories?: readonly Selection[] }) {
    const recall = this.recalls.get(recallId);
    if (recall === undefined) return { error: "recall-unavailable" } as const;
    if (Boolean(input.memories) === Boolean(input.memoryIds)) return { error: "select-memories" } as const;
    const selected: readonly Selection[] = input.memories ?? input.memoryIds!.map((memoryId) => ({ memoryId }));
    const targets = [];
    const seen = new Set<string>();
    for (const selection of selected) {
      const item = recall.items.find(({ memoryId }) => memoryId === selection.memoryId);
      if (!item || seen.has(item.memoryId) || (selection.revision !== undefined && selection.revision !== item.memoryRevision) ||
        (selection.rank !== undefined && selection.rank !== item.rank)) return { error: "invalid-recall-selection" } as const;
      seen.add(item.memoryId);
      targets.push({ memoryId: item.memoryId, revision: item.memoryRevision, rank: item.rank });
    }
    return { recall, targets } as const;
  }
}
