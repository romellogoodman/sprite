/**
 * Does an error message from an OpenAI-compatible server mean "the prompt
 * didn't fit"? There's no agreed code, so this is a phrase list ported from
 * pi (utils/overflow.ts), opencode (provider-error.ts) and goose, plus LM
 * Studio / Ollama wording. Deliberately modest: a miss degrades to a plain
 * ProviderError; a false positive would trigger compaction for nothing.
 */
const OVERFLOW = [
  /context[ _-]?(length|window|size)/i, // "context length exceeded", "context_length_exceeded"
  /maximum context/i,
  /prompt is too long/i,
  /input (is )?too long/i,
  /too many tokens/i,
  /exceeds? the (maximum|max|model'?s?|available) (context|input|number of tokens)/i,
  /reduce the length of the (messages|prompt)/i,
  /maximum (prompt|input) length/i,
  /requested \d+ tokens.*(maximum|limit)/i,
  /greater than the context length/i, // LM Studio
  /n_ctx|n_keep.*n_ctx/i, // llama.cpp / LM Studio: "tokens to keep from the initial prompt is greater than the context length"
  /input length.*exceed/i,
  /exceeds? (the )?(token )?limit/i,
  /truncating input prompt/i, // Ollama server log wording surfaced as error
  /(tokens|prompt).*(exceeds?|too large)/i,
];

// "rate limit … tokens per minute" mentions tokens but is not an overflow.
const NOT_OVERFLOW = /rate.?limit|per minute|tokens per (min|day)|quota|billing/i;

export function isOverflowMessage(text: string): boolean {
  if (!text) return false;
  if (NOT_OVERFLOW.test(text)) return false;
  return OVERFLOW.some((r) => r.test(text));
}
