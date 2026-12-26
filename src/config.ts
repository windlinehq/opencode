import { createHash } from "node:crypto";
import { configPermissions, type ConfigDetails, type ConfigExtension, type ConfigInvocation, type ConfigQuery, type PluginContext } from "@windline/sdk";
import {
  encodeStoredKey,
  hasCredentialSource,
  isOpenCodeProviderId,
  openCodeAuthInternals,
  removeOpenCodeApiKey,
  storeOpenCodeApiKey,
  validateOpenCodeApiKey,
  validateOpenCodeBaseURL,
} from "./auth.js";
import { importedProviders } from "./profile.js";
import { nativeToolIds } from "./protocol.js";

type RecordValue = Record<string, unknown>;

function isRecord(value: unknown): value is RecordValue {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function record(value: unknown): RecordValue {
  return isRecord(value) ? value : {};
}

function additionalProviderIds(value: unknown): string[] {
  if (typeof value !== "string" || value.length > 4096) return [];
  return value.split(/\r?\n/).map((id) => id.trim()).filter((id) => isOpenCodeProviderId(id));
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function safeProviderIds(values: RecordValue): string[] {
  return [...new Set([
    "opencode",
    ...additionalProviderIds(values.additionalProviderIds),
    ...stringArray(values.disabledProviders).filter(isOpenCodeProviderId),
  ])];
}

function validateStringArray(values: RecordValue, name: string, valid: (value: string) => boolean, message: string): void {
  const value = values[name];
  if (value === undefined) return;
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || !valid(item)) || new Set(value).size !== value.length) {
    throw new Error(message);
  }
}

function validateImportedProfiles(value: unknown): void {
  if (value === undefined) return;
  if (!isRecord(value)) throw new Error("Imported provider profiles must be an object.");
  for (const [providerId, profile] of Object.entries(value)) {
    if (!isOpenCodeProviderId(providerId) || !isRecord(profile) ||
        Object.keys(profile).some((key) => !["npm", "name", "options", "models"].includes(key)) ||
        profile.npm !== "@ai-sdk/openai-compatible") {
      throw new Error("Imported provider profiles may contain only compatible model definitions.");
    }
    if (typeof profile.name !== "string" || !profile.name.trim() || profile.name.length > 500 || /[\u0000-\u001f\u007f-\u009f]/.test(profile.name)) {
      throw new Error("Imported provider names must be short, non-empty text.");
    }
    if (!isRecord(profile.options) || Object.keys(profile.options).length !== 1 || typeof profile.options.baseURL !== "string") {
      throw new Error("Imported providers must include one endpoint.");
    }
    try {
      validateOpenCodeBaseURL(profile.options.baseURL, providerId);
    } catch {
      throw new Error("Imported provider endpoints must use HTTPS or HTTP on loopback without credentials, queries, or fragments.");
    }
    if (!isRecord(profile.models) || !Object.keys(profile.models).length) throw new Error("Imported providers must include model definitions.");
    for (const [modelId, model] of Object.entries(profile.models)) {
      if (!/^[\w./:-]+$/.test(modelId) || !isRecord(model) || Object.keys(model).length !== 1 ||
          typeof model.name !== "string" || !model.name.trim() || model.name.length > 500 || /[\u0000-\u001f\u007f-\u009f]/.test(model.name)) {
        throw new Error("Imported model definitions must use valid IDs and labels.");
      }
    }
  }
}

export function validateConfig(values: Readonly<Record<string, unknown>>): void {
  const config = values as RecordValue;
  for (const [name, min, max] of [["handoffTokenCap", 1_024, 64_000], ["sessionCacheTtlDays", 1, 365]] as const) {
    const value = config[name];
    if (value !== undefined && (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max)) {
      throw new Error(`${name} must be an integer from ${min} to ${max}.`);
    }
  }
  for (const name of ["acceptInferenceRuns", "disableOpenCodeTools"] as const) {
    if (config[name] !== undefined && typeof config[name] !== "boolean") throw new Error(`${name} must be true or false.`);
  }
  if (config.additionalProviderIds !== undefined) {
    const raw = config.additionalProviderIds;
    const ids = typeof raw === "string" ? raw.split(/\r?\n/).map((id) => id.trim()).filter(Boolean) : [];
    if (typeof raw !== "string" || raw.length > 4096 || ids.some((id) => !isOpenCodeProviderId(id)) || new Set(ids).size !== ids.length) {
      throw new Error("Enter unique provider IDs, one per line. Use letters, digits, dots, underscores or hyphens.");
    }
  }
  validateStringArray(config, "disabledProviders", isOpenCodeProviderId, "Disabled provider IDs must be unique valid OpenCode provider IDs.");
  validateStringArray(config, "disabledRuntimeTools", (value) => nativeToolIds.includes(value), "Choose unique OpenCode built-in tool IDs.");
  validateImportedProfiles(config.importedProviders);
}

async function availableProviderIds(
  context: PluginContext,
  values: RecordValue,
  storedIds?: readonly string[],
): Promise<string[]> {
  const current = record(context.config.get());
  const configured = { ...record(current.providers), ...record(values.providers) };
  const imported = { ...importedProviders(current), ...importedProviders(values) };
  const stored = storedIds ?? await openCodeAuthInternals.listStoredKeyProviderIds(context).catch(() => [] as string[]);
  const ids = new Set([
    ...safeProviderIds(values),
    ...Object.keys(configured).filter(isOpenCodeProviderId),
    ...Object.keys(imported).filter(isOpenCodeProviderId),
    ...stored.filter(isOpenCodeProviderId),
  ]);
  return [...ids].sort((a, b) => a.localeCompare(b));
}

