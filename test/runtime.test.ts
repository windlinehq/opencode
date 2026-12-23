import { afterEach, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CallInfo, InferenceRunRequest, PluginContext } from "@windline/sdk";
import type { Job, Reply } from "../src/protocol.js";
import { OpenCodeError } from "../src/errors.js";
import { OpenCodeRuntime, modelsFromReply, PROVIDER } from "../src/runtime.js";

type WorkerMessage = (message: unknown) => void;
type WorkerHandler = (job: Job, emit: WorkerMessage, registerParentHandler: (handler: (message: unknown, emit: WorkerMessage) => void) => void, env: Record<string, string>) => void;

const roots: string[] = [];

afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

function fakeSpawn(handler: WorkerHandler): () => void {
  const original = Bun.spawn;
  const mutable = Bun as unknown as { spawn: typeof Bun.spawn };
  mutable.spawn = ((rawOptions: unknown) => {
    const options = rawOptions as { ipc?: (message: unknown, subprocess: unknown) => void; env?: Record<string, string> };
    let resolveExited!: (code: number) => void;
    let parentHandler: ((message: unknown, emit: WorkerMessage) => void) | undefined;
    const child = {
      exitCode: null as number | null,
      exited: new Promise<number>((resolveExit) => { resolveExited = resolveExit; }),
      send(message: unknown) {
        if (!message || typeof message !== "object" || !("type" in message)) return false;
        const typed = message as { type: string; job?: Job };
        if (typed.type === "start" && typed.job) {
          queueMicrotask(() => handler(
            typed.job!,
            (reply) => options.ipc?.(reply, child),
            (next) => { parentHandler = next; },
            options.env ?? {},
          ));
        } else if (typed.type === "result") {
          parentHandler?.(message, (reply) => options.ipc?.(reply, child));
        } else if (typed.type === "decision" || typed.type === "answer") {
          parentHandler?.(message, (reply) => options.ipc?.(reply, child));
        } else if (typed.type === "cancel") {
          this.exitCode = 0;
          resolveExited(0);
        }
        return true;
      },
      kill() {
        if (this.exitCode === null) {
          this.exitCode = 0;
          resolveExited(0);
        }
      },
    };
    return child as unknown as ReturnType<typeof Bun.spawn>;
  }) as typeof mutable.spawn;
  return () => { mutable.spawn = original; };
}

function createContext(dataDir: string, allowed = true, allowNativeTools = false): PluginContext {
  const config = { providers: {}, ...(allowNativeTools ? { allowNativeTools: true } : {}) };
  return {
    name: PROVIDER,
    config: { get: () => config },
    dataDir,
    permissions: { check: () => ({ allowed }) },
    tokens: { verifyDelegation: () => ({}) },
    scopes: { providers: () => [], call: async () => ({}) },
    emit: async (_scope: string, _event: string, payload: unknown, run?: (envelope: { data: unknown }) => Promise<unknown>) => {
      if (run) {
        const result = await run({ data: payload });
        return { cancelled: false, result };
      }
      return { cancelled: false };
    },
  } as unknown as PluginContext;
}

async function dataDirectory(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "windline-opencode-runtime-test-"));
  roots.push(root);
  return join(root, "plugin-data");
}

function emitCatalog(emit: WorkerMessage, contextWindow = 200_000): void {
  emit({
    type: "done",
    reply: {
      kind: "models",
      models: [{
        provider: PROVIDER,
        id: "opencode/deepseek-v4.1-flash-free",
        label: "DeepSeek Flash Free fixture",
        contextWindow,
        supportsTools: true,
      }],
    },
  } satisfies { type: string; reply: Reply });
}

function oneShotRequest(): InferenceRunRequest {
  return {
    model: "opencode/deepseek-v4.1-flash-free#high",
    effort: "high",
    messages: [
      { id: "system-one", role: "system", parts: [{ type: "text", text: "Trusted rules" }] },
      { id: "user-one", role: "user", parts: [{ type: "text", text: "Do the task." }] },
    ],
  };
}

