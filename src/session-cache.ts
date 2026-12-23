import { createHash, randomUUID } from "node:crypto";
import { constants as fsConstants, type Stats } from "node:fs";
import { chmod, lstat, mkdir, open, readFile, readdir, rename, rmdir, unlink } from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import type { CompactionReport, ContextHandoff, HandoffEntry, TokenUsage } from "@windline/sdk";

const DEFAULT_TTL_DAYS = 30;
const MAX_TTL_DAYS = 365;
const MAX_RECORD_BYTES = 16 * 1024 * 1024;
const MAX_SEEN = 100_000;
const MAX_LIST = 20_000;
const MAX_STRING = 1_048_576;
const LOCK_WAIT_MS = 30_000;
const LOCK_RETRY_MS = 25;
const LOCK_STALE_MS = 2 * 60_000;
const PRUNE_INTERVAL_MS = 5 * 60_000;
const PRUNE_CONCURRENCY = 8;
const lastPruneAt = new Map<string, number>();

export type SessionRecord = {
  dbPath: string;
  nativeId?: string;
  compatibility: string;
  model: string;
  effort?: string;
  systemPromptHash: string;
  toolsHash: string;
  seen: { id: string; hash: string }[];
  served: string[];
  compactions: CompactionReport[];
  contextTokens?: number;
  contextWindow?: number;
  lastSeenEntryId?: string;
  awaitingCompactionMarker?: boolean;
  importedSummaryId?: string;
  pending?: string;
  updatedAt: number;
};

/** Disk-backed cache whose paths are derived from digests, never from session ids. */
export class SessionCache {
  readonly dataDir: string;
  readonly sessionsDir: string;
  private readonly ttlMs: number;
  private exclusiveDepth = 0;

  constructor(dataDir: string, ttlDays = DEFAULT_TTL_DAYS) {
    if (typeof dataDir !== "string" || !dataDir.trim()) throw new TypeError("Session cache dataDir must be a non-empty path.");
    if (!Number.isFinite(ttlDays) || ttlDays < 1 || ttlDays > MAX_TTL_DAYS) {
      throw new RangeError(`Session cache ttlDays must be between 1 and ${MAX_TTL_DAYS}.`);
    }
    this.dataDir = resolve(dataDir);
    this.sessionsDir = join(this.dataDir, "sessions");
    this.ttlMs = ttlDays * 24 * 60 * 60 * 1000;
  }

  async initialize(): Promise<void> {
    await mkdir(this.dataDir, { recursive: true, mode: 0o700 });
    await assertNoSymlinkAncestors(this.dataDir);
    const dataStat = await lstat(this.dataDir);
    if (dataStat.isSymbolicLink() || !dataStat.isDirectory()) throw unsafe("Session cache directories must not be symbolic links.");
    if ((dataStat.mode & 0o077) !== 0) await chmod(this.dataDir, 0o700);
    await ensurePrivateDirectory(this.sessionsDir);
    await Promise.all([
      ensurePrivateDirectory(join(this.sessionsDir, "records")),
      ensurePrivateDirectory(join(this.sessionsDir, "native")),
      ensurePrivateDirectory(join(this.sessionsDir, "locks")),
    ]);
  }

  private async ensureInitialized(): Promise<void> {
    if (this.exclusiveDepth === 0) await this.initialize();
  }

  async runExclusive<T>(key: string, fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    await this.initialize();
    const lockPath = this.lockPath(key);
    const handle = await this.acquire(lockPath, signal);
    this.exclusiveDepth += 1;
    try {
      await this.prune(key);
      return await fn();
    } finally {
      this.exclusiveDepth -= 1;
      await releaseLock(lockPath, handle);
    }
  }

  async get(key: string): Promise<SessionRecord | undefined> {
    await this.ensureInitialized();
    const path = this.recordPath(key);
    let handle;
    try {
      const linkStat = await lstat(path);
      if (linkStat.isSymbolicLink() || !linkStat.isFile()) throw unsafe("Session cache record is not a regular file.");
      handle = await open(path, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK | (fsConstants.O_NOFOLLOW ?? 0));
      const stat = await handle.stat();
      if (stat.size > MAX_RECORD_BYTES) return undefined;
      const text = await handle.readFile({ encoding: "utf8" });
      const decoded: unknown = JSON.parse(text);
      const record = parseRecord(decoded, this.nativeRoot(key));
      if (!record || record.pending || Date.now() - record.updatedAt > this.ttlMs) return undefined;
      if (!record.nativeId) return undefined;
      await assertNativePath(record.dbPath, this.nativeRoot(key));
      if (!(await regularFileExists(record.dbPath))) return undefined;
      return record;
    } catch (error) {
      if (isUnsafe(error)) throw error;
      if (errorCode(error) === "ENOENT") return undefined;
      return undefined;
    } finally {
      await handle?.close().catch(() => undefined);
    }
  }

