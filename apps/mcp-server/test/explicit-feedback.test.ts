import { EventEmitter } from "node:events";
import { IncomingMessage } from "node:http";
import { Socket } from "node:net";
import { createApiServer, StaticIdentityDirectory } from "../../api/dist/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SuperBrainClient, type RecallProvenance } from "@_89/super-brain-client";
import { afterEach, expect, it, vi } from "vitest";
import { createSuperBrainMcpServer } from "../src/server.js";
import { RecallSessionTracker } from "../src/recall-tracker.js";
import { FoldSdk } from "../../../packages/fold-sdk/dist/index.js";
import type { FoldLogEntry } from "../../../packages/fold/dist/index.js";
import { CaptureBridge } from "../src/capture.js";

const subject = { organizationId: "org-a", workspaceId: "workspace-a", principalId: "actor-a" };
const provenance: RecallProvenance = {
  version: 1, recallId: "read-1", observedAt: "2026-09-01T00:00:00Z", operation: "search",
  subject, ranking: { id: "local", kind: "lexical", configRevision: "r2" },
  items: [{ memoryId: "seen", memoryRevision: 0, rank: 1 }, { memoryId: "hidden", memoryRevision: 9, rank: 2 }],
};
const stamp = { id: "stable", t: 100, worldDate: "2026-09-01" };
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });

async function connect(fetcher?: typeof fetch) {
  const api = new SuperBrainClient({ baseUrl: "http://fixture.invalid", workspaceId: subject.workspaceId, organizationId: subject.organizationId, token: "synthetic",
    fetch: fetcher ?? (async () => { throw new Error("Unexpected HTTP request"); }) });
  vi.spyOn(api, "askReasoning").mockResolvedValue({ answer: "Synthetic", ranking: { ...provenance.ranking, corpusSize: 2 }, evidence: [],
    provider: { id: "fixture", kind: "model" }, citations: ["seen"], citationRefs: [{ memoryId: "seen", revision: 0 }],
    provenance: { ...provenance, operation: "reasoning", provider: { id: "fixture", configRevision: "p1" } } });
  const write = vi.spyOn(api, "recordMemoryFeedbackBatch").mockResolvedValue({ events: [], feedback: [] });
  const capture = new CaptureBridge({ baseUrl: "http://127.0.0.1:1", token: "synthetic", source: "codex",
    fetch: async () => new Response(JSON.stringify({ accepted: true, artifactId: "capture" }), { status: 202 }) });
  const server = createSuperBrainMcpServer({ api, sessionId: "session-a", capture });
  const client = new Client({ name: "synthetic", version: "1" });
  const [left, right] = InMemoryTransport.createLinkedPair();
  await server.connect(right);
  await client.connect(left);
  cleanups.push(async () => { await client.close(); await server.close(); });
  const call = async (name: string, args: Record<string, unknown>) => {
    const reply = await client.callTool({ name, arguments: args });
    return JSON.parse((reply.content as Array<{ text: string }>)[0]!.text);
  };
  return { api, call, write };
}

it("links only delivered citations to the explicit judgment at the observed revision", async () => {
  const { call, write } = await connect();
  const packet = await call("super_brain_ask", { question: "Which procedure?", broaderDiscovery: true });
  expect(packet.memoryIds).toEqual(["seen"]);
  const selection = { recallId: packet.recallId, memoryIds: packet.memoryIds, judgment: "helpful", stamp };
  for (const override of [
    { memoryIds: ["hidden"] }, { memoryIds: ["seen", "seen"] }, { memoryIds: undefined },
    { memoryIds: undefined, memories: [{ memoryId: "seen", revision: 1 }] },
    { memoryIds: undefined, memories: [{ memoryId: "seen", rank: 2 }] }, { sessionId: "other-session" },
    ...Object.keys(subject).map((key) => ({ expectedSubject: { ...subject, [key]: "other" } })),
  ]) {
    expect(await call("record_memory_feedback", { ...selection, ...override })).toMatchObject({ recorded: false });
  }
  expect(await (await connect()).call("record_memory_feedback", selection)).toMatchObject({ recorded: false });
  expect(write).not.toHaveBeenCalled();
  expect(await call("record_memory_feedback", selection)).toMatchObject({ recorded: true, recallId: "read-1" });
  expect(write).toHaveBeenCalledExactlyOnceWith([{ memoryId: "seen", stamp: { ...stamp, id: "stable:item:0" },
    input: { version: 2, signal: "judged", judgment: "helpful", recallId: "read-1", memoryRevision: 0, rank: 1,
      ranking: provenance.ranking, provider: { id: "fixture", configRevision: "p1" }, sessionId: "session-a" } }],
    { stamp, expectedSubject: subject, signal: expect.any(AbortSignal) });
});

