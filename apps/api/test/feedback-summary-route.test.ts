import { EventEmitter } from "node:events";
import { IncomingMessage } from "node:http";
import { Socket } from "node:net";
import type { FoldLogEntry } from "@_89/fold";
import { makeMemoryFeedbackEvent } from "@_89/fold-epistemic";
import { FoldSdk } from "@_89/fold-sdk";
import { makeTaskEvidenceEvent } from "@_89/fold-trajectory";
import { expect, it } from "vitest";
import { createApiServer, StaticIdentityDirectory, type FoldSdkRegistry } from "../src/index.js";
import { MEMORY_A } from "./helpers.js";

it.each([
  { token: "memory", sourceRead: false, honorSelection: true },
  { token: "memory", sourceRead: false, honorSelection: false },
  { token: "both", sourceRead: true, honorSelection: true },
])("GET feedback with $token (filtered store: $honorSelection)", async ({ token, sourceRead, honorSelection }) => {
  const entries: FoldLogEntry[] = [];
  let selected: Parameters<FoldSdkRegistry["sdkFor"]>[1];
  const sdks: FoldSdkRegistry = { sdkFor: async (_tenant, selection) => {
    selected = selection;
    return new FoldSdk({
      read: async () => ({ entries: entries.filter(({ event }) => !honorSelection || !selection || selection.kinds?.includes(event.kind) ||
        selection.kindPrefixes?.some((prefix) => event.kind.startsWith(prefix))) }),
      append: async (entry) => { entries.push(entry); },
    });
  } };
  const sdk = await sdks.sdkFor({ organizationId: "local", workspaceId: "workspace-1" });
  const scope = { workspace: "workspace-1" };
  const context = { access: { principalId: "user-a", workspaceId: scope.workspace, workspaceRole: "member" as const,
    spaceRoles: { hidden: "writer" as const } }, author: { kind: "human" as const, id: "user-a" },
    capture: { scope, identity: { workspace: scope.workspace, principal: "user-a" } } };
  const stamp = (id: string, t: number) => ({ id, t, worldDate: "2026-09-04" });
  const { memory } = await sdk.recordMemory(context, stamp("claim", 1), {
    id: MEMORY_A, source: "fixture", audience: "workspace", applicability: { kind: "global" },
  });
  for (const id of ["passed", "failed", "draft", "hidden", "unlinked"]) {
    const event = makeTaskEvidenceEvent({ ...context, capture: { ...context.capture,
      scope: id === "hidden" ? { ...scope, space: "hidden" } : scope } }, stamp(id, entries.length + 1), {
      recordType: "outcome", authority: { kind: "integration", integrationId: "ci" },
      input: { version: 1, id, taskId: "task", attemptId: "attempt", revisionId: "rev", kind: "ci",
        observedAt: "2026-09-04T00:00:00Z", result: id === "passed" ? "success" : "failure",
        source: { providerId: "ci", deliveryId: id } },
    });
    entries.push({ event, status: id === "draft" ? "draft" : "canon" });
  }
  // Historical links can survive a change in source visibility. Each read resolves them again.
  for (const id of ["passed", "failed", "draft", "hidden", "missing"]) {
    entries.push({ status: "canon", event: makeMemoryFeedbackEvent(context, stamp(`link-${id}`, entries.length + 1), memory, {
      version: 2, signal: "outcome", recallId: "recall", memoryRevision: 0, outcomeEventId: id,
    }) });
  }
  entries.push({ status: "canon", event: makeMemoryFeedbackEvent(context, stamp("judgment", 30), memory, {
    version: 2, signal: "judged", judgment: "helpful", recallId: "read", memoryRevision: 0,
  }) });
  await sdk.reviseMemory(context, stamp("revision", 31), MEMORY_A, { summary: "Updated fixture" });
  if (!sourceRead && !honorSelection) {
    // Some stores return the whole journal. The summary may inspect kinds, never the outcome payload.
    for (const { event } of entries.filter(({ event }) => event.kind === "trajectory.outcome-recorded")) {
      Object.defineProperty(event, "changes", { get() { throw new Error("unexpected outcome payload read"); } });
    }
  }
  const membership = { principalId: "user-a", workspaces: { "workspace-1": { role: "member" } } };
  const identities = new StaticIdentityDirectory({
    memory: { ...membership, capabilities: ["memories:read"] },
    both: { ...membership, capabilities: ["memories:read", "trajectories:read"] },
  });
  const server = createApiServer({ sdks, authenticator: identities, memberships: identities });
  // Dispatch through the HTTP listener with an unconnected socket.
  async function read(revision: number) {
    const request = new IncomingMessage(new Socket());
    request.method = "GET";
    request.url = `/v1/workspaces/workspace-1/memories/${MEMORY_A}/feedback?revision=${revision}`;
    request.headers.authorization = `Bearer ${token}`;
    const result = await new Promise<{ status: number; body: string }>((resolve) => {
      let status = 0;
      const response = Object.assign(new EventEmitter(), {
        writeHead: (code: number) => { status = code; },
        end: (body: string) => resolve({ status, body }),
      });
      server.emit("request", request, response);
    });
    expect(result.status, result.body).toBe(200);
    return JSON.parse(result.body).summary;
  }
  expect(await read(0)).toMatchObject({ memoryRevision: 0, outcomes: 5, helpful: 1, used: 0,
    outcomeSuccesses: sourceRead ? 1 : null, outcomeFailures: sourceRead ? 1 : null });
  expect(selected).toEqual({ kindPrefixes: ["memory.", "identity."], ...(sourceRead ? { kinds: ["trajectory.outcome-recorded"] } : {}) });
  expect(await read(1)).toMatchObject({ memoryRevision: 1, outcomes: 0, helpful: 0,
    outcomeSuccesses: sourceRead ? 0 : null, outcomeFailures: sourceRead ? 0 : null });
});
