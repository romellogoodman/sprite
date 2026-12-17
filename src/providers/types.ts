/**
 * The provider interface. FROZEN: adapters implement it, the loop, compaction
 * and the auto-mode classifier consume it.
 */
import type { AssistantMessage, Message, ToolDef } from "../types.js";

export interface StreamRequest {
  model: string;
  system: string;
  messages: Message[];
  tools: ToolDef[];
  maxTokens: number;
  signal?: AbortSignal;
  /**
   * Optional. One-off auxiliary call (compaction, classifier): the adapter
   * should skip reasoning/thinking params and prompt-cache breakpoints.
   * Adapters with neither may ignore it.
   */
  sideCall?: boolean;
}

/** Streaming deltas for the UI. Tool calls arrive only in the final message. */
export type StreamEvent = { type: "text" | "thinking"; delta: string };

export interface Provider {
  /** e.g. "anthropic". Stamped on AssistantMessage.provider. */
  readonly id: string;
  /**
   * Run one model request. Resolves with the complete assistant message.
   * Throws the typed errors in ./errors.ts (anything else as ProviderError);
   * aborts via `req.signal` reject with the signal's reason.
   */
  stream(
    req: StreamRequest,
    onEvent: (e: StreamEvent) => void,
  ): Promise<AssistantMessage>;
}
