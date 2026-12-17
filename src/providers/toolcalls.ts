/**
 * Pure helpers for tool calls from non-native servers: streamed-delta types,
 * argument repair against a tool's JSON schema, and recovery of tool calls a
 * local model printed as text.
 */
import { randomInt } from "node:crypto";
import type { ToolCallBlock } from "../types.js";

/** One streamed tool-call fragment, as a Chat Completions delta carries it. */
export type ToolCallDelta = { index?: number; id?: string; name?: string; args?: string };

export type AssembleResult = {
  /** Every call seen, in order. A call whose args didn't parse has `argsError` set and must not run. */
  calls: ToolCallBlock[];
  /** True if any call was judged cut off by the output limit. */
  truncated: boolean;
};

// ---------------------------------------------------------------- repairArgs

type Schema = Record<string, any>;
type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

function describe(v: unknown): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  if (typeof v === "string") return v.length > 30 ? `string "${v.slice(0, 30)}…"` : `string "${v}"`;
  return typeof v;
}

function parseJson(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return undefined;
  }
}

class Fail extends Error {}

/** Coerce `v` toward `schema` (repairing only what fails), or throw Fail with a message naming the path. */
function fix(schema: Schema, v: unknown, path: string): unknown {
  const bad = (expected: string) => new Fail(`${path}: expected ${expected}, got ${describe(v)}`);
  const type = schema.type;
  let out = v;

  if (type === "string") {
    if (typeof v !== "string") throw bad("string");
  } else if (type === "number" || type === "integer") {
    if (typeof v === "string" && /^\s*-?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?\s*$/.test(v)) out = Number(v);
    if (typeof out !== "number" || !Number.isFinite(out)) throw bad(type);
    if (type === "integer" && !Number.isInteger(out)) throw bad("integer");
  } else if (type === "boolean") {
    if (v === "true") out = true;
    else if (v === "false") out = false;
    else if (typeof v !== "boolean") throw bad("boolean");
  } else if (type === "object") {
    if (typeof v === "string") {
      const p = parseJson(v);
      if (isObj(p)) out = p;
    }
    if (!isObj(out)) throw bad("object");
    out = fixObject(schema, out, path);
  } else if (type === "array") {
    if (typeof v === "string") {
      const p = parseJson(v);
      if (Array.isArray(p)) out = p;
      else if (schema.items?.type === "string") out = [v];
    }
    if (!Array.isArray(out)) throw bad("array");
    const items = schema.items;
    let arr = out as unknown[];
    if (items) {
      let copy: unknown[] | undefined;
      arr.forEach((el, i) => {
        const f = fix(items, el, `${path}[${i}]`);
        if (f !== el) (copy ??= arr.slice())[i] = f;
      });
      if (copy) arr = copy;
    }
    if (typeof schema.minItems === "number" && arr.length < schema.minItems)
      throw new Fail(`${path}: expected at least ${schema.minItems} items, got ${arr.length}`);
    if (typeof schema.maxItems === "number" && arr.length > schema.maxItems)
      throw new Fail(`${path}: expected at most ${schema.maxItems} items, got ${arr.length}`);
    out = arr;
  }

  if (Array.isArray(schema.enum) && !schema.enum.includes(out))
    throw new Fail(`${path}: expected one of ${schema.enum.map((e: unknown) => JSON.stringify(e)).join(", ")}, got ${describe(out)}`);
  return out;
}

function fixObject(schema: Schema, o: Obj, path: string): Obj {
  const props: Schema = schema.properties ?? {};
  const required: string[] = Array.isArray(schema.required) ? schema.required : [];
  const prefix = path === "args" ? "" : `${path}.`;
  let out = o;
  const set = (k: string, val: unknown, drop = false) => {
    if (out === o) out = { ...o };
    if (drop) delete out[k];
    else out[k] = val;
  };
  for (const k of required) {
    if (!(k in o) || o[k] === undefined || (o[k] === null && props[k]?.type !== "null"))
      throw new Fail(`${prefix}${k}: required${props[k]?.type ? ` ${props[k].type}` : ""}, ${k in o && o[k] !== undefined ? "got null" : "missing"}`);
  }
  for (const [k, val] of Object.entries(o)) {
    const ps = props[k];
    if (!ps) continue;
    if ((val === null || val === undefined) && !required.includes(k) && ps.type !== "null") {
      set(k, undefined, true);
      continue;
    }
    const f = fix(ps, val, `${prefix}${k}`);
    if (f !== val) set(k, f);
  }
  return out;
}

/**
 * Validate args against a tool's JSON schema, repairing only failing fields
 * (stringified JSON, "20" → 20, null for an optional, bare string where an
 * array is expected). Returns the repaired args, or `error` if still invalid.
 * Supports the keyword subset sprite's tools use: type, properties, required,
 * items, enum, minItems, maxItems. Never mutates `args`.
 */
export function repairArgs(
  schema: Record<string, unknown>,
  args: Record<string, unknown>,
): { args: Record<string, unknown>; error?: string } {
  try {
    let a: unknown = args;
    if (typeof a === "string") {
      const p = parseJson(a);
      if (isObj(p)) a = p;
    }
    if (!isObj(a)) return { args, error: `args: expected object, got ${describe(a)}` };
    return { args: fixObject(schema, a, "args") };
  } catch (e) {
    if (e instanceof Fail) return { args, error: e.message };
    throw e;
  }
}

