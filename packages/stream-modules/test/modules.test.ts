import { chmod, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  ClaudeCli, FileLedger, MemoryLedger, hypothesize, priorityOf, rank, renderReview, runModule, signalsFromNotionLikes,
  type ModelPort, type ModelRequest, type Ranking, type StreamRecord,
} from "../src/index.js";

const signals = (count: number, from = 0): StreamRecord[] => Array.from({ length: count }, (_, i) => ({
  id: `sig-${from + i}`, kind: "signal", at: new Date(Date.UTC(2026, 0, 1, 0, from + i)).toISOString(), sources: [], data: { title: `Signal ${from + i}` },
}));

class FakeModel implements ModelPort {
  readonly requests: ModelRequest[] = [];
  constructor(private readonly reply: (input: any) => unknown, readonly id = "fake") {}
  async generate(request: ModelRequest) {
    this.requests.push(request);
    return { output: this.reply(JSON.parse(request.input)), costUsd: 0.01 };
  }
}

const idea = (claim: string, refs = ["s1"]) => ({
  title: claim, type: "hypothesis", claim, whyItMatters: "w", prediction: "p", refutedBy: "r", cheapestTest: "t", signals: refs,
});
const scored = (ref: string, duplicateOf: string | null = null) => ({
  ref, strongestObjection: "o", reason: "r", duplicateOf, scores: { impact: 3, novelty: 3, testability: 3, cost: 3 },
});
const setup = (model: ModelPort, now = "2026-01-02T00:00:00.000Z") => ({ model, ledger: new MemoryLedger(), profile: "me", now: () => new Date(now) });

describe("runner", () => {
  it("consumes oldest first, never twice, and resumes with what is left", async () => {
    const model = new FakeModel((input) => ({ hypotheses: [idea(`about ${input.signals[0].title}`)] }));
    const options = setup(model);
    const all = signals(47);
    const first = await runModule(hypothesize, all, options);
    expect(first).toMatchObject({ status: "completed", run: { inputIds: all.slice(0, 40).map((s) => s.id) } });
    const second = await runModule(hypothesize, all, options);
    expect(second).toMatchObject({ status: "completed", run: { inputIds: all.slice(40).map((s) => s.id) } });
    expect(await runModule(hypothesize, all, options)).toEqual({ status: "idle", pending: 0 });
    expect(JSON.parse(model.requests[1]!.input).alreadyProposed).toEqual(["about Signal 0"]);
  });

  it("replays for a new prompt without showing it the old prompt's output", async () => {
    const model = new FakeModel(() => ({ hypotheses: [idea("x")] }));
    const options = setup(model);
    await runModule(hypothesize, signals(6), options);
    const next = { ...hypothesize, prompt: { ...hypothesize.prompt, version: 2, text: "changed" } };
    expect(await runModule(next, signals(6), options)).toMatchObject({ status: "completed", run: { prompt: "hypothesize@2" } });
    expect(JSON.parse(model.requests[1]!.input).alreadyProposed).toEqual([]);
  });

  it("records a failure, leaves its inputs unconsumed, and stops at the daily budget", async () => {
    const options = setup(new FakeModel(() => ({ nonsense: true })));
    for (let i = 0; i < hypothesize.runsPerDay; i++) {
      expect(await runModule(hypothesize, signals(6), options)).toMatchObject({ status: "failed", run: { records: [], costUsd: 0.01 } });
    }
    expect(await runModule(hypothesize, signals(6), options)).toEqual({ status: "budget-exhausted", pending: 6 });
    const tomorrow = { ...options, now: () => new Date("2026-01-03T00:00:00.000Z") };
    expect(await runModule(hypothesize, signals(6), tomorrow)).toMatchObject({ status: "failed" });
  });

  it("round-trips through the file ledger", async () => {
    const path = join(await mkdtemp(join(tmpdir(), "stream-modules-")), "nested", "ledger.jsonl");
    const options = { ...setup(new FakeModel(() => ({ hypotheses: [idea("x")] }))), ledger: new FileLedger(path) };
    const outcome = await runModule(hypothesize, signals(6), options);
    expect(await new FileLedger(path).runs()).toEqual([(outcome as { run: unknown }).run]);
    await writeFile(path, `${await readFile(path, "utf8")}{"cut":`);
    await expect(new FileLedger(path).runs()).rejects.toThrow("ledger.jsonl:2");
  });
});

