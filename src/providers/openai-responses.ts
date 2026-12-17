/**
 * OpenAI Responses API adapter (`POST {baseUrl}/responses`). Hand-written
 * fetch + SSE, STATELESS: every request is `store: false`, asks for
 * `reasoning.encrypted_content`, never sends `previous_response_id`, and
 * replays the whole history. (OpenRouter rejects store:true/previous_response_id
 * with a 400, and OpenAI recommends this mode for ZDR orgs.)
 *
 * Wire mapping (neutral → Responses input):
 *   system                 → top-level `instructions`
 *   user                   → {role:"user", content:[{type:"input_text", text}]}
 *   assistant text         → {type:"message", role:"assistant", status:"completed",
 *                             content:[{type:"output_text", text, annotations:[]}]}
 *   tool call              → {type:"function_call", call_id, name, arguments:"<json>", status:"completed"}
 *   tool result            → {type:"function_call_output", call_id, output}
 *   thinking w/ signature  → the stored reasoning item, replayed WHOLE and unmodified
 *   other thinking         → dropped
 *
 * Item ids: the reasoning item keeps its own `id` (rs_…) because it is replayed
 * verbatim. We do NOT send ids on `message`/`function_call` items: ToolCallBlock
 * has only one id slot and it carries `call_id` (which is what the tool result
 * must echo). With store:false, ids are opaque references the server cannot
 * resolve anyway; pi omits them for foreign items and Codex serializes them
 * only when present. Mixing a replayed `fc_` id without its reasoning item is
 * the known 400 ("provided without its required reasoning item"), so omitting
 * is the safe direction. FIXTURE-TESTED ONLY — not verified against api.openai.com.
 * A replayed reasoning item that is not followed by a message/function_call in
 * the same assistant turn is dropped (the API 400s on a dangling reasoning item).
 *
 * Thinking-block `signature` encoding (JSON string):
 *   {"f":"responses-reasoning","item":<the reasoning output item, whole>}
 * Anything else (including the chat adapter's encodings) is not replayed here.
 *
 * Tools: `{type:"function", name, description, parameters, strict:false}`.
 * strict is sent explicitly as false because the Responses API defaults function
 * tools to strict:true, which requires every property be `required` and
 * `additionalProperties:false`; sprite's schemas have optional fields.
 *
 * Reasoning effort: StreamRequest has no effort field, so effort is left at the
 * API default. For reasoning-capable models (o-series, gpt-5*, codex*, gpt-oss*)
 * on non-side calls we send `reasoning: {summary:"auto"}` so summaries stream
 * as `thinking`. Other models never get a `reasoning` param (non-reasoning
 * models 400 on it).
 *
 * Output: acts on completed items (`response.output_item.done`), never on
 * argument deltas. Text/summary deltas only feed `onEvent`.
 */
import type { AssistantMessage, Message, StopReason, ToolCallBlock } from "../types.js";
import type { Provider, StreamEvent, StreamRequest } from "./types.js";
import { ProviderError, TransientError } from "./errors.js";
import { classify, errorText, maskSecrets } from "./http.js";
import { readSse } from "./sse.js";
import { normalizeMessages } from "./normalize.js";

// call_id rules: OpenAI-safe alphabet; 40 matches the chat adapter's cap.
const ID_PATTERN = /^[a-zA-Z0-9_-]+$/;
const MAX_ID_LENGTH = 40;

export type ResponsesProviderOptions = {
  /** Configured provider name, stamped on AssistantMessage.provider. */
  id: string;
  /** e.g. "https://api.openai.com/v1" — the adapter appends "/responses". */
  baseUrl: string;
  apiKey?: string;
  headers?: Record<string, string>;
  /** Stable per-session id, sent as prompt_cache_key (not on side calls). */
  sessionId?: string;
  /** Abort a stream that goes silent this long. Default 300_000 (5 min). */
  idleTimeoutMs?: number;
};

type Json = Record<string, any>; // wire JSON is untyped by nature

const SIG = "responses-reasoning";
const REASONING_MODEL = /^(o\d|gpt-5|gpt-oss|codex)/i;

export const isReasoningModel = (model: string) => REASONING_MODEL.test(model.slice(model.lastIndexOf("/") + 1));

