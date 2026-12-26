import { destination, isLink, readSecretValue, removeSecret, stageSecret, type SecretLink } from "./secrets.js";
import { importedProviders } from "./profile.js";
import { createHash } from "node:crypto";
import { constants as FS_CONSTANTS } from "node:fs";
import { chmod, lstat, mkdir, open, readdir, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import type { InferenceError, PluginContext } from "@windline/sdk";
import type { Auth } from "./protocol.js";

const SECRET_SCOPE = "secret@1";
const PROVIDER_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const CONFIG_SUBSTITUTION = /\{(?:env|file):/i;
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const INFERENCE_ERROR_CODES = new Set<InferenceError["code"]>([
  "context_overflow",
  "rate_limit",
  "auth",
  "permission_denied",
  "model_not_found",
  "invalid_request",
  "cancelled",
  "provider_unavailable",
  "provider_error",
]);

type RecordValue = Record<string, unknown>;
type StoredKey = { providerID: string } & ({ apiKey: string; ref?: never } | { ref: SecretLink; apiKey?: never });

function isRecord(value: unknown): value is RecordValue {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function record(value: unknown): RecordValue | undefined {
  return isRecord(value) ? value : undefined;
}

function inferenceError(code: InferenceError["code"], message: string): never {
  throw { code, message, retryable: code === "provider_unavailable" } satisfies InferenceError;
}

function hash(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export function isOpenCodeProviderId(value: string): boolean {
  return PROVIDER_ID.test(value);
}

function checkedString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length === 0) {
    inferenceError("invalid_request", `${field} must be a non-empty string.`);
  }
  if (CONFIG_SUBSTITUTION.test(value)) {
    inferenceError("invalid_request", `${field} must not contain OpenCode config substitutions.`);
  }
  return value;
}

export function validateOpenCodeBaseURL(value: unknown, providerID: string): string | undefined {
  if (value === undefined) return undefined;
  const raw = checkedString(value, `The baseURL for ${providerID}`);
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    inferenceError("invalid_request", `The baseURL for ${providerID} must be a valid URL.`);
  }
  if (
    url.protocol !== "https:" &&
    !(url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname.toLowerCase()))
  ) {
    inferenceError("invalid_request", `The baseURL for ${providerID} must use HTTPS, or HTTP on loopback.`);
  }
  if (url.username || url.password || url.search || url.hash) {
    inferenceError("invalid_request", `The baseURL for ${providerID} must not contain credentials, a query, or a fragment.`);
  }
  return url.toString().replace(/\/$/, "");
}

export function parseSecretReference(value: unknown): { id: string; provider?: string } {
  if (typeof value !== "string") inferenceError("invalid_request", "apiKeySecret must be a secret reference.");
  const match = /^secret:([^:]+)(?::([^:]+))?$/.exec(value);
  if (!match) inferenceError("invalid_request", "apiKeySecret must use secret:<id> or secret:<id>:<provider>.");
  return { id: match[1]!, ...(match[2] ? { provider: match[2] } : {}) };
}

export function validateOpenCodeApiKey(value: unknown, providerID: string): string {
  const key = checkedString(value, `The API key for ${providerID}`);
  if (/[\u0000-\u001f\u007f-\u009f]/.test(key)) {
    inferenceError("invalid_request", `The API key for ${providerID} contains control characters.`);
  }
  return key;
}

function isNotFound(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && (error as { code?: unknown }).code === "ENOENT";
}

function authDirectory(context: PluginContext): string {
  return join(context.dataDir, "auth");
}

function storedKeyPath(context: PluginContext, providerID: string): string {
  return join(authDirectory(context), `${hash(providerID)}.json`);
}

async function ensureAuthDirectory(context: PluginContext): Promise<string> {
  try {
    let dataStat;
    try {
      dataStat = await lstat(context.dataDir);
    } catch (error) {
      if (!isNotFound(error)) throw error;
      await mkdir(context.dataDir, { recursive: true, mode: 0o700 });
      dataStat = await lstat(context.dataDir);
    }
    if (!dataStat.isDirectory() || dataStat.isSymbolicLink()) {
      inferenceError("provider_unavailable", "The OpenCode plugin data directory is not a private directory.");
    }
    let authStat;
    try {
      authStat = await lstat(authDirectory(context));
    } catch (error) {
      if (!isNotFound(error)) throw error;
      try {
        await mkdir(authDirectory(context), { mode: 0o700 });
      } catch (mkdirError) {
        if (typeof mkdirError !== "object" || mkdirError === null || !("code" in mkdirError) || mkdirError.code !== "EEXIST") {
          throw mkdirError;
        }
      }
      authStat = await lstat(authDirectory(context));
    }
    if (!authStat.isDirectory() || authStat.isSymbolicLink()) {
      inferenceError("provider_unavailable", "The OpenCode credential directory must be a real directory.");
    }
    if ((authStat.mode & 0o077) !== 0) await chmod(authDirectory(context), 0o700);
    return authDirectory(context);
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && (error as { code?: unknown }).code === "ELOOP") {
      inferenceError("provider_unavailable", "The OpenCode credential directory must not be a symlink.");
    }
    throw error;
  }
}

