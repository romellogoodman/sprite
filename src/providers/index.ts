import type { Provider } from "./types.js";
import { createAnthropicProvider } from "./anthropic.js";
import { createChatProvider } from "./openai-chat.js";
import { createResponsesProvider } from "./openai-responses.js";
import { AuthError, ProviderError } from "./errors.js";
import { loadKey, loadProviders, ConfigError } from "../config.js";
import { findModel, MODELS } from "../models.js";
import type { ProviderConfig } from "./presets.js";
import type { Compat } from "./compat.js";

/** Per-million-token prices in USD. Absent ⇒ cost display shows nothing. */
export type Cost = { input: number; output: number; cacheRead: number; cacheWrite: number };

/**
 * A provider plus the model id to send it, and what sprite knows about that
 * model. What the loop, /compact and the classifier take. FROZEN shape for
 * phase 2: config (P2-d) fills the optional fields; consumers must treat each
 * as possibly absent.
 */
export type Target = {
  provider: Provider;
  model: string;
  /** Configured provider name ("anthropic", "lmstudio", …). Defaults to provider.id. */
  providerId?: string;
  /** Cheaper model on the same provider for /compact and the auto-mode classifier. */
  smallModel?: string;
  /** Context window in tokens. Undefined = unknown ⇒ auto-compact off, context % hidden. */
  contextWindow?: number;
  /** Max output tokens the model accepts. */
  maxOutput?: number;
  cost?: Cost;
  /** One-line warning to show the user once (e.g. "context window is only 4K"). Set by discovery. */
  notice?: string;
};

/** A key is required but neither the env var nor config.json has one. */
export class MissingKeyError extends AuthError {
  readonly provider: string;
  readonly envVar?: string;
  constructor(provider: string, envVar?: string) {
    super(
      `No API key for provider "${provider}".` +
        (envVar ? ` Set ${envVar} or run \`sprite\` interactively to log in.` : ""),
    );
    this.provider = provider;
    this.envVar = envVar;
  }
}

export type ParsedSpec = { provider: string; model: string; config: ProviderConfig };

/**
 * Split a model spec into provider + model id. `<provider>/<model>` when the
 * prefix is a configured or preset provider (ids themselves contain slashes:
 * `lmstudio/google/gemma-4-e4b`); a bare id means Anthropic. Anything else
 * with a slash is an error listing the known providers — no other inference.
 */
export function parseSpec(spec: string, providers: Record<string, ProviderConfig> = loadProviders()): ParsedSpec {
  const known = Object.keys(providers);
  const slash = spec.indexOf("/");
  if (slash === -1) return { provider: "anthropic", model: spec, config: providers.anthropic };
  const prefix = spec.slice(0, slash);
  const model = spec.slice(slash + 1);
  if (!Object.hasOwn(providers, prefix)) {
    throw new ConfigError(
      `Unknown provider "${prefix}" in model "${spec}". Known providers: ${known.join(", ")}. ` +
        `Use <provider>/<model>, or define "${prefix}" in providers.json.`,
    );
  }
  if (!model) throw new ConfigError(`Model spec "${spec}" has no model id after "${prefix}/".`);
  return { provider: prefix, model, config: providers[prefix] };
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

export function isLoopback(baseUrl: string | undefined): boolean {
  if (!baseUrl) return false;
  try {
    return LOOPBACK.has(new URL(baseUrl).hostname.toLowerCase());
  } catch {
    return false;
  }
}

/** The key to use for a provider, or undefined. */
function keyFor(provider: string, cfg: ProviderConfig): string | undefined {
  return cfg.apiKeyEnv ? loadKey(provider, cfg.apiKeyEnv) : loadKey(provider);
}

/**
 * If this spec's provider needs a key and has none, say which one (for the
 * login prompt and headless error). A provider needs none when it has no
 * apiKeyEnv, or its baseUrl is loopback and no key is set.
 */
export function missingKey(spec: string): { provider: string; envVar?: string } | undefined {
  const { provider, config } = parseSpec(spec);
  if (!config.apiKeyEnv) return undefined;
  if (keyFor(provider, config)) return undefined;
  if (isLoopback(config.baseUrl)) return undefined;
  return { provider, envVar: config.apiKeyEnv };
}

/** `provider/model`, normalised (bare ids become `anthropic/<id>`). */
export function canonicalSpec(spec: string): string {
  const { provider, model } = parseSpec(spec);
  return `${provider}/${model}`;
}

export type ModelOption = { spec: string; label: string; provider: string };

/** Every model listed by a configured provider, for the picker. Bare ids for Anthropic. */
export function modelOptions(): ModelOption[] {
  const out: ModelOption[] = [];
  for (const [name, cfg] of Object.entries(loadProviders())) {
    for (const m of cfg.models ?? []) {
      out.push({
        spec: name === "anthropic" ? m.id : `${name}/${m.id}`,
        label: (name === "anthropic" && MODELS.find((x) => x.id === m.id)?.label) || m.id,
        provider: name,
      });
    }
  }
  return out;
}

function redact(text: string, secret: string | undefined): string {
  return secret ? text.split(secret).join("***") : text;
}

/**
 * Turn a model spec into a Target: builds the provider, and fills
 * providerId/smallModel/contextWindow/maxOutput/cost from providers.json,
 * then the built-in Claude catalog; unknown models leave them undefined.
 * Throws MissingKeyError when a key is required and absent, ConfigError for
 * a bad spec or providers.json.
 */
export function resolveTarget(spec: string, opts: { sessionId?: string } = {}): Target {
  const { provider: name, model, config } = parseSpec(spec);
  const apiKey = keyFor(name, config);
  if (!apiKey && config.apiKeyEnv && !isLoopback(config.baseUrl)) {
    throw new MissingKeyError(name, config.apiKeyEnv);
  }

  let provider: Provider;
  try {
    if (config.type === "anthropic") {
      provider = createAnthropicProvider({ id: name, apiKey: apiKey ?? "no-key", baseURL: config.baseUrl });
    } else if (config.type === "chat") {
      provider = createChatProvider({
        id: name,
        baseUrl: config.baseUrl!,
        apiKey,
        headers: config.headers,
        compat: config.compat as Partial<Compat> | undefined,
        sessionId: opts.sessionId,
      });
    } else {
      provider = createResponsesProvider({
        id: name,
        baseUrl: config.baseUrl!,
        apiKey,
        headers: config.headers,
        sessionId: opts.sessionId,
      });
    }
  } catch (err) {
    if (err instanceof ProviderError) throw err;
    throw new ProviderError(redact(err instanceof Error ? err.message : String(err), apiKey));
  }

  const entry = config.models?.find((m) => m.id === model);
  const cat = config.type === "anthropic" ? findModel(model) : undefined;
  return {
    provider,
    model,
    providerId: name,
    smallModel: config.smallModel,
    contextWindow: entry?.contextWindow ?? cat?.contextWindow,
    maxOutput: entry?.maxOutput ?? cat?.maxOutput,
    cost: entry?.cost ?? cat?.cost,
  };
}
