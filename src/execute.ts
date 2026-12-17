/**
 * Per-call execution helpers for the agent loop: argument repair, the
 * repeated-call guard, and parallel read-only batches. Every call, repaired
 * or not, still goes through `executeTool` and its gates.
 */
import { TOOLS, executeTool, type ToolContext } from "./tools.js";
import { repairArgs } from "./providers/toolcalls.js";
import type { ToolCallBlock } from "./types.js";

export type CallResult = { output: string; isError: boolean };
export type Executor = typeof executeTool;

/** Tools that only read: safe to run concurrently when a response has nothing else. */
const PARALLEL_SAFE = new Set(["read_file", "list_files", "fetch_url"]);

/** JSON with object keys sorted recursively, so equal args hash equal. */
export function stableJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableJson).join(",")}]`;
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableJson(o[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v) ?? "null";
}

const WINDOW = 10;
const MAX_IN_WINDOW = 5;

export type Verdict = "ok" | "note" | "stop";

/**
 * Detects a model stuck repeating itself. State lives for one turn.
 * - 3rd+ identical consecutive call: "note" (a hint is appended to the result).
 * - More than 5 identical calls among the last 10: "stop" (not executed).
 */
export class LoopGuard {
  private recent: string[] = [];
  private run = 0;
  private lastKey = "";
  private stopped = false;

  /** Records the call and returns what to do with it. Once stopped, always "stop". */
  check(tc: ToolCallBlock): { verdict: Verdict; run: number } {
    if (this.stopped) return { verdict: "stop", run: 0 };
    const key = `${tc.name}\0${stableJson(tc.args)}`;
    this.run = key === this.lastKey ? this.run + 1 : 1;
    this.lastKey = key;
    this.recent.push(key);
    if (this.recent.length > WINDOW) this.recent.shift();
    if (this.recent.filter((k) => k === key).length > MAX_IN_WINDOW) {
      this.stopped = true;
      return { verdict: "stop", run: this.run };
    }
    return { verdict: this.run >= 3 ? "note" : "ok", run: this.run };
  }
}

export function loopNote(name: string, run: number): string {
  const nth = run === 3 ? "3rd" : `${run}th`;
  return `[sprite: this is the ${nth} identical ${name} call in a row with the same arguments; the result won't change — try something different or explain what's blocking you.]`;
}

export const STOPPED_MESSAGE = "Stopped: repeated identical tool call";

/** Validate/repair args against the tool's schema, then execute. Never throws except on abort. */
export async function runCall(
  tc: ToolCallBlock,
  ctx: ToolContext,
  signal?: AbortSignal,
  exec: Executor = executeTool,
): Promise<CallResult> {
  try {
    // The adapter couldn't parse these args (cut off by the output limit, or
    // malformed): never run a guess, tell the model instead.
    if (tc.argsError) throw new Error(`Tool call not run: ${tc.argsError}`);
    let args = tc.args;
    const def = TOOLS.find((t) => t.name === tc.name);
    if (def) {
      const r = repairArgs(def.parameters, args);
      if (r.error) throw new Error(`Tool call not run: invalid arguments for ${tc.name}: ${r.error}`);
      args = r.args;
    }
    return { output: await exec(tc.name, args, ctx, signal), isError: false };
  } catch (err) {
    // An abort must unwind the turn, not become a tool error fed to the model.
    if (signal?.aborted) throw err;
    return { output: err instanceof Error ? err.message : String(err), isError: true };
  }
}

/**
 * Run one response's tool calls. Results come back in call order. Calls the
 * guard stopped get an error result without running. All-read-only responses
 * run concurrently; anything else runs serially, emitting as it goes.
 */
export async function runCalls(
  calls: ToolCallBlock[],
  guard: LoopGuard,
  ctx: ToolContext,
  emit: (tc: ToolCallBlock, r: CallResult) => void,
  signal?: AbortSignal,
  exec: Executor = executeTool,
): Promise<{ stopped: boolean }> {
  const checks = calls.map((tc) => guard.check(tc));
  const verdicts = checks.map((c) => c.verdict);
  const finish = (tc: ToolCallBlock, i: number, r: CallResult) => {
    if (verdicts[i] === "note") r = { ...r, output: `${r.output}\n${loopNote(tc.name, checks[i].run)}` };
    emit(tc, r);
  };
  const exec1 = (tc: ToolCallBlock, i: number): Promise<CallResult> =>
    verdicts[i] === "stop"
      ? Promise.resolve({ output: STOPPED_MESSAGE, isError: true })
      : runCall(tc, ctx, signal, exec);

  signal?.throwIfAborted();
  if (calls.length > 1 && calls.every((c, i) => PARALLEL_SAFE.has(c.name) && verdicts[i] !== "stop")) {
    const results = await Promise.all(calls.map((tc, i) => exec1(tc, i)));
    signal?.throwIfAborted();
    results.forEach((r, i) => finish(calls[i], i, r));
  } else {
    for (let i = 0; i < calls.length; i++) {
      signal?.throwIfAborted();
      finish(calls[i], i, await exec1(calls[i], i));
    }
  }
  return { stopped: verdicts.includes("stop") };
}