function isInferenceError(error: unknown): error is InferenceError {
  return isRecord(error) && typeof error.code === "string" && INFERENCE_ERROR_CODES.has(error.code as InferenceError["code"]) &&
    typeof error.message === "string";
}

async function readStoredKeyFile(context: PluginContext, providerID: string) {
  const record = await readRecord(context, providerID);
  if (!record) return;
  return record.ref ? validateOpenCodeApiKey(await readSecretValue(context, record.ref), providerID) : record.apiKey;
}

function parseRecord(parsed: unknown, providerID: string): StoredKey {
  if (isRecord(parsed) && parsed.providerID === providerID) {
    if (parsed.version === 2 && isLink(parsed.ref)) return { providerID, ref: parsed.ref };
    if (parsed.version === 1) return { providerID, apiKey: validateOpenCodeApiKey(parsed.apiKey, providerID) };
  }
  return inferenceError("provider_unavailable", "The OpenCode credential file is invalid.");
}

async function readRecord(context: PluginContext, providerID: string): Promise<StoredKey | undefined> {
  await ensureAuthDirectory(context);
  const path = storedKeyPath(context, providerID);
  let stat;
  try {
    stat = await lstat(path);
  } catch (error) {
    if (isNotFound(error)) return undefined;
    throw error;
  }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 16_384) {
    inferenceError("provider_unavailable", "The OpenCode credential file must be a small regular file, not a symlink.");
  }
  const handle = await open(path, FS_CONSTANTS.O_RDONLY | (FS_CONSTANTS.O_NOFOLLOW ?? 0));
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.size > 16_384) {
      inferenceError("provider_unavailable", "The OpenCode credential file is invalid.");
    }
    const parsed = JSON.parse(await handle.readFile("utf8")) as unknown;
    return parseRecord(parsed, providerID);
  } finally {
    await handle.close();
  }
}

async function listStoredKeyFiles(context: PluginContext): Promise<StoredKey[]> {
  const directory = await ensureAuthDirectory(context);
  const filenames = await readdir(directory).catch((error: unknown) => {
    if (isNotFound(error)) return [];
    throw error;
  });
  const candidates = filenames.filter((filename) => /^[a-f0-9]{64}\.json$/.test(filename));
  const items = await Promise.all(candidates.map(async (filename): Promise<StoredKey | undefined> => {
    const path = join(directory, filename);
    try {
      const stat = await lstat(path);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 16_384) return undefined;
      const handle = await open(path, FS_CONSTANTS.O_RDONLY | (FS_CONSTANTS.O_NOFOLLOW ?? 0));
      let parsed: unknown;
      try {
        const opened = await handle.stat();
        if (!opened.isFile() || opened.size > 16_384) return undefined;
        parsed = JSON.parse(await handle.readFile("utf8"));
      } finally {
        await handle.close();
      }
      if (!isRecord(parsed) || typeof parsed.providerID !== "string") return undefined;
      if (!isOpenCodeProviderId(parsed.providerID) || filename !== `${hash(parsed.providerID)}.json`) return undefined;
      try {
        return parseRecord(parsed, parsed.providerID);
      } catch {
        // A bad file for one provider is skipped without hiding other credentials.
        return undefined;
      }
    } catch {
      // Ignore an unreadable, malformed, or symlinked credential file and continue with other providers.
      return undefined;
    }
  }));
  return items.filter((item): item is StoredKey => item !== undefined);
}

