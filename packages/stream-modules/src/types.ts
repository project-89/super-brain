import type { z } from "zod/v4";

/** The only shape modules exchange. Everything on a stream is a record. */
export interface StreamRecord<T = unknown> {
  readonly id: string;
  readonly kind: string;
  readonly at: string;
  readonly data: T;
  /** Records this one was derived from. Empty for records that came from a source. */
  readonly sources: readonly string[];
  /** Run that produced it. Absent for records that came from a source. */
  readonly runId?: string;
}

export interface Prompt {
  readonly id: string;
  readonly version: number;
  readonly text: string;
}

export interface ModelRequest {
  readonly system: string;
  readonly input: string;
  readonly jsonSchema: Readonly<Record<string, unknown>>;
}

export interface ModelResult {
  readonly output: unknown;
  readonly costUsd?: number;
}

/** Provider-neutral. Implementations must give the model no tools: inputs are untrusted text. */
export interface ModelPort {
  readonly id: string;
  generate(request: ModelRequest): Promise<ModelResult>;
}

export interface Draft {
  /** Identity within the run. The runner derives the record ID from it. */
  readonly key: string;
  readonly data: unknown;
  readonly sources: readonly string[];
}

export interface ModuleContext {
  /** Who the output is for. Judgement of relevance depends on it. */
  readonly profile: string;
  /** Earlier records of `reference.kind` that this revision may know about, newest last. */
  readonly reference: readonly StreamRecord[];
}

export interface ModuleOutput {
  readonly drafts: readonly Draft[];
  /** Model output the module refused, with the reason. Kept so prompt faults stay visible. */
  readonly rejected: readonly string[];
}

export interface StreamModule<O = unknown> {
  readonly id: string;
  readonly version: string;
  readonly consumes: string;
  readonly emits: string;
  readonly prompt: Prompt;
  readonly output: z.ZodType<O>;
  readonly window: { readonly minItems: number; readonly maxItems: number };
  readonly runsPerDay: number;
  readonly reference?: { readonly kind: string; readonly maxItems: number };
  buildInput(items: readonly StreamRecord[], context: ModuleContext): string;
  toDrafts(output: O, items: readonly StreamRecord[], context: ModuleContext): ModuleOutput;
}

export interface RunEntry {
  readonly runId: string;
  readonly status: "completed" | "failed";
  readonly at: string;
  /** Module version, prompt text and model together. A change to any of them is a new revision. */
  readonly revision: string;
  readonly module: string;
  readonly moduleVersion: string;
  readonly prompt: string;
  readonly model: string;
  readonly inputIds: readonly string[];
  readonly records: readonly StreamRecord[];
  readonly rejected: readonly string[];
  readonly costUsd?: number;
  readonly error?: string;
}
