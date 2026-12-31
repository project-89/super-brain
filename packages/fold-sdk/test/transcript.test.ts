import { describe, expect, it } from "vitest";
import { derivationHash, type TranscriptDerivationManifest } from "@_89/fold-transcript";

import {
  FoldSdk,
  FoldSdkConflictError,
  type FoldSdkTranscriptContext,
  type TranscriptImportBundle,
} from "../src/index.js";
import { access, MemoryStore, memoryContext, stamp, MEMORY_A, MEMORY_B } from "./helpers.js";

const project = {
  id: "project-a",
  name: "Project A",
  identityKeyHash: "a".repeat(64),
  resolution: "resolved" as const,
  roots: ["/workspace/project-a"],
};

const artifact = {
  id: "artifact-a",
  source: "codex" as const,
  sha256: "b".repeat(64),
  sourcePathHash: "c".repeat(64),
  byteLength: 100,
  mediaType: "application/x-ndjson",
  parser: { id: "codex-jsonl", version: "1" },
  contentPolicy: "metadata-only" as const,
  stored: false,
  redactionCount: 0,
};

const run = {
  id: "codex:run-a",
  nativeId: "run-a",
  source: "codex" as const,
  artifactId: artifact.id,
  projectId: project.id,
  projectResolution: "resolved" as const,
  startedAt: "2026-08-20T12:00:00.000Z",
  endedAt: "2026-08-20T12:05:00.000Z",
  cwd: "/workspace/project-a",
  counts: { records: 5, turns: 1, messages: 2, actions: 1, unknown: 0 },
  segments: [{
    id: "codex:run-a:segment:0",
    ordinal: 0,
    projectId: project.id,
    resolution: "resolved" as const,
    cwd: "/workspace/project-a",
    startedAt: "2026-08-20T12:00:00.000Z",
  }],
};

const chunk = {
  runId: run.id,
  sequence: 0,
  turns: [{
    id: "codex:run-a:turn:0",
    ordinal: 0,
    nativeId: "turn-a",
    startedAt: "2026-08-20T12:00:01.000Z",
    messageCount: 2,
    actionCount: 1,
    roles: ["user", "assistant"] as Array<"user" | "assistant">,
  }],
  actions: [{
    id: "codex:run-a:action:0",
    ordinal: 0,
    turnId: "codex:run-a:turn:0",
    at: "2026-08-20T12:00:02.000Z",
    kind: "tool-call" as const,
    name: "exec_command",
    status: "completed" as const,
  }],
};

const bundle: TranscriptImportBundle = {
  projects: [project],
  artifact,
  run,
  chunks: [chunk],
};

function reinterpreted(): TranscriptImportBundle {
  const nextRunId = "codex:run-a:interpretation-2";
  return {
    ...bundle,
    artifact: { ...artifact, id: "artifact-a:interpretation-2", parser: { ...artifact.parser, version: "2" } },
    run: { ...run, id: nextRunId, artifactId: "artifact-a:interpretation-2", interpretation: { version: 1, sourceOccurrenceId: artifact.id, sourceArtifactId: artifact.id, previousRunId: run.id, parser: { ...artifact.parser, version: "2" } } },
    chunks: [{ ...chunk, runId: nextRunId, turns: chunk.turns.map((turn) => ({ ...turn, id: `${turn.id}:v2`, origin: { sourceOccurrenceId: artifact.id, recordRanges: [{ start: 0, end: 4 }] } })), actions: [] }],
  };
}

