/**
 * The non-UI half of /login: which providers to offer, checking a credential
 * with one cheap request, and listing a provider's models. Kept out of the
 * Ink components so it can be tested against loopback servers.
 *
 * Requests go only to the provider's own configured baseUrl (the key is sent
 * nowhere else) and every error text has the key masked before it leaves here.
 */
import { loadKey, loadProviders, providersPath, saveKey, saveProviderEntry, saveProviderModel, saveDefaultModel } from "../config.js";
import { MODELS } from "../models.js";
import { isLoopback } from "./index.js";
import { listModels } from "./discover.js";
import { maskSecrets } from "./http.js";
import type { ProviderConfig } from "./presets.js";

const TIMEOUT_MS = 8000;
const ANTHROPIC_DEFAULT_URL = "https://api.anthropic.com";

export type ProviderChoice = {
  id: string;
  /** What the picker shows after the name: "key saved", "$OPENAI_API_KEY set", "no key needed", or "". */
  status: string;
  config: ProviderConfig;
};

/** Is the key for this provider coming from the env var, the config file, or nowhere? */
/**
 * Whether a provider can be used without any key: a custom entry with no
 * apiKeyEnv (many self-hosted servers take none), or a server on loopback.
 */
export function keyOptional(cfg: ProviderConfig): boolean {
  return !cfg.apiKeyEnv || isLoopback(cfg.baseUrl);
}

export function keySource(id: string, cfg: ProviderConfig): "env" | "stored" | "none" {
  if (cfg.apiKeyEnv && process.env[cfg.apiKeyEnv]) return "env";
  return loadKey(id) ? "stored" : "none";
}

/** Presets first (in declaration order), then providers from providers.json. */
export function providerChoices(): ProviderChoice[] {
  const all = loadProviders();
  return Object.entries(all).map(([id, config]) => {
    const src = keySource(id, config);
    const status =
      src === "env" ? `$${config.apiKeyEnv} set` : src === "stored" ? "key saved" : isLoopback(config.baseUrl) ? "no key needed" : "";
    return { id, status, config };
  });
}

/** Does this provider's model list come from the server (so /login shows a picker)? OpenRouter's is too long to be useful: ask for an id. */
export function isListable(id: string, cfg: ProviderConfig): boolean {
  if (cfg.type === "anthropic") return true;
  if (!cfg.baseUrl) return false;
  return id !== "openrouter" && !isOpenRouterUrl(cfg.baseUrl);
}

function isOpenRouterUrl(u: string): boolean {
  try {
    return new URL(u).hostname === "openrouter.ai";
  } catch {
    return false;
  }
}

export type VerifyResult =
  | { ok: true; /** Set when the request succeeded but proved nothing (e.g. no /models route). */ note?: string }
  | { ok: false; error: string; /** The server didn't answer at all: not a key problem. */ unreachable?: boolean };

/** The `/models` URL for an OpenAI-style base URL. */
export function modelsUrl(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, "") + "/models";
}

function authHeaders(cfg: ProviderConfig, key: string | undefined): Record<string, string> {
  const h: Record<string, string> = { ...(cfg.headers ?? {}) };
  if (key) {
    if (cfg.type === "anthropic") h["x-api-key"] = key;
    else if (!Object.keys(h).some((k) => k.toLowerCase() === "authorization")) h.authorization = `Bearer ${key}`;
  }
  if (cfg.type === "anthropic") h["anthropic-version"] = "2023-06-01";
  return h;
}

async function get(url: string, headers: Record<string, string>): Promise<{ status: number; json: unknown }> {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(TIMEOUT_MS), redirect: "error" });
  let json: unknown;
  try {
    json = await res.json();
  } catch {
    json = undefined;
  }
  return { status: res.status, json };
}

function errMessage(err: unknown): string {
  const e = err as { name?: string; cause?: { code?: string; message?: string }; message?: string };
  if (e?.name === "TimeoutError") return "timed out";
  if (e?.cause?.code) return `cannot connect (${e.cause.code})`;
  return e?.message ?? String(err);
}

/**
 * Check a credential with one cheap request: GET /models (Anthropic: its
 * models endpoint). `key` is the candidate key (not yet saved). Failure
 * messages have the key masked. A custom server with no /models route (404)
 * is not an error: we just couldn't verify.
 */
export async function verifyCredential(id: string, cfg: ProviderConfig, key: string | undefined): Promise<VerifyResult> {
  const base = cfg.type === "anthropic" ? (cfg.baseUrl ?? process.env.ANTHROPIC_BASE_URL ?? ANTHROPIC_DEFAULT_URL).replace(/\/+$/, "") : cfg.baseUrl;
  if (!base) return { ok: false, error: `${id} has no baseUrl (edit ${providersPath()})` };
  const url = cfg.type === "anthropic" ? `${base}/v1/models?limit=1` : modelsUrl(base);
  try {
    const { status } = await get(url, authHeaders(cfg, key));
    if (status >= 200 && status < 300) return { ok: true };
    if (status === 401 || status === 403) return { ok: false, error: `${id} rejected the key (HTTP ${status})` };
    if (status === 404 && cfg.type !== "anthropic" && !["openai", "openrouter"].includes(id)) {
      return { ok: true, note: `${id} has no /models route, so the key could not be checked` };
    }
    return { ok: false, error: `${id} answered HTTP ${status} at ${url}` };
  } catch (err) {
    return { ok: false, unreachable: true, error: maskSecrets(`could not reach ${url}: ${errMessage(err)} — is the server running?`, [key]) };
  }
}

// --- model lists ---------------------------------------------------------

