/**
 * History clean-up before each request. Every adapter calls this at the top of
 * `stream()` so any stored history (including one built across a mid-session
 * model/provider switch) is acceptable to the target provider.
 *
 * Pure: never mutates its input. Returns the *same array* when nothing needed
 * changing (the common path), and reuses unchanged message objects otherwise.
 *
 * Rules, in order (ported in spirit from pi's transform-messages.ts):
 *  1. Drop assistant messages with stopReason "error"/"aborted", plus the tool
 *     results answering their calls.
 *  2. Drop assistant messages left with no content.
 *  3. When an assistant message came from a different *provider*, drop its
 *     thinking blocks (opaque, provider-specific). A different model on the
 *     same provider keeps them, so Anthropic request bytes don't change when
 *     switching Claude models.
 *  4. A tool call with no result gets a synthetic isError result, placed after
 *     that message's real results and before the next user/assistant message.
 *     A tool result matching no earlier call is dropped. (A result that shows
 *     up only after a later user/assistant message is treated the same way:
 *     the synthetic one goes in place and the late one is dropped, since it
 *     would be an orphan on the wire.)
 *  5. Tool-call ids that fail `idPattern` or exceed `maxIdLength` are rewritten
 *     deterministically (invalid chars -> "_", truncated, short hash suffix),
 *     consistently in the call and its result. An id reused by a second call is
 *     renamed on the later call/result pair.
 *
 * Mistral-style ids (exactly 9 alphanumerics): pass
 * `idPattern: /^[a-zA-Z0-9]+$/, maxIdLength: 9`. The pattern is also tested per
 * character, and "_" is only used as the replacement when the pattern accepts
 * it (else "0"), so rewrites stay valid. Rewritten ids are not padded, so ids
 * that already are shorter than 9 pass through; if a provider needs *exactly* 9,
 * pad in the adapter.
 */
import { createHash } from "node:crypto";
import type {
  AssistantMessage,
  Message,
  ToolCallBlock,
  ToolResultMessage,
} from "../types.js";

export type NormalizeTarget = {
  provider: string;
  model: string;
  /** Tool-call ids that don't match are rewritten (consistently in calls and results). */
  idPattern?: RegExp;
  maxIdLength?: number;
};

const HASH_LEN = 8;
const SYNTHETIC_RESULT = "No result: the tool call was interrupted.";

function hash(s: string): string {
  return createHash("sha256").update(s).digest("hex").slice(0, HASH_LEN);
}

function testPattern(re: RegExp, s: string): boolean {
  re.lastIndex = 0; // g/y flags make test() stateful
  const ok = re.test(s);
  re.lastIndex = 0;
  return ok;
}

function idOk(id: string, t: NormalizeTarget): boolean {
  if (t.maxIdLength !== undefined && id.length > t.maxIdLength) return false;
  if (t.idPattern && !testPattern(t.idPattern, id)) return false;
  return true;
}

/** Deterministic rewrite of `id`; `salt` > 0 forces a different result (collision/dup handling). */
function rewriteId(id: string, t: NormalizeTarget, salt: number): string {
  const replacement = !t.idPattern || testPattern(t.idPattern, "_") ? "_" : "0";
  let base = "";
  for (const ch of id) {
    base += !t.idPattern || testPattern(t.idPattern, ch) ? ch : replacement;
  }
  const h = hash(salt ? `${id}#${salt}` : id);
  const max = t.maxIdLength;
  if (max === undefined) return `${base}${h}`;
  const hl = Math.min(HASH_LEN, max);
  return `${base.slice(0, max - hl)}${h.slice(0, hl)}`;
}

type CallState = { eff: string; name: string; state: "open" | "answered" | "dead" };

export function normalizeMessages(messages: Message[], target: NormalizeTarget): Message[] {
  const out: Message[] = [];
  const calls = new Map<string, CallState>(); // original id -> latest call with that id
  const seenLive = new Set<string>(); // original ids of live calls so far
  const used = new Set<string>(); // effective ids handed out
  let pending: CallState[] = []; // open calls of the most recent kept assistant message

  const flush = () => {
    for (const c of pending) {
      if (c.state !== "open") continue;
      c.state = "answered";
      out.push({
        role: "toolResult",
        toolCallId: c.eff,
        toolName: c.name,
        content: SYNTHETIC_RESULT,
        isError: true,
      });
    }
    pending = [];
  };

  const assignId = (orig: string): string => {
    let eff = orig;
    if (seenLive.has(orig) || !idOk(orig, target) || used.has(orig)) {
      let salt = seenLive.has(orig) || used.has(orig) ? 1 : 0;
      eff = rewriteId(orig, target, salt);
      while (used.has(eff)) eff = rewriteId(orig, target, ++salt);
    }
    seenLive.add(orig);
    used.add(eff);
    return eff;
  };

  for (const msg of messages) {
    if (msg.role === "user") {
      flush();
      out.push(msg);
      continue;
    }

    if (msg.role === "assistant") {
      // Rule 1
      if (msg.stopReason === "error" || msg.stopReason === "aborted") {
        for (const b of msg.content) {
          if (b.type === "toolCall") calls.set(b.id, { eff: b.id, name: b.name, state: "dead" });
        }
        continue;
      }
      // Rule 3
      const dropThinking = msg.provider !== target.provider;
      let content = msg.content;
      if (dropThinking && content.some((b) => b.type === "thinking")) {
        content = content.filter((b) => b.type !== "thinking");
      }
      // Rule 2
      if (content.length === 0) continue;

      flush();
      // Rule 5 (ids), registering calls for rule 4
      const newPending: CallState[] = [];
      let idsChanged = false;
      const mapped = content.map((b) => {
        if (b.type !== "toolCall") return b;
        const eff = assignId(b.id);
        const st: CallState = { eff, name: b.name, state: "open" };
        calls.set(b.id, st);
        newPending.push(st);
        if (eff === b.id) return b;
        idsChanged = true;
        return { ...b, id: eff } satisfies ToolCallBlock;
      });
      pending = newPending;
      if (content === msg.content && !idsChanged) out.push(msg);
      else out.push({ ...msg, content: idsChanged ? mapped : content } as AssistantMessage);
      continue;
    }

    // toolResult. Rule 4: drop orphans, results of dropped calls, and repeats.
    const c = calls.get(msg.toolCallId);
    if (!c || c.state !== "open" || !pending.includes(c)) continue;
    c.state = "answered";
    out.push(c.eff === msg.toolCallId ? msg : ({ ...msg, toolCallId: c.eff } satisfies ToolResultMessage));
  }
  flush();

  if (out.length === messages.length && out.every((m, i) => m === messages[i])) return messages;
  return out;
}
