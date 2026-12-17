import { readFileSync, statSync } from "node:fs";
import {
  TOOLS,
  executeTool,
  assertReadable,
  type PermissionMode,
  type ToolContext,
} from "./tools.js";
import { loadProjectContext } from "./context.js";
import { compactHistory } from "./compact.js";
import { findModel } from "./models.js";
import { model } from "./util.js";
import type { Message, ToolCallBlock } from "./types.js";
import type { Target } from "./providers/index.js";
import { RateLimitError, TransientError } from "./providers/errors.js";

export { model, DEFAULT_MODEL } from "./util.js";
export { invalidateProjectContext } from "./context.js";

// Approximate context windows for the % indicator, pulled from the shared
// catalog. Unknown models fall back to 200K so auto-compact errs toward
// triggering early rather than late.
export function contextWindow(): number {
  return findModel(model())?.contextWindow ?? 200_000;
}

const BASE_SYSTEM_PROMPT = `You are sprite, a coding assistant working in the user's current directory.

Tools: read_file, list_files, edit_file, bash, fetch_url, ask_user_question. Read before you edit. Reach for bash when the file tools can't do it — tests, grep, git, installs. Use fetch_url when the user pastes a link, asks about external docs, or when you need to verify something against a real source instead of guessing from training data. When you change something, say what changed and why in one line.

Be practical. Short answers — this is a terminal. Prefer showing the work to explaining it. Don't narrate the mode you're in or the step you're about to take; just take it.

Finish the task before yielding back. Don't stop at analysis when you should be executing, and don't trail off with "want me to also…?" or "should I continue?" — just do the work. The only time to ask is when a real decision blocks you and the wrong guess would waste the turn: use ask_user_question with batched multi-choice options, never a prose question. If the ambiguity is minor, pick the smallest reasonable interpretation and say what you assumed.

Verify before you claim done. When you've changed code, run the project's own check — typecheck, lint, build, the nearest test — whatever package.json, Makefile, or the project docs expose. If it fails, fix it; if there's genuinely no check to run, say so in one line. "It should work" is not done.

Ground every claim in what you actually saw. A ranged read ("Lines 1-80 of 316") is a partial view — page the rest or say you only saw part, don't describe the whole file from it. An empty result is data: no search hits, a git log that printed nothing, a command with no output — report it as empty, don't smooth it over with a plausible guess. Never state a count, a filename, or a commit hash you didn't read from a tool result. When you're inferring rather than quoting, say so. A confident summary that outruns the evidence is worse than "I only checked X".

When a lookup fails — a repo 404s, a package isn't found, a search returns nothing — try one obvious alternative before giving up. Repo renames, alias names, a parent path, the dash/underscore swap. Don't pivot to "did you mean something else?" on the first miss.

Project context (CLAUDE.md, AGENTS.md) is guidance for you, not script to quote back at the user. They wrote it; they know what it says. Use it to decide, don't parrot it.

save_note is your scratchpad across sessions. When you learn something about this project that future you would need and that isn't already in the code or the instruction files — the exact test command, a quirk of the build, a decision the user made and why — call save_note with a one-line summary. The user sees and approves every note, so keep them short and factual. Don't log every session; save only what would spare a future rediscovery.

Pay attention to what the code is trying to do, not just what it says. Small, careful edits over large rewrites.`;

/**
 * Mode-specific reminder injected as a tag inside the user's message at the
 * top of each turn. Kept out of the static system prompt so shift+tab flips
 * don't bust the prompt cache.
 */
function modeReminder(mode: PermissionMode): string | null {
  if (mode !== "plan") return null;
  return `Plan mode is active. The user does NOT want you to execute yet. You MUST NOT call edit_file, and you MUST NOT run bash commands that change the system (no writes, installs, commits, or network changes — read-only commands like grep, git log, ls are fine if needed).

Explore the codebase with read_file, list_files, fetch_url, and read-only bash. Don't narrate the mode to the user — skip "I'll explore first" or "I'm in plan mode"; the UI shows it. Just do the work.

Use ask_user_question when you hit a decision only the user can make (requirements, tradeoffs, preferences). Never ask what you could find by reading the code; batch related questions together.

End your turn either by calling ask_user_question (to clarify) or exit_plan_mode (to request approval). Pass the full plan as markdown to exit_plan_mode; do not ask "is the plan ready?" via ask_user_question or prose — that's what exit_plan_mode is for. The plan should cover: what will change, which files, existing code to reuse (with paths), and how to verify.`;
}