// --- request mapping -----------------------------------------------------------

function reasoningItemOf(sig: string | undefined): Json | undefined {
  if (!sig) return undefined;
  try {
    const v = JSON.parse(sig);
    return v?.f === SIG && v.item && typeof v.item === "object" && v.item.type === "reasoning" ? v.item : undefined;
  } catch {
    return undefined;
  }
}

export function toResponsesInput(messages: Message[]): Json[] {
  const out: Json[] = [];
  for (const m of messages) {
    if (m.role === "user") {
      out.push({ role: "user", content: [{ type: "input_text", text: m.content }] });
    } else if (m.role === "toolResult") {
      out.push({ type: "function_call_output", call_id: m.toolCallId, output: m.content || "(no output)" });
    } else {
      const items: Json[] = [];
      for (const b of m.content) {
        if (b.type === "thinking") {
          if (!b.redacted) {
            const item = reasoningItemOf(b.signature);
            if (item) items.push(item);
          }
        } else if (b.type === "text") {
          if (!b.text) continue;
          items.push({
            type: "message",
            role: "assistant",
            status: "completed",
            content: [{ type: "output_text", text: b.text, annotations: [] }],
          });
        } else {
          items.push({
            type: "function_call",
            call_id: b.id,
            name: b.name,
            arguments: JSON.stringify(b.args ?? {}),
            status: "completed",
          });
        }
      }
      // A reasoning item must be followed by what it produced; drop dangling ones.
      while (items.length && items[items.length - 1].type === "reasoning") items.pop();
      for (let i = items.length - 2; i >= 0; i--) {
        if (items[i].type === "reasoning" && items[i + 1].type === "reasoning") items.splice(i, 1);
      }
      out.push(...items);
    }
  }
  return out;
}

export function buildBody(req: StreamRequest, opts: { sessionId?: string }): Json {
  const body: Json = {
    model: req.model,
    input: toResponsesInput(req.messages),
    stream: true,
    store: false,
    include: ["reasoning.encrypted_content"],
  };
  if (req.system) body.instructions = req.system;
  if (req.maxTokens > 0) body.max_output_tokens = req.maxTokens;
  if (req.tools.length) {
    body.tools = req.tools.map((t) => ({
      type: "function",
      name: t.name,
      description: t.description,
      parameters: t.parameters,
      strict: false,
    }));
    body.parallel_tool_calls = true;
  }
  if (!req.sideCall && isReasoningModel(req.model)) body.reasoning = { summary: "auto" };
  if (opts.sessionId && !req.sideCall) body.prompt_cache_key = opts.sessionId;
  return body;
}

// --- provider ------------------------------------------------------------------

const CODE_STATUS: Record<string, number> = {
  rate_limit_exceeded: 429,
  slow_down: 429,
  insufficient_quota: 429,
  server_error: 500,
  server_is_overloaded: 503,
  policy_capacity_unavailable: 503,
};