describe("immutable transcript reinterpretation", () => {
  it("keeps original catalogs and collapses all interpretations to one canonical source family", async () => {
    const sdk = new FoldSdk(new MemoryStore()); const currentContext = context();
    const original = await sdk.importTranscript(currentContext, bundle, { importId: "original", importedAt: 100 });
    const next = reinterpreted();
    const nextContext = { ...currentContext, capture: { ...currentContext.capture, identity: { ...currentContext.capture.identity, run: next.run.id } } };
    const interpreted = await sdk.importTranscript(nextContext, next, { importId: "reinterpret", importedAt: 200 });
    expect((await sdk.transcriptRun(currentContext.access, run.id))?.run).toEqual(run);
    expect((await sdk.transcriptRun(currentContext.access, next.run.id))?.chunks[0]?.turns[0]?.origin).toEqual({ sourceOccurrenceId: artifact.id, recordRanges: [{ start: 0, end: 4 }] });
    const references = [
      { eventId: original.events.at(-1)!.id, runId: run.id, turnId: chunk.turns[0]!.id },
      { eventId: interpreted.events.at(-1)!.id, runId: next.run.id, turnId: next.chunks[0]!.turns[0]!.id },
    ];
    const origins = await sdk.transcriptEvidenceOrigins(currentContext.access, references);
    expect(origins).toHaveLength(2);
    expect(new Set(origins.map(({ independenceKey }) => independenceKey)).size).toBe(1);
    expect(origins[0]).not.toHaveProperty("recordRanges");
    expect(origins[1]).toMatchObject({ verified: true, sourceOccurrenceId: artifact.id, recordRanges: [{ start: 0, end: 4 }] });
    expect(await sdk.transcriptEvidenceOrigins(currentContext.access, [{ ...references[1]!, eventId: "unavailable" }])).toEqual([]);
    expect(await sdk.importTranscript(nextContext, next, { importId: "reinterpret", importedAt: 200 })).toEqual(interpreted);
    const alias: TranscriptImportBundle = { ...bundle, artifact: { ...artifact, id: "renamed-artifact", sourcePathHash: "d".repeat(64) },
      run: { ...run, id: "renamed-run", artifactId: "renamed-artifact" },
      chunks: [{ ...chunk, runId: "renamed-run", turns: chunk.turns.map((turn) => ({ ...turn, id: `${turn.id}:alias` })), actions: chunk.actions.map((action) => ({ ...action, id: `${action.id}:alias`, turnId: `${action.turnId}:alias` })) }],
    };
    const aliasContext = { ...currentContext, capture: { ...currentContext.capture, identity: { ...currentContext.capture.identity, run: alias.run.id } } };
    const aliasImport = await sdk.importTranscript(aliasContext, alias, { importId: "renamed", importedAt: 300 });
    const aliasOrigins = await sdk.transcriptEvidenceOrigins(currentContext.access, [...references, { eventId: aliasImport.events.at(-1)!.id, runId: alias.run.id, turnId: alias.chunks[0]!.turns[0]!.id }]);
    expect(aliasOrigins).toHaveLength(3);
    expect(new Set(aliasOrigins.map(({ independenceKey }) => independenceKey)).size).toBe(1);
    expect(aliasOrigins[2]?.sourceOccurrenceId).toBe("renamed-artifact");
  });

  it("rejects forged root bytes, predecessors, range bounds and scope broadening before append", async () => {
    const store = new MemoryStore(); const sdk = new FoldSdk(store); const baseContext = context(); const currentContext = { ...baseContext, access: { ...baseContext.access, spaceRoles: { "space-a": "writer" as const } } };
    const scoped = { ...currentContext, capture: { ...currentContext.capture, scope: { ...currentContext.capture.scope, space: "space-a" } } };
    await sdk.importTranscript(scoped, bundle, { importId: "original", importedAt: 100 });
    const next = reinterpreted(); const baseline = store.entries.length;
    await expect(sdk.importTranscript(currentContext, next, { importId: "broaden", importedAt: 200 })).rejects.toThrow(/source|predecessor/);
    await expect(sdk.importTranscript(scoped, { ...next, artifact: { ...next.artifact, sha256: "d".repeat(64) } }, { importId: "bytes", importedAt: 200 })).rejects.toThrow(/bytes/);
    await expect(sdk.importTranscript(scoped, { ...next, run: { ...next.run, interpretation: { ...next.run.interpretation!, previousRunId: "other" } } }, { importId: "previous", importedAt: 200 })).rejects.toThrow(/predecessor/);
    await expect(sdk.importTranscript(scoped, { ...next, chunks: [{ ...next.chunks[0]!, turns: [{ ...next.chunks[0]!.turns[0]!, origin: { sourceOccurrenceId: artifact.id, recordRanges: [{ start: 0, end: 5 }] } }] }] }, { importId: "range", importedAt: 200 })).rejects.toThrow(/bounds/);
    expect(store.entries.length).toBe(baseline);
  });
});