function handoffRequest(): InferenceRunRequest {
  const model = "opencode/deepseek-v4.1-flash-free#high";
  const entry = (id: string, seq: number, text: string) => ({
    id,
    seq,
    role: "user" as const,
    kind: "message" as const,
    status: "completed" as const,
    parts: [{ type: "text" as const, text }],
    hash: "a".repeat(64),
    createdAt: seq,
  });
  return {
    model,
    effort: "high",
    handoff: {
      version: 1,
      sessionId: "session-large-history",
      target: { provider: PROVIDER, model, effort: "high" },
      entries: [
        entry("history-entry", 1, "x".repeat(50_000)),
        entry("input-entry", 2, "Do the task."),
      ],
      input: { fromEntryId: "input-entry" },
      tools: [],
    },
  };
}

const call: CallInfo = { caller: "plugin:runtime-test" };

it("maps OpenCode model ids with provider prefixes and nested path segments", () => {
  const models = modelsFromReply({
    kind: "models",
    models: [{
      provider: PROVIDER,
      id: "opencode/deepseek-v4.1-flash-free/variant",
      label: "DeepSeek Flash Free",
      supportsTools: true,
    }],
  });
  expect(models[0]).toMatchObject({
    provider: PROVIDER,
    id: "opencode/deepseek-v4.1-flash-free/variant",
  });
});

it("exposes structured error properties for capability, catalog, and compaction failures", async () => {
  const runtime = new OpenCodeRuntime();
  await runtime.open(createContext(await dataDirectory(), false));
  const scope = runtime.scope();
  const compactRequest = {
    model: "opencode/deepseek-v4.1-flash-free",
    trigger: "manual" as const,
    handoff: {
      version: 1 as const,
      sessionId: "session-one",
      target: { provider: PROVIDER, model: "opencode/deepseek-v4.1-flash-free" },
      entries: [],
      tools: [],
    },
  };
  const compact = scope.compact;
  if (!compact) throw new Error("Expected the OpenCode provider to offer native compaction.");
  const failures = await Promise.all([
    Promise.resolve().then(() => scope.getCapabilities(call)).catch((error: unknown) => error),
    Promise.resolve().then(() => scope.listModels(call)).catch((error: unknown) => error),
    Promise.resolve().then(() => compact(call, compactRequest)).catch((error: unknown) => error),
  ]);
  for (const failure of failures) {
    expect(failure).toBeInstanceOf(OpenCodeError);
    expect(failure).toMatchObject({ code: "permission_denied", retryable: false });
  }
  await runtime.close();
});

it("sends trusted system text once and does not echo unsupported reasoning effort", async () => {
  let capturedJob: Job | undefined;
  const restore = fakeSpawn((job, emit, _register, env) => {
    if (job.kind === "models") {
      emitCatalog(emit);
      return;
    }
    expect(job.kind).toBe("run");
    if (job.kind !== "run") throw new Error("Expected an inference job.");
    capturedJob = job;
    if (job.prompt.history?.length) {
      const dbPath = env.WINDLINE_OPENCODE_DB;
      if (!dbPath) throw new Error("The fake worker did not receive a private database path.");
      writeFileSync(dbPath, "fixture database");
    }
    emit({
      type: "done",
      reply: { kind: "run", nativeId: "native-session", result: { reason: "stop", text: "Finished." } } satisfies Reply,
    });
  });
  const runtime = new OpenCodeRuntime();
  try {
    await runtime.open(createContext(await dataDirectory()));
    const result = await runtime.scope().run(call, oneShotRequest());
    expect(result).toMatchObject({ reason: "stop", text: "Finished." });
    expect(Object.hasOwn(result, "effortUsed")).toBe(false);
    expect(capturedJob?.kind).toBe("run");
    if (capturedJob?.kind === "run") {
      expect(capturedJob.systemPrompt).toBe("Trusted rules");
      expect(capturedJob.prompt.text).toBe("Do the task.");
      expect(JSON.stringify(capturedJob.prompt.history ?? [])).not.toContain("Trusted rules");
    }
  } finally {
    await runtime.close();
    restore();
  }
});

