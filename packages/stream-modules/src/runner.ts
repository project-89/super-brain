import { createHash } from "node:crypto";
import { z } from "zod/v4";
import { recordsOf, type Ledger } from "./ledger.js";
import type { ModelPort, RunEntry, StreamModule, StreamRecord } from "./types.js";

export interface RunOptions {
  readonly model: ModelPort;
  readonly ledger: Ledger;
  readonly profile: string;
  readonly now?: () => Date;
}

export type RunOutcome =
  | { readonly status: "idle"; readonly pending: number }
  | { readonly status: "budget-exhausted"; readonly pending: number }
  | { readonly status: "completed" | "failed"; readonly run: RunEntry };

export function hash(...parts: readonly string[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 24);
}

/** The profile is an input to judgement, so changing it is a new revision too. */
export function revisionOf(module: StreamModule<any>, model: ModelPort, profile: string): string {
  return hash(module.id, module.version, module.prompt.text, model.id, profile);
}

/**
 * `known` holds only the caller's records and this revision's own output:
 * showing one revision another's work would bias a comparison between them.
 */
function referenceFor({ kind, maxItems }: { kind: string; maxItems: number }, known: readonly StreamRecord[], items: readonly StreamRecord[]): StreamRecord[] {
  const current = new Set(items.map((item) => item.id));
  const earlier = new Map(known.filter((record) => record.kind === kind && !current.has(record.id)).map((record) => [record.id, record]));
  return [...earlier.values()].sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id)).slice(-maxItems);
}

/**
 * Run a module once over the oldest records its current revision has not consumed.
 * Changing the module, prompt, model or profile replays the stream; nothing else does.
 * A failed run consumes nothing, but it does count against the daily budget.
 */
export async function runModule<O>(module: StreamModule<O>, records: readonly StreamRecord[], options: RunOptions): Promise<RunOutcome> {
  const now = (options.now ?? (() => new Date()))().toISOString();
  const runs = await options.ledger.runs();
  const revision = revisionOf(module, options.model, options.profile);
  const own = runs.filter((run) => run.revision === revision);
  const consumed = new Set(own.filter((run) => run.status === "completed").flatMap((run) => run.inputIds));

  const unique = new Map(records.filter((record) => record.kind === module.consumes).map((record) => [record.id, record]));
  const pending = [...unique.values()]
    .filter((record) => !consumed.has(record.id))
    .sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id));
  if (pending.length < module.window.minItems) return { status: "idle", pending: pending.length };
  if (own.filter((run) => run.at.slice(0, 10) === now.slice(0, 10)).length >= module.runsPerDay) {
    return { status: "budget-exhausted", pending: pending.length };
  }

  const items = pending.slice(0, module.window.maxItems);
  const reference = module.reference === undefined ? [] : referenceFor(module.reference, [...records, ...recordsOf(own, module.reference.kind)], items);
  const context = { profile: options.profile, reference };
  const inputIds = items.map((item) => item.id);
  const runId = `run_${hash(revision, now, ...inputIds)}`;
  const base = {
    runId, at: now, revision, module: module.id, moduleVersion: module.version,
    prompt: `${module.prompt.id}@${module.prompt.version}`, model: options.model.id, inputIds,
  };

  let costUsd: number | undefined;
  let run: RunEntry;
  try {
    const { $schema: _, ...jsonSchema } = z.toJSONSchema(module.output) as Record<string, unknown>;
    const result = await options.model.generate({ system: module.prompt.text, input: module.buildInput(items, context), jsonSchema });
    costUsd = result.costUsd;
    const { drafts, rejected } = module.toDrafts(module.output.parse(result.output), items, context);
    run = {
      ...base, status: "completed", rejected,
      records: drafts.map((draft) => ({
        id: `${module.emits}_${hash(runId, draft.key)}`, kind: module.emits, at: now, data: draft.data, sources: draft.sources, runId,
      })),
      ...(costUsd === undefined ? {} : { costUsd }),
    };
  } catch (error) {
    run = {
      ...base, status: "failed", records: [], rejected: [], error: error instanceof Error ? error.message : String(error),
      ...(costUsd === undefined ? {} : { costUsd }),
    };
  }
  await options.ledger.append(run);
  return { status: run.status, run };
}