  async verifyNativeDb(key: string, dbPath: string): Promise<boolean> {
    try {
      await assertNativePath(dbPath, this.nativeRoot(key));
      return await regularFileExists(dbPath);
    } catch (error) {
      if (isUnsafe(error)) throw error;
      return false;
    }
  }

  async set(key: string, record: SessionRecord): Promise<void> {
    await this.ensureInitialized();
    const safe = parseRecord(record, this.nativeRoot(key));
    if (!safe) throw new TypeError("Invalid session cache record.");
    await assertNativePath(safe.dbPath, this.nativeRoot(key));
    const serialized = JSON.stringify(safe);
    if (Buffer.byteLength(serialized, "utf8") > MAX_RECORD_BYTES) throw new RangeError("Session cache record is too large.");
    const path = this.recordPath(key);
    const existing = await lstat(path).catch(() => undefined);
    if (existing?.isSymbolicLink()) throw unsafe("Session cache record path must not be a symbolic link.");
    if (existing && !existing.isFile()) throw unsafe("Session cache record path must be a regular file.");
    const tempPath = join(dirname(path), `.${basename(path)}.${randomUUID()}.tmp`);
    let handle;
    try {
      handle = await open(tempPath,
        fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | (fsConstants.O_NOFOLLOW ?? 0),
        0o600);
      await handle.writeFile(serialized, "utf8");
      await handle.sync();
      await handle.close();
      handle = undefined;
      await rename(tempPath, path);
    } catch (error) {
      await handle?.close().catch(() => undefined);
      await unlink(tempPath).catch(ignoreMissing);
      throw error;
    }
  }

  // A disposable native database must never own a conversation's files.
  async workspace(key: string, project: string, legacyDb?: string): Promise<string> {
    await this.ensureInitialized();
    this.validateKey(key);
    const root = join(this.dataDir, "workspaces");
    await ensurePrivateDirectory(root);
    const name = createHash("sha256").update(JSON.stringify([key, project])).digest("hex");
    const path = join(root, name);
    if (legacyDb && !(await lstat(path).catch(ignoreMissing))) {
      await assertNativePath(legacyDb, this.nativeRoot(key));
      const legacy = join(dirname(legacyDb), "workspace");
      const old = await lstat(legacy).catch(ignoreMissing);
      if (old) {
        await assertDirectory(legacy);
        await rename(legacy, path);
      }
    }
    await ensurePrivateDirectory(path);
    return path;
  }

  async allocateDbPath(key: string): Promise<string> {
    await this.ensureInitialized();
    const root = this.nativeRoot(key);
    await ensurePrivateDirectory(root);
    const privateDir = join(root, randomUUID());
    await mkdir(privateDir, { mode: 0o700 });
    await assertDirectory(privateDir);
    return join(privateDir, "opencode.db");
  }

  async delete(key: string): Promise<void> {
    await this.ensureInitialized();
    await this.deleteInitialized(key);
  }

  private async deleteInitialized(key: string): Promise<void> {
    await this.removeRecord(key);
    const root = this.nativeRoot(key);
    const stat = await lstat(root).catch(() => undefined);
    if (!stat) return;
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw unsafe("Native session directory is not a private directory.");
    await removeTreeNoSymlinks(root);
  }

  async removeNativePath(key: string, dbPath: string): Promise<void> {
    await this.ensureInitialized();
    await assertNativePath(dbPath, this.nativeRoot(key));
    const privateDir = dirname(dbPath);
    const stat = await lstat(privateDir).catch(() => undefined);
    if (!stat) return;
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw unsafe("Native session path is unsafe.");
    await removeTreeNoSymlinks(privateDir);
  }

