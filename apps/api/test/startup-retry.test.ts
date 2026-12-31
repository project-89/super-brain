import { mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { isTransientStartupError, retryTransientStartup, truncateOversizedLog } from "../src/startup-retry.js";

describe("api startup retry", () => {
  it("detects transient connection errors including wrapped causes", () => {
    expect(isTransientStartupError(Object.assign(new Error("refused"), { code: "ECONNREFUSED" }))).toBe(true);
    expect(isTransientStartupError(new Error("wrapped", { cause: Object.assign(new Error("starting up"), { code: "57P03" }) }))).toBe(true);
    expect(isTransientStartupError(new AggregateError([Object.assign(new Error("down"), { code: "ECONNREFUSED" })]))).toBe(true);
    expect(isTransientStartupError(new TypeError("invalid config"))).toBe(false);
    expect(isTransientStartupError(Object.assign(new Error("in use"), { code: "EADDRINUSE" }))).toBe(false);
  });

  it("backs off exponentially and rate-limits identical log lines", async () => {
    let calls = 0;
    let time = 0;
    const sleeps: number[] = [];
    const logs: string[] = [];
    const result = await retryTransientStartup(async () => {
      calls += 1;
      if (calls <= 3) throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
      return "ready";
    }, {
      initialDelayMs: 100,
      maxDelayMs: 250,
      logIntervalMs: 1_000,
      now: () => time,
      sleep: async (ms) => { sleeps.push(ms); time += ms; },
      onTransientError: (entry) => logs.push(entry.message),
    });
    expect(result).toBe("ready");
    expect(calls).toBe(4);
    expect(sleeps).toEqual([100, 200, 250]);
    expect(logs).toHaveLength(1);
  });

  it("rethrows permanent startup errors immediately and stops on abort", async () => {
    await expect(retryTransientStartup(async () => {
      throw new TypeError("missing env");
    }, { sleep: async () => undefined })).rejects.toThrow("missing env");

    const controller = new AbortController();
    const res = await retryTransientStartup(async () => {
      controller.abort();
      throw Object.assign(new Error("refused"), { code: "ECONNREFUSED" });
    }, { signal: controller.signal, sleep: async () => undefined });
    expect(res).toBeUndefined();
  });

  it("truncates oversized error logs keeping the tail", async () => {
    const root = await mkdtemp(join(tmpdir(), "sb-api-log-"));
    const logPath = join(root, "service.error.log");
    await writeFile(logPath, `${"A".repeat(128)}${"B".repeat(64)}`, "utf8");
    expect(await truncateOversizedLog(logPath, 100, 64)).toBe(true);
    expect((await stat(logPath)).size).toBe(64);
    expect(await readFile(logPath, "utf8")).toBe("B".repeat(64));
    expect(await truncateOversizedLog(join(root, "missing.log"))).toBe(false);
  });
});
