/**
 * Provider-neutral conversation format. The agent loop, sessions and UI speak
 * only this; each provider adapter (src/providers/*) converts to and from its
 * wire format. FROZEN: later phases build adapters against these types.
 */

export type TextBlock = { type: "text"; text: string };

/**
 * `signature` holds opaque provider state that must be replayed verbatim
 * (Anthropic's thinking signature). For redacted thinking, `signature` carries
 * the provider's `data` blob, `redacted` is true and `text` is "".
 */
export type ThinkingBlock = {
  type: "thinking";
  text: string;
  signature?: string;
  redacted?: boolean;
};

/** `argsError` is set when the provider couldn't parse the arguments (args is then {}). */
export type ToolCallBlock = {
  type: "toolCall";
  id: string;
  name: string;
  args: Record<string, unknown>;
  argsError?: string;
};

export type StopReason = "stop" | "length" | "toolUse" | "error" | "aborted";

/**
 * `input` is *uncached* input tokens; cacheRead/cacheWrite are separate
 * (matching Anthropic's fields). Total prompt size = input + cacheRead + cacheWrite.
 */
export type Usage = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
};

export type UserMessage = { role: "user"; content: string };

export type AssistantMessage = {
  role: "assistant";
  content: (TextBlock | ThinkingBlock | ToolCallBlock)[];
  provider: string;
  model: string;
  stopReason: StopReason;
  usage?: Usage;
};

/** One per tool call. Adapters group consecutive ones as their wire format needs. */
export type ToolResultMessage = {
  role: "toolResult";
  toolCallId: string;
  toolName: string;
  content: string;
  isError: boolean;
};

export type Message = UserMessage | AssistantMessage | ToolResultMessage;

/** `parameters` is a JSON Schema object. */
export type ToolDef = {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
};
