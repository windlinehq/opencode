import { chmod, lstat, mkdir, mkdtemp, rm } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import type { FromChild, Job, Reply, ToChild } from "./protocol.js";
import { isFromChild } from "./validation.js";
import { OpenCodeError, toInferenceError } from "./errors.js";

type Child = ReturnType<typeof Bun.spawn>;

export interface IsolatedRunOptions {
  dataDir: string;
  dbPath?: string;
  privateWorkspace?: string;
  workspaceDir?: string;
  signal: AbortSignal;
  onMessage(message: Extract<FromChild, { type: "event" | "call" | "approval" | "question" }>, send: (message: ToChild) => void): void | Promise<void>;
}

const active = new Set<Child>();
const workerPath = fileURLToPath(new URL("./worker.ts", import.meta.url));
const TERMINATION_GRACE_MS = 150;
let cachedOpenCodeBinPathEnv: string | undefined;
let cachedOpenCodeBin: string | undefined;

function resolveOpenCodeBin(): string {
  const pathEnv = process.env.PATH;
  if (cachedOpenCodeBin !== undefined && cachedOpenCodeBinPathEnv === pathEnv) {
    return cachedOpenCodeBin;
  }
  cachedOpenCodeBinPathEnv = pathEnv;
  cachedOpenCodeBin = Bun.which("opencode") ?? "";
  return cachedOpenCodeBin;
}

function isWithin(parentPath: string, childPath: string): boolean {
  const path = relative(resolve(parentPath), resolve(childPath));
  return path === "" || (!path.startsWith(`..${sep}`) && path !== ".." && !isAbsolute(path));
}

function cancelledError(): OpenCodeError {
  return new OpenCodeError("cancelled", "The OpenCode request was cancelled.");
}

function safeSend(child: Child, message: ToChild): boolean {
  try {
    if (child.exitCode !== null) return false;
    child.send(message);
    return true;
  } catch {
    return false;
  }
}

function waitForExit(child: Child, ms: number): Promise<boolean> {
  if (child.exitCode !== null) return Promise.resolve(true);
  return Promise.race([
    child.exited.then(() => true, () => true),
    new Promise<boolean>((resolveWait) => setTimeout(() => resolveWait(false), ms)),
  ]);
}

async function stopChild(child: Child): Promise<void> {
  if (child.exitCode !== null) return;
  safeSend(child, { type: "cancel" });
  if (await waitForExit(child, TERMINATION_GRACE_MS)) return;
  try { child.kill("SIGTERM"); } catch { /* The worker may have exited. */ }
  if (await waitForExit(child, TERMINATION_GRACE_MS)) return;
  try { child.kill("SIGKILL"); } catch { /* The worker may have exited. */ }
  await waitForExit(child, 1_000);
}

