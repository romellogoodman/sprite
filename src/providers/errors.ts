/**
 * Typed provider failures. Adapters map their SDK/HTTP errors onto these so
 * the loop can decide retry vs. fail-fast without knowing which provider ran.
 * Anything unclassified is a plain ProviderError.
 */
export class ProviderError extends Error {
  readonly status?: number;
  constructor(message: string, opts?: { status?: number; cause?: unknown }) {
    super(message, opts?.cause !== undefined ? { cause: opts.cause } : undefined);
    this.name = new.target.name;
    this.status = opts?.status;
  }
}

/** The prompt exceeded the model's context window. */
export class ContextOverflowError extends ProviderError {}

/** 429. `retryAfterMs` is parsed from the retry-after header when present. */
export class RateLimitError extends ProviderError {
  readonly retryAfterMs?: number;
  constructor(
    message: string,
    opts?: { status?: number; cause?: unknown; retryAfterMs?: number },
  ) {
    super(message, opts);
    this.retryAfterMs = opts?.retryAfterMs;
  }
}

/** 401/403: bad or missing credentials. Never retried. */
export class AuthError extends ProviderError {}

/** Connection drops, 5xx, 529 overload: worth a retry. */
export class TransientError extends ProviderError {}
