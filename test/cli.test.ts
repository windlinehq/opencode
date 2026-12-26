import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CliPrompts, ModelInfo, PluginCliHost, PluginContext, PluginRunInvocation } from "@windline/sdk";
import { createPluginCliHost } from "@windline/core";
import { runCli } from "../src/cli.js";
import { storedActionId } from "../src/config.js";

const roots: string[] = [];
const output = { stdout: [] as string[], stderr: [] as string[], prompt: "" };
let logSpy: ReturnType<typeof spyOn> | undefined;
let errorSpy: ReturnType<typeof spyOn> | undefined;
let writeSpy: ReturnType<typeof spyOn> | undefined;

function capture(): void {
  output.stdout.length = 0;
  output.stderr.length = 0;
  output.prompt = "";
  logSpy = spyOn(console, "log").mockImplementation((...values: unknown[]) => {
    output.stdout.push(values.map(String).join(" "));
  });
  errorSpy = spyOn(console, "error").mockImplementation((...values: unknown[]) => {
    output.stderr.push(values.map(String).join(" "));
  });
  writeSpy = spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
    output.prompt += String(chunk);
    return true;
  });
}

function context(dataDir: string): PluginContext {
  return {
    name: "windline-opencode",
    dataDir,
    missingWantedScopes: [],
    config: { get: () => ({ providers: {} }) },
    scopes: {
      providers: () => [],
      async call() { throw new Error("secret@1 must not be required by the CLI"); },
    },
  } as unknown as PluginContext;
}

function invocation(args: string[], pluginContext: PluginContext): PluginRunInvocation {
  return { args, context: pluginContext, userId: "fixture-user", token: "fixture-token" } as PluginRunInvocation;
}

async function withStdin<T>(value: string, action: () => Promise<T>): Promise<T> {
  const descriptor = Object.getOwnPropertyDescriptor(process, "stdin");
  const input = new PassThrough();
  Object.defineProperty(process, "stdin", {
    configurable: true,
    enumerable: descriptor?.enumerable ?? true,
    value: input,
  });
  input.end(value);
  try {
    return await action();
  } finally {
    if (descriptor) Object.defineProperty(process, "stdin", descriptor);
  }
}

