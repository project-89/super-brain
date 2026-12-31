import { appendFile, mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { RunEntry, StreamRecord } from "./types.js";

export interface Ledger {
  runs(): Promise<readonly RunEntry[]>;
  append(run: RunEntry): Promise<void>;
}

export class MemoryLedger implements Ledger {
  private readonly entries: RunEntry[] = [];
  async runs(): Promise<readonly RunEntry[]> { return [...this.entries]; }
  async append(run: RunEntry): Promise<void> { this.entries.push(run); }
}

/** Append-only. A run and its records share one line, so a run is stored whole or not at all. */
export class FileLedger implements Ledger {
  constructor(private readonly path: string) {}

  async runs(): Promise<readonly RunEntry[]> {
    let text: string;
    try { text = await readFile(this.path, "utf8"); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    return text.split("\n").flatMap((line, index) => {
      if (line === "") return [];
      try { return [JSON.parse(line) as RunEntry]; }
      catch { throw new Error(`${this.path}:${index + 1} is not valid JSON; repair or remove the line`); }
    });
  }

  async append(run: RunEntry): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    await appendFile(this.path, `${JSON.stringify(run)}\n`, { encoding: "utf8", mode: 0o600 });
  }
}

export function recordsOf(runs: readonly RunEntry[], kind: string, revision?: string): StreamRecord[] {
  return runs
    .filter((run) => run.status === "completed" && (revision === undefined || run.revision === revision))
    .flatMap((run) => run.records.filter((record) => record.kind === kind));
}
