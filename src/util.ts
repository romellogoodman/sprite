import { loadDefaultModel } from "./config.js";

export const DEFAULT_MODEL = "claude-haiku-5-5";

// Read lazily so --model (which sets the env var after module import) is seen.
// Precedence: --model (sets SPRITE_MODEL) > SPRITE_MODEL > the default saved by
// /login > the built-in default.
export function model(): string {
  return process.env.SPRITE_MODEL || loadDefaultModel() || DEFAULT_MODEL;
}

/**
 * Combine a deadline with an optional caller signal so a hung side-call (the
 * auto-mode classifier, a compaction) can't block the turn forever. Returns a
 * signal that aborts on whichever fires first.
 */
export function withTimeout(ms: number, signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}