  async prune(exceptKey?: string): Promise<void> {
    const now = Date.now();
    const lastPrune = lastPruneAt.get(this.sessionsDir);
    if (lastPrune !== undefined && now - lastPrune < PRUNE_INTERVAL_MS) return;
    await this.ensureInitialized();
    lastPruneAt.set(this.sessionsDir, now);

    const recordsDir = join(this.sessionsDir, "records");
    const recordNames = (await readdir(recordsDir)).filter((name) => /^[a-f0-9]{64}\.json$/.test(name));
    await runBounded(recordNames, PRUNE_CONCURRENCY, async (name) => {
      const key = name.slice(0, -5);
      if (key === exceptKey) return;
      const path = join(recordsDir, name);
      const stat = await lstat(path).catch(() => undefined);
      if (!stat || stat.isSymbolicLink() || !stat.isFile()) return;
      const handle = await this.tryAcquire(this.lockPath(key));
      if (!handle) return;
      try {
        if (await this.recordIsOld(key, path)) await this.deleteInitialized(key);
      } finally {
        await releaseLock(this.lockPath(key), handle);
      }
    });
    const nativeDir = join(this.sessionsDir, "native");
    const nativeNames = (await readdir(nativeDir)).filter((name) => /^[a-f0-9]{64}$/.test(name) && name !== exceptKey);
    await runBounded(nativeNames, PRUNE_CONCURRENCY, async (name) => {
      const path = join(nativeDir, name);
      const stat = await lstat(path).catch(() => undefined);
      if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) return;
      const handle = await this.tryAcquire(this.lockPath(name));
      if (!handle) return;
      try {
        const current = await lstat(path).catch(() => undefined);
        if (!current || current.isSymbolicLink() || !current.isDirectory()) return;
        const lastUsed = await this.nativeTreeMtime(name).catch(() => current.mtimeMs);
        if (Date.now() - lastUsed > this.ttlMs) await removeTreeNoSymlinks(path);
      } finally {
        await releaseLock(this.lockPath(name), handle);
      }
    });
  }

  private async recordIsOld(key: string, path: string): Promise<boolean> {
    const stat = await lstat(path).catch(() => undefined);
    if (!stat || stat.isSymbolicLink() || !stat.isFile()) return false;
    const value = await readRegularJson(path).catch(() => undefined);
    const record = parseRecord(value, this.nativeRoot(key));
    const nativeMtime = await this.nativeTreeMtime(key).catch(() => 0);
    const mostRecent = Math.max(stat.mtimeMs, record?.updatedAt ?? 0, nativeMtime);
    return Date.now() - mostRecent > this.ttlMs || !record;
  }

  private async removeRecord(key: string): Promise<void> {
    const path = this.recordPath(key);
    const stat = await lstat(path).catch(() => undefined);
    if (!stat) return;
    if (stat.isSymbolicLink() || !stat.isFile()) throw unsafe("Session cache record path is unsafe.");
    await unlink(path);
  }

  private recordPath(key: string): string {
    this.validateKey(key);
    return join(this.sessionsDir, "records", `${key}.json`);
  }

  private nativeRoot(key: string): string {
    this.validateKey(key);
    return join(this.sessionsDir, "native", key);
  }

  private lockPath(key: string): string {
    this.validateKey(key);
    return join(this.sessionsDir, "locks", `${key}.lock`);
  }

  private async nativeTreeMtime(key: string): Promise<number> {
    const root = this.nativeRoot(key);
    const stat = await lstat(root).catch(() => undefined);
    if (!stat) return 0;
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw unsafe("Native session directory is unsafe.");
    return newestMtimeNoSymlinks(root);
  }

  private validateKey(key: string): void {
    if (!/^[a-f0-9]{64}$/.test(key)) throw new TypeError("Session cache key must be a SHA-256 digest.");
  }

  private async acquire(path: string, signal?: AbortSignal) {
    const deadline = Date.now() + LOCK_WAIT_MS;
    while (true) {
      if (signal?.aborted) throw inferenceError("cancelled", "Waiting for the OpenCode session lock was cancelled.");
      try {
        return await createLock(path);
      } catch (error) {
        if (errorCode(error) !== "EEXIST") throw error;
        const stat = await lstat(path).catch(() => undefined);
        if (stat?.isSymbolicLink() || stat && !stat.isFile()) throw unsafe("Session lock path is unsafe.");
        if (stat && await this.removeStaleLock(path, stat)) {
          continue;
        }
        if (Date.now() >= deadline) throw inferenceError("provider_unavailable", "The OpenCode session is already being used by another request.", true);
        await new Promise((resolvePromise) => setTimeout(resolvePromise, LOCK_RETRY_MS));
      }
    }
  }

  private async tryAcquire(path: string) {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        return await createLock(path);
      } catch (error) {
        if (errorCode(error) !== "EEXIST") throw error;
        const stat = await lstat(path).catch(() => undefined);
        if (stat?.isSymbolicLink() || stat && !stat.isFile()) throw unsafe("Session lock path is unsafe.");
        if (!stat) continue;
        if (!await this.removeStaleLock(path, stat)) return undefined;
      }
    }
    return undefined;
  }

  private async removeStaleLock(path: string, observed: Stats): Promise<boolean> {
    if (!await lockIsStale(path, observed.mtimeMs)) return false;
    const current = await lstat(path).catch(() => undefined);
    if (!current || current.isSymbolicLink() || !current.isFile() || current.dev !== observed.dev || current.ino !== observed.ino) return false;
    if (!await lockIsStale(path, current.mtimeMs)) return false;
    await unlink(path).catch(ignoreMissing);
    return true;
  }
}

