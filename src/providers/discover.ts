/**
 * Context-window discovery (plan item 8). STUB (owned by the discovery
 * track): signature frozen. runTurn calls withDiscovery once per turn; it
 * must be cheap after the first call (cache per provider+model).
 *
 * Order: explicit config → discovery → built-in catalog → unknown
 * (unknown ⇒ contextWindow stays undefined ⇒ auto-compact off).
 */
import type { Target } from "./index.js";

export async function withDiscovery(target: Target, _signal?: AbortSignal): Promise<Target> {
  return target;
}
