/**
 * History clean-up before each request. STUB (owned by track P2-c):
 * signature frozen. Must be the identity on a well-formed history from the
 * same provider/model (the Anthropic golden test depends on that).
 */
import type { Message } from "../types.js";

export type NormalizeTarget = {
  provider: string;
  model: string;
  /** Tool-call ids that don't match are rewritten (consistently in calls and results). */
  idPattern?: RegExp;
  maxIdLength?: number;
};

export function normalizeMessages(messages: Message[], _target: NormalizeTarget): Message[] {
  return messages;
}
