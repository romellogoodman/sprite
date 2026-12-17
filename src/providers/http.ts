/**
 * Shared HTTP-failure plumbing for the OpenAI-style adapters (Chat
 * Completions, Responses): secret masking, Retry-After parsing, and the
 * status/message → typed-error mapping.
 */
import { AuthError, ContextOverflowError, ProviderError, RateLimitError, TransientError } from "./errors.js";
import { isOverflowMessage } from "./overflow.js";

export function maskSecrets(text: string, secrets: (string | undefined)[]): string {
  let t = text;
  for (const s of secrets) if (s && s.length >= 6) t = t.split(s).join("***");
  t = t.replace(/\b(sk-|or-v1-|key-)[A-Za-z0-9_-]{8,}/g, "***").replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1***");
  return t.length > 600 ? t.slice(0, 600) + "…" : t;
}

export function retryAfterMs(h: Headers | undefined): number | undefined {
  const v = h?.get("retry-after");
  if (!v) return undefined;
  const secs = Number(v);
  if (Number.isFinite(secs)) return Math.max(0, secs * 1000);
  const date = Date.parse(v);
  return Number.isNaN(date) ? undefined : Math.max(0, date - Date.now());
}

const QUOTA = /insufficient_quota|quota|billing|credit/i;

/**
 * Status for an error that arrived inside a 200 stream. Servers put either an
 * HTTP-like number or a string code there; a string code that names a client
 * error must not be classed transient (it would be retried for nothing).
 * No code at all stays undefined ⇒ transient (a dropped upstream, usually).
 */
export function streamErrorStatus(e: unknown): number | undefined {
  const code = (e as { code?: unknown; type?: unknown } | null)?.code ?? (e as { type?: unknown } | null)?.type;
  if (typeof code === "number") return code;
  if (typeof code === "string") {
    if (/^\d{3}$/.test(code)) return Number(code);
    if (/rate|too_many/i.test(code)) return 429;
    if (/auth|api_key|permission|forbidden/i.test(code)) return 401;
    if (/server|overload|unavailable|timeout|internal/i.test(code)) return undefined;
    return 400; // invalid_request_error, context_length_exceeded, not_found, …
  }
  return undefined;
}

export function classify(status: number | undefined, message: string, headers?: Headers): ProviderError {
  const o = { status };
  if (status === 401 || status === 403) return new AuthError(message, o);
  if (status !== 429 && isOverflowMessage(message)) return new ContextOverflowError(message, o);
  if (status === 429) {
    if (QUOTA.test(message)) return new ProviderError(message, o);
    return new RateLimitError(message, { ...o, retryAfterMs: retryAfterMs(headers) });
  }
  if (status === undefined || status >= 500) return new TransientError(message, o);
  return new ProviderError(message, o);
}

export function errorText(raw: string): string {
  try {
    const j = JSON.parse(raw);
    const e = j?.error ?? j;
    const m = typeof e === "string" ? e : e?.message;
    if (typeof m === "string" && m) return e?.code && typeof e.code === "string" ? `${m} (${e.code})` : m;
  } catch {}
  return raw;
}
