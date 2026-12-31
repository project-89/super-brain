import { createHash } from "node:crypto";
import type { TranscriptRun } from "@_89/fold-transcript";
import type { VaultMessage } from "./types.js";

export function deterministicCandidateId(timestamp: number, identity: string): string {
  const digest = createHash("sha256").update(identity).digest();
  const bytes = new Uint8Array(16);
  let remaining = Math.max(0, Math.min(0xffffffffffff, Math.floor(timestamp)));
  for (let index = 5; index >= 0; index -= 1) {
    bytes[index] = remaining & 0xff;
    remaining = Math.floor(remaining / 256);
  }
  bytes.set(digest.subarray(0, 10), 6);
  bytes[6] = (bytes[6]! & 0x0f) | 0x70;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function projectFor(run: TranscriptRun, at: string | undefined): string | undefined {
  if (run.cwd?.includes("/.claude-mem/observer-sessions") === true) return undefined;
  if (at === undefined) return run.projectId;
  const matching = run.segments
    .filter((segment) => segment.startedAt === undefined || segment.startedAt <= at)
    .filter((segment) => segment.endedAt === undefined || at < segment.endedAt)
    .at(-1);
  return matching?.projectId ?? run.projectId;
}

export function timestampFor(run: TranscriptRun, message: VaultMessage): number {
  const parsed = Date.parse(message.at ?? run.startedAt ?? "");
  return Number.isFinite(parsed) ? parsed : 0;
}
