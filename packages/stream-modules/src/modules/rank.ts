import { z } from "zod/v4";
import { loadPrompt } from "../prompt.js";
import type { StreamModule, StreamRecord } from "../types.js";
import type { Hypothesis } from "./hypothesize.js";

const score = z.int().min(1).max(5);
export const ScoresSchema = z.object({ impact: score, novelty: score, testability: score, cost: score });
export type Scores = z.infer<typeof ScoresSchema>;

export interface Ranking {
  readonly hypothesisId: string;
  readonly scores: Scores;
  readonly priority: number;
  readonly strongestObjection: string;
  readonly reason: string;
  readonly duplicateOf?: string;
}

const Output = z.object({
  rankings: z.array(z.object({
    ref: z.string(),
    strongestObjection: z.string().trim().min(1),
    scores: ScoresSchema,
    reason: z.string().trim().min(1),
    duplicateOf: z.string().nullable(),
  })),
});

/** The model scores; this decides. Weights live here so that tuning them never needs a prompt change. */
export function priorityOf({ impact, novelty, testability, cost }: Scores): number {
  const weighted = 0.35 * impact + 0.2 * novelty + 0.25 * testability + 0.2 * (6 - cost);
  return Math.round(((weighted - 1) / 4) * 100);
}

const view = (record: StreamRecord, ref: string) => {
  const { title: _title, ...rest } = record.data as Hypothesis;
  return { ref, ...rest, signalCount: record.sources.length };
};

/** Hypothesis IDs are hashes, so sorting by ID removes the order the generator wrote them in. */
const shuffled = (items: readonly StreamRecord[]) => [...items].sort((a, b) => a.id.localeCompare(b.id));

export const rank: StreamModule<z.infer<typeof Output>> = {
  id: "rank",
  version: "1.0.0",
  consumes: "hypothesis",
  emits: "ranking",
  prompt: loadPrompt("rank", 1),
  output: Output,
  window: { minItems: 1, maxItems: 30 },
  runsPerDay: 4,
  reference: { kind: "hypothesis", maxItems: 60 },
  buildInput: (items, { profile, reference }) => JSON.stringify({
    profile,
    candidates: shuffled(items).map((item, index) => view(item, `c${index + 1}`)),
    earlier: reference.map((record, index) => ({ ref: `e${index + 1}`, claim: (record.data as Hypothesis).claim })),
  }, null, 1),
  toDrafts: ({ rankings }, items, { reference }) => {
    const ids = new Map<string, string>([
      ...shuffled(items).map((item, index) => [`c${index + 1}`, item.id] as const),
      ...reference.map((record, index) => [`e${index + 1}`, record.id] as const),
    ]);
    const byRef = new Map(rankings.map((ranking) => [ranking.ref, ranking]));
    const missing = items.map((_, index) => `c${index + 1}`).filter((ref) => !byRef.has(ref));
    // An unscored candidate would be consumed and lost, so fail the run instead.
    if (missing.length > 0 || rankings.length !== items.length) {
      throw new Error(`expected exactly one ranking per candidate; missing ${missing.join(", ") || "none"}, received ${rankings.length} for ${items.length}`);
    }
    const rejected: string[] = [];
    const drafts = rankings.map(({ ref, duplicateOf, ...rest }) => {
      const hypothesisId = ids.get(ref)!;
      // A candidate may only point at an earlier hypothesis or a candidate that is itself kept, so a group never loses all members.
      const keeper = duplicateOf === null ? undefined : ids.get(duplicateOf);
      const valid = keeper !== undefined && keeper !== hypothesisId && (byRef.get(duplicateOf!)?.duplicateOf ?? null) === null;
      if (duplicateOf !== null && !valid) rejected.push(`${ref} has an unusable duplicateOf: ${duplicateOf}`);
      const data: Ranking = { hypothesisId, ...rest, priority: priorityOf(rest.scores), ...(valid ? { duplicateOf: keeper } : {}) };
      return { key: hypothesisId, data, sources: [hypothesisId] };
    });
    return { drafts, rejected };
  },
};
