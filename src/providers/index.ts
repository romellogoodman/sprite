import type { Provider } from "./types.js";
import { createAnthropicProvider } from "./anthropic.js";

/** Per-million-token prices in USD. Absent ⇒ cost display shows nothing. */
export type Cost = { input: number; output: number; cacheRead: number; cacheWrite: number };

/**
 * A provider plus the model id to send it, and what sprite knows about that
 * model. What the loop, /compact and the classifier take. FROZEN shape for
 * phase 2: config (P2-d) fills the optional fields; consumers must treat each
 * as possibly absent.
 */
export type Target = {
  provider: Provider;
  model: string;
  /** Configured provider name ("anthropic", "lmstudio", …). Defaults to provider.id. */
  providerId?: string;
  /** Cheaper model on the same provider for /compact and the auto-mode classifier. */
  smallModel?: string;
  /** Context window in tokens. Undefined = unknown ⇒ auto-compact off, context % hidden. */
  contextWindow?: number;
  /** Max output tokens the model accepts. */
  maxOutput?: number;
  cost?: Cost;
};

/**
 * Turn a model spec into a Target. Today only Anthropic: a bare Claude model
 * id, or `anthropic/<id>`. This is the seam where config-defined providers
 * (`<provider>/<model>`) get resolved later.
 */
export function resolveTarget(spec: string, opts: { apiKey: string }): Target {
  const model = spec.startsWith("anthropic/") ? spec.slice("anthropic/".length) : spec;
  return { provider: createAnthropicProvider({ apiKey: opts.apiKey }), model, providerId: "anthropic" };
}
