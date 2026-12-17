/**
 * Context-window discovery (plan item 8) and live model listing for the
 * picker. runTurn calls withDiscovery once per turn; it is cheap after the
 * first call (cached per provider+baseUrl+model for the life of the process,
 * failures included).
 *
 * Order: explicit config (providers.json / catalog, already on the target) →
 * discovery → unknown (fields stay undefined ⇒ auto-compact off, context %
 * hidden). Discovery never throws.
 *
 * Requests go only to the provider's own configured baseUrl origin (sprite
 * talking to its configured endpoint, so fetch_url's SSRF rules don't apply).
 * The provider's key is sent only there, and never echoed into anything.
 */
import type { Target } from "./index.js";
import type { ProviderConfig } from "./presets.js";
import { loadProviders, loadKey } from "../config.js";

export const PROBE_TIMEOUT_MS = 3000;
/** Below this, sprite's prompt (~4K tokens) plus file reads and tool output overflow within a few steps. */
export const MIN_USEFUL_CONTEXT = 16_384;
/** Ollama's /v1 route runs at the server default; 4K when VRAM < 24 GiB. */
const OLLAMA_ASSUMED_CONTEXT = 4096;

type Kind = "lmstudio" | "ollama" | "openrouter" | "llamacpp-or-unknown";

type Found = {
  contextWindow?: number;
  maxOutput?: number;
  notice?: string;
  /** Don't cache: the answer will change (e.g. an LM Studio model not loaded yet). */
  retry?: boolean;
};

export function serverKind(providerId: string, baseUrl: string): Kind {
  let u: URL | undefined;
  try {
    u = new URL(baseUrl);
  } catch {
    // fall through to name-based detection
  }
  if (u?.port === "1234" || providerId === "lmstudio") return "lmstudio";
  if (u?.port === "11434" || providerId === "ollama") return "ollama";
  if (u?.hostname === "openrouter.ai" || providerId === "openrouter") return "openrouter";
  return "llamacpp-or-unknown";
}

function origin(baseUrl: string): string {
  return new URL(baseUrl).origin;
}

type Cfg = { id: string; cfg: ProviderConfig };

function providerOf(providerId: string | undefined): Cfg | undefined {
  if (!providerId) return undefined;
  try {
    const cfg = loadProviders()[providerId];
    return cfg ? { id: providerId, cfg } : undefined;
  } catch {
    return undefined;
  }
}

function headersFor({ id, cfg }: Cfg): Record<string, string> {
  const h: Record<string, string> = { ...(cfg.headers ?? {}) };
  const key = loadKey(id, cfg.apiKeyEnv); // custom providers have a stored key but no env var
  if (key && !Object.keys(h).some((k) => k.toLowerCase() === "authorization")) {
    h.authorization = `Bearer ${key}`;
  }
  return h;
}

