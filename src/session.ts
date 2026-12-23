import { createHash, randomUUID } from "node:crypto";
import type {
  CompactionReport,
  ContextHandoff,
  InferenceCompactRequest,
  InferenceRunOptions,
  InferenceRunRequest,
  TokenUsage,
} from "@windline/sdk";
import type { Prompt } from "./protocol.js";
import { buildPrompt, type HistoryOptions } from "./handoff.js";
import type { PromptInput } from "./attachments.js";
import { canResume, compactionHead, missedHistoryForResumed, SessionCache, type SessionRecord } from "./session-cache.js";

const PROVIDER_ID = "windline-opencode";
const DEFAULT_TTL_DAYS = 30;
const DEFAULT_TOKEN_CAP = 16_000;
const DEFAULT_CONTEXT_WINDOW = 128_000;
const MAX_COMPACTIONS = 100;
const MAX_SERVED_RUNS = 20_000;

export interface SessionConfig {
  handoffTokenCap?: number;
  sessionCacheTtlDays?: number;
}

export interface PreparedSession {
  dbPath: string;
  privateWorkspace?: string;
  resume?: string;
  prompt?: Prompt;
  fallback(): Promise<PreparedSession>;
  invalidate(): Promise<void>;
  commit(nativeId: string, contextTokens?: number, contextWindow?: number): Promise<void>;
  compacted(summary: string | null, usage?: TokenUsage): Promise<CompactionReport>;
}

type Request = InferenceRunRequest | InferenceCompactRequest;
type ActiveState = {
  dbPath: string;
  resume?: string;
  record?: SessionRecord;
  fresh: boolean;
  prompt?: Prompt;
  currentInput?: PromptInput;
  budgetContextWindow?: number;
  contextTokensReset?: boolean;
};

/**
 * Serialize use of one private OpenCode database and expose a rebuildable SDK session.
 * The callback owns native SDK work; its successful turn must call commit().
 */