export async function createPrivateRoot(dataDir: string): Promise<string> {
  const data = resolve(dataDir);
  await mkdir(data, { recursive: true, mode: 0o700 });
  const scratch = join(data, "scratch");
  try {
    await mkdir(scratch, { recursive: true, mode: 0o700 });
  } catch (error) {
    throw new OpenCodeError(
      "provider_unavailable",
      (error as NodeJS.ErrnoException).code === "EEXIST"
        ? "The OpenCode scratch path is not a directory."
        : "The OpenCode scratch directory is unavailable.",
    );
  }
  try {
    const info = await lstat(scratch);
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new OpenCodeError("provider_unavailable", "The OpenCode scratch directory is not a private directory.");
    }
    if ((info.mode & 0o077) !== 0) await chmod(scratch, 0o700);
  } catch (error) {
    if (error instanceof OpenCodeError) throw error;
    throw new OpenCodeError("provider_unavailable", "The OpenCode scratch directory is unavailable.");
  }

  const root = await mkdtemp(join(scratch, "opencode-job-"));
  try {
    await chmod(root, 0o700);
    await Promise.all(
      ["home", "tmp", "xdg-data", "xdg-config", "xdg-cache", "xdg-state", "xdg-runtime"].map(async (name) => {
        const path = join(root, name);
        await mkdir(path, { mode: 0o700 });
        await chmod(path, 0o700);
      }),
    );
    return root;
  } catch (error) {
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

function emptyEnvironment(root: string, dbPath: string): Record<string, string> {
  return {
    HOME: join(root, "home"),
    TMPDIR: join(root, "tmp"),
    XDG_DATA_HOME: join(root, "xdg-data"),
    XDG_CONFIG_HOME: join(root, "xdg-config"),
    XDG_CACHE_HOME: join(root, "xdg-cache"),
    XDG_STATE_HOME: join(root, "xdg-state"),
    XDG_RUNTIME_DIR: join(root, "xdg-runtime"),
    WINDLINE_OPENCODE_DB: dbPath,
    OPENCODE_DB: dbPath,
    OPENCODE_DISABLE_MODELS_FETCH: "1",
    OPENCODE_DISABLE_AUTOUPDATE: "1",
    WINDLINE_OPENCODE_BIN: resolveOpenCodeBin(),
    PATH: "/usr/local/bin:/usr/bin:/bin",
  };
}

function invalidChildMessage(): OpenCodeError {
  return new OpenCodeError("provider_error", "The OpenCode worker returned an invalid protocol message.");
}

export async function runIsolated(job: Job, options: IsolatedRunOptions): Promise<Reply> {
  if (options.signal.aborted) throw cancelledError();
  let root: string | undefined;
  let cwd: string | undefined;
  let child: Child | undefined;
  try {
    root = await createPrivateRoot(options.dataDir);
    const defaultDbPath = join(root, "xdg-data", "opencode", "opencode.db");
    const dbPath = options.dbPath ?? defaultDbPath;
    if (!isAbsolute(dbPath)) throw new OpenCodeError("invalid_request", "The OpenCode database path must be absolute.");
    const absoluteDbPath = resolve(dbPath);
    await mkdir(dirname(absoluteDbPath), { recursive: true, mode: 0o700 });
    cwd = await mkdtemp(join(tmpdir(), "windline-opencode-cwd-"));
    await chmod(cwd, 0o700);
    if (options.workspaceDir && isWithin(options.workspaceDir, cwd)) {
      throw new OpenCodeError("provider_unavailable", "A private OpenCode working directory could not be created outside the project.");
    }
    if (options.signal.aborted) throw cancelledError();

    let settled = false;
    let cancelled = false;
    let resolveReply!: (reply: Reply) => void;
    let rejectReply!: (error: unknown) => void;
    const reply = new Promise<Reply>((resolvePromise, rejectPromise) => {
      resolveReply = resolvePromise;
      rejectReply = rejectPromise;
    });
    const resolveOnce = (value: Reply) => {
      if (settled) return;
      settled = true;
      resolveReply(value);
    };
    const rejectOnce = (error: unknown) => {
      if (settled) return;
      settled = true;
      rejectReply(error);
    };

    try {
      child = Bun.spawn({
        cmd: [process.execPath, workerPath],
        cwd,
        env: {
          ...emptyEnvironment(root, absoluteDbPath),
          ...(options.privateWorkspace ? { WINDLINE_OPENCODE_WORKSPACE: options.privateWorkspace } : {}),
        },
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
        ipc(message, subprocess) {
          if (!isFromChild(message)) {
            rejectOnce(invalidChildMessage());
            void stopChild(subprocess);
            return;
          }
          if (message.type === "done") {
            resolveOnce(message.reply);
            return;
          }
          if (message.type === "error") {
            rejectOnce(toInferenceError(message.error));
            return;
          }
          Promise.resolve(options.onMessage(message, (outgoing) => {
            if (!safeSend(subprocess, outgoing)) throw new OpenCodeError("provider_unavailable", "The OpenCode worker IPC channel closed.");
          })).catch((error: unknown) => {
            rejectOnce(error);
            void stopChild(subprocess);
          });
        },
      });
      active.add(child);
      child.exited.then((exitCode) => {
        if (!settled) {
          rejectOnce(cancelled || options.signal.aborted
            ? cancelledError()
            : new OpenCodeError("provider_error", `The OpenCode worker exited before returning a result (${exitCode}).`));
        }
      }).catch(() => {
        if (!settled) rejectOnce(cancelled || options.signal.aborted ? cancelledError() : invalidChildMessage());
      });
      if (options.signal.aborted) {
        cancelled = true;
        rejectOnce(cancelledError());
        void stopChild(child);
      } else if (!safeSend(child, { type: "start", job })) {
        rejectOnce(new OpenCodeError("provider_unavailable", "The OpenCode worker IPC channel could not be opened."));
        void stopChild(child);
      }

      const abort = () => {
        cancelled = true;
        rejectOnce(cancelledError());
        if (child) void stopChild(child);
      };
      options.signal.addEventListener("abort", abort, { once: true });
      if (options.signal.aborted) abort();
      try {
        return await reply;
      } finally {
        options.signal.removeEventListener("abort", abort);
      }
    } catch (error) {
      throw error;
    }
  } catch (error) {
    if (options.signal.aborted) throw cancelledError();
    throw error;
  } finally {
    if (child) {
      if (child.exitCode === null) await stopChild(child);
      await waitForExit(child, 1_000);
      active.delete(child);
    }
    if (cwd) await rm(cwd, { recursive: true, force: true }).catch(() => undefined);
    if (root) await rm(root, { recursive: true, force: true }).catch(() => undefined);
  }
}

export async function terminateAllChildren(): Promise<void> {
  const children = [...active];
  await Promise.all(children.map((child) => stopChild(child)));
  for (const child of children) active.delete(child);
}
