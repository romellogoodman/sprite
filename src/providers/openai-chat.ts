/**
 * OpenAI Chat Completions adapter (LM Studio, Ollama /v1, OpenRouter, vLLM,
 * llama.cpp, …). Hand-written fetch + SSE; server quirks live in ./compat.ts
 * as data. Owns the wire format, the mapping onto the neutral types, and the
 * mapping of HTTP/stream failures onto ./errors.ts.
 *
 * Thinking-block `signature` encoding (JSON string), used only to replay
 * reasoning the way the server sent it:
 *   {"f":"reasoning"} | {"f":"reasoning_content"}  → echoed as that field = block.text
 *   {"f":"reasoning_details","d":[...]}            → d echoed unmodified, in order
 *   {"f":"think"}                                  → came from <think> tags; never echoed
 * No/unparseable/unknown signature ⇒ the block is dropped on replay.
 */
import type { AssistantMessage, Message, StopReason, ThinkingBlock, ToolCallBlock } from "../types.js";
import type { Provider, StreamEvent, StreamRequest } from "./types.js";
import {
  AuthError,
  ContextOverflowError,
  ProviderError,
  RateLimitError,
  TransientError,
} from "./errors.js";
import { type Compat, detectCompat } from "./compat.js";
import { readSse } from "./sse.js";
import { ToolCallAssembler } from "./assemble.js";
import { isOverflowMessage } from "./overflow.js";
import { normalizeMessages } from "./normalize.js";

// OpenAI caps tool-call ids at 40 chars; safe for every compat server.
const ID_PATTERN = /^[a-zA-Z0-9_-]+$/;
const MAX_ID_LENGTH = 40;
import { extractTextToolCalls } from "./toolcalls.js";

export type ChatProviderOptions = {
  /** Configured provider name, stamped on AssistantMessage.provider. */
  id: string;
  /** e.g. "http://localhost:1234/v1" — the adapter appends "/chat/completions". */
  baseUrl: string;
  apiKey?: string;
  headers?: Record<string, string>;
  compat?: Partial<Compat>;
  /** Stable per-session id, used as prompt_cache_key when cacheFormat is "openai-key". */
  sessionId?: string;
  /** Abort a stream that goes silent this long. Default 300_000 (5 min). */
  idleTimeoutMs?: number;
};

type Json = Record<string, any>; // wire JSON is untyped by nature
const CACHE = { type: "ephemeral" } as const;
const REASONING_FIELDS = ["reasoning", "reasoning_content"] as const;

// --- request mapping -----------------------------------------------------------

function parseSig(sig: string | undefined): Json | undefined {
  if (!sig) return undefined;
  try {
    const v = JSON.parse(sig);
    return v && typeof v === "object" ? v : undefined;
  } catch {
    return undefined;
  }
}

function withCache(content: string): Json[] {
  return [{ type: "text", text: content, cache_control: CACHE }];
}

export function toChatMessages(req: StreamRequest, compat: Compat): Json[] {
  const out: Json[] = [];
  const cacheOn = compat.cacheFormat === "anthropic" && !req.sideCall;
  if (req.system) {
    out.push({
      role: compat.supportsDeveloperRole ? "developer" : "system",
      content: cacheOn ? withCache(req.system) : req.system,
    });
  }
  for (const m of req.messages as Message[]) {
    if (m.role === "user") out.push({ role: "user", content: m.content });
    else if (m.role === "toolResult") {
      const t: Json = { role: "tool", tool_call_id: m.toolCallId, content: m.content || "(no output)" };
      if (compat.requiresToolResultName) t.name = m.toolName;
      out.push(t);
    } else {
      const text = m.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
      const calls = m.content.filter((b): b is ToolCallBlock => b.type === "toolCall");
      if (!text && calls.length === 0) continue; // empty or thinking-only: nothing to send
      const msg: Json = { role: "assistant", content: text || (compat.requiresNonNullContent ? "" : null) };
      if (calls.length) {
        msg.tool_calls = calls.map((c) => ({
          id: c.id,
          type: "function",
          function: { name: c.name, arguments: JSON.stringify(c.args ?? {}) },
        }));
      }
      for (const b of m.content) {
        if (b.type !== "thinking" || b.redacted) continue;
        const sig = parseSig(b.signature);
        if (sig?.f === "reasoning_details" && Array.isArray(sig.d)) msg.reasoning_details = sig.d;
        else if (sig && (REASONING_FIELDS as readonly string[]).includes(sig.f) && b.text) {
          msg[compat.reasoningField === "auto" ? sig.f : compat.reasoningField] = b.text;
        }
      }
      out.push(msg);
    }
  }
  // Moving breakpoint on the last message's text (OpenRouter → Anthropic).
  if (cacheOn) {
    const last = out[out.length - 1];
    if (last && typeof last.content === "string" && last.content) last.content = withCache(last.content);
  }
  return out;
}

