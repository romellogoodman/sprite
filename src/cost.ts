import type { Cost } from "./providers/index.js";

export type Usage = { input: number; output: number; cacheRead: number; cacheWrite: number };

/** Dollars for one request. `input` is the total prompt; cached parts are priced separately. */
export function usageCost(cost: Cost, u: Usage): number {
  const uncached = Math.max(0, u.input - u.cacheRead - u.cacheWrite);
  return (
    (uncached * cost.input + u.cacheRead * cost.cacheRead + u.cacheWrite * cost.cacheWrite + u.output * cost.output) /
    1_000_000
  );
}

export function formatCost(dollars: number): string {
  if (dollars < 0.01) return "<$0.01";
  return `$${dollars < 100 ? dollars.toFixed(2) : Math.round(dollars)}`;
}