it("adds resumable hash-bound evidence without changing original runs or allowing source and policy substitution", async () => {
  const store = new MemoryStore();
  const sdk = new FoldSdk(store);
  const retained = { ...bundle, artifact: { ...artifact, contentPolicy: "redacted" as const, stored: true } };
  await sdk.importTranscript(context(), retained, { importId: "retained", importedAt: 1 });
  const records = [0, 1].map((ordinal) => ({ ordinal, line: ordinal + 1, kind: "usage" as const, sourceType: "token_usage_record", data: { tokens: 42 } }));
  const manifest: TranscriptDerivationManifest = { runId: run.id, artifactId: artifact.id, sourceSha256: artifact.sha256, inputSha256: "d".repeat(64), inputKind: "retained-policy-artifact", parser: { id: "test", version: "1" }, policy: { contentPolicy: "redacted" }, records: 2, sourceRecords: 2, byKind: { usage: 2 }, unclassifiedTypes: {}, chunkHashes: records.map((record) => derivationHash([record])) };
  const id = derivationHash(manifest);
  await expect(sdk.recordTranscriptDerivation(context(), { manifest: { ...manifest, sourceSha256: "f".repeat(64) } })).rejects.toThrow("source or retention policy");
  await expect(sdk.recordTranscriptDerivation(context(), { manifest: { ...manifest, policy: { contentPolicy: "redacted", reasoningPolicy: "included" } } })).rejects.toThrow("source or retention policy");
  await expect(sdk.recordTranscriptDerivation(context(), { manifest })).resolves.toMatchObject({ imported: true });
  // Identical commands replay their receipt; a fresh client recognizes the stored record.
  await expect(sdk.recordTranscriptDerivation(context(), { manifest })).resolves.toMatchObject({ imported: true });
  await expect(new FoldSdk(store).recordTranscriptDerivation(context(), { manifest })).resolves.toMatchObject({ imported: false });
  const chunks = records.map((record, sequence) => ({ runId: run.id, derivationId: id, sequence, records: [record] }));
  await expect(sdk.recordTranscriptDerivation(context(), { chunk: chunks[1]! })).rejects.toThrow("in order");
  await expect(sdk.recordTranscriptDerivation(context(), { chunk: { ...chunks[0]!, records: [{ ...records[0]!, data: { tokens: 99 } }] } })).rejects.toThrow("checksum");
  await sdk.recordTranscriptDerivation(context(), { chunk: chunks[0]! });
  expect(await sdk.transcriptDerivations(access(), run.id)).toMatchObject([{ complete: false }]);
  await sdk.recordTranscriptDerivation(context(), { chunk: chunks[1]! });
  await expect(new FoldSdk(store).recordTranscriptDerivation(context(), { chunk: chunks[1]! })).resolves.toMatchObject({ imported: false });
  expect(await sdk.transcriptDerivations(access(), run.id)).toMatchObject([{ derivationId: id, complete: true, chunks }]);
  expect(Number.isInteger((await sdk.transcriptDerivations(access(), run.id))[0]!.recordedAt)).toBe(false);
  expect(await sdk.transcriptRun(access(), run.id)).toEqual({ run, artifact: retained.artifact, projects: [project], chunks: [chunk] });
  await expect(sdk.transcriptDerivations(access({ workspaceId: "elsewhere" }), run.id)).rejects.toThrow("unavailable");
});

