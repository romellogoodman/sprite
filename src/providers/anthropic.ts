/**
 * Anthropic Messages API adapter. The only module (besides probe.ts) that
 * imports the Anthropic SDK: it owns the wire format, prompt-cache markers,
 * per-model thinking params, and the mapping of SDK errors onto the typed
 * errors in ./errors.ts.
 *
 * Request bodies here are pinned by anthropic.test.ts (golden fixture): the
 * prompt cache keys on exact bytes, so key order and shapes must not drift.
 */
import Anthropic from "@anthropic-ai/sdk";
import type {
  AssistantMessage,
  Message,
  StopReason,
  ToolDef,
} from "../types.js";
import type { Provider, StreamRequest, StreamEvent } from "./types.js";
import { normalizeMessages } from "./normalize.js";

// Anthropic tool_use ids: ^[a-zA-Z0-9_-]+$, at most 64 chars.
const ID_PATTERN = /^[a-zA-Z0-9_-]+$/;
const MAX_ID_LENGTH = 64;
import {
  AuthError,
  ContextOverflowError,
  ProviderError,
  RateLimitError,
  TransientError,
} from "./errors.js";

// effort/adaptive-thinking aren't supported on every model; only send them
// where they won't 400.
export function modelParams(model: string): Partial<Anthropic.MessageCreateParams> {
  if (model.includes("opus-4-7")) {
    return {
      thinking: { type: "adaptive" },
      output_config: { effort: "xhigh" },
    };
  }
  // 5 family: adaptive thinking is on (always, for Fable and Opus 5.5). Effort
  // defaults to high for Fable/Sonnet and medium for Opus/Haiku; a coding agent
  // wants high on all but Haiku, whose default (adaptive, medium) suits it.
  if (/fable-5|opus-5|sonnet-5/.test(model)) {
    return {
      thinking: { type: "adaptive" },
      output_config: { effort: "high" },
    };
  }
  if (model.includes("haiku-5")) return {};
  if (model.includes("opus") || model.includes("sonnet-4-6")) {
    return {
      thinking: { type: "adaptive" },
      output_config: { effort: "high" },
    };
  }
  return {};
}

/**
 * Prompt caching: the API caches the request prefix (tools → system →
 * messages) up to each `cache_control` breakpoint. We set three:
 * the last tool def and the system block cover the static prefix, and the
 * final content block of the last message moves forward each request so the
 * whole growing history is re-read from cache instead of re-billed.
 */
function cachedSystem(system: string): Anthropic.TextBlockParam[] {
  return [{ type: "text", text: system, cache_control: { type: "ephemeral" } }];
}

function cachedTools(tools: Anthropic.ToolUnion[]): Anthropic.ToolUnion[] {
  if (tools.length === 0) return tools;
  return tools.map((t, i) =>
    i === tools.length - 1 ? { ...t, cache_control: { type: "ephemeral" } } : t,
  );
}

/**
 * Return a copy of `messages` with an ephemeral cache breakpoint on the final
 * content block of the last message. Stored history is never mutated — the
 * marker is added per-request so it always sits at the live end of the
 * conversation. String content is wrapped into a text block to carry it.
 */
export function withCacheMarker(
  messages: Anthropic.MessageParam[],
): Anthropic.MessageParam[] {
  if (messages.length === 0) return messages;
  const last = messages[messages.length - 1];
  let content: Anthropic.MessageParam["content"];
  if (typeof last.content === "string") {
    content = [
      {
        type: "text",
        text: last.content,
        cache_control: { type: "ephemeral" },
      },
    ];
  } else {
    const blocks = [...last.content];
    const tail = blocks[blocks.length - 1];
    // thinking/redacted_thinking blocks can't carry cache_control; skip the
    // marker rather than 400 the request.
    if (
      tail &&
      tail.type !== "thinking" &&
      tail.type !== "redacted_thinking"
    ) {
      blocks[blocks.length - 1] = {
        ...tail,
        cache_control: { type: "ephemeral" },
      } as (typeof blocks)[number];
    }
    content = blocks;
  }
  return [...messages.slice(0, -1), { ...last, content }];
}

// --- neutral ⇄ Anthropic ------------------------------------------------------

function toAnthropicTools(tools: ToolDef[]): Anthropic.Tool[] {
  return tools.map((t) => ({
    name: t.name,
    description: t.description,
    input_schema: t.parameters as Anthropic.Tool.InputSchema,
  }));
}

/**
 * Neutral → Anthropic. Consecutive toolResult messages become one `user`
 * message holding an array of tool_result blocks (the API requires all results
 * for one assistant turn in a single user message).
 */
export function toAnthropicMessages(messages: Message[]): Anthropic.MessageParam[] {
  const out: Anthropic.MessageParam[] = [];
  let results: Anthropic.ToolResultBlockParam[] | null = null;
  for (const m of messages) {
    if (m.role === "toolResult") {
      const block: Anthropic.ToolResultBlockParam = {
        type: "tool_result",
        tool_use_id: m.toolCallId,
        content: m.content,
      };
      if (m.isError) block.is_error = true;
      if (results) results.push(block);
      else {
        results = [block];
        out.push({ role: "user", content: results });
      }
      continue;
    }
    results = null;
    if (m.role === "user") {
      out.push({ role: "user", content: m.content });
      continue;
    }
    const content: Anthropic.ContentBlockParam[] = [];
    for (const b of m.content) {
      if (b.type === "text") content.push({ type: "text", text: b.text });
      else if (b.type === "toolCall")
        content.push({ type: "tool_use", id: b.id, name: b.name, input: b.args });
      else if (b.redacted)
        content.push({ type: "redacted_thinking", data: b.signature ?? "" });
      else if (b.signature)
        // Thinking without a signature (e.g. from another provider) can't be
        // replayed to Anthropic; drop it.
        content.push({ type: "thinking", thinking: b.text, signature: b.signature });
    }
    if (content.length > 0) out.push({ role: "assistant", content });
  }
  return out;
}