/** Strict history continuity and compaction ownership check for a cached OpenCode session. */
export function canResume(record: SessionRecord, handoff: ContextHandoff, compatibility: string, provider = "windline-opencode"): boolean {
  try {
    if (!validRecordShape(record) || !validHandoff(handoff) || record.pending || !record.nativeId || record.compatibility !== compatibility) return false;
    const leadingMatchesMostRecent = Boolean(handoff.entries[0] && matchesMostRecentCompaction(record, handoff.entries[0]!, provider));
    if (record.awaitingCompactionMarker && !leadingMatchesMostRecent) return false;
    const seenHashById = new Map<string, string>();
    const seenIndexById = new Map<string, number>();
    for (let i = 0; i < record.seen.length; i += 1) {
      const seen = record.seen[i]!;
      seenHashById.set(seen.id, seen.hash);
      seenIndexById.set(seen.id, i);
    }
    if (!compactionsCompatible(record, handoff.entries, provider, seenHashById, leadingMatchesMostRecent)) return false;
    const servedSet = new Set(record.served);
    const positions = new Map<string, { index: number; hash: string }>();
    for (let index = 0; index < handoff.entries.length; index += 1) {
      const entry = handoff.entries[index]!;
      if (positions.has(entry.id)) return false;
      const alreadySeen = seenHashById.get(entry.id) === entry.hash;
      const markerIsExpected = index === 0 && Boolean(record.awaitingCompactionMarker) && leadingMatchesMostRecent;
      if (entry.origin?.provider === provider && !wasServedInSet(servedSet, entry, provider) && !alreadySeen && !markerIsExpected) return false;
      positions.set(entry.id, { index, hash: entry.hash });
    }
    const inputIndex = handoff.input ? (positions.get(handoff.input.fromEntryId)?.index ?? -1) : -1;
    if (handoff.input && inputIndex < 0) return false;

    let compactionBoundaryIndex = -1;
    if (record.awaitingCompactionMarker && leadingMatchesMostRecent && handoff.entries[0]) {
      const part = handoff.entries[0]!.parts.find((item) => item.type === "compaction" && item.provider === provider);
      if (part && part.type === "compaction") {
        compactionBoundaryIndex = seenIndexById.get(part.coversThroughMessageId) ?? -1;
      }
    }

    let previousIndex = -1;
    const seenIds = new Set<string>();
    for (let i = 0; i < record.seen.length; i += 1) {
      const seen = record.seen[i]!;
      if (seenIds.has(seen.id)) return false;
      seenIds.add(seen.id);
      const current = positions.get(seen.id);
      if (!current) {
        if (i <= compactionBoundaryIndex) continue;
        return false;
      }
      if (current.hash !== seen.hash || current.index <= previousIndex) return false;
      previousIndex = current.index;
    }
    if (handoff.input && inputIndex <= previousIndex) return false;
    for (let index = 0; index < previousIndex; index += 1) {
      const entry = handoff.entries[index]!;
      if (seenIds.has(entry.id) || (index === 0 && record.awaitingCompactionMarker && leadingMatchesMostRecent)) continue;
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export interface CompactionHead {
  seen: { id: string; hash: string }[];
  lastSeenEntryId: string;
}

/** Advance a compactable warm session through its own unrecorded output at the current handoff head. */
export function compactionHead(
  record: SessionRecord,
  handoff: ContextHandoff,
  provider = "windline-opencode",
): CompactionHead | undefined {
  if (!record.seen.length || handoff.input || !canResume(record, handoff, record.compatibility, provider)) return undefined;
  const positions = new Map(handoff.entries.map((entry, index) => [entry.id, index]));
  const seenHashById = new Map(record.seen.map((entry) => [entry.id, entry.hash]));
  const servedSet = new Set(record.served);
  const lastSeenIndex = record.seen.reduce((last, item) => {
    return seenHashById.get(item.id) === item.hash ? Math.max(last, positions.get(item.id) ?? -1) : last;
  }, -1);
  for (let index = 0; index < handoff.entries.length; index += 1) {
    const entry = handoff.entries[index]!;
    if (seenHashById.get(entry.id) === entry.hash) continue;
    if (index === 0 && record.awaitingCompactionMarker && matchesMostRecentCompaction(record, entry, provider)) continue;
    if (index <= lastSeenIndex || !isOwnOutputInSet(entry, servedSet, provider)) return undefined;
  }
  const last = handoff.entries.at(-1);
  if (!last) return undefined;
  return {
    seen: handoff.entries.map(({ id, hash }) => ({ id, hash })),
    lastSeenEntryId: last.id,
  };
}

/** Return only the missed canonical entries which a warm session needs to import. */
export function missedHistory(record: SessionRecord, handoff: ContextHandoff, provider = "windline-opencode"): HandoffEntry[] {
  if (!validHandoff(handoff)) return [];
  const prior = entriesBeforeInput(handoff);
  if (!canResume(record, handoff, record.compatibility, provider)) return freshHistory(prior);
  return filterMissed(record, prior, provider);
}

/** Internal fast path when the caller has already verified `canResume(record, handoff, compatibility, provider)`. */
export function missedHistoryForResumed(record: SessionRecord, handoff: ContextHandoff, provider = "windline-opencode"): HandoffEntry[] {
  if (!validHandoff(handoff)) return [];
  return filterMissed(record, entriesBeforeInput(handoff), provider);
}

function filterMissed(record: SessionRecord, prior: HandoffEntry[], provider: string): HandoffEntry[] {
  const seen = new Set(record.seen.map((entry) => entry.id));
  const servedSet = new Set(record.served);
  return prior.filter((entry) => !seen.has(entry.id) && !wasServedInSet(servedSet, entry, provider) &&
    !matchesOwnCompaction(record, entry, provider) && importable(entry));
}

function freshHistory(entries: HandoffEntry[]): HandoffEntry[] {
  let start = 0;
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    if (entries[index]!.kind === "compaction") {
      start = index;
      break;
    }
  }
  return entries.slice(start).filter(importable);
}

function entriesBeforeInput(handoff: ContextHandoff): HandoffEntry[] {
  if (!handoff.input) return handoff.entries;
  const index = handoff.entries.findIndex((entry) => entry.id === handoff.input!.fromEntryId);
  return index < 0 ? [] : handoff.entries.slice(0, index);
}

function compactionsCompatible(
  record: SessionRecord,
  entries: HandoffEntry[],
  provider: string,
  seenHashById: Map<string, string>,
  leadingMatchesMostRecent: boolean,
): boolean {
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]!;
    if (!hasCompactionPart(entry)) continue;
    if (index === 0 && record.awaitingCompactionMarker && leadingMatchesMostRecent) continue;
    if (seenHashById.get(entry.id) !== entry.hash) return false;
    if (matchesOwnCompaction(record, entry, provider)) continue;
    // A rebuilt session has seen the leading summary but did not produce it.
    // Only accept that exact historical boundary, never a new or opaque marker.
    if (index === 0 && record.importedSummaryId === entry.id && record.seen[0]?.id === entry.id && entry.kind === "compaction" &&
        entry.parts.filter(part => part.type === "compaction").length === 1 &&
        entry.parts.some(part => part.type === "compaction" && part.owner === "harness" &&
          part.provider === provider && typeof part.summary === "string" && part.summary.trim().length > 0)) continue;
    return false;
  }
  return true;
}

