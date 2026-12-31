import { z } from "zod/v4";
import { loadPrompt } from "../prompt.js";
import type { StreamModule } from "../types.js";

export interface Signal {
  readonly title: string;
  readonly url?: string;
  readonly link?: string;
  readonly author?: string;
  readonly topic?: string;
}

const text = z.string().trim().min(1);

export const HypothesisSchema = z.object({
  title: text,
  type: z.enum(["hypothesis", "research-direction", "build-idea"]),
  claim: text,
  whyItMatters: text,
  prediction: text,
  refutedBy: text,
  cheapestTest: text,
});
export type Hypothesis = z.infer<typeof HypothesisSchema>;

const Output = z.object({
  hypotheses: z.array(HypothesisSchema.extend({ signals: z.array(z.string()) })),
});

const MAX_PER_RUN = 8;

export const hypothesize: StreamModule<z.infer<typeof Output>> = {
  id: "hypothesize",
  version: "1.0.0",
  consumes: "signal",
  emits: "hypothesis",
  prompt: loadPrompt("hypothesize", 1),
  output: Output,
  window: { minItems: 5, maxItems: 40 },
  runsPerDay: 4,
  reference: { kind: "hypothesis", maxItems: 60 },
  buildInput: (items, { profile, reference }) => JSON.stringify({
    profile,
    limit: MAX_PER_RUN,
    alreadyProposed: reference.map((record) => (record.data as Hypothesis).claim),
    signals: items.map((item, index) => {
      const { title, author, topic, link } = item.data as Signal;
      return { ref: `s${index + 1}`, title, author, topic, link };
    }),
  }, null, 1),
  toDrafts: ({ hypotheses }, items) => {
    const rejected: string[] = [];
    const drafts = hypotheses.flatMap(({ signals, ...data }) => {
      const sources = [...new Set(signals)].map((ref) => /^s[1-9]\d*$/.test(ref) ? items[Number(ref.slice(1)) - 1]?.id : undefined);
      if (sources.length === 0 || sources.includes(undefined)) {
        rejected.push(`"${data.title}" cites signals that were not supplied: ${signals.join(", ") || "none"}`);
        return [];
      }
      return [{ key: data.claim, data, sources: sources as string[] }];
    });
    for (const extra of drafts.slice(MAX_PER_RUN)) rejected.push(`"${extra.data.title}" is over the limit of ${MAX_PER_RUN}`);
    return { drafts: drafts.slice(0, MAX_PER_RUN), rejected };
  },
};