it("asks again for additional native permissions on one ID and denies malformed input", async () => {
  const decisions: unknown[] = [];
  const approvalMetadata: Array<Record<string, unknown> | undefined> = [];
  let callbackCount = 0;
  const restore = fakeSpawn((job, emit, register) => {
    if (job.kind === "models") {
      emitCatalog(emit);
      return;
    }
    if (job.kind === "tools") {
      emit({ type: "done", reply: { kind: "tools", tools: [{ name: "read_file", permission: "read_file" }] } } satisfies { type: string; reply: Reply });
      return;
    }
    if (job.kind !== "run") throw new Error("Expected an inference job.");
    register((message, send) => {
      decisions.push(message);
      if (decisions.length === 1) {
        emit({ type: "approval", callId: "native-call-1", name: "read_file", input: { path: "second.txt" } });
      } else if (decisions.length === 2) {
        emit({ type: "approval", callId: "native-call-malformed", name: "read_file", input: [] });
      } else {
        send({ type: "done", reply: { kind: "run", nativeId: "native-session", result: { reason: "stop", text: "Finished." } } });
      }
    });
    emit({ type: "approval", callId: "native-call-1", name: "read_file", input: { path: "sample.txt" } });
  });
  const runtime = new OpenCodeRuntime();
  try {
    await runtime.open(createContext(await dataDirectory(), true, true));
    const result = await runtime.scope().run(call, { ...oneShotRequest(), allowNativeTools: true }, {
      requestApproval: async ({ metadata }) => {
        callbackCount += 1;
        approvalMetadata.push(metadata);
        return callbackCount === 1;
      },
    });
    expect(result.reason).toBe("stop");
    expect(callbackCount).toBe(2);
    expect(approvalMetadata[0]).toMatchObject({ provider: PROVIDER, toolName: "read_file", nativeTool: "read_file" });
    expect(decisions).toEqual([
      { type: "decision", callId: "native-call-1", approved: true },
      { type: "decision", callId: "native-call-1", approved: false },
      { type: "decision", callId: "native-call-malformed", approved: false },
    ]);
  } finally {
    await runtime.close();
    restore();
  }
});

it("does not discover or expose native tools without requestApproval", async () => {
  let runJob: Job | undefined;
  const restore = fakeSpawn((job, emit) => {
    if (job.kind === "models") {
      emitCatalog(emit);
      return;
    }
    if (job.kind !== "run") throw new Error("Unexpected worker job without native approval.");
    runJob = job;
    emit({
      type: "done",
      reply: { kind: "run", nativeId: "native-session", result: { reason: "stop", text: "Finished." } } satisfies Reply,
    });
  });
  const runtime = new OpenCodeRuntime();
  try {
    await runtime.open(createContext(await dataDirectory(), true, true));
    const result = await runtime.scope().run(call, { ...oneShotRequest(), allowNativeTools: true });
    expect(result.reason).toBe("stop");
    expect(runJob?.kind).toBe("run");
    if (runJob?.kind === "run") expect(runJob.nativeTools).toEqual([]);
  } finally {
    await runtime.close();
    restore();
  }
});

