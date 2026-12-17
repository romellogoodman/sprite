/**
 * Quirk flags for OpenAI-compatible servers. Quirks are data: a new server is
 * a new row of flags, not a new code path. Auto-detected from the base URL,
 * overridable per provider (config `compat`) and per model.
 *
 * STUB (owned by track P2-a): the type and signature are frozen; the body is
 * a placeholder.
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

export function detectCompat(
  _baseUrl: string,
  _model: string,
  overrides?: Partial<Compat>,
): Compat {
  return {
    maxTokensField: "max_completion_tokens",
    supportsDeveloperRole: false,
    streamUsage: true,
    reasoningEffort: "none",
    reasoningField: "auto",
    cacheFormat: "none",
    requiresToolResultName: false,
    requiresNonNullContent: false,
    ...overrides,
  };
}