async function listStoredKeyProviderIds(context: PluginContext): Promise<string[]> {
  const directory = authDirectory(context);
  let directoryStat;
  try {
    directoryStat = await lstat(directory);
  } catch (error) {
    if (isNotFound(error)) return [];
    throw error;
  }
  if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink() || (directoryStat.mode & 0o077) !== 0) return [];
  const filenames = await readdir(directory).catch((error: unknown) => {
    if (isNotFound(error)) return [];
    throw error;
  });
  const candidates = filenames.filter((filename) => /^[a-f0-9]{64}\.json$/.test(filename));
  const ids = await Promise.all(candidates.map(async (filename): Promise<string | undefined> => {
    const path = join(directory, filename);
    try {
      const stat = await lstat(path);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 16_384 || (stat.mode & 0o077) !== 0) return undefined;
      const handle = await open(path, FS_CONSTANTS.O_RDONLY | (FS_CONSTANTS.O_NOFOLLOW ?? 0));
      let parsed: unknown;
      try {
        const opened = await handle.stat();
        if (!opened.isFile() || opened.size > 16_384 || (opened.mode & 0o077) !== 0) return undefined;
        parsed = JSON.parse(await handle.readFile("utf8")) as unknown;
      } finally {
        await handle.close();
      }
      if (!isRecord(parsed) || typeof parsed.providerID !== "string" || !isOpenCodeProviderId(parsed.providerID) ||
          filename !== `${hash(parsed.providerID)}.json`) return undefined;
      parseRecord(parsed, parsed.providerID);
      return parsed.providerID;
    } catch {
      // A malformed or unreadable credential stays hidden from configuration descriptions.
      return undefined;
    }
  }));
  return ids.filter((id): id is string => id !== undefined);
}

export function encodeStoredKey(providerID: string, value: unknown): string {
  if (!isOpenCodeProviderId(providerID)) inferenceError("invalid_request", "The OpenCode provider id is invalid.");
  const apiKey = validateOpenCodeApiKey(value, providerID);
  const content = JSON.stringify({ version: 1, providerID, apiKey });
  if (!apiKey.trim() || Buffer.byteLength(content) > 16_384) inferenceError("invalid_request", "Invalid API key length.");
  return content;
}

export async function storeOpenCodeApiKey(context: PluginContext, providerID: string, value: unknown): Promise<void> {
  const local = encodeStoredKey(providerID, value);
  const old = (await readRecord(context, providerID))?.ref;
  const provider = destination(context, old);
  const ref = provider ? await stageSecret(context, provider, "opencode-" + hash(providerID), value as string) : undefined;
  try {
    await writeRecord(context, providerID, ref ? JSON.stringify({ version: 2, providerID, ref }) : local);
  } catch (error) {
    if (ref) await removeSecret(context, ref).catch(() => {});
    throw error;
  }
  if (old) await removeSecret(context, old).catch(() => context.log("Previous OpenCode credential needs manual cleanup."));
}

export async function migrateSecrets(context: PluginContext) {
  const local = (await listStoredKeyFiles(context)).filter(key => !key.ref);
  if (local.length) destination(context, undefined, true);
  for (const { providerID, apiKey } of local) await storeOpenCodeApiKey(context, providerID, apiKey);
  return local.length;
}

