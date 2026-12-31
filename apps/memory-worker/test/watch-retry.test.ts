import { mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { SuperBrainApiError } from "@_89/super-brain-client";
import { describe, expect, it } from "vitest";

import { isTransientWatchError, truncateOversizedLog, watchWithBackoff } from "../src/watch-retry.js";

describe("memory worker watch backoff", () => {
  it("classifies network and gateway errors as transient and auth/config errors as fatal", () => {
    expect(isTransientWatchError(new SuperBrainApiError(0, "network_error", "fetch failed"))).toBe(true);
    expect(isTransientWatchError(new SuperBrainApiError(503, "service_unavailable", "unavailable"))).toBe(true);
    expect(isTransientWatchError(new Error("wrapped", { cause: Object.assign(new Error("refused"), { code: "ECONNREFUSED" }) }))).toBe(true);
    expect(isTransientWatchError(new SuperBrainApiError(401, "unauthorized", "unauthorized"))).toBe(false);
    expect(isTransientWatchError(new TypeError("bad arg"))).toBe(false);
  });

  it("retries transient watch failures with capped backoff and resets after healthy uptime", async () => {
    const controller = new AbortController();
    let calls = 0;
    let time = 0;
    const sleeps: number[] = [];
    const logs: string[] = [];
    await watchWithBackoff(async () => {
      calls += 1;
      if (calls <= 2) throw new SuperBrainApiError(0, "network_error", "fetch failed");
      if (calls === 3) {
        time += 60_000;
        throw new SuperBrainApiError(502, "bad_gateway", "gateway");
      }
      controller.abort();
    }, {
      signal: controller.signal,
      initialDelayMs: 100,
      maxDelayMs: 500,
      resetAfterMs: 30_000,
      logIntervalMs: 300_000,
      now: () => time,
      sleep: async (ms) => { sleeps.push(ms); time += ms; },
      onTransientError: (entry) => logs.push(entry.code),
    });
    expect(calls).toBe(4);
    expect(sleeps).toEqual([100, 200, 100]);
    expect(logs).toEqual(["network_error", "bad_gateway"]);
  });

  it("rethrows non-transient errors immediately", async () => {
    const controller = new AbortController();
    await expect(watchWithBackoff(async () => {
      throw new SuperBrainApiError(403, "forbidden", "forbidden");
    }, { signal: controller.signal, sleep: async () => undefined })).rejects.toThrow("forbidden");
  });

  it("truncates oversized worker error logs keeping the tail", async () => {
    const root = await mkdtemp(join(tmpdir(), "sb-worker-log-"));
    const logPath = join(root, "service.error.log");
    await writeFile(logPath, `${"X".repeat(128)}${"Y".repeat(32)}`, "utf8");
    expect(await truncateOversizedLog(logPath, 100, 32)).toBe(true);
    expect((await stat(logPath)).size).toBe(32);
    expect(await readFile(logPath, "utf8")).toBe("Y".repeat(32));
  });
});
