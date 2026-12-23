import { describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { tmpdir } from "node:os";
import type {
  CompactionReport,
  ContextHandoff,
  HandoffEntry,
  HandoffEntryPart,
  InferenceCompactRequest,
  InferenceMessage,
  InferenceMessageRole,
  InferenceRunRequest,
} from "@windline/sdk";
import { currentInput } from "../src/attachments.js";
import { buildPrompt, checkInputBudget, selectHistory, systemPromptFor } from "../src/handoff.js";
import { withSession } from "../src/session.js";
import { canResume, compactionHead, missedHistory, SessionCache, type SessionRecord } from "../src/session-cache.js";

const PROVIDER = "windline-opencode";
const MODEL = "test-provider/test-model";
const AUTH = "offline-test-auth";

describe("OpenCode handoff attachments", () => {
  it("checks referenced attachment sizes and keeps resolver errors generic", async () => {
    const handoff = makeHandoff([entry("input", 1, "user", [
      { type: "attachment_ref", attachmentId: "wrong-size", kind: "file", mimeType: "text/plain", sizeBytes: 2 },
    ])], "attachment-size", "input");
    await expect(currentInput(runRequest(handoff), {
      attachments: { read: async () => ({ data: "YQ==", mimeType: "text/plain" }) },
    })).rejects.toMatchObject({
      code: "provider_error",
      message: "The resolved attachment size does not match its reference.",
    });

    await expect(currentInput(runRequest(handoff), {
      attachments: { read: async () => { throw new Error("private resolver detail"); } },
    })).rejects.toMatchObject({
      code: "provider_error",
      message: "Could not read the current input attachment.",
    });
  });

  it("races attachment reads with abort and rejects promptly", async () => {
    const controller = new AbortController();
    const input = makeHandoff([entry("input", 1, "user", [
      { type: "text", text: "read this" },
      { type: "attachment_ref", attachmentId: "slow", kind: "file", mimeType: "text/plain", sizeBytes: 1 },
    ])], "attachments", "input");
    let started!: () => void;
    const readStarted = new Promise<void>((resolve) => { started = resolve; });
    const request = runRequest(input);
    const pending = currentInput(request, {
      signal: controller.signal,
      attachments: {
        read: () => {
          started();
          return new Promise(() => undefined);
        },
      },
    });
    await readStarted;
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: "cancelled" });
  });

  it("sends trusted one-shot system messages through the system prompt once", async () => {
    const messages: InferenceMessage[] = [
      { id: "system-1", role: "system", parts: [{ type: "text", text: "trusted instructions" }] },
      { id: "assistant-1", role: "assistant", parts: [{ type: "text", text: "earlier answer" }] },
      { id: "system-2", role: "system", untrusted: true, parts: [{ type: "text", text: "quoted system text" }] },
      { id: "input", role: "user", parts: [{ type: "text", text: "new request" }] },
    ];
    const request: InferenceRunRequest = {
      model: MODEL,
      systemPrompt: "explicit instructions",
      messages,
    };
    const built = await buildPrompt(request, {}, { fresh: true });
    expect(systemPromptFor(request)).toBe("explicit instructions\n\ntrusted instructions");
    expect(built.prompt.history?.map((message) => message.text).join("\n")).not.toContain("trusted instructions");
    expect(built.prompt.history?.map((message) => message.text).join("\n")).toContain("quoted system text");
    expect(built.prompt.text).toBe("new request");
  });

  it("does not count supplied estimates on top of their concrete values", () => {
    const old = entry("old", 1, "user", [{ type: "text", text: "history" }]);
    const handoff = makeHandoff([old], "estimate", "old");
    handoff.estimates = { systemPromptTokens: 10_000, toolSchemaTokens: 10_000, inputTokens: 10_000 };
    const selected = selectHistory(handoff, [old], {
      contextWindow: 30_000,
      systemPrompt: "x",
      inputText: "y",
      inputFiles: [],
      tokenCap: 1_024,
    });
    expect(selected.included.map((item) => item.id)).toEqual(["old"]);
    expect(() => checkInputBudget(runRequest(handoff), "y", [], {
      contextWindow: 40_000,
      systemPrompt: "x",
      contextTokens: 6_000,
    })).not.toThrow();
    expect(() => checkInputBudget(runRequest(handoff), "y", [], {
      contextWindow: 40_000,
      systemPrompt: "x",
      contextTokens: 30_000,
    })).toThrow();
  });
});

