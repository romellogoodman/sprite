import type { Provider } from "./types.js";
import { createAnthropicProvider } from "./anthropic.js";

/** A provider plus the model id to send it. What the loop, /compact and the classifier take. */
export type Target = { provider: Provider; model: string };

/**
 * Turn a model spec into a Target. Today only Anthropic: a bare Claude model
 * id, or `anthropic/<id>`. This is the seam where config-defined providers
 * (`<provider>/<model>`) get resolved later.
 */
export function resolveTarget(spec: string, opts: { apiKey: string }): Target {
  const model = spec.startsWith("anthropic/") ? spec.slice("anthropic/".length) : spec;
  return { provider: createAnthropicProvider({ apiKey: opts.apiKey }), model };
}
