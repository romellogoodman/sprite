import type { Message } from "./types.js";
import type { Target } from "./providers/index.js";
import { withTimeout } from "./util.js";

import { TOOLS } from "./tools.js";
import { buildSystemPrompt } from "./prompt.js";
import { ContextOverflowError } from "./providers/errors.js";

/** First line of the rebuilt history's first message; how a later compaction recognizes it. */
export const SUMMARY_MARKER = "[Summary of earlier conversation (sprite /compact)]";
const USER_SECTION_HEADING = "## The user's earlier messages (verbatim, oldest first)";

/** How much of the user's own earlier text to carry verbatim (chars/4). */
export const USER_MESSAGES_TOKENS = 20_000;

// Rigid template so repeated compaction doesn't drift into vagueness: the
// headings force the model to keep paths, commands and the why behind
// decisions instead of smoothing them into prose.
export const SUMMARY_TEMPLATE = `Use exactly these six sections, with these headings, in this order:

## Objective
What the user is trying to accomplish overall, in one or two sentences.

## Requirements
Constraints and preferences the user stated that must keep holding: scope limits, style rules, things not to touch, how they want it verified. Quote their wording when it is specific.

## Decisions
Choices made so far, each with the one-line reason. Include approaches tried and rejected so they are not retried.

## Work State
What is done and verified, what is partway, what is blocked and on what. Keep file paths, commands, function names and error messages verbatim, character for character; never paraphrase an error.

## Next Move
The single immediate next step. If there is a command to run, give it exactly.

## Relevant Files
Each path that was read, changed or matters, with a few words on its role or what changed.

If a section has nothing to report, leave it empty. Do not invent content to fill it.`;

const NO_TOOLS = "Do not call any tools. Reply with the summary only, as plain text, and nothing else.";

export const SUMMARY_REQUEST = `This session is being compacted: your summary will replace the earlier conversation, and another assistant will continue from it with no other memory of what happened. ${NO_TOOLS}

${SUMMARY_TEMPLATE}`;

export const SUMMARY_UPDATE_REQUEST = `This session is being compacted again. The conversation above begins with a summary from an earlier compaction, followed by newer messages. Update that summary rather than summarizing it: keep what is still true, drop what is no longer relevant, add what happened since, and revise Work State and Next Move to match the present. ${NO_TOOLS}

${SUMMARY_TEMPLATE}`;

/** Rough token count. Good enough to decide where to cut; not for billing. */
export function estimateTokens(m: Message): number {
  const s = m.role === "assistant" ? JSON.stringify(m.content) : m.content;
  return Math.ceil(s.length / 4);
}

/**
 * A "real" user turn (something the human typed, or a prior compaction
 * summary) as opposed to a tool result. Cutting here keeps the
 * tool call/result pairing intact on both sides of the cut.
 */
export function isUserTurnStart(m: Message): boolean {
  return m.role === "user";
}

export const KEEP_TOKENS = 20_000;

/**
 * Walk backward accumulating tokens until we've covered KEEP_TOKENS and are
 * sitting on a user-turn boundary. Returns the index to cut at — everything
 * before it gets summarized, everything from it onward is kept verbatim.
 * Returns 0 if the whole history fits (nothing to summarize).
 */
export function findCutPoint(history: Message[]): number {
  let acc = 0;
  for (let i = history.length - 1; i >= 0; i--) {
    acc += estimateTokens(history[i]);
    if (acc >= KEEP_TOKENS && isUserTurnStart(history[i])) return i;
  }
  return 0;
}

const COMPACT_TIMEOUT_MS = 120_000;

/** Fractions of tool results to prune, oldest first, on successive overflows. */
export const PRUNE_LADDER = [0.1, 0.2, 0.5, 1];

export function isSummaryMessage(m: Message | undefined): boolean {
  return m?.role === "user" && m.content.startsWith(SUMMARY_MARKER);
}