export async function withSession<T>(
  args: {
    dataDir: string;
    req: Request;
    opts: InferenceRunOptions;
    authKey: string;
    config: SessionConfig;
    nativeTools?: readonly string[];
    getContextWindow?: () => Promise<number | undefined>;
    onRebuild?: (reason: string) => void;
  },
  fn: (session: PreparedSession) => Promise<T>,
): Promise<T> {
  const { dataDir, req, opts, authKey, config } = args;
  const ttlDays = finiteInRange(config.sessionCacheTtlDays, 1, 365) ?? DEFAULT_TTL_DAYS;
  const tokenCap = finiteInRange(config.handoffTokenCap, 1_024, 64_000) ?? DEFAULT_TOKEN_CAP;
  const cache = new SessionCache(dataDir, ttlDays);
  const isCompact = isCompactRequest(req);
  const compactRequest = isCompact ? req : undefined;
  const handoff = req.handoff;
  const ephemeral = !isCompact && !handoff;
  const identity = ephemeral ? randomUUID() : req.handoff!.sessionId;
  const userKey = req.ownerUserId ?? hash(authKey);
  const key = hash(JSON.stringify({
    kind: ephemeral ? "one-shot" : "session",
    identity,
    userKey,
    auth: hash(authKey),
  }));
  const reqSystemPromptHash = systemPromptHash(req);
  const reqToolsHash = toolsHash(req.handoff);
  const compatibility = makeCompatibility(req, key, reqSystemPromptHash, reqToolsHash, args.nativeTools);
  let contextWindowPromise: Promise<number | undefined> | undefined;
  const lookupContextWindow = (): Promise<number | undefined> => contextWindowPromise ??= (async () => {
    try {
      const value = await args.getContextWindow?.();
      return validPositive(value) ? value : undefined;
    } catch {
      return undefined;
    }
  })();

  return cache.runExclusive(key, async () => {
    let previous: SessionRecord | undefined;
    let active: ActiveState;
    let invalidated = false;

    if (isCompact) {
      previous = await cache.get(key);
      const supportedInstructions = compactRequest?.instructions === undefined;
      // Compaction has no tools. The prior turn may have opted out of all configured built-ins.
      const priorCompatibility = previous?.compatibility === compatibility
        ? compatibility
        : makeCompatibility(req, key, reqSystemPromptHash, reqToolsHash);
      const metadataMatch = !!previous && supportedInstructions && previous.compatibility === priorCompatibility &&
        previous.model === req.model && previous.systemPromptHash === reqSystemPromptHash &&
        previous.toolsHash === reqToolsHash;
      const completeHead = metadataMatch && handoff ? compactionHead(previous!, handoff, PROVIDER_ID) : undefined;
      const valid = metadataMatch && !!completeHead;
      if (valid && previous) {
        active = {
          dbPath: previous.dbPath,
          resume: previous.nativeId,
          record: previous,
          fresh: false,
        };
      } else {
        active = previous
          ? { dbPath: previous.dbPath, record: previous, fresh: true }
          : { dbPath: await cache.allocateDbPath(key), fresh: true };
      }
    } else if (ephemeral) {
      active = { dbPath: await cache.allocateDbPath(key), fresh: true };
    } else {
      previous = await cache.get(key);
      const requestEffort = isCompactRequest(req) ? undefined : (req as InferenceRunRequest).effort;
      const valid = !!previous && previous.compatibility === compatibility &&
        previous.model === req.model && previous.effort === requestEffort &&
        previous.systemPromptHash === reqSystemPromptHash && previous.toolsHash === reqToolsHash &&
        canResume(previous, req.handoff!, compatibility, PROVIDER_ID);
      if (valid && previous) {
        active = {
          dbPath: previous.dbPath,
          resume: previous.nativeId,
          record: previous,
          fresh: false,
        };
      } else {
        if (previous || handoff?.previous) {
          const reason = !previous ? "no reusable cache record"
            : previous.model !== req.model || previous.effort !== requestEffort ? "model or effort changed"
            : previous.systemPromptHash !== reqSystemPromptHash ? "system prompt changed"
            : previous.toolsHash !== reqToolsHash ? "tool catalog changed"
            : previous.compatibility !== compatibility ? "workspace or native tools changed"
            : "history or compaction boundary changed";
          args.onRebuild?.(reason);
        }
        active = { dbPath: await cache.allocateDbPath(key), fresh: true };
        active.record = makeRecord(active.dbPath, req, compatibility, reqSystemPromptHash, reqToolsHash);
      }
    }

    // A resumed compaction may have matched the prior turn's native-tool opt-out.
    // An unavailable compaction must not create an empty migration destination.
    const legacyDb = (active.resume || previous?.compatibility === compatibility) ? previous?.dbPath : undefined;
    const privateWorkspace = ephemeral || (isCompact && !active.resume) ? undefined
      : await cache.workspace(key, req.workspaceDir ?? "", legacyDb);
    const makePrepared = async (): Promise<PreparedSession> => {
      if (!active.prompt && !isCompact) {
        const contextWindow = active.record?.contextWindow ?? await lookupContextWindow() ?? DEFAULT_CONTEXT_WINDOW;
        const baseOptions: HistoryOptions = {
          tokenCap,
          contextWindow,
          contextTokens: active.fresh ? 0 : active.record?.contextTokens ?? 0,
        };
        const missed = !active.fresh && active.record && handoff
          ? missedHistoryForResumed(active.record, handoff, PROVIDER_ID)
          : undefined;
        const built = await buildPrompt(req as InferenceRunRequest, opts, {
          ...baseOptions,
          fresh: active.fresh,
          ...(active.currentInput ? { input: active.currentInput } : {}),
          ...(missed === undefined ? {} : { missed }),
        });
        // seen tracks the canonical handoff, including entries omitted for budget.
        // A warm session can only reuse a summary it actually received.
        if (active.fresh && active.record && built.imported[0]?.kind === "compaction") {
          active.record.importedSummaryId = built.imported[0].id;
        }
        active.prompt = built.prompt;
        active.currentInput = built.currentInput;
        active.budgetContextWindow = contextWindow;
      }
      if (!ephemeral && !isCompact && !active.record?.pending) {
        const pending = {
          ...(active.record ?? makeRecord(active.dbPath, req, compatibility, reqSystemPromptHash, reqToolsHash)),
          pending: randomUUID(),
          updatedAt: Date.now(),
        };
        await cache.set(key, pending);
        if (previous && previous.dbPath !== active.dbPath) {
          await cache.removeNativePath(key, previous.dbPath).catch(() => undefined);
          previous = undefined;
        }
        active.record = pending;
      }

      if (compactRequest && active.resume && active.record && !active.record.pending) {
        active.record = { ...active.record, pending: randomUUID(), updatedAt: Date.now() };
        await cache.set(key, active.record);
      }

      return {
        dbPath: active.dbPath,
        ...(privateWorkspace ? { privateWorkspace } : {}),
        ...(active.resume ? { resume: active.resume } : {}),
        ...(active.prompt ? { prompt: active.prompt } : {}),
        fallback: async () => {
          if (compactRequest) return makePrepared();
          const previousActive = active;
          const previousDbPath = active.dbPath;
          const currentInput = active.currentInput;
          const budgetContextWindow = active.budgetContextWindow;
          active = {
            dbPath: await cache.allocateDbPath(key),
            fresh: true,
            ...(currentInput ? { currentInput } : {}),
            ...(budgetContextWindow ? { budgetContextWindow } : {}),
          };
          if (!ephemeral) active.record = makeRecord(active.dbPath, req, compatibility, reqSystemPromptHash, reqToolsHash);
          try {
            const freshSession = await makePrepared();
            if (previousDbPath !== active.dbPath) await cache.removeNativePath(key, previousDbPath).catch(() => undefined);
            return freshSession;
          } catch (error) {
            const failedDbPath = active.dbPath;
            active = previousActive;
            if (failedDbPath !== previousDbPath) await cache.removeNativePath(key, failedDbPath).catch(() => undefined);
            throw error;
          }
        },
        invalidate: async () => {
          invalidated = true;
          if (ephemeral) {
            await cache.removeNativePath(key, active.dbPath).catch(() => undefined);
            return;
          }
          await cache.delete(key);
          active = { ...active, resume: undefined, record: undefined, fresh: true };
        },
        commit: async (nativeId, contextTokens, contextWindow) => {
          if (typeof nativeId !== "string" || !nativeId.trim()) throw inferenceError("provider_error", "OpenCode did not return a native session id.");
          if (ephemeral) return;
          const currentHandoff = req.handoff;
          const entries = currentHandoff?.entries ?? [];
          const runId = req.runId ?? currentHandoff?.runId;
          const inherited = active.record?.compactions ?? previous?.compactions ?? [];
          const record = makeRecord(active.dbPath, req, compatibility, reqSystemPromptHash, reqToolsHash);
          record.nativeId = nativeId;
          if (active.record?.importedSummaryId && active.record.importedSummaryId === entries[0]?.id) {
            record.importedSummaryId = active.record.importedSummaryId;
          }
          record.seen = entries.map(({ id, hash }) => ({ id, hash }));
          record.served = appendUnique(active.record?.served ?? previous?.served ?? [], runId, MAX_SERVED_RUNS);
          record.compactions = inherited;
          record.contextTokens = validNonNegative(contextTokens) ? contextTokens
            : active.contextTokensReset ? undefined
              : active.record?.contextTokens ?? previous?.contextTokens;
          record.contextWindow = validPositive(contextWindow) ? contextWindow
            : active.record?.contextWindow ?? active.budgetContextWindow ?? previous?.contextWindow ?? DEFAULT_CONTEXT_WINDOW;
          record.lastSeenEntryId = entries.at(-1)?.id ?? active.record?.lastSeenEntryId ?? previous?.lastSeenEntryId;
          record.pending = undefined;
          record.awaitingCompactionMarker = Boolean(active.record?.awaitingCompactionMarker ?? previous?.awaitingCompactionMarker);
          if (record.awaitingCompactionMarker && active.record && handoff && canResume(
            { ...active.record, pending: undefined }, handoff, compatibility, PROVIDER_ID,
          )) record.awaitingCompactionMarker = false;
          record.updatedAt = Date.now();
          await cache.set(key, record);
          if (!(await cache.verifyNativeDb(key, record.dbPath))) {
            await cache.delete(key);
            throw inferenceError("provider_error", "OpenCode did not persist the native session database.");
          }
          active = {
            dbPath: active.dbPath,
            resume: nativeId,
            record,
            fresh: false,
            prompt: active.prompt,
            budgetContextWindow: active.budgetContextWindow,
          };
        },
        compacted: async (summary, usage) => {
          const record = active.record ?? previous;
          if (!active.resume || !record?.nativeId || compactRequest?.instructions !== undefined) {
            throw inferenceError("provider_error", "Cannot record compaction without a compatible OpenCode session.");
          }
          let coversThroughMessageId: string | undefined;
          let compactedSeen: { id: string; hash: string }[] | undefined;
          if (compactRequest && handoff) {
            const head = compactionHead({ ...record, pending: undefined }, handoff, PROVIDER_ID);
            if (!head) throw inferenceError("invalid_request", "The OpenCode session has unseen or uncovered history and cannot be compacted.");
            coversThroughMessageId = head.lastSeenEntryId;
            compactedSeen = head.seen;
          } else {
            coversThroughMessageId = record.lastSeenEntryId ?? (handoff?.input
              ? handoff.entries.slice(0, handoff.entries.findIndex((entry) => entry.id === handoff.input!.fromEntryId)).at(-1)?.id
              : undefined);
          }
          if (!coversThroughMessageId) throw inferenceError("invalid_request", "Cannot record compaction without a history bookmark.");
          const report: CompactionReport = {
            owner: "harness",
            provider: PROVIDER_ID,
            ...(summary === null ? { summary: null } : { summary }),
            coversThroughMessageId,
            ...(usage ? { usage: cloneUsage(usage) } : {}),
          };
          const updated: SessionRecord = {
            ...record,
            compactions: appendReport(record.compactions, report),
            ...(compactedSeen ? { seen: compactedSeen, lastSeenEntryId: coversThroughMessageId } : {}),
            contextTokens: undefined,
            awaitingCompactionMarker: true,
            pending: undefined,
            updatedAt: Date.now(),
          };
          await cache.set(key, updated);
          active = {
            dbPath: updated.dbPath,
            resume: updated.nativeId,
            record: updated,
            fresh: false,
            prompt: active.prompt,
            budgetContextWindow: active.budgetContextWindow,
            contextTokensReset: true,
          };
          return report;
        },
      };
    };

    try {
      const result = await fn(await makePrepared());
      if (compactRequest && isUnavailable(result) && previous && !invalidated) {
        await cache.set(key, { ...previous, pending: undefined, updatedAt: Date.now() });
      }
      return result;
    } finally {
      if (!ephemeral && !invalidated && active.record?.pending) {
        if (previous) {
          await cache.set(key, { ...previous, pending: undefined, updatedAt: Date.now() });
          if (active.dbPath !== previous.dbPath) await cache.removeNativePath(key, active.dbPath).catch(() => undefined);
        } else {
          await cache.delete(key).catch(() => undefined);
        }
      }
      if (!ephemeral && !invalidated && active.fresh && !active.record?.pending && active.dbPath !== previous?.dbPath) {
        await cache.removeNativePath(key, active.dbPath).catch(() => undefined);
      }
      if (ephemeral) {
        await cache.delete(key).catch(() => undefined);
      }
      if (compactRequest && !active.resume && !previous) await cache.removeNativePath(key, active.dbPath).catch(() => undefined);
    }
  }, opts.signal);
}

