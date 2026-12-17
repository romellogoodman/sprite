/**
 * Built-in provider presets. A user's providers.json entry with the same name
 * is merged over the preset field by field (see loadProviders in config.ts),
 * so `{"providers":{"anthropic":{"baseUrl":"https://proxy.example"}}}` points
 * the preset at a proxy and keeps everything else.
 */
import { MODELS } from "../models.js";

export type ProviderType = "chat" | "responses" | "anthropic";

export type ModelEntry = {
  id: string;
  contextWindow?: number;
  maxOutput?: number;
  cost?: { input: number; output: number; cacheRead: number; cacheWrite: number };
};

export type ProviderConfig = {
  type: ProviderType;
  /** Absent for the anthropic preset: the SDK default (and ANTHROPIC_BASE_URL) applies. */
  baseUrl?: string;
  /** Name of the env var holding the key. Absent ⇒ the provider takes no key. */
  apiKeyEnv?: string;
  headers?: Record<string, string>;
  /** Quirk-flag overrides for OpenAI-compatible servers; validated by the adapter. */
  compat?: Record<string, unknown>;
  /** Cheaper model on this provider for /compact and the auto-mode classifier. */
  smallModel?: string;
  models?: ModelEntry[];
};

export const PRESETS: Record<string, ProviderConfig> = {
  anthropic: {
    type: "anthropic",
    apiKeyEnv: "ANTHROPIC_API_KEY",
    smallModel: "claude-haiku-5-5",
    models: MODELS.map((m) => ({
      id: m.id,
      contextWindow: m.contextWindow,
      maxOutput: m.maxOutput,
      ...(m.cost ? { cost: { ...m.cost } } : {}),
    })),
  },
  openai: {
    type: "responses",
    baseUrl: "https://api.openai.com/v1",
    apiKeyEnv: "OPENAI_API_KEY",
  },
  openrouter: {
    type: "chat",
    baseUrl: "https://openrouter.ai/api/v1",
    apiKeyEnv: "OPENROUTER_API_KEY",
  },
  lmstudio: {
    type: "chat",
    baseUrl: "http://localhost:1234/v1",
    apiKeyEnv: "LMSTUDIO_API_KEY",
  },
  ollama: {
    type: "chat",
    baseUrl: "http://localhost:11434/v1",
  },
};
