/**
 * The catalog of Claude models sprite knows about. Mirrors
 * https://platform.claude.com/docs/en/about-claude/models/overview and the
 * pricing page (checked 2026-12-17) — keep in sync when a new model ships.
 * 5.x first, then the 4.x entries. Older generations are intentionally
 * omitted; pass --model <id> to use one anyway.
 *
 * `id` is the Claude API alias (the short form, not the dated snapshot).
 * Sprite reads/writes this as SPRITE_MODEL. Unknown ids still work (the API
 * accepts them) but have no known context window: auto-compact and the
 * context % stay off rather than guessing.
 *
 * `cost` is per million tokens in USD (cacheWrite = 5-minute write). Haiku 5.5
 * is priced by prompt-size tier, which `Cost` can't express, so it's left
 * undefined and the cost display shows nothing rather than a wrong number.
 */
export type ModelInfo = {
  id: string;
  label: string;
  contextWindow: number;
  maxOutput: number;
  cost?: { input: number; output: number; cacheRead: number; cacheWrite: number };
};

export const MODELS: ModelInfo[] = [
  { id: "claude-fable-5-2", label: "Fable 5.2", contextWindow: 1_000_000, maxOutput: 128_000,
    cost: { input: 8, output: 40, cacheWrite: 10, cacheRead: 0.2 } },
  { id: "claude-opus-5-5", label: "Opus 5.5", contextWindow: 1_000_000, maxOutput: 128_000,
    cost: { input: 4, output: 20, cacheWrite: 5, cacheRead: 0.2 } },
  { id: "claude-sonnet-5-5", label: "Sonnet 5.5", contextWindow: 1_000_000, maxOutput: 128_000,
    cost: { input: 2, output: 10, cacheWrite: 2.5, cacheRead: 0.1 } },
  { id: "claude-haiku-5-5", label: "Haiku 5.5", contextWindow: 1_000_000, maxOutput: 128_000 },
  { id: "claude-opus-4-7", label: "Opus 4.7", contextWindow: 1_000_000, maxOutput: 128_000,
    cost: { input: 5, output: 25, cacheWrite: 6.25, cacheRead: 0.5 } },
  { id: "claude-sonnet-4-6", label: "Sonnet 4.6", contextWindow: 1_000_000, maxOutput: 128_000,
    cost: { input: 3, output: 15, cacheWrite: 3.75, cacheRead: 0.3 } },
  { id: "claude-haiku-4-5", label: "Haiku 4.5", contextWindow: 200_000, maxOutput: 64_000,
    cost: { input: 1, output: 5, cacheWrite: 1.25, cacheRead: 0.1 } },
];

export function findModel(id: string): ModelInfo | undefined {
  return MODELS.find((m) => m.id === id);
}