const STOP: Record<string, StopReason> = {
  end_turn: "stop",
  stop_sequence: "stop",
  refusal: "stop",
  pause_turn: "stop",
  tool_use: "toolUse",
  max_tokens: "length",
};

function fromAnthropic(msg: Anthropic.Message, provider: string): AssistantMessage {
  const content: AssistantMessage["content"] = [];
  for (const b of msg.content) {
    if (b.type === "text") content.push({ type: "text", text: b.text });
    else if (b.type === "thinking")
      content.push({ type: "thinking", text: b.thinking, signature: b.signature });
    else if (b.type === "redacted_thinking")
      content.push({ type: "thinking", text: "", signature: b.data, redacted: true });
    else if (b.type === "tool_use")
      content.push({
        type: "toolCall",
        id: b.id,
        name: b.name,
        args: (b.input ?? {}) as Record<string, unknown>,
      });
    // other block kinds (server tools, etc.) aren't requested; ignore.
  }
  const u = msg.usage;
  return {
    role: "assistant",
    content,
    provider,
    model: msg.model,
    stopReason: STOP[msg.stop_reason ?? ""] ?? "stop",
    usage: {
      input: u.input_tokens ?? 0,
      output: u.output_tokens ?? 0,
      cacheRead: u.cache_read_input_tokens ?? 0,
      cacheWrite: u.cache_creation_input_tokens ?? 0,
    },
  };
}

// --- errors -----------------------------------------------------------------

function retryAfterMs(headers: Headers | undefined): number | undefined {
  const ms = Number(headers?.get("retry-after-ms"));
  if (headers?.get("retry-after-ms") && Number.isFinite(ms)) return ms;
  const v = headers?.get("retry-after");
  if (!v) return undefined;
  const secs = Number(v);
  if (Number.isFinite(secs)) return secs * 1000;
  const date = Date.parse(v);
  return Number.isNaN(date) ? undefined : Math.max(0, date - Date.now());
}

function mapError(err: unknown, signal?: AbortSignal): unknown {
  // Aborts propagate untouched so callers can tell them from failures.
  if (signal?.aborted || err instanceof Anthropic.APIUserAbortError) return err;
  if (err instanceof Anthropic.APIConnectionError) {
    return new TransientError(err.message, { cause: err });
  }
  if (err instanceof Anthropic.APIError) {
    const status = err.status;
    const opts = { status, cause: err };
    if (status === 429) {
      return new RateLimitError(err.message, {
        ...opts,
        retryAfterMs: retryAfterMs(err.headers),
      });
    }
    if (status === 401 || status === 403) return new AuthError(err.message, opts);
    if (status === 529 || (typeof status === "number" && status >= 500)) {
      return new TransientError(err.message, opts);
    }
    if (status === 400 && /prompt is too long|too long|exceeds? the (context|maximum)/i.test(err.message)) {
      return new ContextOverflowError(err.message, opts);
    }
    return new ProviderError(err.message, opts);
  }
  if (err instanceof Error && err.name !== "AbortError") {
    return new ProviderError(err.message, { cause: err });
  }
  return err;
}

// --- provider ---------------------------------------------------------------

export function createAnthropicProvider(opts: {
  apiKey: string;
  baseURL?: string;
  /** Configured provider name (a proxy or third-party Anthropic-type endpoint
   * has its own). Stamped on messages so normalize can tell whose thinking
   * signatures they carry; defaults to "anthropic". */
  id?: string;
}): Provider {
  const client = new Anthropic({ apiKey: opts.apiKey, baseURL: opts.baseURL });
  const id = opts.id ?? "anthropic";
  return {
    id,
    async stream(req: StreamRequest, onEvent: (e: StreamEvent) => void) {
      try {
        const tools = toAnthropicTools(req.tools);
        const messages = toAnthropicMessages(
          normalizeMessages(req.messages, { provider: id, model: req.model, idPattern: ID_PATTERN, maxIdLength: MAX_ID_LENGTH }),
        );
        // Side calls (compaction, classifier) are one-offs: no thinking/effort
        // params, no cache breakpoints (a cache write would only add cost),
        // and no empty `tools` key.
        const body: Anthropic.MessageStreamParams = req.sideCall
          ? {
              model: req.model,
              max_tokens: req.maxTokens,
              system: req.system,
              ...(tools.length ? { tools } : {}),
              messages,
            }
          : {
              model: req.model,
              max_tokens: req.maxTokens,
              ...modelParams(req.model),
              system: cachedSystem(req.system),
              tools: cachedTools(tools),
              messages: withCacheMarker(messages),
            };
        const stream = client.messages.stream(body, { signal: req.signal });
        stream.on("text", (delta) => onEvent({ type: "text", delta }));
        stream.on("thinking", (delta) => onEvent({ type: "thinking", delta }));
        return fromAnthropic(await stream.finalMessage(), id);
      } catch (err) {
        throw mapError(err, req.signal);
      }
    },
  };
}