function context(workspaceId = "workspace-1"): FoldSdkTranscriptContext {
  const currentAccess = access({ workspaceId, workspaceRole: "owner" });
  return {
    access: currentAccess,
    author: { kind: "ingest", id: "local-importer" },
    capture: {
      scope: { workspace: workspaceId },
      identity: {
        principal: currentAccess.principalId,
        workspace: workspaceId,
        source: bundle.run.source,
        project: project.id,
        run: bundle.run.id,
        session: bundle.run.nativeId,
      },
    },
  };
}

describe("Fold SDK transcript imports", () => {
  it("resolves cited turns to their actual project segment and rejects unknown timing or invented joins", async () => {
    const sdk = new FoldSdk(new MemoryStore());
    const projectB = { ...project, id: "project-b", identityKeyHash: "d".repeat(64) };
    const switched = { ...run, segments: [{ ...run.segments[0]!, endedAt: "2026-08-20T12:02:00.000Z" }, { ...run.segments[0]!, id: "segment-b", ordinal: 1, projectId: projectB.id, startedAt: "2026-08-20T12:02:00.000Z" }] };
    const laterChunk = { ...chunk, turns: [{ ...chunk.turns[0]!, startedAt: "2026-08-20T12:03:00.000Z", endedAt: "2026-08-20T12:04:00.000Z" }, { ...chunk.turns[0]!, id: "unknown-turn", ordinal: 1, startedAt: undefined }] };
    const { startedAt: _missing, ...unknownTurn } = laterChunk.turns[1]!;
    const imported = await sdk.importTranscript(context(), { ...bundle, projects: [project, projectB], run: switched, chunks: [{ ...laterChunk, turns: [laterChunk.turns[0]!, unknownTurn] }] }, { importId: "switch", importedAt: 1 });
    const source = imported.events.find((event) => event.kind === "transcript.run-imported")!;
    const own = memoryContext({ audience: "workspace" });
    const input = { id: MEMORY_A, audience: "workspace" as const, source: "transcript", applicability: { kind: "projects" as const, projectIds: [projectB.id] }, evidence: [{ eventId: source.id, runId: run.id, turnId: chunk.turns[0]!.id, projectId: projectB.id }] };
    await expect(sdk.recordMemory(own, stamp("later-project", 100), input)).resolves.toMatchObject({ memory: { evidence: input.evidence } });
    await expect(sdk.recordMemory(own, stamp("wrong-project", 101), { ...input, id: MEMORY_B, evidence: [{ ...input.evidence[0]!, projectId: project.id }] })).rejects.toThrow("project");
    await expect(sdk.recordMemory(own, stamp("unknown-time", 102), { ...input, id: MEMORY_B, evidence: [{ ...input.evidence[0]!, turnId: "unknown-turn" }] })).rejects.toThrow("project");
  });

  it("imports an immutable bundle and exposes project and run queries", async () => {
    const store = new MemoryStore();
    const sdk = new FoldSdk(store);
    const imported = await sdk.importTranscript(context(), bundle, {
      importId: "import-a",
      importedAt: Date.parse("2026-08-20T13:00:00.000Z"),
    });

    expect(imported.events).toHaveLength(4);
    expect(store.appendManyCount).toBe(1);
    expect(await sdk.transcriptProjects(access())).toEqual([{
      project,
      runCount: 1,
      lastRunAt: run.endedAt,
    }]);
    expect(await sdk.transcriptRuns(access(), { projectId: project.id })).toEqual([run]);
    expect(await sdk.transcriptRun(access(), run.id)).toEqual({
      run,
      artifact,
      projects: [project],
      chunks: [chunk],
    });
  });

  it("makes exact retries no-ops and preserves changed source artifacts as immutable snapshots", async () => {
    const sdk = new FoldSdk(new MemoryStore());
    await sdk.importTranscript(context(), bundle, { importId: "import-a", importedAt: 1 });
    const retry = await sdk.importTranscript(context(), bundle, { importId: "import-b", importedAt: 2 });
    expect(retry.events).toEqual([]);

    const nextArtifact = {
      ...artifact,
      id: "artifact-next",
      sha256: "d".repeat(64),
      byteLength: 200,
    };
    const snapshot = await sdk.importTranscript(context(), {
      ...bundle,
      artifact: nextArtifact,
      run: {
        ...run,
        artifactId: nextArtifact.id,
        counts: { ...run.counts, messages: 3 },
      },
    }, { importId: "import-c", importedAt: 3 });
    expect(snapshot.run).toMatchObject({
      id: `codex:run-a:snapshot:${"d".repeat(16)}`,
      snapshotOfRunId: run.id,
      nativeId: run.nativeId,
      artifactId: nextArtifact.id,
    });
    expect(snapshot.events).toHaveLength(3);
    expect(snapshot.events.every((event) => event.capture.identity?.run === snapshot.run.id)).toBe(true);
    expect(await sdk.transcriptRuns(access())).toHaveLength(2);

    const snapshotRetry = await sdk.importTranscript(context(), {
      ...bundle,
      artifact: nextArtifact,
      run: {
        ...run,
        artifactId: nextArtifact.id,
        counts: { ...run.counts, messages: 3 },
      },
    }, { importId: "import-d", importedAt: 4 });
    expect(snapshotRetry.events).toEqual([]);
    expect(snapshotRetry.run.id).toBe(snapshot.run.id);

    await expect(sdk.importTranscript(context(), {
      ...bundle,
      run: { ...run, counts: { ...run.counts, messages: 3 } },
    }, { importId: "import-e", importedAt: 5 })).rejects.toBeInstanceOf(FoldSdkConflictError);
  });

  it("keeps transcript queries inside the authenticated workspace", async () => {
    const sdk = new FoldSdk(new MemoryStore(true));
    await sdk.importTranscript(context(), bundle, { importId: "import-a", importedAt: 1 });
    expect(await sdk.transcriptProjects(access())).toHaveLength(1);
    expect(await sdk.transcriptProjects(access({ workspaceId: "workspace-2" }))).toEqual([]);
    expect(await sdk.transcriptRun(access({ workspaceId: "workspace-2" }), run.id)).toBeUndefined();
  });

  it("rejects transcript records submitted through a masquerading event", async () => {
    const store = new MemoryStore();
    const sdk = new FoldSdk(store);
    const imported = await sdk.importTranscript(context(), bundle, {
      importId: "import-a",
      importedAt: 1,
    });
    const event = imported.events[0]!;
    await expect(new FoldSdk(new MemoryStore()).append(
      access(),
      { ...event, author: { kind: "human", id: "user-a" } },
    )).rejects.toThrow(/matching ingest-authored record/);
  });
});

