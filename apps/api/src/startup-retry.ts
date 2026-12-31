import { open, rename, stat, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";

const TRANSIENT_CODES = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ETIMEDOUT",
  "ECONNRESET",
  "EPIPE",
  "57P03",
  "57P01",
  "08001",
  "08006",
]);

function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    const code = errorCode(error);
    const base = error.message.replace(/\s+/g, " ").trim().slice(0, 200);
    return code === undefined ? base : `${code}: ${base}`;
  }
  return String(error).replace(/\s+/g, " ").trim().slice(0, 200);
}

export function isTransientStartupError(error: unknown, seen = new Set<unknown>()): boolean {
  if (typeof error !== "object" || error === null || seen.has(error)) return false;
  seen.add(error);
  const code = errorCode(error);
  if (code !== undefined && TRANSIENT_CODES.has(code)) return true;
  if ("cause" in error && isTransientStartupError((error as { cause?: unknown }).cause, seen)) return true;
  if (error instanceof AggregateError) {
    return error.errors.length > 0 && error.errors.every((entry) => isTransientStartupError(entry, seen));
  }
  return false;
}

export interface RetryTransientStartupOptions {
  readonly signal?: AbortSignal | undefined;
  readonly initialDelayMs?: number | undefined;
  readonly maxDelayMs?: number | undefined;
  readonly logIntervalMs?: number | undefined;
  readonly now?: (() => number) | undefined;
  readonly sleep?: ((ms: number, signal?: AbortSignal) => Promise<void>) | undefined;
  readonly onTransientError?: ((entry: { readonly code: string; readonly attempt: number; readonly retryInMs: number; readonly message: string }) => void) | undefined;
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal?.addEventListener("abort", finish, { once: true });
  });
}

export async function retryTransientStartup<T>(
  operation: () => Promise<T>,
  options: RetryTransientStartupOptions = {},
): Promise<T | undefined> {
  const initialDelayMs = options.initialDelayMs ?? 1_000;
  const maxDelayMs = options.maxDelayMs ?? 60_000;
  const logIntervalMs = options.logIntervalMs ?? 5 * 60_000;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? abortableSleep;
  const report = options.onTransientError ?? ((entry) => {
    console.error(JSON.stringify({ level: "error", event: "api_startup_waiting", ...entry }));
  });
  let delayMs = initialDelayMs;
  let attempt = 0;
  let lastSignature: string | undefined;
  let lastLoggedAt = -Infinity;
  while (!options.signal?.aborted) {
    attempt += 1;
    try {
      return await operation();
    } catch (error) {
      if (options.signal?.aborted) return undefined;
      if (!isTransientStartupError(error)) throw error;
      const code = errorCode(error) ?? "transient_error";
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
  return undefined;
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