async function writeRecord(context: PluginContext, providerID: string, content: string) {
  const directory = authDirectory(context);
  const target = storedKeyPath(context, providerID);
  const temporary = join(directory, `.${hash(providerID)}-${process.pid}-${Date.now()}.tmp`);
  const handle = await open(
    temporary,
    FS_CONSTANTS.O_WRONLY | FS_CONSTANTS.O_CREAT | FS_CONSTANTS.O_EXCL | (FS_CONSTANTS.O_NOFOLLOW ?? 0),
    0o600,
  );
  try {
    await handle.writeFile(content, "utf8");
    await handle.chmod(0o600);
    await handle.sync();
    await handle.close();
    await rename(temporary, target);
  } catch (error) {
    await handle.close().catch(() => undefined);
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
}

export async function removeOpenCodeApiKey(context: PluginContext, providerID: string): Promise<boolean> {
  if (!isOpenCodeProviderId(providerID)) inferenceError("invalid_request", "The OpenCode provider id is invalid.");
  const record = await readRecord(context, providerID);
  if (!record) return false;
  if (record.ref) await removeSecret(context, record.ref);
  await unlink(storedKeyPath(context, providerID));
  return true;
}

function secretProviders(context: PluginContext, selected?: string): string[] {
  const providers = context.scopes.providers(SECRET_SCOPE);
  return selected ? providers.filter((provider) => provider === selected) : providers;
}

async function readSecret(context: PluginContext, reference: unknown, providerID: string): Promise<string> {
  const selector = parseSecretReference(reference);
  let providers: string[];
  try {
    providers = secretProviders(context, selector.provider);
  } catch {
    inferenceError("auth", `The configured API key secret for ${providerID} could not be read.`);
  }
  for (const provider of providers) {
    try {
      const result = record(await context.scopes.call(SECRET_SCOPE, provider, "get", { id: selector.id }));
      if (typeof result?.value === "string") return validateOpenCodeApiKey(result.value, providerID);
    } catch {
      // Secret provider details may contain private metadata or credential text.
    }
  }
  inferenceError("auth", `The configured API key secret for ${providerID} could not be read.`);
}

async function configuredApiKey(
  context: PluginContext,
  providerID: string,
  entry: RecordValue,
  sourceEnv: NodeJS.ProcessEnv,
): Promise<string | undefined> {
  const fields = ["apiKey", "apiKeyEnv", "apiKeySecret"] as const;
  const configured = fields.filter((field) => entry[field] !== undefined);
  if (configured.length > 1) {
    inferenceError("invalid_request", `Choose one API key source for ${providerID}: apiKey, apiKeyEnv, or apiKeySecret.`);
  }
  const field = configured[0];
  if (field === "apiKey") return validateOpenCodeApiKey(entry.apiKey, providerID);
  if (field === "apiKeyEnv") {
    const name = checkedString(entry.apiKeyEnv, `The apiKeyEnv for ${providerID}`);
    if (!ENV_NAME.test(name)) inferenceError("invalid_request", `The apiKeyEnv for ${providerID} must be an environment variable name.`);
    const key = sourceEnv[name];
    if (!key) inferenceError("auth", `The configured API key environment variable for ${providerID} is unavailable.`);
    return validateOpenCodeApiKey(key, providerID);
  }
  if (field === "apiKeySecret") return readSecret(context, entry.apiKeySecret, providerID);
  return readStoredKeyFile(context, providerID);
}

function selectedProvider(model?: string): string | undefined {
  if (model === undefined) return undefined;
  if (typeof model !== "string") inferenceError("invalid_request", "The requested OpenCode model is invalid.");
  const slash = model.indexOf("/");
  if (slash <= 0 || slash === model.length - 1) {
    inferenceError("invalid_request", "Model ids must use provider/model.");
  }
  const providerID = model.slice(0, slash);
  if (!isOpenCodeProviderId(providerID)) inferenceError("invalid_request", "The requested OpenCode provider is invalid.");
  return providerID;
}

export function hasCredentialSource(entry: RecordValue): boolean {
  return ["apiKey", "apiKeyEnv", "apiKeySecret"].some((field) => entry[field] !== undefined);
}

async function resolveProvider(
  context: PluginContext,
  providerID: string,
  entry: RecordValue | undefined,
  sourceEnv: NodeJS.ProcessEnv,
  strict: boolean,
): Promise<{ apiKey: string; baseURL?: string } | undefined> {
  let baseURL: string | undefined;
  try {
    baseURL = validateOpenCodeBaseURL(entry?.baseURL, providerID);
  } catch (error) {
    if (strict || (providerID === "opencode" && entry && Object.hasOwn(entry, "baseURL"))) throw error;
    return undefined;
  }

  let apiKey: string | undefined;
  if (entry && hasCredentialSource(entry)) {
    try {
      apiKey = await configuredApiKey(context, providerID, entry, sourceEnv);
    } catch (error) {
      if (strict) {
        if (isInferenceError(error)) throw error;
        inferenceError("provider_unavailable", `The configured credentials for ${providerID} are unavailable.`);
      }
      return undefined;
    }
  } else {
    try {
      apiKey = await readStoredKeyFile(context, providerID);
    } catch (error) {
      if (strict) {
        if (isInferenceError(error)) throw error;
        inferenceError("provider_unavailable", `The stored credentials for ${providerID} are unavailable.`);
      }
      return undefined;
    }
  }

  if (!apiKey) {
    if (strict && entry) inferenceError("auth", `The configured API key for ${providerID} is unavailable.`);
    if (providerID === "opencode" && baseURL) {
      inferenceError("auth", "The configured OpenCode endpoint has no available API key.");
    }
    return undefined;
  }
  return { apiKey, ...(baseURL ? { baseURL } : {}) };
}

export async function credentialAvailable(context: PluginContext, id: string, config: Readonly<Record<string, unknown>>): Promise<boolean> {
  const entry = record(record(config.providers)?.[id]);
  return Boolean(await resolveProvider(context, id, entry, process.env, false));
}

/** Resolves configured and CLI-managed provider credentials without returning their source values in metadata. */
export async function resolveAuth(
  context: PluginContext,
  model?: string,
  disabled: ReadonlySet<string> = new Set(),
  config: Readonly<Record<string, unknown>> = context.config.get(),
): Promise<Auth> {
  const selected = selectedProvider(model);
  if (selected && disabled.has(selected)) inferenceError("provider_unavailable", "This OpenCode provider is disabled in configuration.");
  const configProviders = record(record(config)?.providers) ?? {};
  const output: Auth["providers"] = Object.create(null) as Auth["providers"];
  const fingerprintRows: Array<[string, string, string | null]> = [];
  const configuredIDs = new Set<string>();

  const configuredEntries = Object.entries(configProviders ?? {})
    .filter(([providerID]) => isOpenCodeProviderId(providerID) && !disabled.has(providerID))
    .filter(([providerID]) => selected === undefined || providerID === selected)
    .sort(([a], [b]) => a.localeCompare(b));

  for (const [providerID] of configuredEntries) configuredIDs.add(providerID);

  type ProviderOutcome =
    | { ok: true; providerID: string; resolved: { apiKey: string; baseURL?: string } | undefined }
    | { ok: false; providerID: string; entry: RecordValue | undefined; error: unknown };

  const storedKeysPromise = !selected
    ? listStoredKeyFiles(context).catch(() => [] as StoredKey[])
    : undefined;

  const configuredResults = await Promise.all(configuredEntries.map(async ([providerID, rawEntry]): Promise<ProviderOutcome> => {
    const entry = record(rawEntry);
    if (!entry) {
      if (selected === providerID) {
        return {
          ok: false,
          providerID,
          entry,
          error: { code: "invalid_request", message: `The configuration for ${providerID} is invalid.`, retryable: false } satisfies InferenceError,
        };
      }
      return { ok: true, providerID, resolved: undefined };
    }
    try {
      const resolved = await resolveProvider(context, providerID, entry, process.env, selected === providerID);
      return { ok: true, providerID, resolved };
    } catch (error) {
      return { ok: false, providerID, entry, error };
    }
  }));

  for (const item of configuredResults) {
    if (!item.ok) {
      if (selected === item.providerID || (item.providerID === "opencode" && item.entry && Object.hasOwn(item.entry, "baseURL"))) {
        throw item.error;
      }
      // One invalid or unavailable provider credential must not hide other working providers.
      continue;
    }
    if (!item.resolved) continue;
    output[item.providerID] = item.resolved;
    fingerprintRows.push([item.providerID, hash(item.resolved.apiKey), item.resolved.baseURL ?? null]);
  }

  if (selected) {
    if (!configuredIDs.has(selected)) {
      const resolved = await resolveProvider(context, selected, undefined, process.env, true);
      if (resolved) {
        output[selected] = resolved;
        fingerprintRows.push([selected, hash(resolved.apiKey), resolved.baseURL ?? null]);
      }
    }
  } else {
    const storedKeys = await storedKeysPromise!;
    const eligible: StoredKey[] = [];
    const seenStored = new Set<string>();
    for (const stored of storedKeys) {
      if (disabled.has(stored.providerID) || configuredIDs.has(stored.providerID) || output[stored.providerID] || seenStored.has(stored.providerID)) continue;
      seenStored.add(stored.providerID);
      eligible.push(stored);
    }
    const resolvedStored = await Promise.all(eligible.map(async (stored): Promise<{ providerID: string; apiKey: string } | undefined> => {
      try {
        const apiKey = stored.ref ? validateOpenCodeApiKey(await readSecretValue(context, stored.ref), stored.providerID) : stored.apiKey;
        return { providerID: stored.providerID, apiKey };
      } catch {
        // One unavailable key must not hide other providers.
        return undefined;
      }
    }));
    for (const item of resolvedStored) {
      if (!item) continue;
      output[item.providerID] = { apiKey: item.apiKey };
      fingerprintRows.push([item.providerID, hash(item.apiKey), null]);
    }
  }

  const imported = importedProviders(config);
  const definitions = Object.fromEntries(Object.entries(imported).filter(([id]) => !disabled.has(id) && (!selected || id === selected)));
  fingerprintRows.sort(([a], [b]) => a.localeCompare(b));
  return {
    providers: output,
    ...(Object.keys(definitions).length ? { definitions } : {}),
    fingerprint: hash(JSON.stringify([fingerprintRows, definitions])),
  };
}

export const openCodeAuthInternals = Object.freeze({
  listStoredKeyFiles,
  listStoredKeyProviderIds,
  secretProviders,
  secretScope: SECRET_SCOPE,
});