export function createResponsesProvider(opts: ResponsesProviderOptions): Provider {
  const url = opts.baseUrl.replace(/\/+$/, "") + "/responses";
  const secrets = [opts.apiKey, ...Object.values(opts.headers ?? {})];
  const mask = (t: string) => maskSecrets(t, secrets);

  /** An `error` event or a `response.failed` error object → typed error. */
  function eventError(e: Json | undefined, what: string) {
    const code = typeof e?.code === "string" ? e.code : undefined;
    const msg = typeof e?.message === "string" && e.message ? e.message : "the server reported an error";
    const status = typeof e?.status === "number" ? e.status : code ? (CODE_STATUS[code] ?? 400) : undefined;
    return classify(status, mask(`${what}: ${msg}${code ? ` (${code})` : ""}`));
  }

  return {
    id: opts.id,
    async stream(req: StreamRequest, onEvent: (e: StreamEvent) => void): Promise<AssistantMessage> {
      // Like every adapter: make any stored history valid for this target
      // (orphans, error turns, duplicate ids, and reasoning items from another
      // provider, whose encrypted_content this one can't decrypt).
      req = {
        ...req,
        messages: normalizeMessages(req.messages, { provider: opts.id, model: req.model, idPattern: ID_PATTERN, maxIdLength: MAX_ID_LENGTH }),
      };
      const body = buildBody(req, { sessionId: opts.sessionId });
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
        return await consume(res, req, onEvent);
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
    onEvent: (e: StreamEvent) => void,
  ): Promise<AssistantMessage> {
    const content: AssistantMessage["content"] = [];
    let terminal: Json | undefined; // the response object of completed/incomplete
    let incomplete: string | undefined;
    let sawSummary = false;

    try {
      for await (const payload of readSse(res, { idleMs: opts.idleTimeoutMs, signal: req.signal })) {
        let ev: Json;
        try {
          ev = JSON.parse(payload);
        } catch {
          continue; // keep-alive junk
        }
        switch (ev.type) {
          case "response.output_text.delta":
            if (typeof ev.delta === "string" && ev.delta) onEvent({ type: "text", delta: ev.delta });
            break;
          case "response.reasoning_summary_text.delta":
          case "response.reasoning_text.delta":
            if (typeof ev.delta === "string" && ev.delta) onEvent({ type: "thinking", delta: ev.delta });
            break;
          case "response.reasoning_summary_part.added":
            // Separate summary parts with a blank line, as the final block text does.
            if (sawSummary && ev.summary_index > 0) onEvent({ type: "thinking", delta: "\n\n" });
            sawSummary = true;
            break;
          case "response.output_item.added":
            if (ev.item?.type === "reasoning") sawSummary = false;
            break;
          case "response.output_item.done":
            addItem(content, ev.item);
            break;
          case "response.completed":
            terminal = ev.response ?? {};
            break;
          case "response.incomplete":
            terminal = ev.response ?? {};
            incomplete = terminal?.incomplete_details?.reason ?? "unknown";
            break;
          case "response.failed":
            throw eventError(ev.response?.error, "response failed");
          case "error":
            throw eventError(ev.error ?? ev, "stream error");
        }
        if (terminal) break;
      }
    } catch (err) {
      if (req.signal?.aborted || err instanceof ProviderError) throw err;
      throw new TransientError(mask(`stream interrupted: ${(err as Error)?.message ?? err}`), { cause: err });
    }
    if (!terminal) throw new TransientError("stream ended before response.completed");

    if (incomplete && incomplete !== "max_output_tokens") {
      throw new ProviderError(mask(`response incomplete: ${incomplete}`));
    }
    const u = terminal.usage;
    const cached = Number(u?.input_tokens_details?.cached_tokens) || 0;
    const usage = {
      input: Math.max(0, (Number(u?.input_tokens) || 0) - cached),
      output: Number(u?.output_tokens) || 0,
      cacheRead: cached,
      cacheWrite: 0,
    };
    const hasCall = content.some((b) => b.type === "toolCall");
    const stopReason: StopReason = hasCall ? "toolUse" : incomplete ? "length" : "stop";
    return { role: "assistant", content, provider: opts.id, model: req.model, stopReason, usage };
  }
}

/** Fold one completed output item into the neutral content list, in order. */
function addItem(content: AssistantMessage["content"], item: Json | undefined): void {
  if (!item) return;
  if (item.type === "reasoning") {
    const text = (Array.isArray(item.summary) ? item.summary : [])
      .map((s: Json) => (typeof s?.text === "string" ? s.text : ""))
      .filter(Boolean)
      .join("\n\n");
    content.push({ type: "thinking", text, signature: JSON.stringify({ f: SIG, item }) });
  } else if (item.type === "message") {
    const text = (Array.isArray(item.content) ? item.content : [])
      .map((p: Json) => (p?.type === "output_text" ? p.text : p?.type === "refusal" ? p.refusal : ""))
      .filter((s: unknown) => typeof s === "string" && s)
      .join("");
    if (text) content.push({ type: "text", text });
  } else if (item.type === "function_call") {
    const call: ToolCallBlock = {
      type: "toolCall",
      id: String(item.call_id ?? item.id ?? ""),
      name: String(item.name ?? ""),
      args: {},
    };
    try {
      const v = JSON.parse(item.arguments || "{}");
      if (v && typeof v === "object" && !Array.isArray(v)) call.args = v;
      else call.argsError = "arguments were not a JSON object";
    } catch (err) {
      call.argsError = `arguments were not valid JSON (${(err as Error).message})`;
    }
    content.push(call);
  }
}