async function probe(p: Cfg, url: string, body?: unknown): Promise<any> {
  const res = await fetch(url, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      ...headersFor(p),
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    redirect: "error",
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

const num = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) && v > 0 ? v : undefined;

const kfmt = (n: number) => (n >= 1024 ? `${Math.round(n / 1024)}K` : String(n));

// --- per-server discovery ----------------------------------------------

export function lmstudioFound(spec: string, model: string, json: any): Found {
  const m = (json?.models ?? []).find(
    (x: any) => x.key === model || (x.loaded_instances ?? []).some((i: any) => i.id === model),
  );
  if (!m) return {};
  const inst = (m.loaded_instances ?? []).find((i: any) => i.id === model) ?? m.loaded_instances?.[0];
  const loaded = num(inst?.config?.context_length);
  // Not loaded yet: max_context_length is the trained maximum, but a JIT load
  // usually comes up much smaller. Report unknown and re-probe next turn, by
  // which time the first request has loaded it.
  const contextWindow = loaded;
  const problems: string[] = [];
  if (loaded !== undefined && loaded < MIN_USEFUL_CONTEXT) {
    problems.push(
      `is loaded with ${kfmt(loaded)} of context, which fills up within a few tool calls (32K or more works well). ` +
        `Reload it with a larger context (LM Studio: model settings → Context Length).`,
    );
  }
  if (m.capabilities?.trained_for_tool_use === false) {
    problems.push(`is not trained for tool use, so tool calls may be unreliable.`);
  }
  return { contextWindow, retry: loaded === undefined, notice: problems.length ? problems.map((x) => `${spec} ${x}`).join(" ") : undefined };
}

export function ollamaFound(spec: string, show: any, ps: any, model: string): Found {
  let trained: number | undefined;
  for (const [k, v] of Object.entries(show?.model_info ?? {})) {
    if (k.endsWith(".context_length") && num(v)) trained = num(v);
  }
  // Effective window: what the running instance reports, else a num_ctx the
  // Modelfile pins, else the server default we must assume.
  const running = (ps?.models ?? []).find((r: any) => r.name === model || r.model === model);
  let effective = num(running?.context_length);
  let how = "";
  if (effective === undefined) {
    const m = /^\s*num_ctx\s+(\d+)/m.exec(String(show?.parameters ?? ""));
    effective = m ? Number(m[1]) : undefined;
  }
  // Not running yet and no pinned num_ctx: its window isn't knowable until the
  // first request loads it (and the server may have OLLAMA_CONTEXT_LENGTH set).
  // Report unknown and re-probe next turn rather than caching a guessed 4K.
  if (effective === undefined && !running) return { retry: true };
  if (effective === undefined) {
    effective = OLLAMA_ASSUMED_CONTEXT;
    how = ` (assumed ${kfmt(OLLAMA_ASSUMED_CONTEXT)}: the server's default when it has under 24 GiB of VRAM)`;
  }
  if (trained !== undefined) effective = Math.min(effective, trained);
  const notice =
    effective < MIN_USEFUL_CONTEXT
      ? `${spec} will run with ${kfmt(effective)} of context${how}${trained ? ` though it was trained for ${kfmt(trained)}` : ""}. ` +
        `Ollama's /v1 route can't set it per request — start the server with OLLAMA_CONTEXT_LENGTH=32768 (or higher).`
      : undefined;
  return { contextWindow: effective, notice };
}

export function openrouterFound(model: string, json: any): Found {
  const m = (json?.data ?? []).find((x: any) => x.id === model);
  if (!m) return {};
  return { contextWindow: num(m.context_length), maxOutput: num(m.top_provider?.max_completion_tokens) };
}

export function llamacppFound(json: any): Found {
  return { contextWindow: num(json?.default_generation_settings?.n_ctx) };
}

const openrouterLists = new Map<string, Promise<any>>();

async function discover(p: Cfg, model: string): Promise<Found> {
  const baseUrl = p.cfg.baseUrl!;
  const org = origin(baseUrl);
  const spec = `${p.id}/${model}`;
  const kind = serverKind(p.id, baseUrl);
  if (kind === "lmstudio") {
    return lmstudioFound(spec, model, await probe(p, `${org}/api/v1/models`));
  }
  if (kind === "ollama") {
    const show = await probe(p, `${org}/api/show`, { model });
    const ps = await probe(p, `${org}/api/ps`).catch(() => undefined);
    return ollamaFound(spec, show, ps, model);
  }
  if (kind === "openrouter") {
    const url = `${baseUrl.replace(/\/+$/, "")}/models`;
    let list = openrouterLists.get(url);
    if (!list) openrouterLists.set(url, (list = probe(p, url)));
    return openrouterFound(model, await list);
  }
  // llama.cpp, else maybe LM Studio on another port: at most two probes.
  try {
    const f = llamacppFound(await probe(p, `${org}/props`));
    if (f.contextWindow) return f;
  } catch {
    // not llama.cpp
  }
  return lmstudioFound(spec, model, await probe(p, `${org}/api/v1/models`));
}

const cache = new Map<string, Promise<Found>>();

export async function withDiscovery(target: Target, signal?: AbortSignal): Promise<Target> {
  try {
    if (target.contextWindow !== undefined) return target; // explicit config wins
    const p = providerOf(target.providerId);
    if (!p || p.cfg.type !== "chat" || !p.cfg.baseUrl) return target;
    const key = `${p.id}\0${p.cfg.baseUrl}\0${target.model}`;
    let pending = cache.get(key);
    if (!pending) {
      pending = discover(p, target.model).catch(() => ({}) as Found);
      cache.set(key, pending);
    }
    const aborted = new Promise<Found>((res) => {
      if (signal?.aborted) res({});
      signal?.addEventListener("abort", () => res({}), { once: true });
    });
    const f = await Promise.race([pending, aborted]);
    if (f.retry) cache.delete(key);
    return {
      ...target,
      contextWindow: f.contextWindow ?? target.contextWindow,
      maxOutput: target.maxOutput ?? f.maxOutput,
      notice: f.notice ?? target.notice,
    };
  } catch {
    return target;
  }
}

/** Test hook: forget cached discovery results. */
export function clearDiscoveryCache(): void {
  cache.clear();
  openrouterLists.clear();
}

// --- live model listing for the picker ---------------------------------

/** Local chat providers with no configured `models` list: their models are listed live. */
export function liveProviders(): string[] {
  try {
    return Object.entries(loadProviders())
      .filter(([id, c]) => {
        if (c.type !== "chat" || c.models?.length || !c.baseUrl) return false;
        const k = serverKind(id, c.baseUrl);
        return k === "lmstudio" || k === "ollama";
      })
      .map(([id]) => id);
  } catch {
    return [];
  }
}

export function lmstudioModels(json: any): string[] {
  return (json?.models ?? []).filter((m: any) => m.type === "llm" && m.key).map((m: any) => String(m.key));
}

export function ollamaModels(json: any): string[] {
  return (json?.models ?? []).map((m: any) => m.name ?? m.model).filter((n: unknown) => typeof n === "string");
}

/** Model ids a local server offers right now. Not running / any failure ⇒ []. */
export async function listModels(providerId: string): Promise<string[]> {
  try {
    const p = providerOf(providerId);
    if (!p?.cfg.baseUrl || p.cfg.type !== "chat") return [];
    const org = origin(p.cfg.baseUrl);
    const kind = serverKind(p.id, p.cfg.baseUrl);
    if (kind === "lmstudio") return lmstudioModels(await probe(p, `${org}/api/v1/models`));
    if (kind === "ollama") return ollamaModels(await probe(p, `${org}/api/tags`));
    return [];
  } catch {
    return [];
  }
}