function matchesOwnCompaction(record: SessionRecord, entry: HandoffEntry, provider: string): boolean {
  return entry.parts.some((part) => part.type === "compaction" && part.owner === "harness" && part.provider === provider &&
    record.compactions.some((report) => report.owner === "harness" && report.provider === provider &&
      report.coversThroughMessageId === part.coversThroughMessageId && (report.summary ?? null) === (part.summary ?? null)));
}

function matchesMostRecentCompaction(record: SessionRecord, entry: HandoffEntry, provider: string): boolean {
  const report = record.compactions.at(-1);
  if (!report || report.owner !== "harness" || report.provider !== provider) return false;
  return entry.parts.some((part) => part.type === "compaction" && part.owner === "harness" && part.provider === provider &&
    report.coversThroughMessageId === part.coversThroughMessageId && (report.summary ?? null) === (part.summary ?? null));
}

function hasCompactionPart(entry: HandoffEntry): boolean {
  return entry.parts.some((part) => part.type === "compaction");
}

function isOwnOutputInSet(entry: HandoffEntry, servedSet: ReadonlySet<string>, provider: string): boolean {
  const hasToolActivity = entry.role === "tool" || entry.parts.some((part) => part.type === "tool_call" || part.type === "tool_result");
  const assistantOrTool = entry.role === "assistant" || entry.role === "tool" || hasToolActivity;
  return entry.kind === "message" && assistantOrTool && wasServedInSet(servedSet, entry, provider);
}

