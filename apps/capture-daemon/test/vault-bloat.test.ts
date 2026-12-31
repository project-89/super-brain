import { mkdir, mkdtemp, readdir, readFile, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  CaptureEngine,
  DurableSpool,
  HookVault,
  StateStore,
  enforceHookVaultRetention,
  parseCaptureConfig,
  readExposedReasoningDelta,
  recordRelayFailure,
} from "../src/index.js";

function baseConfig(root: string) {
  return parseCaptureConfig({
    apiUrl: "http://127.0.0.1:3003",
    workspaceId: "test-workspace",
    apiToken: "api-token",
    sensorId: "urn:sensor:test",
    hookToken: "hook-token",
    operatorToken: "operator-token",
    bindHost: "127.0.0.1",
    port: 8377,
    heartbeatWindowMs: 60_000,
    heartbeatIntervalMs: 30_000,
    stateRoot: join(root, "state"),
    vaultRoot: join(root, "vault"),
    reasoningPolicy: "include",
    retainEncryptedReasoning: true,
    reasoningTreePolicy: "summaries",
    treeSnapshotEveryEvents: 25,
    anonymizationPolicy: "none",
  });
}

async function listFiles(root: string): Promise<string[]> {
  try {
    const entries = await readdir(root, { withFileTypes: true });
    const out: string[] = [];
    for (const entry of entries) {
      const full = join(root, entry.name);
      if (entry.isDirectory()) out.push(...await listFiles(full));
      else out.push(full);
    }
    return out;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

describe("hook vault bloat mitigations", () => {
  it("skips TranscriptDelta vaulting for non-reasoning transcript lines while advancing cursor", async () => {
    const root = await mkdtemp(join(tmpdir(), "sb-vault-nonreasoning-"));
    const transcript = join(root, "session.jsonl");
    await writeFile(transcript, [
      JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content: "hello" } }),
      JSON.stringify({ type: "response_item", payload: { type: "function_call_output", output: "huge ".repeat(500) } }),
    ].join("\n") + "\n", "utf8");

    const delta = await readExposedReasoningDelta(transcript, "codex");
    expect(delta.records).toHaveLength(2);
    expect(delta.reasoningRecords).toHaveLength(0);

    const config = baseConfig(root);
    const engine = new CaptureEngine(config, new StateStore(config.stateRoot), new HookVault(config.vaultRoot, undefined, { retainEncryptedReasoning: true }), new DurableSpool(config.stateRoot));
    await engine.initialize();
    await engine.ingest("codex", { session_id: "s1", transcript_path: transcript, cwd: process.cwd(), hook_event_name: "SessionStart" });
    await engine.ingest("codex", { session_id: "s1", transcript_path: transcript, cwd: process.cwd(), hook_event_name: "UserPromptSubmit", prompt: "hi" });
    await engine.ingest("codex", { session_id: "s1", transcript_path: transcript, cwd: process.cwd(), hook_event_name: "Stop" });

    const files = await listFiles(join(config.vaultRoot, "hooks", "codex"));
    const parsed = await Promise.all(files.map(async (f) => JSON.parse(await readFile(f, "utf8")) as { payload?: { hook_event_name?: string } }));
    expect(parsed.some((item) => item.payload?.hook_event_name === "TranscriptDelta")).toBe(false);
    const state = await new StateStore(config.stateRoot).load();
    expect(state.sessions["codex:s1"]?.reasoningCursor).toBe((await stat(transcript)).size);
  });

  it("keeps distinct receiptId occurrences separate while deduplicating identical receipts", async () => {
    const root = await mkdtemp(join(tmpdir(), "sb-vault-dedup-"));
    const vault = new HookVault(join(root, "vault"));
    const payload = { hook_event_name: "UserPromptSubmit", session_id: "s1", prompt: "same payload" };
    const first = await vault.store("codex", payload, 1000, { receiptId: "receipt-1" });
    const duplicate = await vault.store("codex", payload, 2000, { receiptId: "receipt-1" });
    const distinct = await vault.store("codex", payload, 3000, { receiptId: "receipt-2" });
    expect(duplicate.id).toBe(first.id);
    expect(distinct.id).not.toBe(first.id);
    const files = await listFiles(join(root, "vault", "hooks", "codex"));
    expect(files).toHaveLength(2);
  });

  it("prunes hook vault artifacts by age and by maxBytes oldest-first", async () => {
    const root = await mkdtemp(join(tmpdir(), "sb-vault-retention-"));
    const config = { ...baseConfig(root), hookVaultRetentionDays: 1, hookVaultMaxBytes: 150 };
    const dir = join(config.vaultRoot, "hooks", "codex", "aa");
    await mkdir(dir, { recursive: true });
    const oldFile = join(dir, "old.json");
    const midFile = join(dir, "mid.json");
    const newFile = join(dir, "new.json");
    await writeFile(oldFile, "x".repeat(100));
    await writeFile(midFile, "y".repeat(100));
    await writeFile(newFile, "z".repeat(100));
    const now = Date.now();
    await utimes(oldFile, (now - 3 * 86_400_000) / 1000, (now - 3 * 86_400_000) / 1000);
    await utimes(midFile, (now - 3_600_000) / 1000, (now - 3_600_000) / 1000);
    await utimes(newFile, now / 1000, now / 1000);

    const result = await enforceHookVaultRetention(config, now);
    expect(result.deleted).toBe(2);
    expect(result.bytesFreed).toBe(200);
    expect(result.remainingBytes).toBe(100);
    expect(await listFiles(dir)).toEqual([newFile]);
  });

  it("caps relay-errors.jsonl at 2 MiB keeping the last 500 lines", async () => {
    const root = await mkdtemp(join(tmpdir(), "sb-relay-cap-"));
    const stateRoot = join(root, "state");
    await mkdir(stateRoot, { recursive: true });
    const logPath = join(stateRoot, "relay-errors.jsonl");
    const lines = Array.from({ length: 6_000 }, (_, i) => JSON.stringify({ i, error: "e".repeat(400) }));
    await writeFile(logPath, `${lines.join("\n")}\n`, "utf8");
    expect((await stat(logPath)).size).toBeGreaterThan(2 * 1024 * 1024);

    await recordRelayFailure(stateRoot, "codex", "/hook", new Error("latest failure"));
    const trimmed = (await readFile(logPath, "utf8")).split("\n").filter((l) => l.length > 0);
    expect(trimmed).toHaveLength(500);
    expect(trimmed.at(-1)).toContain("latest failure");
    expect((await stat(logPath)).size).toBeLessThan(2 * 1024 * 1024);
  });
});