function makeRecord(
  dbPath: string,
  req: Request,
  compatibility: string,
  reqSystemPromptHash: string,
  reqToolsHash: string,
): SessionRecord {
  return {
    dbPath,
    compatibility,
    model: req.model,
    ...(!isCompactRequest(req) && req.effort ? { effort: req.effort } : {}),
    systemPromptHash: reqSystemPromptHash,
    toolsHash: reqToolsHash,
    seen: [],
    served: [],
    compactions: [],
    updatedAt: Date.now(),
  };
}

function makeCompatibility(
  req: Request,
  key: string,
  reqSystemPromptHash: string,
  reqToolsHash: string,
  nativeTools?: readonly string[],
): string {
  return hash(JSON.stringify({
    key,
    provider: PROVIDER_ID,
    model: req.model,
    workspaceDir: req.workspaceDir ?? "",
    systemPromptHash: reqSystemPromptHash,
    toolsHash: reqToolsHash,
    ...(nativeTools?.length ? { nativeTools } : {}),
  }));
}

function systemPromptHash(req: Request): string {
  if (!isCompactRequest(req) && req.systemPrompt !== undefined) return hash(req.systemPrompt);
  return req.handoff?.systemPromptHash ?? "";
}

function toolsHash(handoff: ContextHandoff | undefined): string {
  return hash(stableJson(handoff?.tools ?? []));
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (isPlainObject(value)) return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(",")}}`;
  try { return JSON.stringify(value) ?? "null"; } catch { return "null"; }
}

function hash(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function appendUnique(values: string[], value: string | undefined, cap: number): string[] {
  const result = value ? [...values.filter((item) => item !== value), value] : [...values];
  return result.slice(-cap);
}

function appendReport(values: CompactionReport[], report: CompactionReport): CompactionReport[] {
  const same = (value: CompactionReport) => value.coversThroughMessageId === report.coversThroughMessageId &&
    (value.summary ?? null) === (report.summary ?? null);
  return [...values.filter((value) => !same(value)), report].slice(-MAX_COMPACTIONS);
}

function cloneUsage(usage: TokenUsage): TokenUsage {
  return {
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    ...(usage.reasoningTokens === undefined ? {} : { reasoningTokens: usage.reasoningTokens }),
    ...(usage.cacheReadTokens === undefined ? {} : { cacheReadTokens: usage.cacheReadTokens }),
    ...(usage.cacheWriteTokens === undefined ? {} : { cacheWriteTokens: usage.cacheWriteTokens }),
    ...(usage.contextTokens === undefined ? {} : { contextTokens: usage.contextTokens }),
  };
}

function finiteInRange(value: number | undefined, min: number, max: number): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(min, Math.min(max, Math.floor(value))) : undefined;
}

function validNonNegative(value: number | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function validPositive(value: number | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function isCompactRequest(req: Request): req is InferenceCompactRequest {
  return "trigger" in req;
}

function isUnavailable(value: unknown): boolean {
  return isPlainObject(value) && value.status === "unavailable";
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function inferenceError(code: "invalid_request" | "provider_error", message: string): Error {
  return Object.assign(new Error(message), { name: "InferenceError", code, retryable: false });
}