describe("OpenCode session continuity", () => {
  it("rejects a repeated seen input boundary and detects edits to previously seen own output", () => {
    const old = entry("old-user", 1, "user");
    const output = entry("old-output", 2, "assistant", [{ type: "text", text: "answer" }], {
      provider: PROVIDER,
      model: MODEL,
      runId: "old-run",
    });
    const record = sessionRecord([old, output], ["old-run"]);
    const rewound = makeHandoff([old, output], "repeat", "old-user");
    expect(canResume(record, rewound, record.compatibility)).toBe(false);

    const edited = { ...output, hash: "changed-hash" };
    const next = entry("new-input", 3, "user");
    expect(canResume(record, makeHandoff([old, edited, next], "edited", "new-input"), record.compatibility)).toBe(false);
  });

  it("keeps warm reuse after earlier same-provider runs have already been recorded", () => {
    const old = entry("old-user", 1, "user");
    const oldOwnOutput = entry("old-output", 2, "assistant", [{ type: "text", text: "answer from an earlier run" }], {
      provider: PROVIDER,
      model: MODEL,
      runId: "earlier-run",
    });
    const record = sessionRecord([old, oldOwnOutput], ["latest-run"]);
    const input = entry("next-input", 3, "user");
    const handoff = makeHandoff([old, oldOwnOutput, input], "warm-after-rebuild", "next-input");
    expect(canResume(record, handoff, record.compatibility)).toBe(true);
    expect(missedHistory(record, handoff)).toEqual([]);
  });

  it("advances compact coverage through unseen own output but rejects foreign tails", () => {
    const old = entry("old-user", 1, "user");
    const answer = entry("answer", 2, "assistant", [{ type: "text", text: "latest answer" }], {
      provider: PROVIDER,
      model: MODEL,
      runId: "last-run",
    });
    const tool = entry("tool-output", 3, "tool", [{ type: "tool_result", callId: "call-1", name: "read", content: [{ type: "text", text: "file contents" }] }], {
      provider: PROVIDER,
      model: MODEL,
      runId: "last-run",
    });
    const record = sessionRecord([old], ["last-run"]);
    const ownHead = makeHandoff([old, answer, tool], "compact-own-tail");
    const head = compactionHead(record, ownHead);
    expect(head?.lastSeenEntryId).toBe("tool-output");
    expect(head?.seen.map((item) => item.id)).toEqual(["old-user", "answer", "tool-output"]);

    const foreign = entry("foreign", 2, "assistant", [{ type: "text", text: "other provider" }], {
      provider: "windline-codex",
      model: MODEL,
      runId: "foreign-run",
    });
    expect(compactionHead(record, makeHandoff([old, foreign], "compact-foreign-tail"))).toBeUndefined();
  });

  it("accepts only the latest matching opaque own compaction bookmark", () => {
    const old = entry("old-user", 1, "user");
    const output = entry("own-output", 2, "assistant", [{ type: "text", text: "answer" }], {
      provider: PROVIDER,
      model: MODEL,
      runId: "served-run",
    });
    const report: CompactionReport = {
      owner: "harness",
      provider: PROVIDER,
      summary: null,
      coversThroughMessageId: "own-output",
    };
    const record = sessionRecord([old, output], ["served-run"]);
    record.compactions = [report];
    record.awaitingCompactionMarker = true;
    const marker = entry("agent-compaction", 3, "assistant", [{
      type: "compaction",
      owner: "harness",
      provider: PROVIDER,
      coversThroughMessageId: "own-output",
    }], { provider: PROVIDER, model: MODEL, runId: "agent-compaction-run" });
    const handoff = makeHandoff([{ ...marker, kind: "compaction" }], "opaque-own-marker");
    expect(canResume(record, handoff, record.compatibility)).toBe(true);

    const pluginMarker = entry("plugin-marker", 4, "assistant", [{
      type: "compaction",
      owner: "plugin",
      coversThroughMessageId: "own-output",
      summary: "summary from agent",
    }]);
    record.awaitingCompactionMarker = false;
    record.seen = [
      { id: "old-user", hash: "hash-old-user" },
      { id: "own-output", hash: "hash-own-output" },
      { id: "plugin-marker", hash: "hash-plugin-marker" },
    ];
    expect(canResume(record, makeHandoff([old, output, pluginMarker, entry("next", 5, "user")], "plugin-marker", "next"), record.compatibility)).toBe(false);

    const latestRecord = sessionRecord([old, output], ["served-run"]);
    latestRecord.compactions = [{
      owner: "harness",
      provider: PROVIDER,
      summary: "older",
      coversThroughMessageId: "old-user",
    }, report];
    latestRecord.awaitingCompactionMarker = true;
    const oldOwnMarker = entry("old-own-marker", 6, "assistant", [{
      type: "compaction",
      owner: "harness",
      provider: PROVIDER,
      summary: "older",
      coversThroughMessageId: "old-user",
    }]);
    expect(canResume(latestRecord, makeHandoff([{ ...oldOwnMarker, kind: "compaction" }], "older-marker"), latestRecord.compatibility)).toBe(false);
  });

  it("preserves a compatible native session after attachment preflight failure and abort", async () => {
    await withTempDir(async (root) => {
      const dataDir = join(root, "data");
      const original = makeHandoff([entry("first-input", 1, "user")], "preflight", "first-input");
      await primeSession(dataDir, original);
      const attachmentInput = entry("second-input", 2, "user", [
        { type: "text", text: "read this" },
        { type: "attachment_ref", attachmentId: "file-1", kind: "file", mimeType: "text/plain", sizeBytes: 1 },
      ]);
      const handoff = makeHandoff([original.entries[0]!, attachmentInput], "preflight", "second-input");
      const request = runRequest(handoff, "second-run");
      const cache = new SessionCache(dataDir);
      const key = cacheKey("preflight");
      const before = await cache.get(key);
      expect(before?.nativeId).toBe("native-1");

      await expect(withSession(sessionArgs(dataDir, request, {
        attachments: { read: async () => { throw new Error("offline read failure"); } },
      }), async () => undefined)).rejects.toMatchObject({ code: "provider_error" });
      expect((await cache.get(key))?.nativeId).toBe("native-1");

      const controller = new AbortController();
      let started!: () => void;
      const readStarted = new Promise<void>((resolve) => { started = resolve; });
      const cancelled = withSession(sessionArgs(dataDir, request, {
        signal: controller.signal,
        attachments: {
          read: () => {
            started();
            return new Promise(() => undefined);
          },
        },
      }), async () => undefined);
      await readStarted;
      controller.abort();
      await expect(cancelled).rejects.toMatchObject({ code: "cancelled" });

      let resumed = false;
      await withSession(sessionArgs(dataDir, request, {
        attachments: { read: async () => ({ data: "YQ==", mimeType: "text/plain" }) },
      }), async (session) => {
        resumed = session.resume === "native-1";
        return undefined;
      });
      expect(resumed).toBe(true);
      const after = await cache.get(key);
      expect(after?.nativeId).toBe("native-1");
      expect(after?.seen).toEqual(before?.seen);
    });
  });

  it("preserves a compatible native session after context overflow", async () => {
    await withTempDir(async (root) => {
      const dataDir = join(root, "data");
      const first = makeHandoff([entry("first-input", 1, "user")], "overflow", "first-input");
      await primeSession(dataDir, first);
      const tooLarge = entry("large-input", 2, "user", [{ type: "text", text: "x".repeat(300_000) }]);
      const request = runRequest(makeHandoff([first.entries[0]!, tooLarge], "overflow", "large-input"), "large-run");
      const cache = new SessionCache(dataDir);
      const before = await cache.get(cacheKey("overflow"));

      await expect(withSession(sessionArgs(dataDir, request), async () => undefined)).rejects.toMatchObject({ code: "context_overflow" });
      const after = await cache.get(cacheKey("overflow"));
      expect(after?.nativeId).toBe("native-1");
      expect(after?.seen).toEqual(before?.seen);
      expect(after?.contextTokens).toBe(100);
    });
  });

  it("rebuilds complete canonical history after a warm resume is missing", async () => {
    await withTempDir(async (root) => {
      const dataDir = join(root, "data");
      const first = makeHandoff([entry("first-input", 1, "user")], "fallback", "first-input");
      await primeSession(dataDir, first);
      const ownOutput = entry("prior-answer", 2, "assistant", [{ type: "text", text: "answer from prior run" }], {
        provider: PROVIDER,
        model: MODEL,
        runId: "first-run",
      });
      const current = entry("current-input", 3, "user", [
        { type: "text", text: "continue" },
        { type: "attachment_ref", attachmentId: "image-1", kind: "image", mimeType: "image/png", sizeBytes: 1 },
      ]);
      const request = runRequest(makeHandoff([first.entries[0]!, ownOutput, current], "fallback", "current-input"), "second-run");
      let reads = 0;
      let coldText = "";
      await withSession(sessionArgs(dataDir, request, {
        attachments: {
          read: async () => {
            reads += 1;
            return { data: "YQ==", mimeType: "image/png" };
          },
        },
      }), async (warm) => {
        expect(warm.resume).toBe("native-1");
        const cold = await warm.fallback();
        expect(cold.resume).toBeUndefined();
        coldText = cold.prompt?.history?.map((message) => message.text).join("\n") ?? "";
        return undefined;
      });
      expect(coldText).toContain("answer from prior run");
      expect(coldText).toContain("first-input");
      expect(reads).toBe(1);
    });
  });

  it("memoizes the model window and keeps it through cold fallback", async () => {
    await withTempDir(async (root) => {
      const dataDir = join(root, "data");
      const handoff = makeHandoff([entry("input", 1, "user")], "window", "input");
      let lookups = 0;
      let fallbackPath = "";
      await withSession({
        ...sessionArgs(dataDir, runRequest(handoff, "window-run")),
        getContextWindow: async () => {
          lookups += 1;
          return 32_000;
        },
      }, async (session) => {
        const cold = await session.fallback();
        fallbackPath = cold.dbPath;
        await writeFile(cold.dbPath, "");
        await cold.commit("window-native");
      });
      const record = await new SessionCache(dataDir).get(cacheKey("window"));
      expect(lookups).toBe(1);
      expect(record?.contextWindow).toBe(32_000);
      expect(record?.nativeId).toBe("window-native");
      expect(fallbackPath).toContain("opencode.db");
    });
  });

  it("uses unique one-shot keys without colliding with caller session ids", async () => {
    await withTempDir(async (root) => {
      const dataDir = join(root, "data");
      const oneShot: InferenceRunRequest = {
        model: MODEL,
        runId: "repeat",
        messages: [{ id: "prompt", role: "user", parts: [{ type: "text", text: "one shot" }] }],
      };
      const oneShotKeys: string[] = [];
      for (let index = 0; index < 2; index += 1) {
        await withSession(sessionArgs(dataDir, oneShot), async (session) => {
          oneShotKeys.push(basename(dirname(dirname(session.dbPath))));
        });
      }
      const persistent = makeHandoff([entry("input", 1, "user")], "one-shot:repeat", "input");
      let sessionKey = "";
      await withSession(sessionArgs(dataDir, runRequest(persistent, "repeat")), async (session) => {
        sessionKey = basename(dirname(dirname(session.dbPath)));
      });
      expect(new Set(oneShotKeys).size).toBe(2);
      expect(oneShotKeys).not.toContain(sessionKey);
    });
  });

  it("compacts through the observed handoff head and resets stale context tokens", async () => {
    await withTempDir(async (root) => {
      const dataDir = join(root, "data");
      const first = makeHandoff([entry("first-input", 1, "user")], "compact", "first-input");
      await primeSession(dataDir, first);
      const output = entry("assistant-output", 2, "assistant", [{ type: "text", text: "latest assistant output" }], {
        provider: PROVIDER,
        model: MODEL,
        runId: "first-run",
      });
      const tool = entry("tool-output", 3, "tool", [{
        type: "tool_result",
        callId: "tool-1",
        name: "read",
        content: [{ type: "text", text: "latest tool output" }],
      }], { provider: PROVIDER, model: MODEL, runId: "first-run" });
      const handoff = makeHandoff([first.entries[0]!, output, tool], "compact");
      const request: InferenceCompactRequest = {
        model: MODEL,
        runId: "compact-run",
        trigger: "manual",
        handoff,
      };
      let report: CompactionReport | undefined;
      // The provider now offers read, but the original turn opted out of native tools.
      await withSession({ ...sessionArgs(dataDir, request), nativeTools: ["read"] }, async (session) => {
        expect(session.resume).toBe("native-1");
        report = await session.compacted(null, { inputTokens: 1, outputTokens: 1, contextTokens: 7_000 });
      });
      expect(report?.coversThroughMessageId).toBe("tool-output");
      const record = await new SessionCache(dataDir).get(cacheKey("compact"));
      expect(record?.seen.map((item) => item.id)).toEqual(["first-input", "assistant-output", "tool-output"]);
      expect(record?.lastSeenEntryId).toBe("tool-output");
      expect(record?.contextTokens).toBeUndefined();
      expect(record?.awaitingCompactionMarker).toBe(true);
    });
  });

  it("returns unavailable before compaction work when a foreign tail is unseen", async () => {
    await withTempDir(async (root) => {
      const dataDir = join(root, "data");
      const first = makeHandoff([entry("first-input", 1, "user")], "compact-foreign", "first-input");
      await primeSession(dataDir, first);
      const foreign = entry("foreign-output", 2, "assistant", [{ type: "text", text: "foreign output" }], {
        provider: "windline-codex",
        model: MODEL,
        runId: "foreign-run",
      });
      const request: InferenceCompactRequest = {
        model: MODEL,
        runId: "compact-run",
        trigger: "manual",
        handoff: makeHandoff([first.entries[0]!, foreign], "compact-foreign"),
      };
      const cache = new SessionCache(dataDir);
      const before = await cache.get(cacheKey("compact-foreign"));
      let workerWouldStart = false;
      const result = await withSession(sessionArgs(dataDir, request), async (session) => {
        workerWouldStart = Boolean(session.resume);
        return { status: "unavailable" as const };
      });
      expect(result).toEqual({ status: "unavailable" });
      expect(workerWouldStart).toBe(false);
      const after = await cache.get(cacheKey("compact-foreign"));
      expect(after?.nativeId).toBe("native-1");
      expect(after?.seen).toEqual(before?.seen);
      expect(after?.contextTokens).toBe(100);
    });
  });
});