export function buildBody(
  req: StreamRequest,
  compat: Compat,
  opts: { openai: boolean; sessionId?: string },
): Json {
  const body: Json = { model: req.model, messages: toChatMessages(req, compat), stream: true };
  if (req.maxTokens > 0) body[compat.maxTokensField] = req.maxTokens;
  if (compat.streamUsage) body.stream_options = { include_usage: true };
  if (req.tools.length) {
    body.tools = req.tools.map((t) => ({
      type: "function",
      function: { name: t.name, description: t.description, parameters: t.parameters },
    }));
    body.parallel_tool_calls = true;
  }
  if (opts.openai) body.store = false;
  if (compat.cacheFormat === "openai-key" && opts.sessionId && !req.sideCall) {
    body.prompt_cache_key = opts.sessionId;
  }
  return body;
}

// --- errors ----------------------------------------------------------------------

export function maskSecrets(text: string, secrets: (string | undefined)[]): string {
  let t = text;
  for (const s of secrets) if (s && s.length >= 6) t = t.split(s).join("***");
  t = t.replace(/\b(sk-|or-v1-|key-)[A-Za-z0-9_-]{8,}/g, "***").replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1***");
  return t.length > 600 ? t.slice(0, 600) + "…" : t;
}

function retryAfterMs(h: Headers | undefined): number | undefined {
  const v = h?.get("retry-after");
  if (!v) return undefined;
  const secs = Number(v);
  if (Number.isFinite(secs)) return Math.max(0, secs * 1000);
  const date = Date.parse(v);
  return Number.isNaN(date) ? undefined : Math.max(0, date - Date.now());
}

const QUOTA = /insufficient_quota|quota|billing|credit/i;

