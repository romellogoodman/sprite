/**
 * Pure helpers for tool calls from non-native servers. STUB (owned by track
 * P2-b): signatures frozen, bodies are placeholders.
 */
import type { ToolCallBlock } from "../types.js";

/** One streamed tool-call fragment, as a Chat Completions delta carries it. */
export type ToolCallDelta = { index?: number; id?: string; name?: string; args?: string };

export type AssembleResult = {
  /** Every call seen, in order. A call whose args didn't parse has `argsError` set and must not run. */
  calls: ToolCallBlock[];
  /** True if any call was judged cut off by the output limit. */
  truncated: boolean;
};

/** Buffers streamed tool-call deltas; parse happens only in finish(). */
export class ToolCallAssembler {
  push(_d: ToolCallDelta): void {}
  finish(_opts: {
    finishReason: string | null;
    outputTokens?: number;
    maxTokens: number;
  }): AssembleResult {
    return { calls: [], truncated: false };
  }
}

/**
 * Validate args against a tool's JSON schema, repairing only failing fields
 * (stringified JSON, "20" → 20, null for an optional, bare string where an
 * array is expected). Returns the repaired args, or `error` if still invalid.
 */
export function repairArgs(
  _schema: Record<string, unknown>,
  args: Record<string, unknown>,
): { args: Record<string, unknown>; error?: string } {
  return { args };
}

/**
 * Recover tool calls a local model printed as text (`<tool_call>`,
 * `<function=…>`, `<invoke name=…>`, fenced or bare JSON). Only for assistant
 * text, never tool results or fetched content. Returns the text with the
 * recovered blocks removed, and the calls (fresh ids). Skips blocks inside
 * markdown code fences; ignores names not in `toolNames`.
 */
export function extractTextToolCalls(
  text: string,
  _toolNames: string[],
): { text: string; calls: ToolCallBlock[] } {
  return { text, calls: [] };
}