function entry(
  id: string,
  seq: number,
  role: InferenceMessageRole,
  parts: HandoffEntryPart[] = [{ type: "text", text: id }],
  origin?: HandoffEntry["origin"],
): HandoffEntry {
  return {
    id,
    seq,
    role,
    kind: "message",
    status: "completed",
    parts,
    hash: `hash-${id}`,
    ...(origin ? { origin } : {}),
    createdAt: seq,
  };
}

function makeHandoff(entries: HandoffEntry[], sessionId: string, inputId?: string): ContextHandoff {
  return {
    version: 1,
    sessionId,
    target: { provider: "test-provider", model: "test-model" },
    entries,
    ...(inputId ? { input: { fromEntryId: inputId } } : {}),
    tools: [],
  };
}

function runRequest(handoff: ContextHandoff, runId = "run-1"): InferenceRunRequest {
  return { model: MODEL, runId, handoff };
}

function sessionRecord(seenEntries: HandoffEntry[], served: string[]): SessionRecord {
  return {
    dbPath: "/unused/opencode.db",
    nativeId: "native-session",
    compatibility: "compatibility",
    model: MODEL,
    systemPromptHash: "",
    toolsHash: stableHash("[]"),
    seen: seenEntries.map(({ id, hash }) => ({ id, hash })),
    served,
    compactions: [],
    contextTokens: 100,
    contextWindow: 64_000,
    lastSeenEntryId: seenEntries.at(-1)?.id,
    updatedAt: Date.now(),
  };
}