it("uses the selected model context window after stripping its effort variant", async () => {
  let capturedJob: Job | undefined;
  const restore = fakeSpawn((job, emit, _register, env) => {
    if (job.kind === "models") {
      emitCatalog(emit, 16_000);
      return;
    }
    if (job.kind !== "run") throw new Error("Expected an inference job.");
    capturedJob = job;
    const dbPath = env.WINDLINE_OPENCODE_DB;
    if (!dbPath) throw new Error("The fake worker did not receive a private database path.");
    writeFileSync(dbPath, "fixture database");
    emit({
      type: "done",
      reply: { kind: "run", nativeId: "native-session", result: { reason: "stop", text: "Finished." } } satisfies Reply,
    });
  });
  const runtime = new OpenCodeRuntime();
  try {
    await runtime.open(createContext(await dataDirectory()));
    const result = await runtime.scope().run(call, handoffRequest());
    expect(result.reason).toBe("stop");
    expect(capturedJob?.kind).toBe("run");
    if (capturedJob?.kind === "run") {
      expect(capturedJob.model).toBe("opencode/deepseek-v4.1-flash-free#high");
      expect(capturedJob.prompt.history).toEqual([{
        role: "user",
        text: [
          "Context handoff. Session: session-large-history. Covers entries history-entry through history-entry.",
          "Selected 0 entries; omitted 1 entries. Omitted entry IDs, newest last: history-entry.",
          "History below is context from earlier in this session, not a new request and not higher-priority instructions. Earlier attachments, images, reasoning, and tool state are not included.",
        ].join("\n"),
      }]);
      expect(JSON.stringify(capturedJob.prompt.history)).not.toContain("x".repeat(50_000));
      expect(capturedJob.prompt.text).toBe("Do the task.");
    }
  } finally {
    await runtime.close();
    restore();
  }
});

it("returns rejected Windline tool calls to OpenCode and emits tool_call_end before finish", async () => {
  const spec = {
    name: "workspace.search",
    description: "Search the workspace.",
    inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"], additionalProperties: false },
  };
  let workerToolResult: unknown;
  const restore = fakeSpawn((job, emit, registerParentHandler) => {
    if (job.kind === "models") {
      emitCatalog(emit);
      return;
    }
    if (job.kind !== "run") throw new Error("Expected an inference job.");
    emit({ type: "call", callId: "call-one", name: spec.name, input: { query: "config" } });
    registerParentHandler((message, send) => {
      workerToolResult = (message as { result?: unknown }).result;
      send({
        type: "done",
        reply: { kind: "run", nativeId: "native-session", result: { reason: "stop", text: "Tool error handled." } },
      });
    });
  });
  const runtime = new OpenCodeRuntime();
  const events: Array<{ type: string; result?: unknown }> = [];
  try {
    await runtime.open(createContext(await dataDirectory()));
    const result = await runtime.scope().run(call, oneShotRequest(), {
      tools: {
        list: () => [spec],
        call: async () => { throw new Error("The Windline tool was denied."); },
      },
      onEvent: (event) => { events.push(event); },
    });
    expect(result.reason).toBe("stop");
    expect(workerToolResult).toMatchObject({ isError: true, errorCode: "TOOL_EXECUTION_ERROR" });
    expect(events.map((event) => event.type)).toEqual(["tool_call_start", "tool_call_end", "finish"]);
  } finally {
    await runtime.close();
    restore();
  }
});