function classify(status: number | undefined, message: string, headers?: Headers): ProviderError {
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

function errorText(raw: string): string {
  try {
    const j = JSON.parse(raw);
    const e = j?.error ?? j;
    const m = typeof e === "string" ? e : e?.message;
    if (typeof m === "string" && m) return e?.code && typeof e.code === "string" ? `${m} (${e.code})` : m;
  } catch {}
  return raw;
}

// --- <think> splitting ---------------------------------------------------------

/**
 * Splits `<think>…</think>` out of streamed content, including tags cut across
 * chunk boundaries (we hold back any suffix that could start a tag). An
 * opening tag only counts before any visible text, so a model quoting
 * "<think>" mid-answer isn't swallowed.
 */
export class ThinkSplitter {
  private buf = "";
  private inThink = false;
  private seenText = false;

  push(s: string): { kind: "text" | "thinking"; text: string }[] {
    this.buf += s;
    return this.drain(false);
  }
  flush() {
    return this.drain(true);
  }

  private drain(final: boolean) {
    const out: { kind: "text" | "thinking"; text: string }[] = [];
    const emit = (kind: "text" | "thinking", text: string) => {
      if (!text) return;
      if (kind === "text" && text.trim()) this.seenText = true;
      out.push({ kind, text });
    };
    for (;;) {
      if (this.inThink) {
        const i = this.buf.indexOf("</think>");
        if (i >= 0) {
          emit("thinking", this.buf.slice(0, i));
          this.buf = this.buf.slice(i + 8).replace(/^\n+/, "");
          this.inThink = false;
          continue;
        }
        const keep = final ? 0 : partial(this.buf, "</think>");
        emit("thinking", this.buf.slice(0, this.buf.length - keep));
        this.buf = this.buf.slice(this.buf.length - keep);
        return out;
      }
      if (!this.seenText) {
        const m = /^(\s*)<think>/.exec(this.buf);
        if (m) {
          this.buf = this.buf.slice(m[0].length);
          this.inThink = true;
          continue;
        }
        // Leading whitespace or a partial "<think" could still become a tag.
        if (!final && /^\s*(<(t(h(i(n(k)?)?)?)?)?)?$/.test(this.buf)) return out;
      }
      emit("text", this.buf);
      this.buf = "";
      return out;
    }
  }
}

function partial(s: string, tag: string): number {
  for (let n = Math.min(tag.length - 1, s.length); n > 0; n--) if (s.endsWith(tag.slice(0, n))) return n;
  return 0;
}

// --- provider ------------------------------------------------------------------

const toolNames = (req: StreamRequest) => req.tools.map((t) => t.name);

function detailsText(d: Json[]): string {
  return d.map((x) => (typeof x?.text === "string" ? x.text : typeof x?.summary === "string" ? x.summary : "")).join("");
}

export function createChatProvider(opts: ChatProviderOptions): Provider {
  const url = opts.baseUrl.replace(/\/+$/, "") + "/chat/completions";
  const secrets = [opts.apiKey, ...Object.values(opts.headers ?? {})];
  const mask = (t: string) => maskSecrets(t, secrets);
  const openai = (() => {
    try {
      return new URL(opts.baseUrl).hostname === "api.openai.com";
    } catch {
      return false;
    }
  })();

  return {
    id: opts.id,
    async stream(req0: StreamRequest, onEvent: (e: StreamEvent) => void): Promise<AssistantMessage> {
      const req = {
        ...req0,
        messages: normalizeMessages(req0.messages, { provider: opts.id, model: req0.model, idPattern: ID_PATTERN, maxIdLength: MAX_ID_LENGTH }),
      };
      const compat = detectCompat(opts.baseUrl, req.model, opts.compat);
      const body = buildBody(req, compat, { openai, sessionId: opts.sessionId });
      const headers: Record<string, string> = {
        "content-type": "application/json",
        accept: "text/event-stream",
        ...(opts.apiKey ? { authorization: `Bearer ${opts.apiKey}` } : {}),
        ...opts.headers,
      };
      try {
        let res: Response;
        try {
          res = await fetch(url, { method: "POST", headers, body: JSON.stringify(body), signal: req.signal });
        } catch (err) {
          if (req.signal?.aborted) throw err;
          throw new TransientError(mask(`network error: ${(err as Error)?.message ?? err}`), { cause: err });
        }
        if (!res.ok) {
          const raw = await res.text().catch(() => "");
          throw classify(res.status, mask(`${res.status} ${errorText(raw) || res.statusText}`), res.headers);
        }
        return await consume(res, req, compat, body, onEvent);
      } catch (err) {
        if (req.signal?.aborted) throw err; // aborts propagate untouched
        if (err instanceof ProviderError) throw err;
        throw new ProviderError(mask(err instanceof Error ? err.message : String(err)), { cause: err });
      }
    },
  };

  async function consume(
    res: Response,
    req: StreamRequest,
    compat: Compat,
    body: Json,
    onEvent: (e: StreamEvent) => void,
  ): Promise<AssistantMessage> {
    const asm = new ToolCallAssembler();
    const splitter = new ThinkSplitter();
    let text = "";
    let nativeThink = "";
    let tagThink = "";
    let field: string | undefined; // first native reasoning field seen
    const details: Json[] = [];
    let finish: string | null = null;
    let usage: Json | undefined;

    const emit = (kind: "text" | "thinking", s: string, via: "native" | "tag") => {
      if (kind === "text") text += s;
      else if (via === "native") nativeThink += s;
      else tagThink += s;
      onEvent({ type: kind, delta: s });
    };

    try {
      for await (const payload of readSse(res, { idleMs: opts.idleTimeoutMs, signal: req.signal })) {
        let chunk: Json;
        try {
          chunk = JSON.parse(payload);
        } catch {
          continue; // keep-alive junk
        }
        if (chunk.error) {
          const e = chunk.error;
          const msg = typeof e === "string" ? e : (e.message ?? JSON.stringify(e));
          const code = typeof e?.code === "number" ? e.code : undefined;
          throw classify(code, mask(`stream error: ${msg}`));
        }
        if (chunk.usage) usage = chunk.usage;
        const choice = chunk.choices?.[0];
        if (!choice) continue;
        const d = choice.delta ?? {};
        const r = d.reasoning_content ?? d.reasoning;
        if (Array.isArray(d.reasoning_details)) details.push(...d.reasoning_details);
        const rText = typeof r === "string" && r ? r : Array.isArray(d.reasoning_details) ? detailsText(d.reasoning_details) : "";
        if (rText) {
          field ??= typeof d.reasoning_content === "string" ? "reasoning_content" : typeof d.reasoning === "string" ? "reasoning" : "reasoning_details";
          emit("thinking", rText, "native");
        }
        if (typeof d.content === "string" && d.content) {
          for (const p of splitter.push(d.content)) emit(p.kind, p.text, "tag");
        }
        if (Array.isArray(d.tool_calls)) {
          for (const tc of d.tool_calls) {
            asm.push({ index: tc.index, id: tc.id || undefined, name: tc.function?.name, args: tc.function?.arguments });
          }
        }
        if (choice.finish_reason) {
          finish = choice.finish_reason;
          if (finish === "error") {
            const m = choice.error?.message ?? chunk.error?.message ?? "the server reported an error mid-stream";
            throw classify(typeof choice.error?.code === "number" ? choice.error.code : undefined, mask(`stream error: ${m}`));
          }
        }
      }
    } catch (err) {
      if (req.signal?.aborted || err instanceof ProviderError) throw err;
      throw new TransientError(mask(`stream interrupted: ${(err as Error)?.message ?? err}`), { cause: err });
    }
    for (const p of splitter.flush()) emit(p.kind, p.text, "tag");

    // Usage: server numbers if present and non-zero, else a chars/4 estimate.
    const pt = Number(usage?.prompt_tokens) || 0;
    const ct = Number(usage?.completion_tokens) || 0;
    const cached = Number(usage?.prompt_tokens_details?.cached_tokens ?? usage?.prompt_cache_hit_tokens) || 0;
    const written = Number(usage?.prompt_tokens_details?.cache_write_tokens) || 0;
    const reported = pt > 0 || ct > 0;

    const { calls: native, truncated } = asm.finish({
      finishReason: finish,
      outputTokens: reported ? ct : undefined,
      maxTokens: req.maxTokens,
    });
    void truncated; // surfaced to the model through each call's argsError
    let calls = native;
    let finalText = text;
    if (calls.length === 0 && req.tools.length && text) {
      const x = extractTextToolCalls(text, toolNames(req));
      if (x.calls.length) {
        calls = x.calls;
        finalText = x.text;
      }
    }

    const content: AssistantMessage["content"] = [];
    if (nativeThink || details.length) {
      const f = details.length ? "reasoning_details" : (field ?? "reasoning");
      const block: ThinkingBlock = {
        type: "thinking",
        text: nativeThink,
        signature: JSON.stringify(f === "reasoning_details" ? { f, d: details } : { f }),
      };
      content.push(block);
    }
    if (tagThink) content.push({ type: "thinking", text: tagThink, signature: JSON.stringify({ f: "think" }) });
    if (finalText) content.push({ type: "text", text: finalText });
    content.push(...calls);

    const usageOut = reported
      ? {
          input: Math.max(0, pt - cached - written),
          output: ct,
          cacheRead: cached,
          cacheWrite: written,
        }
      : {
          input: Math.ceil(JSON.stringify(body.messages).length / 4 + JSON.stringify(body.tools ?? []).length / 4),
          output: Math.ceil((text.length + nativeThink.length + tagThink.length + calls.reduce((n, c) => n + c.name.length + JSON.stringify(c.args).length, 0)) / 4),
          cacheRead: 0,
          cacheWrite: 0,
        };

    // Any call present ⇒ toolUse (some servers say "stop"; a cut-off call comes
    // back through the loop as an argsError result the model can act on).
    const stopReason: StopReason = calls.length ? "toolUse" : finish === "length" ? "length" : "stop";
    return { role: "assistant", content, provider: opts.id, model: req.model, stopReason, usage: usageOut };
  }
}
