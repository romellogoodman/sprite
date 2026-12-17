/**
 * Streamed tool-call assembler for Chat Completions. Deltas carry an `index`;
 * the first has id + name, later ones only argument fragments. Servers vary:
 * some omit `index`, some send the id late, some reuse an index for a second
 * call. We buffer everything and parse only in finish(). Idea from qwen-code's
 * streamingToolCallParser, without its character-level state machine.
 */
import type { ToolCallBlock } from "../types.js";
import type { AssembleResult, ToolCallDelta } from "./toolcalls.js";

type Entry = { index?: number; id?: string; name: string; args: string };

export class ToolCallAssembler {
  private entries: Entry[] = [];

  push(d: ToolCallDelta): void {
    let e: Entry | undefined;
    if (d.index !== undefined) {
      e = [...this.entries].reverse().find((x) => x.index === d.index);
      // Same index but a different id or name: the server reused the index.
      if (e && ((d.id && e.id && d.id !== e.id) || (d.name && e.name && d.name !== e.name))) e = undefined;
    } else if (d.id) {
      e = this.entries.find((x) => x.id === d.id);
    } else {
      // No index, no id: continuation of the latest call, unless it names a new one.
      const last = this.entries[this.entries.length - 1];
      if (last && !(d.name && last.name)) e = last;
    }
    if (!e) {
      e = { index: d.index, id: undefined, name: "", args: "" };
      this.entries.push(e);
    }
    if (d.id && !e.id) e.id = d.id; // ids may arrive late
    if (d.name && !e.name) e.name = d.name;
    if (d.args) e.args += d.args;
  }

  finish(opts: {
    finishReason: string | null;
    outputTokens?: number;
    maxTokens: number;
  }): AssembleResult {
    const calls: ToolCallBlock[] = [];
    let truncated = false;
    const halfCap =
      opts.outputTokens !== undefined && opts.maxTokens > 0 && opts.outputTokens >= opts.maxTokens / 2;
    const used = new Set(this.entries.map((e) => e.id).filter(Boolean));
    let n = 0;
    const taken = new Set<string>(); // ids already given to a call in this response
    for (const e of this.entries) {
      if (!e.name && !e.args && !e.id) continue; // empty noise delta
      let id = e.id;
      // Missing id, or a server that repeated one id across calls: mint a
      // fresh one so each result attaches to its own call.
      while (!id || taken.has(id) || (id !== e.id && used.has(id))) id = `call_${++n}`;
      taken.add(id);
      used.add(id);
      const block: ToolCallBlock = { type: "toolCall", id, name: e.name, args: {} };
      const parsed = parseArgs(e.args);
      if (parsed.ok) block.args = parsed.value;
      else {
        const cut = opts.finishReason === "length" || halfCap || parsed.incomplete;
        block.argsError = cut
          ? "The tool call's arguments were cut off by the output limit (incomplete JSON). Retry with a smaller edit or fewer arguments."
          : `The tool call's arguments were not valid JSON object: ${parsed.reason}. Retry with well-formed JSON arguments.`;
        if (cut) truncated = true;
      }
      if (!e.name) block.argsError = block.argsError ?? "The tool call had no name.";
      calls.push(block);
    }
    return { calls, truncated };
  }
}

type Parsed =
  | { ok: true; value: Record<string, unknown> }
  | { ok: false; incomplete: boolean; reason: string };

function parseArgs(s: string): Parsed {
  if (!s.trim()) return { ok: true, value: {} };
  try {
    const v: unknown = JSON.parse(s);
    if (v && typeof v === "object" && !Array.isArray(v)) return { ok: true, value: v as Record<string, unknown> };
    return { ok: false, incomplete: false, reason: "arguments must be a JSON object" };
  } catch (err) {
    // Unterminated string/object/array at end of input = cut off.
    const msg = err instanceof Error ? err.message : String(err);
    const incomplete = /unexpected end|unterminated|end of (json|data)/i.test(msg) || isUnbalanced(s);
    return { ok: false, incomplete, reason: msg };
  }
}

function isUnbalanced(s: string): boolean {
  let depth = 0;
  let inStr = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (inStr) {
      if (c === "\\") i++;
      else if (c === '"') inStr = false;
    } else if (c === '"') inStr = true;
    else if (c === "{" || c === "[") depth++;
    else if (c === "}" || c === "]") depth--;
  }
  return inStr || depth > 0;
}