it("requires an explicit report after completion and a canonical ID for outcome links", async () => {
  const { call, write } = await connect();
  const { recallId, memoryIds } = await call("super_brain_ask", { question: "What changed?", broaderDiscovery: true });
  for (const result of ["success", "failure"]) {
    expect(await call("super_brain_complete_task", { stamp, taskId: "task", attemptId: "attempt", revisionId: "r1", kind: "check", result }))
      .toMatchObject({ recorded: true });
  }
  expect(await call("record_memory_feedback", { recallId, memoryIds, signal: "outcome" })).toMatchObject({ recorded: false });
  expect(write).not.toHaveBeenCalled();
  await call("record_memory_feedback", { recallId, memoryIds, stamp, signal: "outcome", outcomeEventId: "canonical-check" });
  expect(write.mock.calls[0]?.[0][0]?.input).toMatchObject({ recallId, signal: "outcome", outcomeEventId: "canonical-check", memoryRevision: 0 });
  expect(write.mock.calls[0]?.[0][0]?.input).not.toHaveProperty("judgment");
});

it("fails closed after eviction or an empty read", () => {
  const ledger = new RecallSessionTracker(1);
  ledger.record(provenance);
  ledger.record({ ...provenance, recallId: "read-2" });
  expect(ledger.resolveFeedbackTargets("read-1", { memoryIds: ["seen"] })).toEqual({ error: "recall-unavailable" });
  ledger.record({ ...provenance, recallId: "read-2", items: [] });
  expect(ledger.resolveFeedbackTargets("read-2", { memoryIds: ["seen"] })).toEqual({ error: "recall-unavailable" });
});

it("persists explicit feedback through MCP on the displayed revision and rechecks the writing subject", async () => {
  const entries: FoldLogEntry[] = [];
  const sdk = new FoldSdk({ async read() { return { entries: [...entries] }; }, async append(entry) { entries.push(entry); } });
  const access = { ...subject, workspaceRole: "member" as const, spaceRoles: {} };
  const context = { access, author: { kind: "human" as const, id: subject.principalId }, capture: {
    scope: { workspace: subject.workspaceId }, identity: { principal: subject.principalId, workspace: subject.workspaceId } } };
  const memoryId = "019c0000-0000-7000-8000-000000000001";
  await sdk.recordMemory(context, { ...stamp, id: "claim", t: 10 }, { id: memoryId, source: "fixture", audience: "workspace",
    summary: "Use the reviewed schema", content: "synthetic-content", applicability: { kind: "global" } });
  const { call, api, write } = await connect();
  vi.spyOn(api, "recallMemoryPacket").mockImplementation(async (request) => {
    const memories = await sdk.recallMemories(access, request);
    return { memories, provenance: { ...provenance, operation: "recall", items: memories.map(({ memory }, index) =>
      ({ memoryId: memory.id, memoryRevision: memory.revision, rank: index + 1 })) } };
  });
  let principalId = subject.principalId;
  write.mockImplementation((items, opts) => sdk.recordMemoryFeedbackBatch({ ...context, access: { ...access, principalId } },
    opts.stamp, items, opts.expectedSubject));
  const packet = await call("super_brain_context", { broaderDiscovery: true });
  expect(packet.memoryIds).toEqual([memoryId]);
  await sdk.reviseMemory(context, { ...stamp, id: "edit", t: 20 }, memoryId, { summary: "Updated schema" });
  const args = { stamp, recallId: packet.recallId, memoryIds: packet.memoryIds, judgment: "helpful" };
  principalId = "other-reader";
  expect(await call("record_memory_feedback", args)).toMatchObject({ recorded: false });
  principalId = subject.principalId;
  expect(await call("record_memory_feedback", args)).toMatchObject({ recorded: true, count: 1 });
  expect(await call("record_memory_feedback", args)).toMatchObject({ recorded: true, count: 1 });
  expect(entries.filter(({ event }) => event.kind === "memory.feedback-recorded")).toHaveLength(1);
  expect(await sdk.memoryFeedbackSummary(access, memoryId, 0)).toMatchObject({ helpful: 1, used: 0, outcomes: 0 });
  expect(await sdk.memoryFeedbackSummary(access, memoryId, 1)).toMatchObject({ helpful: 0 });
});