// ----------------------------------------------------- extractTextToolCalls

function newId(): string {
  const chars = "abcdefghijklmnopqrstuvwxyz0123456789";
  let s = "call_";
  while (s.length < 24) s += chars[randomInt(chars.length)];
  return s;
}

/** [start, end) offsets of markdown fenced code blocks (an unterminated fence runs to the end). */
function fenceRanges(text: string): [number, number][] {
  const out: [number, number][] = [];
  let open: { start: number; mark: string } | undefined;
  let pos = 0;
  for (const line of text.split("\n")) {
    const m = /^[ \t]*(`{3,}|~{3,})/.exec(line);
    if (m) {
      if (!open) open = { start: pos, mark: m[1][0] };
      else if (m[1][0] === open.mark) {
        out.push([open.start, pos + line.length]);
        open = undefined;
      }
    }
    pos += line.length + 1;
  }
  if (open) out.push([open.start, text.length]);
  return out;
}

function xmlValue(raw: string): unknown {
  const s = raw.replace(/^\r?\n/, "").replace(/\r?\n$/, "");
  const p = parseJson(s.trim());
  return p !== undefined && typeof p !== "string" ? p : s;
}

function parseParams(body: string): Obj | undefined {
  const args: Obj = {};
  const re = /<parameter(?:=([^>\s]+)|\s+name\s*=\s*["']([^"']+)["'])\s*>([\s\S]*?)<\/parameter>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(body))) args[(m[1] ?? m[2]).replace(/^["']|["']$/g, "")] = xmlValue(m[3]);
  return args;
}

type Raw = { name: string; args: Obj };

function fromJsonObject(o: unknown): Raw | undefined {
  if (!isObj(o) || typeof o.name !== "string") return undefined;
  let args: unknown = o.arguments ?? o.parameters ?? {};
  if (typeof args === "string") args = parseJson(args);
  return isObj(args) ? { name: o.name, args } : undefined;
}

/** Parse the inside of a wrapper (or a lone block) into calls; undefined if any part is unparseable. */
function parseInner(inner: string): Raw[] | undefined {
  const t = inner.trim();
  if (t.startsWith("{")) {
    const r = fromJsonObject(parseJson(t));
    return r && [r];
  }
  const calls: Raw[] = [];
  const re = /<function=([^>\s]+)\s*>([\s\S]*?)<\/function>|<invoke\s+name\s*=\s*["']([^"']+)["']\s*>([\s\S]*?)<\/invoke>/g;
  let m: RegExpExecArray | null;
  let last = 0;
  while ((m = re.exec(t))) {
    if (t.slice(last, m.index).trim()) return undefined;
    last = re.lastIndex;
    calls.push({ name: m[1] ?? m[3], args: parseParams(m[2] ?? m[4]) ?? {} });
  }
  if (t.slice(last).trim() || !calls.length) return undefined;
  return calls;
}

const BLOCK_RE =
  /<tool_call>([\s\S]*?)<\/tool_call>|<function_calls>([\s\S]*?)<\/function_calls>|(<function=[^>\s]+\s*>[\s\S]*?<\/function>)|(<invoke\s+name\s*=\s*["'][^"']+["']\s*>[\s\S]*?<\/invoke>)/g;

/**
 * Recover tool calls a local model printed as text (`<tool_call>`,
 * `<function=…>`, `<invoke name=…>`, fenced or bare JSON). ONLY for assistant
 * text — never apply it to tool results or fetched content, which are
 * attacker-controlled. Recovered calls are ordinary ToolCallBlocks and go
 * through the same permission gates as native ones. Returns the text with the
 * recovered blocks removed (trimmed), and the calls (fresh ids). Skips XML
 * blocks inside markdown code fences; ignores names not in `toolNames`;
 * blocks that don't parse are left in the text untouched.
 */
export function extractTextToolCalls(
  text: string,
  toolNames: string[],
): { text: string; calls: ToolCallBlock[] } {
  const known = new Set(toolNames);
  const mk = (r: Raw): ToolCallBlock => ({ type: "toolCall", id: newId(), name: r.name, args: r.args });
  const valid = (rs: Raw[] | undefined): rs is Raw[] => !!rs && rs.length > 0 && rs.every((r) => known.has(r.name));

  // Whole response is one JSON call, bare or as the only fenced block.
  const t = text.trim();
  const fenced = /^```[\w-]*[ \t]*\r?\n([\s\S]*?)\r?\n```$/.exec(t);
  const whole = fromJsonObject(parseJson(fenced ? fenced[1].trim() : t));
  if (whole && known.has(whole.name) && (fenced || t.startsWith("{"))) return { text: "", calls: [mk(whole)] };

  const fences = fenceRanges(text);
  const calls: ToolCallBlock[] = [];
  let out = "";
  let last = 0;
  BLOCK_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = BLOCK_RE.exec(text))) {
    if (fences.some(([s, e]) => m!.index >= s && m!.index < e)) continue;
    const inner = m[1] ?? m[2] ?? m[3] ?? m[4];
    const parsed = parseInner(inner);
    if (!valid(parsed)) continue;
    out += text.slice(last, m.index);
    last = m.index + m[0].length;
    for (const r of parsed) calls.push(mk(r));
  }
  if (!calls.length) return { text, calls: [] };
  return { text: (out + text.slice(last)).trim(), calls };
}