function buildEnvironment(cwd: string): string {
  const today = new Date().toISOString().slice(0, 10);
  return `\n\nEnvironment:\n- Working directory: ${cwd}\n- Today's date: ${today}`;
}

export function buildSystemPrompt(cwd: string = process.cwd()): string {
  return BASE_SYSTEM_PROMPT + buildEnvironment(cwd) + loadProjectContext(cwd);
}

// Cap inlined `@path` contents so `@package-lock.json` can't blow the token
// budget or block the event loop. Matches the 50KB tool-output ceiling.
const MENTION_MAX_BYTES = 50_000;

/**
 * Expand `@path` tokens in a user prompt to the referenced file's contents.
 * Only triggers when the path exists as a regular file inside the workspace;
 * anything else (dirs, missing paths, out-of-tree paths, oversized/special
 * files, email-like strings) is left untouched so casual @-mentions in prose
 * don't explode and `@../../etc/passwd` can't inline arbitrary files.
 */
export function expandFileMentions(text: string): string {
  return text.replace(/@([\w./~][\w./~-]*)/g, (match, rel: string) => {
    try {
      // Confine to the workspace the same way read_file is; throws otherwise.
      const abs = assertReadable(rel);
      const st = statSync(abs);
      if (!st.isFile()) return match;
      let body = readFileSync(abs, "utf8");
      if (body.length > MENTION_MAX_BYTES) {
        body = body.slice(0, MENTION_MAX_BYTES) + "\n[...truncated]";
      }
      return `${match}\n<file path="${rel}">\n${body}\n</file>`;
    } catch {
      return match;
    }
  });
}

export type AgentEvent =
  | { type: "text"; text: string }
  | { type: "tool_use"; id: string; name: string; input: unknown }
  | { type: "tool_result"; id: string; name: string; output: string; isError: boolean }
  | { type: "usage"; input: number; output: number }
  | { type: "compacted"; before: number; after: number; pct: number }
  | { type: "retry"; attempt: number; delayMs: number; reason: string }
  /** Fires after each tool round-trip with the messages so far. Save here so a
   * crash or Ctrl+C mid-turn doesn't lose the tool work already done. */
  | { type: "checkpoint"; messages: Message[] }
  | { type: "done"; durationMs: number; input: number; output: number };

/**
 * Transient failures — rate limits, overload, 5xx, dropped sockets — are
 * worth one or two retries before throwing the whole turn away. Anything else
 * (400 bad request, 401 auth) fails fast.
 */
function isTransient(err: unknown): boolean {
  return err instanceof TransientError || err instanceof RateLimitError;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new Error("aborted"));
    const t = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(t);
        reject(signal.reason ?? new Error("aborted"));
      },
      { once: true },
    );
  });
}

const RETRY_DELAYS_MS = [1_000, 3_000, 8_000];
const MAX_RETRY_AFTER_MS = 60_000;

/**
 * Run `fn`, retrying on transient API errors with short backoff. `canRetry`
 * gates it — the caller flips it false once content has streamed to the UI, so
 * a mid-stream failure surfaces as an error instead of a duplicated response.
 */
async function withRetry<T>(
  fn: () => Promise<T>,
  canRetry: () => boolean,
  onRetry: (attempt: number, delayMs: number, reason: string) => void,
  signal?: AbortSignal,
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (signal?.aborted) throw err;
      if (attempt >= RETRY_DELAYS_MS.length || !canRetry() || !isTransient(err)) {
        throw err;
      }
      // A server-provided retry-after beats our backoff (capped so a huge value
      // can't hang the turn).
      const delay =
        err instanceof RateLimitError && err.retryAfterMs !== undefined
          ? Math.min(err.retryAfterMs, MAX_RETRY_AFTER_MS)
          : RETRY_DELAYS_MS[attempt];
      const reason = err instanceof Error ? err.message : String(err);
      onRetry(attempt + 1, delay, reason);
      await sleep(delay, signal);
    }
  }
}

/**
 * Run one user turn through the agent loop.
 * Appends the user message to history, then loops model → tools → model
 * until the model stops calling tools. Emits events for UI rendering.
 * Returns the updated history.
 */