describe("hypothesize", () => {
  it("maps cited signals to record IDs and rejects invented or missing citations", async () => {
    const model = new FakeModel(() => ({ hypotheses: [idea("good", ["s2", "s1", "s2"]), idea("invented", ["s1", "s99"]), idea("uncited", [])] }));
    const outcome = await runModule(hypothesize, signals(6), setup(model));
    expect(outcome).toMatchObject({ run: { records: [{ kind: "hypothesis", sources: ["sig-1", "sig-0"], data: { claim: "good" } }] } });
    expect((outcome as { run: { rejected: readonly string[] } }).run.rejected).toHaveLength(2);
  });

  it("fails the run when an item cannot say what would refute it", async () => {
    const model = new FakeModel(() => ({ hypotheses: [{ ...idea("x"), refutedBy: " " }] }));
    expect(await runModule(hypothesize, signals(6), setup(model))).toMatchObject({ status: "failed" });
  });
});

describe("rank", () => {
  const candidates = (count: number): StreamRecord[] => Array.from({ length: count }, (_, i) => {
    const { signals: _signals, ...data } = idea(`claim ${i}`);
    return { id: `h${i}`, kind: "hypothesis", at: "2026-01-01T00:00:00.000Z", data, sources: ["sig-0"] };
  });
  const rankings = async (reply: unknown[]) => {
    const outcome = await runModule(rank, candidates(reply.length), setup(new FakeModel(() => ({ rankings: reply }))));
    return outcome as { status: string; run: { records: readonly StreamRecord<Ranking>[]; rejected: readonly string[] } };
  };

  it("fails instead of losing a candidate the model skipped or repeated", async () => {
    expect((await rankings([scored("c1"), scored("c1")])).status).toBe("failed");
    expect((await rankings([scored("c1"), scored("c7")])).status).toBe("failed");
  });

  it("merges duplicates but never lets a group lose every member", async () => {
    const merged = await rankings([scored("c1"), scored("c2", "c1")]);
    expect(merged.run.records.map((r) => r.data.duplicateOf)).toEqual([undefined, "h0"]);
    const cycle = await rankings([scored("c1", "c2"), scored("c2", "c1")]);
    expect(cycle.run.records.map((r) => r.data.duplicateOf)).toEqual([undefined, undefined]);
    expect(cycle.run.rejected).toHaveLength(2);
  });

  it("turns scores into a 0-100 priority in which cost counts against", () => {
    expect(priorityOf({ impact: 5, novelty: 5, testability: 5, cost: 1 })).toBe(100);
    expect(priorityOf({ impact: 1, novelty: 1, testability: 1, cost: 5 })).toBe(0);
    expect(priorityOf({ impact: 3, novelty: 3, testability: 3, cost: 2 })).toBeGreaterThan(priorityOf({ impact: 3, novelty: 3, testability: 3, cost: 4 }));
  });

  it("orders the review by priority and neutralises markup in untrusted titles", async () => {
    const source = signalsFromNotionLikes({ results: [
      { url: "sig-0", createdTime: "2026-12-24 13:58:40Z", Name: "![x](http://evil) <b>", Post: "https://x.com/a/status/1" },
      { url: "sig-1", createdTime: "2026-12-24 13:58:40Z", Name: null },
    ] });
    expect(source).toHaveLength(1);
    const { run } = await rankings([scored("c1"), { ...scored("c2"), scores: { impact: 5, novelty: 5, testability: 5, cost: 1 } }]);
    const review = renderReview(source, candidates(2), run.records);
    expect(review.indexOf("claim 1")).toBeLessThan(review.indexOf("claim 0"));
    expect(review).not.toContain("![x](");
    expect(review).toContain("](https://x.com/a/status/1)");
  });
});

describe("ClaudeCli", () => {
  const fake = async (body: string) => {
    const path = join(await mkdtemp(join(tmpdir(), "fake-claude-")), "claude");
    await writeFile(path, `#!${process.execPath}\n${body}`);
    await chmod(path, 0o755);
    return new ClaudeCli({ model: "m", executable: path });
  };
  const request = { system: "s", input: "hello", jsonSchema: { type: "object" } };

  it("sends input on stdin with every tool disabled", async () => {
    const cli = await fake(`const input=require("fs").readFileSync(0,"utf8");console.log(JSON.stringify({structured_output:{input,args:process.argv.slice(2)},total_cost_usd:0.5}))`);
    const { output, costUsd } = await cli.generate(request) as { output: { input: string; args: string[] }; costUsd: number };
    expect(output.input).toBe("hello");
    expect(output.args[output.args.indexOf("--tools") + 1]).toBe("");
    expect(output.args).toEqual(expect.arrayContaining(["--safe-mode", "--strict-mcp-config"]));
    expect(costUsd).toBe(0.5);
  });

  it("reports a refusal or crash as an error", async () => {
    await expect((await fake(`console.log(JSON.stringify({is_error:true,result:"no"}))`)).generate(request)).rejects.toThrow("no");
    await expect((await fake(`console.error("boom");process.exit(3)`)).generate(request)).rejects.toThrow("boom");
  });
});
