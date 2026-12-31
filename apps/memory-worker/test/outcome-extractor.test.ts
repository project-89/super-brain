import { describe, expect, it } from "vitest";
import { makeTaskEvidenceEvent } from "@_89/fold-trajectory";
import type { TranscriptRun } from "@_89/fold-transcript";
import { extractFailureObservationsFromTranscript, extractMemoryCandidates, extractOutcomeGroundedEventCandidates,
  messagesFromVaultRecords, RecurringBlockerTracker } from "../src/index.js";

const run: TranscriptRun = { id: "run", artifactId: "artifact", nativeId: "s", source: "claude-code",
  projectId: "project", projectResolution: "resolved", counts: { records: 8, turns: 3, messages: 3, actions: 6, unknown: 0 }, segments: [] };
const context = { access: { principalId: "reviewer", workspaceId: "tenant", workspaceRole: "member" as const, spaceRoles: { team: "writer" as const } },
  author: { kind: "human" as const, id: "reviewer" }, capture: { scope: { workspace: "tenant", space: "team" },
    identity: { principal: "reviewer", workspace: "tenant", repo: "project" } } };
const stamp = { id: "review-event", t: 101, worldDate: "2026-09-01" };
const observedAt = "2026-09-01T00:00:00Z";
const action = (id: string, name: string, command?: string) => ({ type: "assistant", message: { content:
  [{ type: "tool_use", id, name, input: command === undefined ? {} : { command } }] } });
const result = (id: string, failed: boolean, content: string) => ({ type: "user", message: { content:
  [{ type: "tool_result", tool_use_id: id, is_error: failed, content }] } });
