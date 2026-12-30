import { mkdtemp, mkdir, writeFile, readFile, readdir, link } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { encryptVaultLine, ensureVaultKey } from "@_89/super-brain-importer";
import { HookOutbox, deliverOccurrence, migrateLegacyInbox, parseCaptureConfig, receiptEncryptionKey } from "../src/index.js";

async function setup() {
  const root = await mkdtemp(join(tmpdir(), "capture-migration-"));
  const keyPath = join(root, "vault.key");
  const { key } = await ensureVaultKey(keyPath);
  const config = parseCaptureConfig({ apiUrl: "http://127.0.0.1:3003", workspaceId: "test", apiToken: "api",
    sensorId: "urn:sensor:test", hookToken: "hook", operatorToken: "operator", stateRoot: join(root, "state"), vaultRoot: join(root, "vault"),
    vaultKeyPath: keyPath, port: 8377, bindHost: "127.0.0.1", heartbeatWindowMs: 90_000, heartbeatIntervalMs: 30_000, orphanAfterMs: 86_400_000, reasoningPolicy: "exclude" });
  const pending = join(config.stateRoot, "inbox", "pending");
  await mkdir(pending, { recursive: true, mode: 0o700 });
  const item = { version: 1, id: "123-456-abc", source: "codex", receivedAt: "2026-09-01T12:00:00.000Z", payload: { session_id: "session", hook_event_name: "SessionStart" } };
  const original = `${encryptVaultLine(JSON.stringify(item), key)}\n`;
  await writeFile(join(pending, `${item.id}.json`), original, { mode: 0o600 });
  return { config, pending, item, original, key, outbox: new HookOutbox(config.stateRoot, await receiptEncryptionKey(config)) };
}

describe("legacy inbox upgrade", () => {
  it("previews without moving data, then preserves time, identity, encryption and originals", async () => {
    const { config, pending, item, original, outbox } = await setup();
    expect(await migrateLegacyInbox(config)).toEqual({ matched: 1, migrated: 0 });
    expect(await readdir(pending)).toHaveLength(1);
    expect(await migrateLegacyInbox(config, { confirm: true })).toEqual({ matched: 1, migrated: 1 });
    expect(await outbox.pending(1)).toEqual([{ version: 1, id: `legacy-inbox:${item.id}`, source: "codex", occurredAt: item.receivedAt, endpoint: "/hook", payload: item.payload }]);
    expect(await readFile(join(config.stateRoot, "inbox", "migrated", `${item.id}.json`), "utf8")).toBe(original);
    const sender = join(config.stateRoot, "receipts", "sender");
    expect(JSON.parse(await readFile(join(sender, (await readdir(sender))[0]!), "utf8")).$superBrainEncrypted).toBe(1);
    expect(await migrateLegacyInbox(config, { confirm: true })).toEqual({ matched: 0, migrated: 0 });
  });
  it("resumes after receipt publication and archive publication without duplicating the occurrence", async () => {
    const { config, pending, item, outbox } = await setup();
    await outbox.importOccurrence({ version: 1, id: `legacy-inbox:${item.id}`, source: "codex", occurredAt: item.receivedAt, endpoint: "/hook", payload: item.payload });
    const archive = join(config.stateRoot, "inbox", "migrated");
    await mkdir(archive, { mode: 0o700 });
    await link(join(pending, `${item.id}.json`), join(archive, `${item.id}.json`));
    await migrateLegacyInbox(config, { confirm: true });
    expect(await outbox.pending()).toHaveLength(1);
    expect(await readdir(pending)).toHaveLength(0);
  });
  it("keeps corrupt source records pending rather than losing them", async () => {
    const { config, pending, item } = await setup();
    await writeFile(join(pending, `${item.id}.json`), "invalid");
    await expect(migrateLegacyInbox(config, { confirm: true })).rejects.toThrow();
    expect(await readdir(pending)).toHaveLength(1);
  });
  it("encrypts plaintext legacy input and preserves identical hooks as distinct occurrences", async () => {
    const { config, pending, item, outbox } = await setup();
    await writeFile(join(pending, `${item.id}.json`), JSON.stringify(item));
    const second = { ...item, id: "123-456-def" };
    await writeFile(join(pending, `${second.id}.json`), JSON.stringify(second), { mode: 0o600 });
    expect(await migrateLegacyInbox(config, { confirm: true })).toEqual({ matched: 2, migrated: 2 });
    expect((await outbox.pending()).map(value => value.id)).toEqual([`legacy-inbox:${item.id}`, `legacy-inbox:${second.id}`]);
    const sender = join(config.stateRoot, "receipts", "sender");
    for (const name of await readdir(sender)) expect(JSON.parse(await readFile(join(sender, name), "utf8")).$superBrainEncrypted).toBe(1);
    expect(await outbox.snapshot()).toEqual({ pendingHooks: 2 });
  });
  it("returns ordered bounded batches and discovers arrivals after indexing", async () => {
    const { outbox } = await setup();
    for (const [id, occurredAt] of [["b", "2026-09-02"], ["a", "2026-09-01"], ["c", "2026-09-03"]]) {
      await outbox.importOccurrence({ version: 1, id: id!, occurredAt: occurredAt!, source: "codex", endpoint: "/hook", payload: { text: "x".repeat(100_000) } });
    }
    expect((await outbox.pending(2)).map(x => x.id)).toEqual(["a", "b"]);
    await outbox.acknowledge("a");
    await outbox.importOccurrence({ version: 1, id: "new", occurredAt: "2026-08-01", source: "codex", endpoint: "/hook", payload: {} });
    expect((await outbox.pending(2)).map(x => x.id)).toEqual(["new", "b"]);
    await expect(outbox.pending(0)).rejects.toThrow();
  });
  it("does not let refused occurrences starve later ones in a bounded batch", async () => {
    const { config, outbox } = await setup();
    for (const [id, occurredAt] of [["bad-1", "2026-09-01"], ["bad-2", "2026-09-02"], ["good", "2026-09-03"]]) {
      await outbox.importOccurrence({ version: 1, id: id!, occurredAt: occurredAt!, source: "codex", endpoint: "/hook", payload: {} });
    }
    const respond = (status: number) => (async () => new Response("{}", { status })) as typeof fetch;
    const [first, second] = await outbox.pending(2);
    // An unavailable daemon keeps strict order; a refusal yields its place without being discarded.
    await expect(deliverOccurrence(config, outbox, first!, respond(503))).rejects.toThrow("503");
    expect((await outbox.pending(2)).map(x => x.id)).toEqual(["bad-1", "bad-2"]);
    for (const occurrence of [first!, second!]) await expect(deliverOccurrence(config, outbox, occurrence, respond(400))).rejects.toThrow("400");
    expect((await outbox.pending(2)).map(x => x.id)).toEqual(["good", "bad-1"]);
    expect(await outbox.pending()).toHaveLength(3);
  });
});