function wasServedInSet(servedSet: ReadonlySet<string>, entry: HandoffEntry, provider: string): boolean {
  if (entry.origin?.provider !== provider) return false;
  if (typeof entry.origin.runId !== "string" || !servedSet.has(entry.origin.runId)) return false;
  return true;
}

function importable(entry: HandoffEntry): boolean {
  return !entry.parts.some((part) => part.type === "compaction") || entry.parts.some((part) =>
    part.type === "compaction" && typeof part.summary === "string" && part.summary.length > 0);
}

function validHandoff(value: unknown): value is ContextHandoff {
  if (!isObject(value) || !Array.isArray(value.entries)) return false;
  const ids = new Set<string>();
  let seq = -Infinity;
  for (const entry of value.entries) {
    if (!isObject(entry) || typeof entry.id !== "string" || !entry.id || typeof entry.hash !== "string" || !entry.hash ||
        typeof entry.seq !== "number" || !Number.isFinite(entry.seq) || entry.seq <= seq || !Array.isArray(entry.parts)) return false;
    if (ids.has(entry.id)) return false;
    ids.add(entry.id);
    seq = entry.seq;
  }
  return true;
}

function parseRecord(value: unknown, root: string): SessionRecord | undefined {
  if (!validRecordShape(value) || !isWithin(value.dbPath, root)) return undefined;
  const privateName = relative(root, value.dbPath).split(sep);
  if (privateName.length !== 2 || !/^[0-9a-f-]{36}$/.test(privateName[0]!) || privateName[1] !== "opencode.db") return undefined;
  if ([value.nativeId, value.compatibility, value.model, value.effort, value.systemPromptHash, value.toolsHash,
    value.lastSeenEntryId, value.pending].some((item) => item !== undefined && item.length > MAX_STRING)) return undefined;
  if (value.seen.some((item) => item.id.length > MAX_STRING || item.hash.length > MAX_STRING) ||
      value.served.some((item) => item.length > MAX_STRING) ||
      value.compactions.some((item) => item.coversThroughMessageId.length > MAX_STRING ||
        (typeof item.summary === "string" && item.summary.length > MAX_STRING))) return undefined;
  return {
    dbPath: value.dbPath,
    ...(value.nativeId ? { nativeId: value.nativeId } : {}),
    compatibility: value.compatibility,
    model: value.model,
    ...(value.effort === undefined ? {} : { effort: value.effort }),
    systemPromptHash: value.systemPromptHash,
    toolsHash: value.toolsHash,
    seen: value.seen.map(({ id, hash }) => ({ id, hash })),
    served: [...value.served],
    compactions: value.compactions.map(copyReport),
    ...(value.contextTokens === undefined ? {} : { contextTokens: value.contextTokens }),
    ...(value.contextWindow === undefined ? {} : { contextWindow: value.contextWindow }),
    ...(value.lastSeenEntryId === undefined ? {} : { lastSeenEntryId: value.lastSeenEntryId }),
    ...(value.awaitingCompactionMarker === undefined ? {} : { awaitingCompactionMarker: value.awaitingCompactionMarker }),
    ...(value.importedSummaryId === undefined ? {} : { importedSummaryId: value.importedSummaryId }),
    ...(value.pending === undefined ? {} : { pending: value.pending }),
    updatedAt: value.updatedAt,
  };
}

function validRecordShape(value: unknown): value is SessionRecord {
  return isObject(value) && typeof value.dbPath === "string" &&
    (value.nativeId === undefined || typeof value.nativeId === "string") &&
    typeof value.compatibility === "string" && typeof value.model === "string" &&
    (value.effort === undefined || typeof value.effort === "string") &&
    typeof value.systemPromptHash === "string" && typeof value.toolsHash === "string" &&
    Array.isArray(value.seen) && value.seen.length <= MAX_SEEN && value.seen.every((item) =>
      isObject(item) && typeof item.id === "string" && typeof item.hash === "string") &&
    Array.isArray(value.served) && value.served.length <= MAX_LIST && value.served.every((item) => typeof item === "string") &&
    Array.isArray(value.compactions) && value.compactions.length <= MAX_LIST && value.compactions.every(isCompactionReport) &&
    optionalFinite(value.contextTokens) && optionalFinite(value.contextWindow) &&
    (value.lastSeenEntryId === undefined || typeof value.lastSeenEntryId === "string") &&
    (value.awaitingCompactionMarker === undefined || typeof value.awaitingCompactionMarker === "boolean") &&
    (value.importedSummaryId === undefined || (typeof value.importedSummaryId === "string" && value.importedSummaryId.length <= MAX_STRING)) &&
    (value.pending === undefined || typeof value.pending === "string") &&
    typeof value.updatedAt === "number" && Number.isFinite(value.updatedAt) && value.updatedAt >= 0;
}

