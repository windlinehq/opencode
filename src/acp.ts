import { Database } from "bun:sqlite";
import { historicalText } from "./history.js";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { InferenceStreamEvent, InferenceRunResult, ReasoningEffort } from "@windline/sdk";
import { nativeToolIds, type Job, type Reply } from "./protocol.js";
import type { ToolBridge } from "./tools.js";
import { serveTools } from "./mcp.js";

type Wire = Record<string, any>;
type Options = {
  signal: AbortSignal;
  toolBridge?: ToolBridge;
  emit(event: InferenceStreamEvent): void;
  onRuntime?(runtime: { close(): Promise<void> }): void;
};
// ACP emits a completion marker without the summary. Only read this session's latest boundary.
function summaryFromDatabase(path: string, id: string): string | null {
  const db = new Database(path, { readonly: true });
  try {
    const row = db
      .query(
        "SELECT data FROM session_message WHERE session_id=? AND type='compaction' ORDER BY seq DESC LIMIT 1",
      )
      .get(id) as { data: string } | null;
    const boundary = row && JSON.parse(row.data);
    return boundary?.status === "completed" && typeof boundary.summary === "string" ? boundary.summary : null;
  } catch {
    return null;
  } finally {
    db.close();
  }
}

const levels: ReasoningEffort[] = ["low", "medium", "high", "xhigh", "max"];

function choices(reply: Wire, id: string): Wire[] {
  const flatten = (items: Wire[]): Wire[] =>
    items.flatMap((item) => (item.options ? flatten(item.options) : [item]));
  return flatten(reply.configOptions?.find((option: Wire) => option.id === id)?.options ?? []);
}

