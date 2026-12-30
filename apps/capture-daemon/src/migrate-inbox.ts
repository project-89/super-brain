import { link, readdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import { decryptVaultLine, readVaultKey } from "@_89/super-brain-importer";
import { HookOutbox, legacyHookOccurrence, receiptEncryptionKey } from "./receipts.js";
import { readBoundedPrivateText, secureDirectory, syncPrivateDirectory } from "./storage.js";
import type { CaptureConfig } from "./types.js";

/** Run with the daemon stopped. Originals are archived only after a synced sender receipt exists. */
export async function migrateLegacyInbox(config: CaptureConfig, options: {
  confirm?: boolean;
  progress?: (migrated: number, total: number) => void;
} = {}): Promise<{ matched: number; migrated: number }> {
  const pending = join(config.stateRoot, "inbox", "pending");
  const archive = join(config.stateRoot, "inbox", "migrated");
  const names = (await readdir(pending).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return []; throw error;
  })).filter(name => name.endsWith(".json")).sort();
  if (!options.confirm) return { matched: names.length, migrated: 0 };
  const legacyKey = config.vaultKeyPath === undefined ? undefined : await readVaultKey(config.vaultKeyPath);
  const retain = config.reasoningPolicy === "include" && config.retainEncryptedReasoning;
  const outbox = new HookOutbox(config.stateRoot, await receiptEncryptionKey(config), retain);
  let migrated = 0;
  await outbox.withImportWriter(async publish => {
    await secureDirectory(archive);
    const prepare = async (name: string) => {
      const path = join(pending, name);
      const serialized = await readBoundedPrivateText(path, 8 * 1024 * 1024);
      const item = JSON.parse(decryptVaultLine(serialized.trim(), legacyKey)) as Record<string, unknown>;
      const occurrence = legacyHookOccurrence(item, retain);
      if (`${item.id}.json` !== name) throw new Error(`Legacy inbox identity mismatch: ${name}`);
      const encrypted = legacyKey !== undefined && (JSON.parse(serialized) as { $superBrainEncrypted?: unknown }).$superBrainEncrypted === 1;
      return { name, path, serialized, occurrence, encrypted };
    };
    for (let cursor = 0; cursor < names.length; cursor += 64) {
      const batch = await Promise.all(names.slice(cursor, cursor + 64).map(prepare));
      // Publish and sync all encrypted receipts before archiving any source in this batch.
      await publish(batch.map(item => item.occurrence), new Map(batch.filter(item => item.encrypted).map(item => [item.occurrence.id, item.path])));
      const archived = await Promise.allSettled(batch.map(async ({ name, path, serialized }) => {
        const target = join(archive, name);
        try { await link(path, target); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
          if (await readBoundedPrivateText(target, 8 * 1024 * 1024) !== serialized) throw new Error(`Legacy archive conflict: ${name}`);
        }
      }));
      await syncPrivateDirectory(archive);
      const archiveFailure = archived.find(result => result.status === "rejected");
      if (archiveFailure?.status === "rejected") throw archiveFailure.reason;
      const removed = await Promise.allSettled(batch.map(({ path }) => unlink(path)));
      await syncPrivateDirectory(pending);
      const removeFailure = removed.find(result => result.status === "rejected");
      if (removeFailure?.status === "rejected") throw removeFailure.reason;
      migrated += batch.length;
      if (Math.floor(migrated / 1_000) !== Math.floor((migrated - batch.length) / 1_000)) options.progress?.(migrated, names.length);
    }
  });
  return { matched: names.length, migrated };
}