/**
 * Replace the contents of the oldest `fraction` of tool results with a short
 * stub. Messages keep their order and toolCallId, so call/result pairing holds.
 */
export function pruneToolResults(messages: Message[], fraction: number): Message[] {
  const idx = messages.flatMap((m, i) => (m.role === "toolResult" ? [i] : []));
  const drop = new Set(idx.slice(0, Math.ceil(idx.length * fraction)));
  return messages.map((m, i) =>
    drop.has(i) && m.role === "toolResult"
      ? { ...m, content: `[tool output pruned for compaction: ${m.content.length} chars]` }
      : m,
  );
}

/** The user's own text from `head`, newest-first up to the budget, returned oldest first. */
function recentUserMessages(head: Message[]): string[] {
  const out: string[] = [];
  let chars = 0;
  for (let i = head.length - 1; i >= 0; i--) {
    const m = head[i];
    if (m.role !== "user" || isSummaryMessage(m)) continue;
    const room = USER_MESSAGES_TOKENS * 4 - chars;
    if (room <= 0) break;
    // An oversized message is truncated from the front, keeping its tail.
    out.unshift(m.content.length > room ? m.content.slice(-room) : m.content);
    chars += m.content.length;
  }
  return out;
}

/**
 * Compact the conversation: summarize the older part, keep the recent tail
 * verbatim. The summary request is appended to the *unchanged* history with
 * the same model, system prompt and tools as the loop (and not as a side
 * call), so the whole prefix reads from the prompt cache. Tools are sent only
 * for that cache match; the request tells the model not to call them.
 *
 * Rebuilt history: [summary + the user's recent messages verbatim, tail…].
 * On ContextOverflowError the call is retried with older tool results pruned
 * (PRUNE_LADDER). Any other error propagates.
 */
export async function compactHistory(
  target: Target,
  history: Message[],
  signal?: AbortSignal,
  opts?: { system?: string },
): Promise<Message[]> {
  if (history.length === 0) return history;

  const cut = findCutPoint(history);
  const head = cut > 0 ? history.slice(0, cut) : history;
  const tail = cut > 0 ? history.slice(cut) : [];

  const request: Message = {
    role: "user",
    content: isSummaryMessage(head[0]) ? SUMMARY_UPDATE_REQUEST : SUMMARY_REQUEST,
  };
  const system = opts?.system ?? buildSystemPrompt(undefined, target.model);
  // Room for thinking plus the summary; capped so a huge-output model doesn't
  // reserve more than a summary could ever need.
  const maxTokens = Math.min(target.maxOutput ?? 16_000, 32_000);

  let resp;
  for (let step = -1; ; step++) {
    const fraction = step < 0 ? 0 : PRUNE_LADDER[step];
    // Summarize the *whole* history, not just `head`: [...history, request]
    // is exactly the prefix the last loop request cached, so the summary call
    // re-reads it from cache. The tail is still kept verbatim below; the small
    // overlap costs far less than an uncached read of the head.
    const base = fraction > 0 ? pruneToolResults(history, fraction) : history;
    try {
      resp = await target.provider.stream(
        {
          model: target.model,
          system,
          messages: [...base, request],
          tools: TOOLS,
          maxTokens,
          signal: withTimeout(COMPACT_TIMEOUT_MS, signal),
        },
        () => {},
      );
      break;
    } catch (e) {
      if (!(e instanceof ContextOverflowError) || step + 1 >= PRUNE_LADDER.length) throw e;
    }
  }

  const summary = resp.content
    .flatMap((b) => (b.type === "text" ? [b.text] : []))
    .join("\n")
    .trim();
  if (!summary) throw new Error("Compaction failed: the model returned no summary text.");

  const users = recentUserMessages(head);
  const userSection = users.length
    ? `\n\n${USER_SECTION_HEADING}\n\n${users.join("\n\n---\n\n")}`
    : "";
  return [{ role: "user", content: `${SUMMARY_MARKER}\n\n${summary}${userSection}` }, ...tail];
}