export async function runAcpJob(job: Job, options: Options): Promise<Reply> {
  if (job.kind === "tools")
    return { kind: "tools", tools: nativeToolIds.map((name) => ({ name, permission: name })) };
  const bin = process.env.WINDLINE_OPENCODE_BIN;
  const db = process.env.OPENCODE_DB;
  if (!bin || !db) throw { code: "provider_unavailable" };
  const provider: Wire = { ...job.auth.definitions };
  for (const [id, credentials] of Object.entries(job.auth.providers)) {
    provider[id] = { ...provider[id], options: { ...provider[id]?.options, ...credentials } };
  }
  const enabled = new Set(job.kind === "run" ? job.nativeTools?.map((tool) => tool.name) : []);
  // Visibility and execution are separate. Only allow explicitly approved ACP requests.
  const permission: Wire = { "*": job.kind !== "models" && job.disableOpenCodeTools ? "deny" : "ask" };
  if (job.kind !== "models") for (const name of job.disabledTools ?? []) permission[name] = "deny";
  const mcp = options.toolBridge?.definitions.length
    ? serveTools(options.toolBridge, options.signal)
    : undefined;
  if (mcp) Object.assign(permission, { "windline_*": "allow" });
  const cwd = process.env.WINDLINE_OPENCODE_WORKSPACE ?? join(dirname(db), "workspace");
  const system = job.kind === "run" ? job.systemPrompt : undefined;
  const inlineSystem = system && !/\{(env|file):/i.test(system) ? system : undefined;
  // Materialize only this job's providers. The parent removes the private XDG tree on exit.
  const configDir = join(process.env.XDG_CONFIG_HOME!, "opencode");
  await Promise.all([
    mkdir(cwd, { mode: 0o700, recursive: true }),
    mkdir(configDir, { mode: 0o700, recursive: true }),
  ]);
  await writeFile(
    join(configDir, "opencode.json"),
    JSON.stringify({
      provider,
      permission,
      ...(mcp
        ? { mcp: { windline: { type: "remote", url: mcp.definition.url, codemode: false, oauth: false } } }
        : {}),
      agent: { ...(inlineSystem ? { build: { prompt: inlineSystem } } : {}), title: { disable: true } },
      compaction: { auto: false },
      snapshot: false,
    }),
    { mode: 0o600, flag: "wx" },
  );
  const env = { ...process.env, OPENCODE_CONFIG_PROJECT_DISABLE: "1" };
  const proc = Bun.spawn([bin, "acp"], { cwd, env, stdin: "pipe", stdout: "pipe", stderr: "ignore" });
  const pending = new Map<number, ReturnType<typeof Promise.withResolvers<Wire>>>();
  let sequence = 0;
  let sessionId: string | undefined;
  let text = "",
    reasoning = "",
    contextTokens: number | undefined,
    contextWindow: number | undefined;
  let compacted = false;
  function send(body: Wire) {
    proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...body }) + "\n");
    void Promise.resolve(proc.stdin.flush()).catch(() => {
      proc.kill();
    });
  }
  function request(method: string, params: Wire) {
    if (options.signal.aborted || proc.exitCode !== null) throw { code: "provider_unavailable" };
    const id = ++sequence;
    const deferred = Promise.withResolvers<Wire>();
    pending.set(id, deferred);
    send({ id, method, params });
    return deferred.promise;
  }
  const close = async () => {
    if (proc.exitCode === null) proc.kill();
    mcp?.stop();
    await proc.exited;
  };
  options.onRuntime?.({ close });
  const cancel = () => {
    try {
      if (sessionId) send({ method: "session/cancel", params: { sessionId } });
    } finally {
      void close();
    }
  };
  options.signal.addEventListener("abort", cancel, { once: true });
  const approved = new Map<string, string>();
  async function respond({ method, params, id }: Wire) {
    if (method === "elicitation/create" && params.sessionId === sessionId) {
      const callId = params.toolCallId;
      const content: Record<string, string> = {};
      if (approved.get(callId) === "question") {
        for (const [key, field] of Object.entries<Wire>(params.requestedSchema?.properties ?? {})) {
          if (field.type !== "string" || key.endsWith("_custom")) continue;
          const answer = await options.toolBridge?.ask({
            type: "question",
            callId,
            prompt: field.description || field.title || params.message,
            options: field.oneOf?.map((choice: Wire) => ({ label: choice.title ?? choice.const })),
          });
          if (!answer) break;
          content[key] = field.oneOf?.find((choice: Wire) => choice.title === answer)?.const ?? answer;
        }
      }
      send({
        id,
        result: Object.keys(content).length ? { action: "accept", content } : { action: "cancel" },
      });
      return;
    }
    if (method !== "session/request_permission" || params.sessionId !== sessionId) {
      send({ id, error: { code: -32601, message: "Unsupported request" } });
      return;
    }
    const call = params.toolCall;
    const name = call.name;
    const allow =
      enabled.has(name) &&
      (await options.toolBridge?.requestApproval(call.toolCallId, name, call.rawInput ?? {}));
    const choice = params.options.find((opt: Wire) => opt.kind === (allow ? "allow_once" : "reject_once"));
    if (allow && choice) approved.set(call.toolCallId, name);
    send({
      id,
      result: {
        outcome: choice ? { outcome: "selected", optionId: choice.optionId } : { outcome: "cancelled" },
      },
    });
  }
  function update(u: Wire) {
    const retry = u._meta?.["opencode/retry"];
    if (retry?.error) {
      // Windline owns retry policy. End the attempt before ACP retries it independently.
      for (const wait of pending.values()) wait.reject(retry.error);
      return;
    }
    if (u.sessionUpdate === "usage_update") {
      contextTokens = u.used;
      contextWindow = u.size;
    }
    if (u._meta?.["opencode/compaction"]?.status === "completed") compacted = true;
    const name = approved.get(u.toolCallId);
    if (name && ["completed", "failed"].includes(u.status)) {
      approved.delete(u.toolCallId);
      options.emit({
        type: "tool_call_end",
        name,
        callId: u.toolCallId,
        mediation: "native",
        result: {
          content: [{ type: "text", text: String(u.title ?? name) }],
          isError: u.status === "failed",
        },
      });
    }
    if (u.content?.type !== "text") return;
    const delta = u.content.text;
    if (u.sessionUpdate === "agent_message_chunk") {
      text += delta;
      options.emit({ type: "text_delta", text: delta });
    } else if (u.sessionUpdate === "agent_thought_chunk") {
      reasoning += delta;
      options.emit({ type: "reasoning_delta", text: delta });
    }
  }
  async function read() {
    const reader = proc.stdout.getReader();
    const decoder = new TextDecoder("utf-8");
    let buffer = "";
    const handleLine = (raw: string) => {
      const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
      if (!line) return;
      const msg = JSON.parse(line);
      if (msg.method) {
        if (msg.id != null) void respond(msg).catch(cancel);
        else if (msg.method === "session/update" && msg.params.sessionId === sessionId)
          update(msg.params.update);
        return;
      }
      const wait = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error)
        wait?.reject({ ...msg.error.data, type: msg.error.data?.errorName, message: msg.error.message });
      else wait?.resolve(msg.result);
    };
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let start = 0;
        let newline = buffer.indexOf("\n", start);
        while (newline !== -1) {
          handleLine(buffer.slice(start, newline));
          start = newline + 1;
          newline = buffer.indexOf("\n", start);
        }
        if (start > 0) buffer = buffer.slice(start);
      }
      buffer += decoder.decode();
      if (buffer.length > 0) handleLine(buffer);
    } finally {
      reader.releaseLock();
      for (const wait of pending.values()) wait.reject({ code: "provider_unavailable" });
    }
  }
  void read().catch(cancel);
  const timer = setTimeout(cancel, 30000);
  try {
    await request("initialize", { protocolVersion: 1, clientCapabilities: { elicitation: { form: {} } } });
    const params = { cwd, mcpServers: [] };
    const resume = job.kind !== "models" && job.resume;
    const session = resume
      ? await request("session/resume", { ...params, sessionId: resume }).catch((error) => {
          if (/not found|unknown session/i.test(error.message)) return null;
          throw error;
        })
      : await request("session/new", params);
    if (!session) return { kind: "missing" };
    sessionId = resume || session.sessionId;
    if (!sessionId) throw new Error("Missing ACP session");
    const models = choices(session, "model");
    if (job.kind === "models") {
      // ACP only advertises variants for the selected model. Use the disposable discovery session.
      const catalog = [];
      for (const m of models) {
        const selected = await request("session/set_config_option", { sessionId, configId: "model", value: m.value });
        const variants = choices(selected, "effort").map(option => option.value);
        const efforts = levels.filter(level => variants.includes(level));
        catalog.push({
          ...(efforts.length ? { efforts } : {}),
          provider: "windline-opencode",
          id: m.value,
          label: m.name ?? m.value,
          supportsTools: true,
          supportsStreaming: true,
        });
      }
      return { kind: "models", models: catalog };
    }
    const [model, variant] = job.model.split("#");
    if (!models.some((m) => m.value === model)) throw { code: "model_not_found" };
    const selected = await request("session/set_config_option", {
      sessionId,
      configId: "model",
      value: model,
    });
    const efforts = choices(selected, "effort").map((o) => o.value);
    const supported = levels.filter((level) => efforts.includes(level));
    const effort = job.kind === "run" && job.effort;
    const effortUsed = effort
      ? (supported.find((level) => levels.indexOf(level) >= levels.indexOf(effort)) ?? supported.at(-1))
      : undefined;
    if (variant && !efforts.includes(variant)) throw { code: "invalid_request" };
    if (job.kind === "run" && efforts.length)
      await request("session/set_config_option", {
        sessionId,
        configId: "effort",
        value: variant ?? effortUsed ?? (efforts.includes("default") ? "default" : efforts[0]),
      });
    clearTimeout(timer);
    const prompt: Wire[] = [];
    if (job.kind === "compact") prompt.push({ type: "text", text: "/compact" });
    else {
      const parts = [
        inlineSystem ? undefined : job.systemPrompt,
        ...(job.prompt.history ?? []).map(historicalText),
        job.prompt.text,
        job.outputSchema &&
          "Respond only with JSON matching this schema: " + JSON.stringify(job.outputSchema),
        job.maxOutputTokens && "Limit the response to " + job.maxOutputTokens + " tokens.",
      ];
      prompt.push({ type: "text", text: parts.filter(Boolean).join("\n\n") });
      for (const file of job.prompt.files) {
        if (!file.uri.startsWith("data:")) throw { code: "invalid_request" };
        const marker = file.uri.indexOf(";base64,", 5);
        if (marker <= 5 || file.uri.indexOf(";", 5) !== marker) throw { code: "invalid_request" };
        const mimeType = file.uri.slice(5, marker);
        const data = file.uri.slice(marker + 8);
        prompt.push(
          mimeType.startsWith("image/")
            ? { type: "image", mimeType, data }
            : {
                type: "resource",
                resource: {
                  uri: "file:///" + encodeURIComponent(file.name ?? "attachment"),
                  mimeType,
                  blob: data,
                },
              },
        );
      }
    }
    const response = await request("session/prompt", { sessionId, prompt });
    const u = response.usage;
    const usage = u && {
      inputTokens: u.inputTokens,
      outputTokens: u.outputTokens,
      reasoningTokens: u.thoughtTokens,
      cacheReadTokens: u.cachedReadTokens,
      cacheWriteTokens: u.cachedWriteTokens,
      contextTokens,
      contextWindow,
    };
    if (usage) options.emit({ type: "usage", usage });
    if (job.kind === "compact") {
      if (!compacted) throw new Error("No compaction confirmation");
      return { kind: "compact", summary: text || summaryFromDatabase(db, sessionId), usage };
    }
    if (!["end_turn", "max_tokens", "cancelled"].includes(response.stopReason))
      throw { code: "provider_error" };
    const result: InferenceRunResult = {
      reason:
        response.stopReason === "end_turn"
          ? "stop"
          : response.stopReason === "max_tokens"
            ? "length"
            : "cancelled",
      text,
      reasoning,
      usage,
      effortUsed,
    };
    if (job.outputSchema && result.reason === "stop") result.structuredOutput = JSON.parse(text);
    return { kind: "run", nativeId: sessionId, result, contextWindow };
  } finally {
    clearTimeout(timer);
    options.signal.removeEventListener("abort", cancel);
    await close();
  }
}
