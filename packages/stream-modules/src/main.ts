#!/usr/bin/env node
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { ClaudeCli } from "./claude-cli.js";
import { FileLedger, recordsOf } from "./ledger.js";
import { hypothesize } from "./modules/hypothesize.js";
import { rank } from "./modules/rank.js";
import { renderReview } from "./report.js";
import { revisionOf, runModule } from "./runner.js";
import { signalsFromNotionLikes } from "./sources/notion-likes.js";
import type { StreamModule, StreamRecord } from "./types.js";

const USAGE = "usage: stream-modules --signals <notion-export.json> --profile <profile.md> --out <directory> [--model claude-opus-5-6]";

async function main(): Promise<void> {
  const { values } = parseArgs({ options: {
    signals: { type: "string" }, profile: { type: "string" }, out: { type: "string" },
    model: { type: "string", default: "claude-opus-5-6" },
  } });
  if (!values.signals || !values.profile || !values.out) throw new Error(USAGE);

  const signals = signalsFromNotionLikes(JSON.parse(await readFile(values.signals, "utf8")));
  const profile = await readFile(values.profile, "utf8");
  const model = new ClaudeCli({ model: values.model });
  const ledger = new FileLedger(join(values.out, "ledger.jsonl"));

  const drain = async (module: StreamModule<any>, records: readonly StreamRecord[]) => {
    for (;;) {
      const outcome = await runModule(module, records, { model, ledger, profile });
      if (!("run" in outcome)) { console.log(`${module.id}: ${outcome.status}, ${outcome.pending} waiting`); return; }
      const { run } = outcome;
      if (run.status === "failed") throw new Error(`${module.id} failed: ${run.error}`);
      console.log(`${module.id}: ${run.inputIds.length} in, ${run.records.length} out, ${run.rejected.length} rejected${run.costUsd === undefined ? "" : `, $${run.costUsd.toFixed(3)} at list price`}`);
      for (const reason of run.rejected) console.log(`  rejected: ${reason}`);
    }
  };

  await drain(hypothesize, signals);
  const hypotheses = async () => recordsOf(await ledger.runs(), hypothesize.emits, revisionOf(hypothesize, model, profile));
  await drain(rank, await hypotheses());

  await mkdir(values.out, { recursive: true });
  // One file per revision pair, so a new prompt never overwrites a sheet that has grades in it.
  const revision = `${revisionOf(hypothesize, model, profile).slice(0, 6)}-${revisionOf(rank, model, profile).slice(0, 6)}`;
  const all = await hypotheses();
  const review = join(values.out, `review-${revision}-${all.length}.md`);
  const rankings = recordsOf(await ledger.runs(), rank.emits, revisionOf(rank, model, profile));
  try {
    await writeFile(review, renderReview(signals, all, rankings), { flag: "wx" });
    console.log(`wrote ${review}`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    console.log(`nothing new; kept ${review}`);
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