export function storedActionId(action: "set" | "clear", providerId: string): string {
  const suffix = createHash("sha256").update(providerId, "utf8").digest("hex");
  return `key-${action}-${suffix}`;
}

function canManageCredentials(context: PluginContext, userId: string, actionId: string): boolean {
  try {
    return context.permissions.check({
      userId,
      permission: configPermissions.action(context.name, actionId),
    }).allowed;
  } catch {
    return false;
  }
}

async function describe(context: PluginContext | undefined, query: ConfigQuery): Promise<ConfigDetails> {
  if (!context) return {};
  const values = record(query.values);
  const storedIds = await openCodeAuthInternals.listStoredKeyProviderIds(context).catch(() => [] as string[]);
  const ids = await availableProviderIds(context, values, storedIds);
  const current = record(context.config.get());
  const configured = record(current.providers);
  const storedConfigured = record(values.providers);
  const stored = new Set(storedIds);
  const actions: NonNullable<ConfigDetails["actions"]>[number][] = [];
  const displays: NonNullable<ConfigDetails["displays"]>[number][] = [];

  for (const providerId of ids) {
    const entry = record(configured[providerId]);
    const managed = hasCredentialSource(entry) || hasCredentialSource(record(storedConfigured[providerId]));
    const hasStoredKey = stored.has(providerId);
    displays.push({
      title: `${providerId} API key`,
      text: managed ? "Managed by config.toml." : hasStoredKey ? "A plugin-managed API key is saved." : "No plugin-managed API key is saved.",
      group: "Providers",
      tone: managed || hasStoredKey ? "success" : "neutral",
    });
    if (managed) continue;
    const setId = storedActionId("set", providerId);
    if (canManageCredentials(context, query.userId, setId)) {
      actions.push({
        id: setId,
        title: hasStoredKey ? `Replace API key for ${providerId}` : `Set API key for ${providerId}`,
        description: "The key is stored in Windline secret storage when available, otherwise in the plugin's private credential store.",
        group: "Providers",
        input: {
          type: "object",
          properties: {
            apiKey: {
              type: "string",
              title: "API key",
              description: "This value is used only for this action and is never returned by configuration reads.",
              minLength: 1,
              maxLength: 8_000,
              pattern: "^[^\\u0000-\\u001f\\u007f-\\u009f]+$",
              writeOnly: true,
            },
          },
          required: ["apiKey"],
          additionalProperties: false,
        },
      });
    }
    const clearId = storedActionId("clear", providerId);
    if (hasStoredKey && canManageCredentials(context, query.userId, clearId)) {
      actions.push({
        id: clearId,
        title: `Remove API key for ${providerId}`,
        description: "Remove the plugin-managed credential. A configured credential source is left unchanged.",
        group: "Providers",
        confirmation: `Remove the plugin-managed API key for ${providerId}?`,
      });
    }
  }

  return {
    options: {
      providers: ids.map((id) => ({ value: id, label: id })),
      nativeTools: nativeToolIds.map((id) => ({ value: id, label: id })),
    },
    actions,
    displays,
  };
}

async function invokeAction(context: PluginContext | undefined, invocation: ConfigInvocation): Promise<void> {
  if (!context) throw new Error("OpenCode configuration actions are unavailable until the plugin is initialized.");
  const committedValues = record(invocation.values);
  const ids = await availableProviderIds(context, committedValues);
  const operation = invocation.id.startsWith("key-set-") ? "set" : invocation.id.startsWith("key-clear-") ? "clear" : undefined;
  if (!operation) throw new Error("This OpenCode configuration action is unavailable.");
  if (!canManageCredentials(context, invocation.userId, invocation.id)) throw new Error("Permission denied for this OpenCode configuration action.");
  const providerId = ids.find((id) => storedActionId(operation, id) === invocation.id);
  if (!providerId) throw new Error("This OpenCode provider is no longer available.");
  const config = record(context.config.get());
  if (hasCredentialSource(record(record(config.providers)[providerId])) ||
      hasCredentialSource(record(record(committedValues.providers)[providerId]))) {
    throw new Error("This provider's credentials are managed by config.toml.");
  }

  if (operation === "set") {
    const input = record(invocation.input);
    if (Object.keys(input).length !== 1 || !Object.hasOwn(input, "apiKey")) throw new Error("Provide one API key.");
    let key: unknown = input.apiKey;
    try {
      validateOpenCodeApiKey(key, providerId);
      encodeStoredKey(providerId, key);
      await storeOpenCodeApiKey(context, providerId, key);
    } catch {
      throw new Error("Could not store the OpenCode API key. Check the key and secret provider access.");
    } finally {
      key = undefined;
    }
  } else {
    if (Object.keys(record(invocation.input)).length > 0) throw new Error("This action does not accept input.");
    try {
      await removeOpenCodeApiKey(context, providerId);
    } catch {
      throw new Error("Could not remove the OpenCode API key.");
    }
  }
}

export function createConfigExtension(context: () => PluginContext | undefined): ConfigExtension {
  return {
    validate: validateConfig,
    describe: (query) => describe(context(), query),
    action: (invocation) => invokeAction(context(), invocation),
  };
}
