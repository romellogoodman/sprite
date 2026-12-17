/**
 * OpenAI Chat Completions adapter (LM Studio, Ollama /v1, OpenRouter, vLLM,
 * llama.cpp, …). STUB (owned by track P2-a): signature frozen.
 */
import type { Provider } from "./types.js";
import type { Compat } from "./compat.js";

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
};

export function createChatProvider(opts: ChatProviderOptions): Provider {
  return {
    id: opts.id,
    async stream() {
      throw new Error("openai-chat adapter not implemented yet");
    },
  };
}
