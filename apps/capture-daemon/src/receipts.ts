import { PrivateRootSealedError, withPrivateRootWrite, withPrivateRootWrites } from "@_89/super-brain-importer";
import { CaptureIngressJournal } from "./ingress.js";
import { createHash, randomUUID } from "node:crypto";
import { chmod, link, mkdir, open, readFile, readdir, rename, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { decryptVaultLine, encryptVaultLine, ensureVaultKey, readVaultKey, redactJsonValue } from "@_89/super-brain-importer";
import { readBoundedPrivateText, secureDirectory, syncPrivateDirectory } from "./storage.js";
import { trajectoryInputSchema } from "@_89/fold-trajectory";
import type { CaptureEngine } from "./capture.js";
import type { CaptureConfig, CaptureState, HookAuthority, HookSource, SpoolJob, VaultArtifact } from "./types.js";

export interface CaptureAcknowledgement { readonly accepted: true; readonly receiptId: string; readonly artifactId?: string; readonly deferred?: true }

export interface HookOccurrence {
  readonly version: 1;
  readonly id: string;
  readonly source: HookSource;
  readonly occurredAt: string;
  readonly payload: Record<string, unknown>;
  readonly endpoint: "/hook" | "/checkpoint" | "/decision";
}
export interface CaptureReceipt {
  readonly version: 1;
  readonly occurrence: HookOccurrence;
  readonly tenant?: { readonly organizationId: string; readonly workspaceId: string; readonly sensorId?: string };
  readonly fingerprint: string;
  readonly receivedAt: string;
  readonly artifact: VaultArtifact;
  readonly authority?: HookAuthority;
  readonly status: "accepted" | "prepared" | "completed" | "rejected";
  readonly eventDigests?: Readonly<Record<string, string>>;
  readonly trajectoryWitnesses?: Readonly<Record<string, {
    readonly digest: string;
    readonly privateRevisionBinding?: Extract<SpoolJob, { kind: "trajectory" }>["privateRevisionBinding"];
  }>>;
  readonly prepared?: {
    readonly state: CaptureState;
    readonly jobs: readonly SpoolJob[];
    /** Absent on older commits, which contain every session's complete step journal. */
    readonly changedSessionKeys?: readonly string[];
  };
  readonly failure?: { readonly attempts: number; readonly lastAttemptAt: string; readonly message: string };
}

/** Atomic, synced, encrypted files. Exclusive publication handles concurrent relay processes. */
async function writeProtected(path: string, value: unknown, key: Uint8Array, exclusive = false, batch = false): Promise<boolean> {
  if (!batch) await secureDirectory(dirname(path));
  const temporary = `${path}.${randomUUID()}.tmp`;
  const file = await open(temporary, "wx", 0o600);
  try {
    await file.writeFile(`${encryptVaultLine(JSON.stringify(value), key)}\n`, "utf8");
    await file.sync();
    await file.close();
    if (exclusive) {
      try { await link(temporary, path); } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
        throw error;
      }
    } else await rename(temporary, path);
    if (!batch) await syncPrivateDirectory(dirname(path));
    return true;
  } finally {
    await file.close().catch(() => undefined);
    await unlink(temporary).catch(() => undefined);
  }
}

export function capturedEventDigest(value: unknown): string {
  return hash(JSON.stringify(value, (_key, item: unknown) => item !== null && typeof item === "object" && !Array.isArray(item)
    ? Object.fromEntries(Object.entries(item).sort(([left], [right]) => left.localeCompare(right))) : item));
}

export function capturedTrajectoryCommandDigest(command: { readonly input: unknown; readonly captureIdentity: Readonly<Record<string, string>>; readonly runStamp: Extract<SpoolJob, { kind: "trajectory" }>["runStamp"] }): string {
  return capturedEventDigest({ input: trajectoryInputSchema.parse(command.input), captureIdentity: command.captureIdentity, runStamp: command.runStamp });
}

const hash = (value: string): string => createHash("sha256").update(value).digest("hex");
const filename = (id: string): string => `${hash(id)}.json.enc`;