const OPENAI_CHAT_ID = /^(gpt-|o\d|chatgpt-)/;
const OPENAI_NOT_CHAT = /(embedding|whisper|tts|dall-e|moderation|audio|realtime|transcribe|image|search|davinci|babbage|instruct|codex-mini-latest|computer-use|-\d{4}-\d{2}-\d{2}$)/;

/** Ids from an OpenAI-shaped `{data:[{id}]}` list; anything else ⇒ []. */
export function parseOpenAIList(json: unknown): string[] {
  const data = (json as { data?: unknown })?.data;
  if (!Array.isArray(data)) return [];
  const ids = data.map((m) => (m as { id?: unknown })?.id).filter((x): x is string => typeof x === "string" && x !== "");
  return [...new Set(ids)];
}

/**
 * OpenAI's /models returns embeddings, audio, image and moderation models too,
 * plus dated snapshots of everything. Keep chat/reasoning models, drop dated
 * snapshots, newest-looking first.
 */
export function filterOpenAIChat(ids: string[]): string[] {
  return ids
    .filter((id) => OPENAI_CHAT_ID.test(id) && !OPENAI_NOT_CHAT.test(id))
    .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
}

export type ModelList = { ids: string[]; error?: string };

/**
 * The models a provider offers right now. Anthropic: the built-in catalog.
 * LM Studio / Ollama: their live listing. OpenAI: /models filtered to chat
 * models. Any other provider with a baseUrl: /models when it has the OpenAI
 * shape. `ids: []` (with `error` when the request failed) means "ask the user
 * to type an id". Never throws. `key` overrides the stored key (login in
 * progress).
 */
export async function fetchModelList(id: string, cfg: ProviderConfig, key?: string): Promise<ModelList> {
  if (cfg.type === "anthropic") return { ids: MODELS.map((m) => m.id) };
  if (!cfg.baseUrl) return { ids: [] };
  const kind = id === "lmstudio" || id === "ollama" ? id : undefined;
  if (kind && !key) {
    const ids = await listModels(id);
    return ids.length ? { ids } : { ids: [], error: `${id} is not running or has no models` };
  }
  try {
    const { status, json } = await get(modelsUrl(cfg.baseUrl), authHeaders(cfg, key ?? loadKey(id, cfg.apiKeyEnv)));
    if (status < 200 || status >= 300) return { ids: [], error: `HTTP ${status} from ${modelsUrl(cfg.baseUrl)}` };
    let ids = parseOpenAIList(json);
    if (id === "openai" || new URL(cfg.baseUrl).hostname === "api.openai.com") ids = filterOpenAIChat(ids);
    return ids.length ? { ids } : { ids: [], error: "the server's model list was empty or not in the OpenAI shape" };
  } catch (err) {
    return { ids: [], error: maskSecrets(errMessage(err), [key, loadKey(id, cfg.apiKeyEnv)]) };
  }
}

/**
 * Providers whose models /model should fill in live: has a base URL, is
 * listable, has no explicit `models`, and is usable now (loopback, or a key is
 * present). Anthropic comes from the catalog; OpenRouter is typed.
 */
export function pickerProviders(): { id: string; config: ProviderConfig }[] {
  try {
    return Object.entries(loadProviders())
      .filter(([id, c]) => c.type !== "anthropic" && !c.models?.length && isListable(id, c) && (isLoopback(c.baseUrl) || keySource(id, c) !== "none"))
      .map(([id, config]) => ({ id, config }));
  } catch {
    return [];
  }
}

/** The spec to switch to for a model id on a provider (bare for Anthropic). */
/**
 * A provider name to offer for a custom base URL, so the user can just press
 * Enter: `local4655` for a loopback server, else the most specific host label
 * (`api.together.xyz` → `together`). Suffixed `-2`, `-3`, … past names in `taken`.
 */
export function suggestProviderName(baseUrl: string, taken: Iterable<string> = []): string {
  let base = "custom";
  try {
    const u = new URL(baseUrl);
    const host = u.hostname.replace(/^\[|\]$/g, "");
    if (isLoopback(baseUrl)) base = `local${u.port || ""}`;
    else {
      const labels = host.split(".").filter((l) => l && !/^(api|www|v\d+)$/i.test(l));
      const pick = labels.length > 1 ? labels[labels.length - 2] : labels[0];
      if (pick && /^[a-z0-9]/i.test(pick)) base = pick.toLowerCase().replace(/[^a-z0-9._-]/g, "-");
    }
  } catch {}
  const used = new Set(taken);
  let name = base;
  for (let n = 2; used.has(name); n++) name = `${base}-${n}`;
  return name;
}

export function specFor(providerId: string, modelId: string): string {
  return providerId === "anthropic" ? modelId : `${providerId}/${modelId}`;
}

// --- persisting the result of a login ------------------------------------

export type CustomProvider = { name: string; baseUrl: string; type: "chat" | "responses" };

/**
 * After the credential checked out: write the custom provider (if any) to
 * providers.json and the key (if one was typed) to config.json. A key never
 * goes in providers.json; for a provider with no apiKeyEnv it is found by
 * name (see keyFor in providers/index.ts).
 */
export function commitCredentials(id: string, opts: { custom?: CustomProvider; key?: string }): void {
  if (opts.custom) saveProviderEntry(opts.custom.name, { type: opts.custom.type, baseUrl: opts.custom.baseUrl });
  if (opts.key) saveKey(id, opts.key);
}

/**
 * The model was chosen: remember a typed id in providers.json (so /model lists
 * it next time; ids that came from a server list aren't stored — the server
 * lists them) and save the spec as the default for the next launch. Returns
 * the spec to switch the session to.
 */
export function commitModel(providerId: string, modelId: string, typed: boolean): string {
  if (typed && providerId !== "anthropic") saveProviderModel(providerId, modelId);
  const spec = specFor(providerId, modelId);
  saveDefaultModel(spec);
  return spec;
}
