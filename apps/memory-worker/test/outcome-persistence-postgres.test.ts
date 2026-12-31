import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { NativeTranscriptNormalizer, TranscriptBuilder, deliverTranscriptBundle } from "@_89/super-brain-importer";
import { SuperBrainClient } from "@_89/super-brain-client";
import { expect, it, vi } from "vitest";
import { createApiServer, PostgresSdkRegistry, StaticIdentityDirectory } from "../../api/dist/index.js";
import { TranscriptMemoryWorker } from "../src/worker.js";
import { vaultPath } from "../src/vault.js";

const databaseUrl = process.env.FOLD_TEST_DATABASE_URL;

it.skipIf(databaseUrl === undefined)("persists an explicit transcript correction only under its evidenced project after an origin retry", async () => {
  const url = new URL(databaseUrl!);
  if (url.protocol !== "postgresql:" || url.hostname !== "127.0.0.1" || !url.port) throw new Error("Use a disposable loopback PostgreSQL instance");
  const root = await mkdtemp(join(tmpdir(), "outcome-persistence-"));
  const workspaceId = `correction-${randomUUID()}`;
  const registry = new PostgresSdkRegistry({ connectionString: databaseUrl! });
  const identities = new StaticIdentityDirectory({ fixture: { principalId: "worker", workspaces: { [workspaceId]: { role: "admin" } } } });
  const server = createApiServer({ sdks: registry, authenticator: identities, memberships: identities });
  let worker: TranscriptMemoryWorker | undefined;
  try {
    await registry.open();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const client = new SuperBrainClient({ baseUrl, workspaceId, token: "fixture" });
    let now = Date.parse("2026-09-02T00:00:00Z");
    const options = { client, vaultRoot: root, stateRoot: join(root, "jobs"), extractionMode: "outcome-grounded" as const, now: () => now, retryBaseMs: 10 };
    const a = "/synthetic/project-a", b = "/synthetic/project-b";

    async function publish(nativeId: string, removeSegments: boolean) {
      const records = [
        { type: "user", uuid: "initial", cwd: a, timestamp: "2026-09-01T00:00:00Z", message: { content: `Open the first project for ${nativeId}.` } },
        { type: "user", uuid: "next", cwd: b, timestamp: "2026-09-01T00:01:00Z", message: { content: "Review this project instead." } },
        { type: "assistant", message: { id: "proposal", content: [{ type: "text", text: "We could remove the migration check." }] }, timestamp: "2026-09-01T00:01:01Z" },
        { type: "user", uuid: "correction", cwd: b, timestamp: "2026-09-01T00:01:02Z", message: { content: "Wrong approach: preserve the reviewed migration check for this project." } },
      ];
      const bytes = records.map((record) => JSON.stringify(record)).join("\n") + "\n";
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      const decoder = new NativeTranscriptNormalizer("claude-code", nativeId, { parserVersion: "1" });
      const builder = new TranscriptBuilder("claude-code", nativeId);
      records.forEach((record) => builder.consume(decoder.push(record)));
      const built = builder.finish({ id: `artifact-${sha256}`, source: "claude-code", sha256, storedSha256: sha256,
        sourcePathHash: "a".repeat(64), byteLength: Buffer.byteLength(bytes), mediaType: "application/x-ndjson",
        parser: { id: "claude-jsonl", version: "1" }, contentPolicy: "redacted", stored: true, redactionCount: 0 });
      expect(built.run.segments.map(({ cwd }) => cwd)).toEqual([a, b]);
      const projectA = built.projects.find(({ roots }) => roots.includes(a))!.id;
      const projectB = built.projects.find(({ roots }) => roots.includes(b))!.id;
      expect(projectA).not.toBe(projectB);
      expect(built.run.projectId).toBe(projectA);
      const bundle = removeSegments ? { ...built, run: { ...built.run, segments: [] } } : built;
      const path = vaultPath(root, bundle.run, false, bundle.artifact)!;
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, bytes);
      expect((await deliverTranscriptBundle(bundle, { apiUrl: baseUrl, workspaceId, bearerToken: "fixture" })).imported).toBe(true);
      const entries = await client.listEvents();
      const publication = entries.find(({ event }) => event.kind === "transcript.run-imported" && event.capture.identity?.run === bundle.run.id);
      expect(publication?.status).toBe("canon");
      const eventId = publication!.event.id;
      expect((await client.transcriptRun(bundle.run.id, { publicationEventId: eventId }))?.run).toEqual(bundle.run);
      // This slice starts from a fully imported run, not a clock older than the chunk events.
      now = Math.max(now, ...entries.map(({ event }) => event.at.t)) + 1;
      return { bundle, eventId, projectB };
    }

    const { bundle, eventId, projectB } = await publish("with-owned-segments", false);
    const turns = bundle.chunks.flatMap(({ turns }) => turns);
    expect(turns.map(({ nativeId }) => nativeId)).toEqual(["initial", "next", "correction"]);
    const expected = turns.slice(1).map(({ id: turnId }) => ({ eventId, runId: bundle.run.id, turnId, projectId: projectB, relation: "supports" }));
    // Fail only the first proposal-origin read; subsequent reads use the actual API and database.
    const origins = vi.spyOn(client, "transcriptEvidenceOrigins").mockRejectedValueOnce(new Error("fixture: transient proposal origin read"));
    const warnings: string[] = [];
    worker = new TranscriptMemoryWorker({ ...options, reportWarning: (warning) => warnings.push(warning) });
    const preview = await worker.extractRun(bundle.run, eventId);
    expect(preview.skippedReason, "fixture must be readable").toBeUndefined();
    expect(preview.candidates).toMatchObject([{ evidence: expected }]);
    expect((await worker.processRun(bundle.run, eventId, true)).proposed).toBe(0);
    expect(origins, warnings.join("; ")).toHaveBeenCalledExactlyOnceWith(expected);
    expect(await worker.coverage()).toMatchObject({ retry: 1, byKind: { propose: 1 } });
    expect.soft(await client.memoryCandidates(), "a retryable origin failure must not commit the proposal").toEqual([]);
    expect(await worker.drainJobs()).toEqual({ proposed: 0, promoted: 0 });
    await worker.close();

    now += 10;
    worker = new TranscriptMemoryWorker(options);
    expect.soft(await worker.drainJobs(), "the recovered attempt must count its one committed proposal").toEqual({ proposed: 1, promoted: 0 });
    expect(origins).toHaveBeenCalledTimes(2);
    expect(origins).toHaveBeenNthCalledWith(2, expected);
    await expect(origins.mock.results[1]!.value).resolves.toMatchObject(expected.map((reference) => ({ reference, verified: true })));
    const [view, ...extra] = await client.memoryCandidates();
    expect(extra).toEqual([]);
    expect(view?.status).toBe("proposed");
    expect(view?.candidate).toMatchObject({ source: "outcome-transcript-user-correction", projectIds: [projectB],
      applicability: { kind: "projects", projectIds: [projectB] } });
    expect(view?.candidate.evidence).toEqual(expected);
    expect((await client.listEvents({ kinds: ["memory.candidate-proposed"] })).map(({ event }) => event.id)).toHaveLength(1);
    expect(await worker.drainJobs()).toEqual({ proposed: 0, promoted: 0 });
    expect(await worker.coverage()).toMatchObject({ completed: 2, pending: 0, retry: 0 });

    const unowned = await publish("without-segments", true);
    expect.soft((await worker.processRun(unowned.bundle.run, unowned.eventId, true)).proposed,
      "without durable segments, an observed switch must not inherit the run's project A").toBe(0);
    const persisted = await client.memoryCandidates();
    expect.soft(persisted.map(({ candidate }) => candidate.projectIds), "persisted projects must contain B only").toEqual([[projectB]]);
    expect.soft(persisted, "the segmentless run must not add a candidate or alter the existing evidence").toEqual([view]);
    expect.soft(await client.listEvents({ kinds: ["memory.candidate-proposed"] })).toHaveLength(1);
  } finally {
    await worker?.close();
    if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    await registry.close();
    await rm(root, { recursive: true, force: true });
  }
}, 15_000);