function sessionArgs(
  dataDir: string,
  req: InferenceRunRequest | InferenceCompactRequest,
  opts: Parameters<typeof withSession>[0]["opts"] = {},
) {
  return { dataDir, req, opts, authKey: AUTH, config: { handoffTokenCap: 1_024 } };
}

async function primeSession(dataDir: string, handoff: ContextHandoff): Promise<void> {
  await withSession(sessionArgs(dataDir, runRequest(handoff, "first-run")), async (session) => {
    await writeFile(session.dbPath, "");
    await session.commit("native-1", 100, 64_000);
  });
}

async function withTempDir<T>(fn: (root: string) => Promise<T>): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), "windline-opencode-test-"));
  try {
    return await fn(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function cacheKey(sessionId: string): string {
  return stableHash(JSON.stringify({
    kind: "session",
    identity: sessionId,
    userKey: stableHash(AUTH),
    auth: stableHash(AUTH),
  }));
}

function stableHash(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}
it("resumes after a failed compacted turn and a successful rebuild with its summary", async () => {
  await withTempDir(async dataDir => {
    const first = entry("one", 1, "user");
    const id = "compact-recovery";
    await primeSession(dataDir, makeHandoff([first], id, first.id));
    const second = entry("two", 2, "user");
    const args = sessionArgs(dataDir, runRequest(makeHandoff([first, second], id, second.id), "limited"));
    await withSession(args, async session => {
      expect(session.resume).toBe("native-1");
      await session.compacted("prior summary");
      await session.invalidate();
    });
    const marker: HandoffEntry = {
      ...entry("summary", 1, "assistant", [{ type: "compaction", owner: "harness",
        provider: PROVIDER, coversThroughMessageId: first.id, summary: "prior summary" }],
        { provider: PROVIDER, model: MODEL, runId: "limited" }), kind: "compaction",
    };
    const third = entry("three", 3, "user");
    let rebuilt = "";
    await withSession(sessionArgs(dataDir, runRequest(makeHandoff([marker, second, third], id, third.id), "rebuild")), async session => {
      expect(session.resume).toBeUndefined();
      rebuilt = session.dbPath;
      await writeFile(rebuilt, "");
      await session.commit("rebuilt");
    });
    const next = entry("four", 4, "user");
    const follow = makeHandoff([marker, second, third, next], id, next.id);
    await withSession(sessionArgs(dataDir, runRequest(follow, "follow")), async session => {
      expect(session.resume).toBe("rebuilt");
      expect(session.dbPath).toBe(rebuilt);
      await session.commit("rebuilt");
    });
    const record = await new SessionCache(dataDir).get(cacheKey(id));
    const changed = makeHandoff([{ ...marker, hash: "changed" }, second, third, next], id);
    expect(canResume(record!, changed, record!.compatibility)).toBe(false);
  });
});

it("keeps conversation files across invalidation and fallback, isolated from other projects and sessions", async () => {
  await withTempDir(async dataDir => {
    const input = entry("first", 1, "user");
    const args = (id: string, workspaceDir: string) => sessionArgs(dataDir, {
      ...runRequest(makeHandoff([input], id, input.id)), workspaceDir,
    });
    let path = "";
    let db = "";
    await withSession(args("s", "project"), async session => {
      path = session.privateWorkspace!;
      db = session.dbPath;
      await writeFile(join(path, "design.md"), "draft");
      await session.invalidate();
    });
    await withSession(args("s", "project"), async session => {
      expect(session.dbPath).not.toBe(db);
      expect(session.privateWorkspace).toBe(path);
      const replacement = await session.fallback();
      expect(replacement.privateWorkspace).toBe(path);
      expect(await readFile(join(path, "design.md"), "utf8")).toBe("draft");
    });
    for (const other of [args("other", "project"), args("s", "other")]) {
      await withSession(other, async session => { expect(session.privateWorkspace).not.toBe(path); });
    }
  });
});

it("carries a compatible legacy workspace out of the disposable DB directory", async () => {
  await withTempDir(async dataDir => {
    const original = entry("old", 1, "user");
    await primeSession(dataDir, makeHandoff([original], "legacy", original.id));
    const cache = new SessionCache(dataDir);
    const record = (await cache.get(cacheKey("legacy")))!;
    const legacy = join(dirname(record.dbPath), "workspace");
    await mkdir(legacy);
    await writeFile(join(legacy, "design.md"), "original");
    const next = makeHandoff([original, entry("next", 2, "user")], "legacy", "next");
    const oldPath = await cache.workspace(cacheKey("legacy"), "");
    await rm(oldPath, { recursive: true });
    await withSession(sessionArgs(dataDir, runRequest(next)), async session => {
      expect(session.resume).toBe("native-1");
      expect(await readFile(join(session.privateWorkspace!, "design.md"), "utf8")).toBe("original");
    });
  });
});

it("carries legacy files when compaction resumes a turn with native tools opted out", async () => {
  await withTempDir(async dataDir => {
    const original = entry("old", 1, "user");
    await primeSession(dataDir, makeHandoff([original], "legacy", "old"));
    const cache = new SessionCache(dataDir);
    const record = (await cache.get(cacheKey("legacy")))!;
    const legacy = join(dirname(record.dbPath), "workspace");
    await mkdir(legacy);
    await writeFile(join(legacy, "design.md"), "original");
    const oldPath = await cache.workspace(cacheKey("legacy"), "");
    await rm(oldPath, { recursive: true });
    const req: InferenceCompactRequest = {
      model: MODEL, runId: "compact-run", trigger: "manual", handoff: makeHandoff([original], "legacy"),
    };
    await withSession({ ...sessionArgs(dataDir, req), nativeTools: ["read"] }, async session => {
      expect(session.resume).toBe("native-1");
      expect(await readFile(join(session.privateWorkspace!, "design.md"), "utf8")).toBe("original");
      return { status: "unavailable" as const };
    });
  });
});

it("does not treat a summary excluded by history budget as already imported", async () => {
  await withTempDir(async dataDir => {
    const marker: HandoffEntry = {
      ...entry("summary", 1, "assistant", [{ type: "compaction", owner: "harness",
        provider: PROVIDER, coversThroughMessageId: "old", summary: "huge summary ".repeat(3000) }],
        { provider: PROVIDER, model: MODEL, runId: "limited" }), kind: "compaction",
    };
    const prompt = entry("two", 2, "user");
    const first = makeHandoff([marker, prompt], "limited", "two");
    await withSession(sessionArgs(dataDir, runRequest(first)), async session => {
      expect(JSON.stringify(session.prompt)).not.toContain("huge summary");
      await writeFile(session.dbPath, "");
      await session.commit("rebuilt");
    });
    const follow = makeHandoff([marker, prompt, entry("three", 3, "user")], "limited", "three");
    const args = sessionArgs(dataDir, runRequest(follow));
    await withSession({ ...args, config: { handoffTokenCap: 64_000 } }, async session => {
      expect(session.resume).toBeUndefined();
      expect(JSON.stringify(session.prompt).includes("huge summary")).toBe(true);
    });
  });
});
