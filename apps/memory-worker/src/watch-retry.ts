import { open, rename, stat, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";

import { SuperBrainApiError } from "@_89/super-brain-client";

const TRANSIENT_CODES = new Set([
  "ECONNREFUSED",
  "ETIMEDOUT",
  "ECONNRESET",
  "ENOTFOUND",
  "EAI_AGAIN",
]);

function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message.replace(/\s+/g, " ").trim().slice(0, 200);
  return String(error).replace(/\s+/g, " ").trim().slice(0, 200);
}

export function isTransientWatchError(error: unknown, seen = new Set<unknown>()): boolean {
  if (typeof error !== "object" || error === null || seen.has(error)) return false;
  seen.add(error);
  if (error instanceof SuperBrainApiError) {
    if (error.code === "network_error" || error.status === 502 || error.status === 503 || error.status === 504) {
      return true;
    }
    return false;
  }
  const code = errorCode(error);
  if (code !== undefined && TRANSIENT_CODES.has(code)) return true;
  if ("cause" in error && isTransientWatchError((error as { cause?: unknown }).cause, seen)) return true;
  return false;
}

export interface WatchWithBackoffOptions {
  readonly signal: AbortSignal;
  readonly initialDelayMs?: number | undefined;
  readonly maxDelayMs?: number | undefined;
  readonly resetAfterMs?: number | undefined;
  readonly logIntervalMs?: number | undefined;
  readonly now?: (() => number) | undefined;
  readonly sleep?: ((ms: number, signal: AbortSignal) => Promise<void>) | undefined;
  readonly onTransientError?: ((entry: { readonly code: string; readonly attempt: number; readonly retryInMs: number; readonly message: string }) => void) | undefined;
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal.addEventListener("abort", finish, { once: true });
  });
}

export async function watchWithBackoff(
  runWatch: () => Promise<void>,
  options: WatchWithBackoffOptions,
): Promise<void> {
  const initialDelayMs = options.initialDelayMs ?? 1_000;
  const maxDelayMs = options.maxDelayMs ?? 60_000;
  const resetAfterMs = options.resetAfterMs ?? 30_000;
  const logIntervalMs = options.logIntervalMs ?? 5 * 60_000;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? abortableSleep;
  const report = options.onTransientError ?? ((entry) => {
    console.error(`[memory-worker] ${entry.code}: ${entry.message} (attempt ${entry.attempt}, retry in ${entry.retryInMs}ms)`);
  });
  let delayMs = initialDelayMs;
  let attempt = 0;
  let lastSignature: string | undefined;
  let lastLoggedAt = -Infinity;
  while (!options.signal.aborted) {
    const startedAt = now();
    try {
      await runWatch();
      return;
    } catch (error) {
      if (options.signal.aborted) return;
      if (!isTransientWatchError(error)) throw error;
      if (now() - startedAt >= resetAfterMs) {
        delayMs = initialDelayMs;
        attempt = 0;
      }
      attempt += 1;
      const code = error instanceof SuperBrainApiError
        ? error.code ?? `http_${error.status}`
        : errorCode(error) ?? "transient_error";
      const message = errorMessage(error);
      const signature = `${code}:${message}`;
      const currentTime = now();
      if (signature !== lastSignature || currentTime - lastLoggedAt >= logIntervalMs) {
        report({ code, attempt, retryInMs: delayMs, message });
        lastSignature = signature;
        lastLoggedAt = currentTime;
      }
      await sleep(delayMs, options.signal);
      delayMs = Math.min(maxDelayMs, delayMs * 2);
    }
  }
}

export async function truncateOversizedLog(
  path: string,
  maxBytes = 10 * 1024 * 1024,
  keepBytes = 64 * 1024,
): Promise<boolean> {
  let size: number;
  try {
    size = (await stat(path)).size;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    return false;
  }
  if (size <= maxBytes) return false;
  const reader = await open(path, "r");
  let tail: Buffer;
  try {
    const readLength = Math.min(size, keepBytes);
    tail = Buffer.alloc(readLength);
    await reader.read(tail, 0, readLength, size - readLength);
  } finally {
    await reader.close();
  }
  const temporary = join(dirname(path), `.trim-${process.pid}-${Date.now()}.tmp`);
  const writer = await open(temporary, "w", 0o600);
  try {
    await writer.writeFile(tail);
    await writer.sync();
    await writer.close();
    await rename(temporary, path);
    return true;
  } catch {
    await writer.close().catch(() => undefined);
    await unlink(temporary).catch(() => undefined);
    return false;
  }
}
