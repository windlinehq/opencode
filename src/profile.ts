import { readFile } from "node:fs/promises";
import type { PluginContext } from "@windline/sdk";
import { isOpenCodeProviderId, storeOpenCodeApiKey, validateOpenCodeBaseURL } from "./auth.js";

export type Provider = {
  npm: string;
  name: string;
  options: { baseURL: string };
  models: Record<string, { name: string }>;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function importedProviders(config: unknown): Record<string, Provider> {
  if (!isRecord(config) || !isRecord(config.importedProviders)) return {};
  return Object.fromEntries(Object.entries(config.importedProviders)
    .filter(([id, value]) => isOpenCodeProviderId(id) && isRecord(value))) as Record<string, Provider>;
}

// Import only compatible model definitions. Never execute plugins or inherit host permissions.
export async function readProviderProfile(file: string, id: string): Promise<{ entry: Provider; key: unknown }> {
  if (!isOpenCodeProviderId(id)) throw new Error("Invalid provider");
  const source: unknown = JSON.parse(await readFile(file, "utf8"));
  const providerTable = isRecord(source) && isRecord(source.provider) ? source.provider : {};
  const raw = providerTable[id];
  if (!isRecord(raw) || raw.npm !== "@ai-sdk/openai-compatible") throw new Error("Unsupported adapter");
  const rawOptions = isRecord(raw.options) ? raw.options : {};
  const baseURL = validateOpenCodeBaseURL(rawOptions.baseURL, id);
  if (!baseURL) throw new Error("Missing endpoint");

  const rawModels = isRecord(raw.models) ? raw.models : {};
  const models = Object.fromEntries(Object.entries(rawModels).map(([key, value]) => {
    if (!/^[\w./:-]+$/.test(key) || !isRecord(value)) throw new Error("Invalid model");
    const name = value.name;
    if (name !== undefined && (typeof name !== "string" || !name.trim() || name.length > 500 || /[\u0000-\u001f\u007f-\u009f]/.test(name))) {
      throw new Error("Invalid model label");
    }
    return [key, { name: typeof name === "string" ? name : key }];
  }));
  if (!Object.keys(models).length) throw new Error("No models");
  const name = typeof raw.name === "string" ? raw.name : id;
  if (!name.trim() || name.length > 500 || /[\u0000-\u001f\u007f-\u009f]/.test(name)) throw new Error("Invalid provider name");
  const entry: Provider = { npm: raw.npm, name, options: { baseURL }, models };
  if (/\{(env|file):/i.test(JSON.stringify(entry))) throw new Error("Unsupported interpolation");
  return { entry, key: rawOptions.apiKey };
}

export async function importProvider(context: PluginContext, file: string, id: string, token: string): Promise<void> {
  const { entry, key } = await readProviderProfile(file, id);
  const current = context.config.get();
  if (key !== undefined && !Object.hasOwn(Object(current.providers), id)) {
    if (typeof key !== "string" || key.includes("{")) throw new Error("Expected literal key");
    await storeOpenCodeApiKey(context, id, key);
  }

  const next = { ...importedProviders(current), [id]: entry };
  const description = await context.config.describe(token, context.name);
  await context.config.patch(token, context.name, description.revision, { importedProviders: next });
}