it.each(["missing", "read-error", "different-task", "other-space", "workspace"])(
  "records a judgment with an omitted task when recall task evidence is %s", async (scenario) => {
    const entries: FoldLogEntry[] = [];
    const sdk = new FoldSdk({ read: async () => ({ entries: [...entries] }), append: async (entry) => { entries.push(entry); } });
    const access = { ...subject, workspaceRole: "member" as const, spaceRoles: { team: "writer" as const } };
    const context = { access, author: { kind: "human" as const, id: subject.principalId }, capture: {
      scope: { workspace: subject.workspaceId }, identity: { workspace: subject.workspaceId, principal: subject.principalId } } };
    const memoryId = "019c0000-0000-7000-8000-000000000001";
    await sdk.recordMemory(context, { ...stamp, id: "memory", t: 1 }, { id: memoryId, audience: "workspace", source: "fixture", applicability: { kind: "global" } });
    const teamMemoryId = "019c0000-0000-7000-8000-000000000002";
    if (scenario === "other-space") await sdk.recordMemory({ ...context, capture: { ...context.capture,
      scope: { ...context.capture.scope, space: "team" } } }, { ...stamp, id: "team-memory", t: 3 },
      { id: teamMemoryId, spaceId: "team", audience: "workspace", source: "fixture", applicability: { kind: "global" } });
    const task = { version: 1 as const, taskId: "task", taskVersion: "v1" };
    if (scenario !== "missing") await sdk.recordTaskManifest({ ...context, capture: { ...context.capture,
      scope: { ...context.capture.scope, ...(scenario === "other-space" ? { space: "team" } : {}) } } }, { ...stamp, id: "manifest", t: 2 }, task);
    const identities = new StaticIdentityDirectory({ synthetic: { principalId: subject.principalId,
      organizations: { [subject.organizationId]: { role: "member", workspaces: {
        [subject.workspaceId]: { role: "member", spaces: { team: "writer" } },
      } } } } });
    const server = createApiServer({ authenticator: identities, memberships: identities, sdks: { sdkFor: async () => sdk } });
    const { call, api, write } = await connect(async (url, init) => {
      const target = new URL(String(url));
      const request = new IncomingMessage(new Socket());
      request.method = init?.method ?? "GET";
      request.url = target.pathname + target.search;
      request.headers = Object.fromEntries(new Headers(init?.headers));
      if (typeof init?.body === "string") request.push(Buffer.from(init.body));
      request.push(null);
      return new Promise<Response>((resolve) => {
        let status = 0;
        server.emit("request", request, Object.assign(new EventEmitter(), {
          writeHead: (code: number) => { status = code; },
          end: (body: string) => resolve(new Response(body, { status })),
        }));
      });
    });
    write.mockRestore();
    if (scenario === "read-error") vi.spyOn(api, "taskEvidence").mockRejectedValue(new Error("unavailable"));
    if (scenario === "different-task") vi.spyOn(api, "taskEvidence").mockResolvedValue({
      items: [{ id: "task:v1", kind: "task", task: { ...task, taskId: "other" } }],
      total: 1, evidenceAvailability: "reference-only",
    });
    const packet = await call("super_brain_context", { broaderDiscovery: true, taskId: "task" });
    const args = { stamp, recallId: packet.recallId, memoryIds: packet.memoryIds, judgment: "helpful" };
    expect(await call("record_memory_feedback", { ...args, taskId: "absent" })).toMatchObject({ recorded: false });
    if (scenario === "other-space" || scenario === "missing") {
      expect(await call("record_memory_feedback", { ...args, taskId: "task" })).toMatchObject({ recorded: false });
    }
    const reply = await call("record_memory_feedback", args);
    expect(reply.recorded).toBe(true);
    const judged = reply.feedback.find((item: { memoryId: string }) => item.memoryId === memoryId);
    expect(judged).toMatchObject({ judgment: "helpful", memoryRevision: 0 });
    if (scenario === "workspace") expect(judged.taskId).toBe("task");
    else expect(judged).not.toHaveProperty("taskId");
    if (scenario === "other-space") expect(reply.feedback).toContainEqual(expect.objectContaining({ memoryId: teamMemoryId, taskId: "task" }));
    expect(entries.filter(({ event }) => event.kind === "memory.feedback-recorded")).toHaveLength(scenario === "other-space" ? 2 : 1);
  });