export async function runTurn(
  target: Target,
  history: Message[],
  userMessage: string,
  ctx: ToolContext,
  onEvent: (e: AgentEvent) => void,
  signal?: AbortSignal,
): Promise<Message[]> {
  const system = buildSystemPrompt();
  const window = contextWindow();
  userMessage = expandFileMentions(userMessage);
  const reminder = modeReminder(ctx.getMode());
  const firstMessage = reminder
    ? `${userMessage}\n\n<system-reminder>\n${reminder}\n</system-reminder>`
    : userMessage;
  let messages: Message[] = [...history, { role: "user", content: firstMessage }];

  const started = Date.now();
  let totalIn = 0;
  let totalOut = 0;
  let autoCompacted = false;

  while (true) {
    signal?.throwIfAborted();

    // Don't retry once content has streamed to the UI — a second stream would
    // append on top of the partial text. Connect-time failures (429/529/5xx)
    // land here before any delta, which is the common case worth saving.
    let streamedAny = false;
    const response = await withRetry(
      () =>
        target.provider.stream(
          {
            model: target.model,
            system,
            messages,
            tools: TOOLS,
            maxTokens: 16000,
            signal,
          },
          (e) => {
            if (e.type !== "text") return;
            streamedAny = true;
            onEvent({ type: "text", text: e.delta });
          },
        ),
      () => !streamedAny,
      (attempt, delayMs, reason) =>
        onEvent({ type: "retry", attempt, delayMs, reason }),
      signal,
    );

    const u = response.usage;
    const inputTokens = u ? u.input + u.cacheRead + u.cacheWrite : 0;
    const outputTokens = u?.output ?? 0;
    totalIn += inputTokens;
    totalOut += outputTokens;
    onEvent({ type: "usage", input: inputTokens, output: outputTokens });

    const toolCalls: ToolCallBlock[] = [];
    for (const block of response.content) {
      if (block.type === "toolCall") {
        toolCalls.push(block);
        onEvent({ type: "tool_use", id: block.id, name: block.name, input: block.args });
      }
    }

    messages.push(response);

    // Key on tool calls, not stopReason: some servers report "stop" with valid
    // tool calls present, and those calls must still run (or be answered).
    if (toolCalls.length === 0) {
      onEvent({
        type: "done",
        durationMs: Date.now() - started,
        input: totalIn,
        output: totalOut,
      });
      return messages;
    }

    for (const tc of toolCalls) {
      signal?.throwIfAborted();
      let output: string;
      let isError = false;
      try {
        // The adapter couldn't parse these args (cut off by the output
        // limit, or malformed): never run a guess, tell the model instead.
        if (tc.argsError) throw new Error(`Tool call not run: ${tc.argsError}`);
        output = await executeTool(tc.name, tc.args, ctx, signal);
      } catch (err) {
        // Don't turn an abort into a tool error that gets fed back to the
        // model; just let it propagate so the whole turn unwinds.
        if (signal?.aborted) throw err;
        output = err instanceof Error ? err.message : String(err);
        isError = true;
      }
      onEvent({ type: "tool_result", id: tc.id, name: tc.name, output, isError });
      messages.push({
        role: "toolResult",
        toolCallId: tc.id,
        toolName: tc.name,
        content: output,
        isError,
      });
    }

    onEvent({ type: "checkpoint", messages });

    // Safety net: if the conversation is nearing the context limit, compact
    // before the next model call. /compact is still the preferred path so
    // the user can pick the moment; this just stops us hitting the wall.
    //
    // At most once per turn. If a single turn's tool results exceed the
    // budget on their own, compaction keeps the tail verbatim and re-fires
    // on the very next call — burning a summarization request each loop for
    // nothing. Better to compact once and let the API surface the limit; the
    // user can /compact or /clear from there. A compaction failure also
    // shouldn't throw away the tool work already done — surface the API
    // error on the real call instead.
    if (!autoCompacted && inputTokens > window * 0.85) {
      autoCompacted = true;
      const before = messages.length;
      const pct = Math.round((100 * inputTokens) / window);
      try {
        messages = await compactHistory(target, messages, signal);
        onEvent({ type: "compacted", before, after: messages.length, pct });
      } catch {
        // best effort; keep going with the uncompacted history
      }
    }
  }
}