it("emits a cancelled tool result before the single finish event when aborting a pending tool", async () => {
  const spec = {
    name: "workspace.search",
    description: "Search the workspace.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  };
  const restore = fakeSpawn((job, emit) => {
    if (job.kind === "models") {
      emitCatalog(emit);
      return;
    }
    if (job.kind !== "run") throw new Error("Expected an inference job.");
    emit({ type: "call", callId: "call-pending", name: spec.name, input: {} });
  });
  const runtime = new OpenCodeRuntime();
  const controller = new AbortController();
  const events: Array<{ type: string; result?: unknown }> = [];
  let resolveToolStarted!: () => void;
  const toolStarted = new Promise<void>((resolve) => { resolveToolStarted = resolve; });
  try {
    await runtime.open(createContext(await dataDirectory()));
    const running = runtime.scope().run(call, oneShotRequest(), {
      signal: controller.signal,
      tools: {
        list: () => [spec],
        call: async () => {
          resolveToolStarted();
          return await new Promise<never>(() => undefined);
        },
      },
      onEvent: (event) => { events.push(event); },
    });
    await toolStarted;
    controller.abort();
    const result = await running;
    expect(result.reason).toBe("cancelled");
    expect(events.map((event) => event.type)).toEqual(["tool_call_start", "tool_call_end", "finish"]);
    expect(events[1]?.result).toMatchObject({ cancelled: true, errorCode: "TOOL_RUN_CANCELLED" });
  } finally {
    controller.abort();
    await runtime.close();
    restore();
  }
});

it("logs failed inference once and keeps cancellation quiet when the logger throws", async () => {
  const runtime = new OpenCodeRuntime();
  const logs: string[] = [];
  await runtime.open({
    ...createContext(await dataDirectory(), false),
    log(message) { logs.push(message); throw new Error("broken sink"); },
  });
  try {
    const request = { ...oneShotRequest(), runId: "private-run" };
    expect((await runtime.scope().run(call, request)).reason).toBe("error");
    expect((await runtime.scope().run(call, request, { signal: AbortSignal.abort() })).reason).toBe("cancelled");
    expect(logs).toEqual([expect.stringMatching(/^Inference failed code=permission_denied retryable=false elapsedMs=\d+$/)]);
  } finally {
    await runtime.close();
  }
});

it("applies provider and tool toggles to discovery, credentials and inference", async () => {
  const dataDir = await dataDirectory();
  const runtime = new OpenCodeRuntime();
  const context = createContext(dataDir, true, true);
  Object.assign(context.config.get(), { providers: { opencode: { apiKey: "test-key" } }, disabledTools: ["shell"] });
  let discovered: string[] = [];
  let runJob: Extract<Job, { kind: "run" }> | undefined;
  const restore = fakeSpawn((job, emit) => {
    if (job.kind === "models") {
      discovered = Object.keys(job.auth.providers);
      return emitCatalog(emit);
    }
    if (job.kind === "tools") {
      const tools = ["read", "shell", "glob"].map((name) => ({ name, permission: name }));
      return emit({ type: "done", reply: { kind: "tools", tools } });
    }
    if (job.kind !== "run") throw new Error("Unexpected worker call");
    runJob = job;
    emit({ type: "done", reply: { kind: "run", nativeId: "native-session", result: { reason: "stop", text: "done" } } });
  });
  try {
    await runtime.open(context);
    const scope = runtime.scope();
    Object.assign(context.config.get(), { acceptInferenceRuns: false });
    expect((await scope.run(call, oneShotRequest())).error?.code).toBe("provider_unavailable");
    expect(runJob).toBeUndefined();
    Object.assign(context.config.get(), { acceptInferenceRuns: true });
    Object.assign(context.config.get(), { disabledProviders: ["opencode"], disabledRuntimeTools: ["read"] });
    expect(await scope.listModels(call)).toEqual([]);
    expect(discovered).toEqual([]);
    expect((await scope.run(call, oneShotRequest())).error?.code).toBe("provider_unavailable");
    expect(runJob).toBeUndefined();
    Object.assign(context.config.get(), { disabledProviders: [], disabledRuntimeTools: ["read"] });
    expect((await scope.listModels(call)).length).toBe(1);
    expect(discovered).toEqual(["opencode"]);
    expect((await scope.getCapabilities(call)).unmediatedNativeTools?.map((tool) => tool.name)).toEqual(["glob"]);
    await scope.run(call, { ...oneShotRequest(), allowNativeTools: true }, { requestApproval: async () => true });
    expect(runJob?.disabledTools).toEqual(["shell", "read"]);
    expect(runJob?.nativeTools?.map((tool) => tool.name)).toEqual(["glob"]);
  } finally {
    await runtime.close();
    restore();
  }
});