function isCompactionReport(value: unknown): value is CompactionReport {
  return isObject(value) && value.owner === "harness" && value.provider === "windline-opencode" &&
    typeof value.coversThroughMessageId === "string" &&
    (value.summary === undefined || value.summary === null || typeof value.summary === "string") &&
    optionalFinite(value.tokensBefore) && optionalFinite(value.tokensAfter) &&
    (value.usage === undefined || isTokenUsage(value.usage));
}

function copyReport(value: CompactionReport): CompactionReport {
  return {
    owner: "harness",
    provider: "windline-opencode",
    ...(value.ownerPluginId === undefined ? {} : { ownerPluginId: value.ownerPluginId }),
    ...(value.summary === undefined ? {} : { summary: value.summary }),
    coversThroughMessageId: value.coversThroughMessageId,
    ...(value.tokensBefore === undefined ? {} : { tokensBefore: value.tokensBefore }),
    ...(value.tokensAfter === undefined ? {} : { tokensAfter: value.tokensAfter }),
    ...(value.usage === undefined ? {} : { usage: copyUsage(value.usage) }),
  };
}

function isTokenUsage(value: unknown): value is TokenUsage {
  return isObject(value) && finite(value.inputTokens) && finite(value.outputTokens) &&
    optionalFinite(value.reasoningTokens) && optionalFinite(value.cacheReadTokens) &&
    optionalFinite(value.cacheWriteTokens) && optionalFinite(value.contextTokens);
}

function copyUsage(value: TokenUsage): TokenUsage {
  return {
    inputTokens: value.inputTokens,
    outputTokens: value.outputTokens,
    ...(value.reasoningTokens === undefined ? {} : { reasoningTokens: value.reasoningTokens }),
    ...(value.cacheReadTokens === undefined ? {} : { cacheReadTokens: value.cacheReadTokens }),
    ...(value.cacheWriteTokens === undefined ? {} : { cacheWriteTokens: value.cacheWriteTokens }),
    ...(value.contextTokens === undefined ? {} : { contextTokens: value.contextTokens }),
  };
}

function optionalFinite(value: unknown): boolean {
  return value === undefined || finite(value);
}

function finite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

async function assertDirectory(path: string): Promise<void> {
  const stat = await lstat(path);
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw unsafe("Session cache directories must not be symbolic links.");
}

async function ensurePrivateDirectory(path: string): Promise<void> {
  await mkdir(path, { recursive: true, mode: 0o700 });
  const stat = await lstat(path);
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw unsafe("Session cache directories must not be symbolic links.");
  if ((stat.mode & 0o077) !== 0) await chmod(path, 0o700);
}

async function runBounded<T>(items: readonly T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  if (items.length === 0) return;
  let next = 0;
  const workers = Math.min(limit, items.length);
  await Promise.all(Array.from({ length: workers }, async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      await fn(items[index]!);
    }
  }));
}

async function regularFileExists(path: string): Promise<boolean> {
  try {
    const stat = await lstat(path);
    if (stat.isSymbolicLink()) throw unsafe("Native database path must not be a symbolic link.");
    return stat.isFile();
  } catch (error) {
    if (errorCode(error) === "ENOENT") return false;
    throw error;
  }
}

async function assertNativePath(dbPath: string, root: string): Promise<void> {
  if (!isWithin(dbPath, root)) throw unsafe("Native database path escapes the session cache.");
  await assertNoSymlinkAncestors(dirname(dbPath));
  const parts = relative(root, dbPath).split(sep);
  if (parts.length !== 2 || !/^[0-9a-f-]{36}$/.test(parts[0]!) || parts[1] !== "opencode.db") {
    throw unsafe("Native database path has an invalid private-session layout.");
  }
  await assertDirectory(root);
  const privateDir = dirname(dbPath);
  await assertDirectory(privateDir);
  const stat = await lstat(dbPath).catch(() => undefined);
  if (stat?.isSymbolicLink() || stat && !stat.isFile()) throw unsafe("Native database path is not a regular file.");
}

