/**
 * Quirk flags for OpenAI-compatible servers. Quirks are data: a new server is
 * a new row of flags, not a new code path. Auto-detected from the base URL,
 * overridable per provider (config `compat`) and per model.
 */
export type Compat = {
  maxTokensField: "max_tokens" | "max_completion_tokens";
  supportsDeveloperRole: boolean;
  streamUsage: boolean;
  /** How to send a reasoning effort, if at all. "openrouter" = nested `reasoning: { effort }`. */
  reasoningEffort: "none" | "reasoning_effort" | "openrouter";
  /** "auto": read whichever reasoning field arrives, echo it back through the same field. */
  reasoningField: "auto" | "reasoning" | "reasoning_content";
  cacheFormat: "none" | "anthropic" | "openai-key";
  requiresToolResultName: boolean;
  requiresNonNullContent: boolean;
};

// Hosts that want `max_tokens` (opencode's list, plus the local servers).
const MAX_TOKENS_HOSTS =
  /(^|\.)(deepseek\.com|moonshot\.(ai|cn)|together\.(ai|xyz)|z\.ai|bigmodel\.cn|nvidia\.com|cerebras\.ai|openrouter\.ai|groq\.com|mistral\.ai)$/;

// OpenAI reasoning families take `developer` instead of `system`.
const OPENAI_REASONING_MODEL = /^(o\d|gpt-5)/;

function parse(baseUrl: string): { host: string; port: string } {
  try {
    const u = new URL(baseUrl);
    return { host: u.hostname.toLowerCase(), port: u.port };
  } catch {
    return { host: "", port: "" };
  }
}

const isLocal = (host: string) => host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host === "::1";

export function detectCompat(
  baseUrl: string,
  model: string,
  overrides?: Partial<Compat>,
): Compat {
  const { host, port } = parse(baseUrl);
  const c: Compat = {
    maxTokensField: "max_completion_tokens",
    supportsDeveloperRole: false,
    streamUsage: true,
    reasoningEffort: "none",
    reasoningField: "auto",
    cacheFormat: "none",
    requiresToolResultName: false,
    requiresNonNullContent: false,
  };
  if (host === "api.openai.com") {
    c.cacheFormat = "openai-key";
    c.reasoningEffort = "reasoning_effort";
    // Decision: `developer` only for reasoning models; older chat models and
    // every non-OpenAI host get a plain `system` message.
    c.supportsDeveloperRole = OPENAI_REASONING_MODEL.test(model);
  } else if (host === "openrouter.ai" || host.endsWith(".openrouter.ai")) {
    c.maxTokensField = "max_tokens";
    c.reasoningEffort = "openrouter";
    if (model.startsWith("anthropic/")) c.cacheFormat = "anthropic";
  } else if (host.endsWith("deepseek.com")) {
    c.maxTokensField = "max_tokens";
    c.reasoningField = "reasoning_content";
  } else if (isLocal(host) && (port === "1234" || port === "11434")) {
    // LM Studio (:1234) and Ollama (:11434) accept max_tokens everywhere.
    c.maxTokensField = "max_tokens";
  } else if (MAX_TOKENS_HOSTS.test(host)) {
    c.maxTokensField = "max_tokens";
  }
  return { ...c, ...overrides };
}