function transcript(final = "pnpm test", edit = "Edit") {
  return messagesFromVaultRecords("claude-code", run.nativeId, [
    { type: "user", uuid: "u1", message: { content: "Verify the parser." } },
    action("f", "Bash", "pnpm test"), result("f", true, "TypeError: synthetic-private-output"),
    { type: "user", uuid: "u2", message: { content: "Apply the parser change." } },
    action("e", edit), result("e", false, "synthetic-private-diff"),
    { type: "user", uuid: "u3", message: { content: "Run the check again." } },
    action("p", "Bash", final), result("p", false, "synthetic-private-pass") ]);
}
const extract = (messages: ReturnType<typeof transcript>) => extractMemoryCandidates(run, "import", messages, 25, { mode: "outcome-grounded" });
describe("outcome-grounded candidates", () => {
  it("grounds a repeat of the same check in native calls and exact failure/edit/pass turns", () => {
    const messages = transcript();
    const candidates = extract(messages);
    expect(candidates).toHaveLength(1);
    expect(extract(messages)).toEqual(candidates);
    const turns = messages.filter((message) => message.role === "tool").map((message) => message.turnId);
    expect(candidates[0]).toMatchObject({ projectIds: ["project"], content: { kind: "failure-verified-fix", verificationTool: "test",
      provenance: { sourceEventIds: ["import"], failureTurnId: turns[0], fixTurnIds: [turns[1]], verificationTurnId: turns[2] } },
      evidence: turns.map((turnId) => ({ eventId: "import", projectId: "project", runId: "run", turnId })) });
    expect(JSON.stringify(candidates)).not.toContain("synthetic-private");
    expect(extract(transcript("pnpm lint"))).toEqual([]);
    expect(extract(transcript("pnpm test", "Read"))).toEqual([]);
    expect(extract(messages.map((message, index) => index === messages.length - 1 ? { ...message, projectPath: "/different" } : message))).toEqual([]);
    expect(extract(messages.filter((message) => message.result !== "success"))).toEqual([]);
    const mixedRun = { ...run, segments: ["first", "second"].map((projectId, ordinal) =>
      ({ id: projectId, ordinal, projectId, resolution: "resolved" as const })) };
    expect(extractMemoryCandidates(mixedRun, "import", messages, 25, { mode: "outcome-grounded" })).toEqual([]);
  });

  it("requires an explicit correction and retains only the cited statement and turn references", () => {
    const messages = [{ role: "assistant" as const, text: "synthetic-private-plan", turnId: "proposal" },
      { role: "user" as const, text: "Correction: keep the reviewed schema version for this import.", turnId: "correction" }];
    expect(extract(messages)).toMatchObject([{ source: "outcome-transcript-user-correction", summary: `Transcript user correction: ${messages[1]!.text}`,
      tags: ["outcome-grounded", "transcript-user-correction", "derived"], content: { kind: "transcript-user-correction", correction: messages[1]!.text,
      provenance: { transcriptRole: "user", posture: "transcript-user-correction", precedingTurnId: "proposal", correctionTurnId: "correction" } } }]);
    expect(JSON.stringify(extract(messages))).not.toMatch(/human|actorId|synthetic-private-plan/i);
    expect(extract(messages.slice(1))).toEqual([]);
    expect(extract([{ ...messages[1]!, text: "That sounds good." }])).toEqual([]);
  });

  it("requires distinct runs of the same project for a recurring failure", () => {
    const tracker = new RecurringBlockerTracker();
    const observations = (id: string, projectId = "project") =>
      extractFailureObservationsFromTranscript({ ...run, id, nativeId: id, projectId, artifactId: `artifact-${id}` }, `import-${id}`, transcript(), `family-${id}`);
    expect(tracker.observe(observations("a"))).toEqual([]);
    expect(tracker.observe(observations("a"))).toEqual([]);
    const reimport = extractFailureObservationsFromTranscript({ ...run, id: "alias", nativeId: "alias", artifactId: "separate-artifact-id" }, "same-source", transcript(), "family-a");
    expect(extractFailureObservationsFromTranscript(run, "unresolved", transcript(), undefined)).toEqual([]);
    expect(tracker.observe(reimport)).toEqual([]);
    expect(tracker.observe(observations("b", "other"))).toEqual([]);
    const repeated = tracker.observe(observations("c"));
    expect(repeated).toMatchObject([{ source: "outcome-recurring-blocker", content: {
      distinctRunCount: 2, provenance: { runIds: ["a", "c"], sourceEventIds: ["import-a", "import-c"] } } }]);
    expect(tracker.observe(observations("c"))).toEqual(repeated);
  });

  it("preserves canonical intervention authority, audience and source IDs", () => {
    const event = makeTaskEvidenceEvent(context, stamp, { recordType: "intervention", authority: { kind: "human", principalId: "reviewer" },
      input: { version: 1, id: "intervention", taskId: "task", attemptId: "a", revisionId: "r", kind: "rejection", observedAt, sourceEventId: "source" } });
    expect(extractOutcomeGroundedEventCandidates(event)).toMatchObject([{ spaceId: "team", content: { kind: "human-intervention",
      interventionKind: "rejection", revisionId: "r", provenance: { actorId: "reviewer", sourceEventIds: ["review-event", "source"] } } }]);
    const citations = [{ eventId: stamp.id, relation: "supports", projectId: "project" }, { eventId: "source", relation: "supports" }];
    expect(extractOutcomeGroundedEventCandidates(event)[0]?.evidence).toEqual(citations);
    const outcome = makeTaskEvidenceEvent(context, stamp, { recordType: "outcome", authority: { kind: "integration", integrationId: "ci" },
      input: { version: 1, id: "pr", taskId: "task", attemptId: "a", revisionId: "r", kind: "pull-request", result: "failure",
        observedAt, source: { providerId: "ci", deliveryId: "d" } } });
    const linkedOutcome = makeTaskEvidenceEvent(context, stamp, { recordType: "outcome", authority: { kind: "integration", integrationId: "ci" },
      input: { version: 1, id: "pr-linked", taskId: "task", attemptId: "a", revisionId: "r", kind: "pull-request", result: "failure",
        observedAt, sourceEventId: "source" } });
    expect(extractOutcomeGroundedEventCandidates(linkedOutcome)[0]?.evidence).toEqual(citations);
    expect(extractOutcomeGroundedEventCandidates(outcome)).toMatchObject([{ source: "outcome-repository-result", content: { kind: "pull-request-failure",
      provenance: { posture: "integration-attested" }, deliveryId: "d" } }]);
  });
});