async function assertNoSymlinkAncestors(path: string): Promise<void> {
  const ancestors: string[] = [];
  let current = resolve(path);
  while (current !== dirname(current)) {
    ancestors.push(current);
    current = dirname(current);
  }
  const [ancestorStats, root] = await Promise.all([
    Promise.all(ancestors.map((item) => lstat(item))),
    lstat(current),
  ]);
  for (const stat of ancestorStats) {
    if (stat.isSymbolicLink()) throw unsafe("Session cache paths must not contain symbolic links.");
  }
  if (root.isSymbolicLink() || !root.isDirectory()) throw unsafe("Session cache root path is unsafe.");
}

async function removeTreeNoSymlinks(path: string): Promise<void> {
  const stat = await lstat(path);
  if (stat.isSymbolicLink()) throw unsafe("Refusing to remove a symbolic link in private session data.");
  if (!stat.isDirectory()) {
    await unlink(path);
    return;
  }
  for (const name of await readdir(path)) await removeTreeNoSymlinks(join(path, name));
  await rmdir(path);
}

async function newestMtimeNoSymlinks(path: string): Promise<number> {
  const stat = await lstat(path);
  if (stat.isSymbolicLink()) throw unsafe("Native session data contains a symbolic link.");
  let newest = stat.mtimeMs;
  if (stat.isDirectory()) {
    for (const name of await readdir(path)) newest = Math.max(newest, await newestMtimeNoSymlinks(join(path, name)));
  }
  return newest;
}

async function readRegularJson(path: string): Promise<unknown> {
  const handle = await open(path, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK | (fsConstants.O_NOFOLLOW ?? 0));
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > MAX_RECORD_BYTES) return undefined;
    return JSON.parse(await handle.readFile({ encoding: "utf8" })) as unknown;
  } finally {
    await handle.close();
  }
}

async function createLock(path: string) {
  const handle = await open(path,
    fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | (fsConstants.O_NOFOLLOW ?? 0),
    0o600);
  try {
    await handle.writeFile(JSON.stringify({ pid: process.pid, createdAt: Date.now() }), "utf8");
    return handle;
  } catch (error) {
    const owned = await handle.stat().catch(() => undefined);
    await handle.close().catch(() => undefined);
    if (owned) {
      const current = await lstat(path).catch(() => undefined);
      if (current && current.dev === owned.dev && current.ino === owned.ino && !current.isSymbolicLink()) {
        await unlink(path).catch(ignoreMissing);
      }
    }
    throw error;
  }
}

async function releaseLock(path: string, handle: Awaited<ReturnType<typeof open>>): Promise<void> {
  const owned = await handle.stat().catch(() => undefined);
  await handle.close().catch(() => undefined);
  if (!owned) return;
  const current = await lstat(path).catch(() => undefined);
  if (current && current.dev === owned.dev && current.ino === owned.ino && !current.isSymbolicLink()) {
    await unlink(path).catch(ignoreMissing);
  }
}

async function lockIsStale(path: string, mtimeMs: number): Promise<boolean> {
  if (Date.now() - mtimeMs > LOCK_STALE_MS) {
    const value = await readRegularJson(path).catch(() => undefined);
    if (!isObject(value) || typeof value.pid !== "number" || !Number.isInteger(value.pid)) return true;
    return !(await processIsAlive(value.pid));
  }
  return false;
}

function isWithin(path: string, root: string): boolean {
  const resolved = resolve(path);
  const base = resolve(root);
  const rel = relative(base, resolved);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !resolve(base, rel).startsWith(`${base}${sep}..`);
}

function unsafe(message: string): Error {
  return Object.assign(new Error(message), { name: "InferenceError", code: "provider_error", retryable: false });
}

function isUnsafe(error: unknown): boolean {
  return isObjectLike(error) && error.name === "InferenceError";
}

function inferenceError(code: "cancelled" | "provider_unavailable", message: string, retryable = false): Error {
  return Object.assign(new Error(message), { name: "InferenceError", code, retryable });
}

function errorCode(error: unknown): unknown {
  if (!isObjectLike(error)) return undefined;
  return error.code;
}

async function processIsAlive(pid: number): Promise<boolean> {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errorCode(error) !== "ESRCH";
  }
}

function isObjectLike(value: unknown): value is Record<string, unknown> {
  return (typeof value === "object" || typeof value === "function") && value !== null;
}

function ignoreMissing(error: unknown): void {
  if (errorCode(error) !== "ENOENT") throw error;
}