it.each(["transcript.artifact-imported", "transcript.chunk-imported"])("checks publication containment of %s independently of read access", async (kind) => {
  const store = new MemoryStore();
  const sdk = new FoldSdk(store);
  const caller = access({ spaces: ["private"] });
  const imported = await sdk.importTranscript(context(), bundle, { importId: "synthetic", importedAt: 1 });
  const anchor = imported.events.find((event) => event.kind === "transcript.run-imported")!;
  expect(await sdk.transcriptRun(caller, run.id, anchor.id)).toMatchObject({ publicationSource: { eventId: anchor.id, scope: anchor.capture.scope } });
  expect(await sdk.transcriptRun(caller, run.id, "wrong-event")).toBeUndefined();
  // Historical imports may have a broadly scoped run pointing at a more restricted dependency.
  const index = store.entries.findIndex(({ event }) => event.kind === kind);
  const entry = store.entries[index]!;
  store.entries[index] = { ...entry, event: { ...entry.event, capture: { ...entry.event.capture,
    scope: { ...entry.event.capture.scope, space: "private" } } } };
  const replay = new FoldSdk(store);
  expect(await replay.transcriptRun(caller, run.id)).toBeDefined();
  expect(await replay.transcriptRun(caller, run.id, anchor.id)).toBeUndefined();
});
