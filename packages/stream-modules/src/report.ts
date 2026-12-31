import type { Hypothesis, Signal } from "./modules/hypothesize.js";
import type { Ranking } from "./modules/rank.js";
import type { StreamRecord } from "./types.js";

/** Signal titles are untrusted, so stop them from forming links, images or HTML. */
const plain = (value: string) => value.replace(/\s+/g, " ").replace(/[\\`*_[\]<>|]/g, "\\$&");
const link = (label: string, url: string | undefined) =>
  url !== undefined && /^https?:\/\/[^\s()<>]+$/.test(url) ? `[${plain(label)}](${url})` : plain(label);

export function renderReview(signals: readonly StreamRecord[], hypotheses: readonly StreamRecord[], rankings: readonly StreamRecord[]): string {
  const signalById = new Map(signals.map((record) => [record.id, record.data as Signal]));
  const hypothesisById = new Map(hypotheses.map((record) => [record.id, record]));
  const ranked = rankings.map((record) => record.data as Ranking)
    .filter((ranking) => hypothesisById.has(ranking.hypothesisId))
    .sort((a, b) => b.priority - a.priority || a.hypothesisId.localeCompare(b.hypothesisId));
  const title = (id: string) => plain((hypothesisById.get(id)?.data as Hypothesis | undefined)?.title ?? id);

  const lines = ["# Hypothesis review", "",
    "Grade each one: **y** worth researching, **n** not worth it, **?** unsure. Add a few words on why.", ""];
  const kept = ranked.filter((ranking) => ranking.duplicateOf === undefined);
  kept.forEach((ranking, index) => {
    const record = hypothesisById.get(ranking.hypothesisId)!;
    const data = record.data as Hypothesis;
    const { impact, novelty, testability, cost } = ranking.scores;
    lines.push(
      `## ${index + 1}. ${plain(data.title)}`, "",
      `**Priority ${ranking.priority}** · ${data.type} · impact ${impact}, novelty ${novelty}, testability ${testability}, cost ${cost}`, "",
      `- **Claim:** ${plain(data.claim)}`,
      `- **Why it matters:** ${plain(data.whyItMatters)}`,
      `- **Prediction:** ${plain(data.prediction)}`,
      `- **Refuted by:** ${plain(data.refutedBy)}`,
      `- **Cheapest test:** ${plain(data.cheapestTest)}`,
      `- **Strongest objection:** ${plain(ranking.strongestObjection)}`,
      `- **Ranker's reason:** ${plain(ranking.reason)}`,
      `- **From:** ${record.sources.map((id) => link(signalById.get(id)?.title ?? id, signalById.get(id)?.url)).join("; ")}`,
      `- **ID:** \`${record.id}\``, "",
      "Grade: ", "",
    );
  });
  const merged = ranked.filter((ranking) => ranking.duplicateOf !== undefined);
  if (merged.length > 0) {
    lines.push("## Merged as duplicates", "", ...merged.map((ranking) => `- ${title(ranking.hypothesisId)} → ${title(ranking.duplicateOf!)}`), "");
  }
  return lines.join("\n");
}