/** Normalize encrypted legacy envelopes lazily; their original bytes remain available for audit. */
export function legacyHookOccurrence(item: Record<string, unknown>, retainEncryptedReasoning: boolean): HookOccurrence {
  if (item.version !== 1 || typeof item.id !== "string" || !/^[a-zA-Z0-9-]{1,180}$/.test(item.id) ||
      typeof item.receivedAt !== "string" || !Number.isFinite(Date.parse(item.receivedAt)) ||
      !["claude-code", "codex", "hermes", "unknown"].includes(String(item.source)) ||
      item.payload === null || typeof item.payload !== "object" || Array.isArray(item.payload)) throw new Error("Invalid legacy inbox record");
  return { version: 1, id: `legacy-inbox:${item.id}`, source: item.source as HookSource,
    occurredAt: item.receivedAt, endpoint: "/hook",
    payload: redactJsonValue(item.payload, { retainEncryptedContent: retainEncryptedReasoning }).value as Record<string, unknown> };
}

export async function receiptEncryptionKey(config: CaptureConfig): Promise<Uint8Array> {
  if (config.vaultKeyPath !== undefined) return readVaultKey(config.vaultKeyPath);
  const path = join(config.stateRoot, "receipts.key");
  try { return await readVaultKey(path); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  return withPrivateRootWrite(config.stateRoot, "capture", async () => (await ensureVaultKey(path)).key);
}

export class HookOutbox {
  private readonly root: string;
  private readonly index = new Map<string, { id: string; occurredAt: string }>();
  /** Occurrences the daemon refused this run. They stay durable but must not fill every bounded batch. */
  private readonly refused = new Set<string>();
  constructor(private readonly stateRoot: string, private readonly key: Uint8Array, private readonly retainEncryptedReasoning = false) { this.root = join(stateRoot, "receipts", "sender"); }
  async persist(source: HookSource, payload: Record<string, unknown>, endpoint: HookOccurrence["endpoint"] = "/hook", id: string = randomUUID()): Promise<HookOccurrence> {
    const occurrence: HookOccurrence = { version: 1, id, source, endpoint, occurredAt: new Date().toISOString(),
      payload: redactJsonValue(payload, { retainEncryptedContent: this.retainEncryptedReasoning }).value as Record<string, unknown> };
    const journal = new CaptureIngressJournal(this.stateRoot,this.key);
    try {
      return await withPrivateRootWrite(this.stateRoot,"hook-relay",async()=>{
        const deferred = (await journal.pending("sender")).find(record=>record.occurrence.id===id);
        const protectedOccurrence = deferred?.occurrence ?? occurrence;
        if (JSON.stringify([protectedOccurrence.source,protectedOccurrence.endpoint,protectedOccurrence.payload]) !== JSON.stringify([source,endpoint,occurrence.payload])) throw new TypeError("receipt ID was reused for a different occurrence");
        const path = join(this.root, filename(id));
        if (await writeProtected(path, protectedOccurrence, this.key, true)) return protectedOccurrence;
        const existing = await this.read(path);
        if (JSON.stringify([existing.source, existing.endpoint, existing.payload]) !== JSON.stringify([source, endpoint, occurrence.payload])) throw new TypeError("receipt ID was reused for a different occurrence");
        return existing;
      });
    } catch(error) {
      if (!(error instanceof PrivateRootSealedError)) throw error;
      return (await journal.append({version:1,kind:"sender",occurrence})).occurrence;
    }
  }

  private async read(path: string): Promise<HookOccurrence> {
    const value = JSON.parse(decryptVaultLine((await readFile(path, "utf8")).trim(), this.key)) as Record<string, unknown>;
    return value.endpoint === undefined ? legacyHookOccurrence(value, this.retainEncryptedReasoning) : value as unknown as HookOccurrence;
  }
  /** Import a validated occurrence without replacing its original timestamp or identity. */
  async importOccurrence(occurrence: HookOccurrence): Promise<void> {
    return this.withImportWriter(publish => publish([occurrence]));
  }
  /** Enroll one bounded import operation, rather than rechecking filesystem fences for every record. */
  async withImportWriter(work: (publish: (occurrences: readonly HookOccurrence[], encryptedLegacyPaths?: ReadonlyMap<string, string>) => Promise<void>) => Promise<void>): Promise<void> {
    await withPrivateRootWrite(this.stateRoot, "hook-relay", async () => {
      await secureDirectory(this.root);
      await work(async (occurrences, encryptedLegacyPaths) => {
        if (occurrences.length > 64) throw new TypeError("receipt import batch exceeds 64 occurrences");
        const results = await Promise.allSettled(occurrences.map(async occurrence => {
          const path = join(this.root, filename(occurrence.id));
          const legacyPath = encryptedLegacyPaths?.get(occurrence.id);
          if (legacyPath !== undefined) {
            // Existing inbox files are already durable and encrypted with this vault key.
            // Linking avoids rewriting gigabytes; the directory sync below commits publication.
            try { await link(legacyPath, path); return; }
            catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
            if (JSON.stringify(await this.read(path)) !== JSON.stringify(occurrence)) throw new Error("imported receipt conflicts with existing occurrence");
            return;
          }
          if (!await writeProtected(path, occurrence, this.key, true, true)) {
            if (JSON.stringify(await this.read(path)) !== JSON.stringify(occurrence)) throw new Error("imported receipt conflicts with existing occurrence");
          }
        }));
        await syncPrivateDirectory(this.root);
        const failed = results.find(result => result.status === "rejected");
        if (failed?.status === "rejected") throw failed.reason;
      });
    });
  }
  async pending(limit = 50): Promise<readonly HookOccurrence[]> {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new TypeError("outbox limit must be a positive integer");
    let names: string[];
    try { names = await readdir(this.root); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") names = []; else throw error; }
    const present = new Set(names.filter(name => name.endsWith(".json.enc")));
    for (const name of this.index.keys()) if (!present.has(name)) this.index.delete(name);
    // Keep only ordering metadata, never the entire backlog's decrypted payloads.
    const unindexed = [...present].filter(name => !this.index.has(name));
    for (let offset = 0; offset < unindexed.length; offset += 32) {
      await Promise.all(unindexed.slice(offset, offset + 32).map(async name => {
        try { const value = await this.read(join(this.root, name)); this.index.set(name, { id: value.id, occurredAt: value.occurredAt }); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      }));
    }
    const deferred = await new CaptureIngressJournal(this.stateRoot,this.key).pending("sender");
    const merged = new Map<string, { id: string; occurredAt: string; name?: string; occurrence?: HookOccurrence }>();
    for (const { occurrence } of deferred) merged.set(occurrence.id, { ...occurrence, occurrence });
    for (const [name, meta] of this.index) merged.set(meta.id, { ...meta, name });
    const selected = [...merged.values()].sort((a, b) => Number(this.refused.has(a.id)) - Number(this.refused.has(b.id)) || a.occurredAt.localeCompare(b.occurredAt) || a.id.localeCompare(b.id)).slice(0, limit);
    const values: HookOccurrence[] = [];
    for (const item of selected) {
      try { values.push(item.name === undefined ? item.occurrence! : await this.read(join(this.root, item.name))); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    }
    return values;
  }
  async snapshot(): Promise<{ pendingHooks: number }> {
    const names = await readdir(this.root).catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return []; throw error; });
    return { pendingHooks: names.filter(name => name.endsWith(".json.enc")).length };
  }
  /** Retry a refused occurrence only after everything that has not been refused. */
  refuse(id: string): void { this.refused.add(id); }
  async acknowledge(id: string): Promise<void> {
    return withPrivateRootWrite(this.stateRoot,"hook-relay",async()=>{
      try { await unlink(join(this.root, filename(id))); await syncPrivateDirectory(this.root); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      this.index.delete(filename(id));
      this.refused.delete(id);
      const journal = new CaptureIngressJournal(this.stateRoot,this.key);
      for (const record of await journal.pending("sender")) if(record.occurrence.id===id) await journal.acknowledge(record);
    });
  }
}

export async function deliverOccurrence(config: CaptureConfig, outbox: HookOutbox, occurrence: HookOccurrence, fetchImpl = fetch): Promise<void> {
  const response = await fetchImpl(`http://${config.bindHost}:${config.port}${occurrence.endpoint}`, {
    method: "POST", headers: { "content-type": "application/json", "x-agent-source": occurrence.source,
      "x-super-brain-receipt-id": occurrence.id, "x-super-brain-occurred-at": occurrence.occurredAt,
      ...(occurrence.endpoint === "/decision" ? { "x-super-brain-operator-token": config.operatorToken } : { "x-super-brain-hook-token": config.hookToken }) },
    body: JSON.stringify(occurrence.payload), signal: AbortSignal.timeout(2_000),
  });
  if (response.status >= 400 && response.status < 500) outbox.refuse(occurrence.id);
  if (!response.ok) throw new Error(`capture daemon rejected receipt with HTTP ${response.status}`);
  const result = await response.json() as { accepted?: unknown; receiptId?: unknown };
  if (result.accepted !== true || result.receiptId !== occurrence.id) throw new Error("capture acknowledgement does not match durable receipt");
  await outbox.acknowledge(occurrence.id);
}

/** Receiver write-ahead records stay until explicit retention maintenance; retries never depend on a time window. */
export class CaptureReceiptQueue {
  private readonly root: string;
  private acceptanceChain: Promise<unknown> = Promise.resolve();
  private processing: Promise<void> | undefined;
  private lastError: string | undefined;
  private lastEventTime = -1;
  private initialization: Promise<void> | undefined;
  private readonly failedReceiptFiles = new Set<string>();
  constructor(private readonly engine: CaptureEngine, private readonly key: Uint8Array) { this.root = join(engine.config.stateRoot, "receipts", "receiver"); }
  private path(id: string): string { return join(this.root, filename(id)); }
  private async read(id: string): Promise<CaptureReceipt | undefined> {
    for (const path of [this.path(id), join(this.root, "completed", filename(id)), join(this.root, "rejected", filename(id))]) {
      try { return JSON.parse(decryptVaultLine((await readFile(path, "utf8")).trim(), this.key)) as CaptureReceipt; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    }
    return undefined;
  }
  async list(): Promise<readonly CaptureReceipt[]> {
    let names: string[];
    try { names = await readdir(this.root); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
    const receipts = await Promise.all(names.filter((name) => name.endsWith(".json.enc")).map(async (name) =>
      JSON.parse(decryptVaultLine((await readFile(join(this.root, name), "utf8")).trim(), this.key)) as CaptureReceipt));
    const pending: CaptureReceipt[] = [];
    for (const receipt of receipts) {
      try {
        await readFile(join(this.root, "completed", filename(receipt.occurrence.id)), "utf8");
        // Completed duplicates are harmless and are retained until a fenced drain removes them.
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        pending.push(receipt);
      }
    }
    return pending.sort((a, b) => a.artifact.eventTime - b.artifact.eventTime || a.occurrence.id.localeCompare(b.occurrence.id));
  }
  initialize(): Promise<void> {
    return this.initialization ??= this.list().then((receipts) => {
      this.lastEventTime = this.engine.eventWatermark();
      for (const receipt of receipts) {
        this.lastEventTime = Math.max(this.lastEventTime, receipt.artifact.eventTime);
        if (receipt.failure !== undefined) this.failedReceiptFiles.add(filename(receipt.occurrence.id));
      }
    });
  }
  private async acceptNow(occurrence: HookOccurrence, authority?: HookAuthority, originalReceivedAt?: string): Promise<CaptureAcknowledgement> {
      await this.initialize();
      if (occurrence.id.length === 0 || occurrence.id.length > 200) throw new TypeError("receipt ID must contain 1 to 200 characters");
      const protectedPayload = redactJsonValue(occurrence.payload, { retainEncryptedContent: this.engine.config.reasoningPolicy === "include" && this.engine.config.retainEncryptedReasoning }).value as Record<string, unknown>;
      const fingerprint = hash(JSON.stringify([occurrence.source, occurrence.endpoint, protectedPayload, authority?.kind, authority?.principalId]));
      const existing = await this.read(occurrence.id);
      if (existing !== undefined) {
        if (existing.fingerprint !== fingerprint) throw new TypeError("receipt ID was reused for different evidence or authority");
        return { accepted: true as const, receiptId: occurrence.id, artifactId: existing.artifact.id };
      }
      const receivedAt = originalReceivedAt ?? new Date().toISOString();
      this.lastEventTime = Math.max(Date.now(), this.lastEventTime + 1, this.engine.eventWatermark() + 1);
      const artifact = await this.engine.vault.store(occurrence.source, protectedPayload, this.lastEventTime, { receiptId: occurrence.id, ...(authority === undefined ? {} : { authority }) });
      const receipt: CaptureReceipt = { version: 1, tenant: { organizationId: this.engine.config.organizationId, workspaceId: this.engine.config.workspaceId, sensorId: this.engine.config.sensorId }, occurrence: { ...occurrence, payload: protectedPayload }, fingerprint,
        receivedAt, artifact, status: "accepted", ...(authority === undefined ? {} : { authority }) };
      await writeProtected(this.path(occurrence.id), receipt, this.key, true);
      return { accepted: true as const, receiptId: occurrence.id, artifactId: artifact.id };
  }
  private async reconcileInternal(): Promise<void> {
    const journal = new CaptureIngressJournal(this.engine.config.stateRoot,this.key);
    for (const record of await journal.pending("receiver")) {
      const config=this.engine.config;
      if(record.tenant?.organizationId!==config.organizationId || record.tenant.workspaceId!==config.workspaceId || record.tenant.sensorId!==config.sensorId) throw new Error("Deferred ingress belongs to a different capture tenant");
      await this.acceptNow(record.occurrence,record.authority,record.receivedAt);
      await journal.acknowledge(record);
    }
  }
  accept(occurrence: HookOccurrence, authority?: HookAuthority): Promise<CaptureAcknowledgement> {
    const receivedAt = new Date().toISOString();
    const operation = this.acceptanceChain.then(async()=>{
      const config=this.engine.config;
      if (occurrence.id.length === 0 || occurrence.id.length > 200) throw new TypeError("receipt ID must contain 1 to 200 characters");
      const protectedOccurrence = {...occurrence,payload:redactJsonValue(occurrence.payload,{retainEncryptedContent:config.reasoningPolicy==="include"&&config.retainEncryptedReasoning}).value as Record<string,unknown>};
      try {
        return await withPrivateRootWrites([config.stateRoot,config.vaultRoot],"capture",async()=>{
          await this.reconcileInternal();
          return this.acceptNow(protectedOccurrence,authority,receivedAt);
        });
      } catch(error) {
        if(!(error instanceof PrivateRootSealedError))throw error;
        const existing=await this.read(occurrence.id);
        const fingerprint=hash(JSON.stringify([occurrence.source,occurrence.endpoint,protectedOccurrence.payload,authority?.kind,authority?.principalId]));
        if(existing!==undefined){if(existing.fingerprint!==fingerprint)throw new TypeError("receipt ID was reused for different evidence or authority");return {accepted:true as const,receiptId:occurrence.id,artifactId:existing.artifact.id};}
        await new CaptureIngressJournal(config.stateRoot,this.key).append({version:1,kind:"receiver",occurrence:protectedOccurrence,receivedAt,tenant:{organizationId:config.organizationId,workspaceId:config.workspaceId,sensorId:config.sensorId},...(authority===undefined?{}:{authority})});
        return {accepted:true as const,receiptId:occurrence.id,deferred:true as const};
      }
    });
    this.acceptanceChain=operation.catch(()=>undefined);
    return operation;
  }
  private async reconcileDeferred(): Promise<void> {
    const operation=this.acceptanceChain.then(()=>withPrivateRootWrites([this.engine.config.stateRoot,this.engine.config.vaultRoot],"capture",()=>this.reconcileInternal()));
    this.acceptanceChain=operation.catch(()=>undefined);
    await operation;
  }

  start(): void {
    if (this.processing === undefined) this.processing = this.drain().catch((error: unknown) => {
      this.lastError = error instanceof Error ? error.message : "receipt queue unavailable";
    }).finally(() => { this.processing = undefined; });
  }
  async snapshot(): Promise<{ accepted: number; completed: number; rejected: number; failed: number; lastError?: string }> {
    await this.initialize();
    const names = async (path: string) => (await readdir(path).catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return []; throw error; })).filter(name => name.endsWith(".json.enc"));
    const [pending, completed, rejected] = await Promise.all([names(this.root), names(join(this.root, "completed")), names(join(this.root, "rejected"))]);
    const completedNames = new Set(completed);
    const accepted = pending.filter(name => !completedNames.has(name));
    // Prepared receipts contain full commit state. Health checks and replay backpressure
    // must never decrypt that state just to count queue entries.
    return { accepted: accepted.length, completed: completed.length, rejected: rejected.length,
      failed: accepted.filter(name => this.failedReceiptFiles.has(name)).length, ...(this.lastError === undefined ? {} : { lastError: this.lastError }) };
  }
  async restorePrepared(): Promise<void> {
    for (const receipt of await this.list()) {
      this.lastEventTime = Math.max(this.lastEventTime, receipt.artifact.eventTime);
      if (receipt.status !== "prepared") continue;
      await this.engine.processReceipt(receipt, async () => { throw new Error("prepared receipt has no commit record"); });
      await this.complete(receipt);
    }
  }
  private async complete(receipt: CaptureReceipt): Promise<void> {
    const latest = receipt.prepared === undefined ? await this.read(receipt.occurrence.id) ?? receipt : receipt;
    const { prepared, failure: _failure, ...completed } = latest;
    const eventDigests = Object.fromEntries((prepared?.jobs ?? []).flatMap((job) => job.kind === "event" ? [[job.event.id, capturedEventDigest(job.event)]] : []));
    const trajectoryWitnesses = Object.fromEntries((prepared?.jobs ?? []).flatMap((job) => job.kind === "trajectory" ? [[job.runStamp.id, {
      digest: capturedTrajectoryCommandDigest(job), ...(job.privateRevisionBinding === undefined ? {} : { privateRevisionBinding: job.privateRevisionBinding }),
    }]] : []));
    await writeProtected(join(this.root, "completed", filename(receipt.occurrence.id)), {
      ...completed, eventDigests, trajectoryWitnesses, occurrence: { ...completed.occurrence, payload: {} }, status: "completed",
    }, this.key);
    await unlink(this.path(receipt.occurrence.id));
    this.failedReceiptFiles.delete(filename(receipt.occurrence.id));
    await syncPrivateDirectory(this.root);
  }
  async idle(): Promise<void> { await this.processing; }
  async drain(): Promise<void> {
    await this.reconcileDeferred();
    return withPrivateRootWrites([this.engine.config.stateRoot,this.engine.config.vaultRoot],"capture",async()=>{
    const receipts = await this.list();
    for (const receipt of receipts) {
      this.lastEventTime = Math.max(this.lastEventTime, receipt.artifact.eventTime);
      if (receipt.status === "completed") continue;
      try {
        await this.engine.processReceipt(receipt, async (prepared) => {
          await writeProtected(this.path(receipt.occurrence.id), { ...receipt, status: "prepared", prepared }, this.key);
        });
        await this.complete(receipt);
      } catch (error) {
        const latest = await this.read(receipt.occurrence.id) ?? receipt;
        await writeProtected(this.path(receipt.occurrence.id), { ...latest, failure: { attempts: (latest.failure?.attempts ?? 0) + 1,
          lastAttemptAt: new Date().toISOString(), message: error instanceof Error ? error.message.slice(0, 300) : "capture processing failed" } }, this.key);
        this.failedReceiptFiles.add(filename(receipt.occurrence.id));
        if (error instanceof TypeError && latest.status === "accepted") {
          const rejected = await this.read(receipt.occurrence.id);
          await writeProtected(join(this.root, "rejected", filename(receipt.occurrence.id)), { ...rejected, status: "rejected" }, this.key);
          await unlink(this.path(receipt.occurrence.id));
          this.failedReceiptFiles.delete(filename(receipt.occurrence.id));
          await syncPrivateDirectory(this.root);
          continue;
        }
        // Preserve capture order across retryable pre-commit failures as well as prepared commits.
        break;
      }
    }
    });
  }
}

/** Read only authenticated completion witnesses. Plain JSON at an .enc path is not evidence. */
export async function readCompletedCaptureReceipt(options: {
  readonly stateRoot: string;
  readonly receiptId: string;
  readonly encryptionKey: Uint8Array;
}): Promise<CaptureReceipt | undefined> {
  let encrypted: string;
  try { encrypted = (await readBoundedPrivateText(join(options.stateRoot, "receipts", "receiver", "completed", filename(options.receiptId)), 16 * 1024 * 1024)).trim(); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
  const envelope = JSON.parse(encrypted) as { $superBrainEncrypted?: unknown };
  if (envelope.$superBrainEncrypted !== 1) throw new TypeError("capture witness is not authenticated encrypted evidence");
  const receipt = JSON.parse(decryptVaultLine(encrypted, options.encryptionKey)) as CaptureReceipt;
  if (receipt.version !== 1 || receipt.status !== "completed" || receipt.occurrence?.id !== options.receiptId) throw new TypeError("capture witness receipt identity is invalid");
  return receipt;
}