afterEach(async () => {
  logSpy?.mockRestore();
  errorSpy?.mockRestore();
  writeSpy?.mockRestore();
  logSpy = undefined;
  errorSpy = undefined;
  writeSpy = undefined;
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

describe("OpenCode plugin CLI", () => {
  it("uses the credential action only after confirmation and keeps its input private", async () => {
    const root = await mkdtemp(join(tmpdir(), "windline-opencode-setup-"));
    roots.push(root);
    const pluginContext = context(root);
    const actionId = storedActionId("set", "openai");
    const secret = "private-setup-fixture";
    let confirmed = false;
    let promptsForKey = 0;
    let writes = 0;
    Object.assign(pluginContext.config, {
      async describe() { return { revision: 7, actions: [{ id: actionId }] }; },
      async action(...args: unknown[]) {
        expect(args).toEqual(["fixture-token", "windline-opencode", 7, actionId, { apiKey: secret }, true]);
        writes++;
      },
    });
    const prompts: CliPrompts = {
      async select<T extends string>() { return "login" as T; },
      async text() { return "openai"; },
      async multiselect() { return []; },
      async password() { promptsForKey++; return secret; },
      async confirm(_message, initial) { expect(initial).toBe(false); return confirmed; },
    };
    const lines: string[] = [];
    const io = { out: (line: string) => lines.push(line), err: (line: string) => lines.push(line) };
    const cli = createPluginCliHost({ interactive: true, io, prompts });
    const piped = createPluginCliHost({ interactive: false, io, prompts });
    const input = { ...invocation(["setup"], pluginContext), userId: "root", cli };
    const models = async () => { throw new Error("Unexpected catalog lookup"); };
    expect(await runCli({ ...input, args: ["setup", "--help"] }, models)).toBe(0);
    expect(await runCli({ ...input, args: ["setup", "--json"] }, models)).toBe(2);
    expect(await runCli({ ...input, cli: piped }, models)).toBe(2);
    expect(await runCli(input, models)).toBe(0);
    expect([promptsForKey, writes]).toEqual([0, 0]);
    confirmed = true;
    expect(await runCli(input, models)).toBe(0);
    expect([promptsForKey, writes]).toEqual([1, 1]);
    expect(lines.join("\n")).not.toContain(secret);
    expect(lines.join("\n")).toContain("windline plugin reload opencode");
  });

  it("imports only provider metadata from setup using the described revision", async () => {
    const root = await mkdtemp(join(tmpdir(), "windline-opencode-setup-import-"));
    roots.push(root);
    const pluginContext = context(root);
    const file = join(root, "opencode.json");
    const secret = "private-import-fixture";
    await writeFile(file, JSON.stringify({ provider: { local: {
      npm: "@ai-sdk/openai-compatible",
      options: { baseURL: "http://127.0.0.1:9999/v1", apiKey: secret },
      models: { demo: { name: "Demo" } },
    } } }));
    let writes = 0;
    Object.assign(pluginContext.config, {
      async describe() { return { revision: 11, values: {} }; },
      async patch(_token: string, _plugin: string, revision: number, patch: unknown) {
        expect(revision).toBe(11);
        expect(patch).toEqual({ importedProviders: { local: {
          npm: "@ai-sdk/openai-compatible", options: { baseURL: "http://127.0.0.1:9999/v1" },
          name: "local", models: { demo: { name: "Demo" } },
        } } });
        writes++;
      },
    });
    const lines: string[] = [];
    const prompts: CliPrompts = {
      async select<T extends string>() { return "import" as T; },
      async text(message) { return message.includes("provider ID") ? "local" : file; },
      async multiselect() { return []; },
      async password() { throw new Error("Unexpected password prompt"); },
      async confirm(message, initial) {
        expect(initial).toBe(false);
        expect(message).toContain("http://127.0.0.1:9999");
        return true;
      },
    };
    const cli = createPluginCliHost({ interactive: true, prompts, io: { out: (line) => lines.push(line), err: (line) => lines.push(line) } });
    expect(await runCli({ ...invocation(["setup"], pluginContext), userId: "root", cli }, async () => [])).toBe(0);
    expect(writes).toBe(1);
    expect(lines.join("\n")).not.toContain(secret);
    expect(lines.join("\n")).toContain("Configure credentials separately");
  });

  it("replaces a literal with a reference without sending the literal back to Core", async () => {
    const root = await mkdtemp(join(tmpdir(), "windline-opencode-setup-ref-"));
    roots.push(root);
    const pluginContext = context(root);
    const secret = "private-legacy-opencode-fixture";
    const baseURL = "https://gateway.example.test/v1";
    Object.assign(pluginContext.config, { get: () => ({ providers: { openai: { apiKey: secret, baseURL } } }) });
    const prompts: CliPrompts = {
      async select<T extends string>(message: string) { return (message === "OpenCode setup" ? "reference" : "apiKeyEnv") as T; },
      async text(message) { return message.includes("provider ID") ? "openai" : "OPENCODE_FIXTURE"; },
      async multiselect() { return []; },
      async password() { throw new Error("Unexpected password prompt"); },
      async confirm(_message, initial) { expect(initial).toBe(false); return true; },
    };
    const lines: string[] = [];
    const cli = createPluginCliHost({ interactive: true, prompts, io: { out: (line) => lines.push(line), err: (line) => lines.push(line) } });
    const input = { ...invocation(["setup"], pluginContext), userId: "root", cli };
    expect(await runCli(input, async () => [])).toBe(1);
    expect(lines.join("\n")).toContain("Update Windline Core");
    let writes = 0;
    expect(await runCli({ ...input, setupConfig: { async patch(patch) {
      expect(patch).toEqual({ providers: { openai: { apiKeyEnv: "OPENCODE_FIXTURE", baseURL } } });
      writes++;
    } } }, async () => [])).toBe(0);
    expect(writes).toBe(1);
    expect(lines.join("\n")).not.toContain(secret);
  });

  it("uses a hidden injected password prompt only for interactive login", async () => {
    capture();
    const root = await mkdtemp(join(tmpdir(), "windline-opencode-interactive-"));
    roots.push(root);
    const pluginContext = context(join(root, "plugin-data"));
    const secret = "hidden-interactive-fixture-key";
    const prompts: CliPrompts = {
      async select<T extends string>(_message: string, options: readonly { value: T }[]) {
        expect(options.map((option) => String(option.value))).toContain("login");
        return "login" as T;
      },
      async multiselect() { return []; },
      async text(message) { return message.includes("provider") ? "openai" : ""; },
      async password(message) { expect(message).toBe("API key"); return secret; },
      async confirm() { return false; },
    };
    const lines: string[] = [];
    const cli = createPluginCliHost({ interactive: true, io: { out: (line) => lines.push(line), err: (line) => lines.push(line) }, prompts });
    expect(await runCli({ ...invocation([], pluginContext), cli }, async () => [])).toBe(0);
    expect(output.prompt).toBe("");
    expect(lines.join("\n")).toContain("Stored an API key for openai.");
    expect(lines.join("\n")).not.toContain(secret);
    expect(await runCli(invocation(["status", "openai", "--json"], pluginContext), async () => [])).toBe(0);
    expect(JSON.parse(output.stdout.at(-1)!)).toEqual({ providers: [{ provider: "openai", configured: true }] });
  });

  it("cancels a password prompt without storing a key", async () => {
    capture();
    const root = await mkdtemp(join(tmpdir(), "windline-opencode-cancel-"));
    roots.push(root);
    const pluginContext = context(join(root, "plugin-data"));
    const cancelled = new Error("prompt cancelled");
    const prompts: CliPrompts = {
      async select<T extends string>() { return "login" as T; }, async multiselect() { return []; },
      async text() { return "openai"; }, async password() { throw cancelled; }, async confirm() { return false; },
    };
    const base = createPluginCliHost({ interactive: true, io: { out: () => {}, err: () => {} }, prompts });
    const cli = { ...base, isCancelled: (error: unknown) => error === cancelled, printError: () => 130 } as PluginCliHost;
    expect(await runCli({ ...invocation(["login", "openai"], pluginContext), cli }, async () => [])).toBe(130);
    expect(await runCli(invocation(["status", "openai", "--json"], pluginContext), async () => [])).toBe(0);
    expect(JSON.parse(output.stdout.at(-1)!)).toEqual({ providers: [{ provider: "openai", configured: false }] });
  });

  it("stores a stdin key locally, reports status, and logs out without requiring secret@1", async () => {
    capture();
    const root = await mkdtemp(join(tmpdir(), "windline-opencode-cli-"));
    roots.push(root);
    const pluginContext = context(join(root, "plugin-data"));
    const secret = "cli-private-key-fixture-do-not-print";

    const login = await withStdin(`${secret}\n`, () => runCli(invocation(["login", "openai"], pluginContext), async () => []));
    expect(login).toBe(0);
    expect(output.prompt).toContain("API key: ");
    expect(output.stdout.join("\n")).toContain("Stored an API key for openai");
    expect(output.stdout.join("\n") + output.stderr.join("\n") + output.prompt).not.toContain(secret);
    expect(pluginContext.scopes.providers("secret@1")).toEqual([]);

    const status = await runCli(invocation(["status", "--json"], pluginContext), async () => []);
    expect(status).toBe(0);
    expect(JSON.parse(output.stdout.at(-1)!)).toEqual({ providers: [{ provider: "openai", configured: true }] });
    expect(output.stdout.at(-1)).not.toContain(secret);

    const logout = await runCli(invocation(["logout", "openai", "--json"], pluginContext), async () => []);
    expect(logout).toBe(0);
    expect(JSON.parse(output.stdout.at(-1)!)).toEqual({ provider: "openai", loggedOut: true, deleted: true });
    expect((await runCli(invocation(["status", "openai", "--json"], pluginContext), async () => []))).toBe(0);
    expect(JSON.parse(output.stdout.at(-1)!)).toEqual({ providers: [{ provider: "openai", configured: false }] });
  });

  it("prints help, renders model lists, and rejects unsupported syntax without echoing arguments", async () => {
    capture();
    const root = await mkdtemp(join(tmpdir(), "windline-opencode-cli-"));
    roots.push(root);
    const pluginContext = context(join(root, "plugin-data"));
    const model: ModelInfo = {
      provider: "windline-opencode",
      id: "openai/example-model",
      label: "Example Model",
      supportsTools: true,
      supportsStreaming: true,
    };

    expect(await runCli(invocation([], pluginContext), async () => [])).toBe(0);
    expect(output.stdout.join("\n")).toContain("windline plugin opencode login <provider-id>");
    expect(await runCli(invocation(["models"], pluginContext), async () => [model])).toBe(0);
    expect(output.stdout.at(-1)).toBe("openai/example-model\tExample Model");
    expect(await runCli(invocation(["models", "--json"], pluginContext), async () => [model])).toBe(0);
    expect(JSON.parse(output.stdout.at(-1)!)).toEqual([model]);

    const credential = "must-not-be-accepted-as-argv";
    expect(await runCli(invocation(["login", "openai", credential], pluginContext), async () => [])).toBe(2);
    expect(output.stderr.at(-1)).toContain("Usage");
    expect(output.stderr.at(-1)).not.toContain(credential);
  });

  it("uses safe generic errors for catalog failures", async () => {
    capture();
    const root = await mkdtemp(join(tmpdir(), "windline-opencode-cli-"));
    roots.push(root);
    const pluginContext = context(join(root, "plugin-data"));
    const secret = "private-provider-response-key";
    const result = await runCli(invocation(["models"], pluginContext), async () => {
      throw { code: "provider_error", message: `response included ${secret}`, retryable: false };
    });
    expect(result).toBe(1);
    expect(output.stderr.join("\n")).toBe("OpenCode command failed.");
    expect(output.stderr.join("\n")).not.toContain(secret);
  });
});
