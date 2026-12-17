import type { Message } from "./types.js";
import type { Target } from "./providers/index.js";
import { withTimeout } from "./util.js";

// Rigid template so repeated compaction doesn't drift into vagueness: the
// section headings force the model to keep file paths, open TODOs, and the
// why behind decisions, instead of smoothing them into prose.
const COMPACT_PROMPT = `Summarize this coding session for handoff to another assistant who will continue the work. This summary replaces the full transcript, so be concrete: keep file paths, commands, function names, and error messages verbatim. Use exactly these sections:

## Goal
What the user is trying to accomplish overall.

## Progress
- Done: what's finished and verified
- In progress: what's partway
- Blocked: what's stuck and on what

## Files
Paths touched, with a few words on what changed in each.

## Decisions
Choices made and the one-line reason for each.

## Next
The immediate next step. If there's a command to run, include it.

## Watch out
Constraints, gotchas, or anything the next assistant must not forget.

Leave a section empty rather than inventing content for it.`;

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

/**
 * Compact the conversation: summarize the older part, keep the recent tail
 * verbatim so file paths, exact error messages, and in-progress tool state
 * survive. If no sensible cut point exists, fall back to summarizing
 * everything (the old behavior).
 */
const COMPACT_TIMEOUT_MS = 60_000;

export async function compactHistory(
  target: Target,
  history: Message[],
  signal?: AbortSignal,
): Promise<Message[]> {
  if (history.length === 0) return history;

  const cut = findCutPoint(history);
  const head = cut > 0 ? history.slice(0, cut) : history;
  const tail = cut > 0 ? history.slice(cut) : [];

  const resp = await target.provider.stream(
    {
      model: target.model,
      maxTokens: 4000,
      system: COMPACT_PROMPT,
      messages: [
        ...head,
        { role: "user", content: "Summarize the conversation above for handoff." },
      ],
      tools: [],
      sideCall: true,
      signal: withTimeout(COMPACT_TIMEOUT_MS, signal),
    },
    () => {},
  );
  const summary = resp.content
    .filter((b) => b.type === "text")
    .map((b) => b.text)
    .join("\n");

  return [
    {
      role: "user",
      content: `[Context from earlier in this session, summarized by /compact:]\n\n${summary}`,
    },
    ...tail,
  ];
}
