import { runTurn } from "./agent.js";
import { summarizeInput, headlessContext } from "./tools.js";
import { randomUUID } from "node:crypto";
import { model } from "./util.js";
import { resolveTarget, MissingKeyError, type Target } from "./providers/index.js";
import type { AgentEvent } from "./agent.js";
import type { Message } from "./types.js";
import fs from "node:fs";
import { loadLastSession, forkLatestSession, writeSessionFile } from "./session.js";

/**
 * `--json` stream: one JSON object per line on stdout, every line carrying
 * `"v": 1` and a `type`. Shapes are the AgentEvent shapes with `v` added:
 *   {v,type:"text",text}                                   streamed delta (partial chunk)
 *   {v,type:"tool_use",id,name,input}
 *   {v,type:"tool_result",id,name,output,isError}
 *   {v,type:"usage",input,output,cacheRead,cacheWrite}
 *   {v,type:"notice",text}
 *   {v,type:"retry",attempt,delayMs,reason}
 *   {v,type:"compacted",before,after,pct}
 *   {v,type:"checkpoint",count}   history length only, never the messages
 *   {v,type:"done",durationMs,input,output}
 *   {v,type:"error",message}      last line when the run failed
 * Adding fields is backwards-compatible; removing or renaming bumps `v`.
 * Human tool/denial chatter still goes to stderr.
 */
export const JSON_EVENT_VERSION = 1;

export function jsonLine(e: AgentEvent | { type: "error"; message: string }): string {
  const body: Record<string, unknown> =
    e.type === "checkpoint" ? { type: "checkpoint", count: e.messages.length } : { ...e };
  return JSON.stringify({ v: JSON_EVENT_VERSION, ...body }) + "\n";
}

export type PrintOptions = {
  json?: boolean;
  /** Write the final assistant text here (user-supplied path; deliberately not workspace-confined). */
  outputLastMessage?: string;
  /** `-c`: start from the latest session's history. */
  resume?: boolean;
  /** With `resume`: continue in a copy of the latest session; the original is untouched. */
  fork?: boolean;
  /** Injection points for tests. */
  target?: Target;
  out?: (s: string) => void;
  err?: (s: string) => void;
};

function lastAssistantText(messages: Message[]): string | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === "assistant") {
      return m.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
    }
  }
  return undefined;
}

/**
 * Headless one-shot: run a single turn, write assistant text to stdout and
 * tool activity to stderr, then exit. No TTY, so bash commands that aren't
 * already allowlisted are denied unless --trust is set.
 *
 * Exit codes: 0 the turn completed and every tool call it made was allowed;
 * 2 the turn completed but at least one bash command or out-of-tree write
 * was denied (the model answered anyway, so stdout may look plausible — a
 * parent composing `sprite -p` runs with `&`/`wait` needs the code to tell
 * "did the work" from "gave up"); 1 the turn never completed (no key, API
 * error); 130 cancelled.
 */
export async function runPrint(prompt: string, trust: boolean, opts: PrintOptions = {}): Promise<void> {
  const code = await executePrint(prompt, trust, opts);
  // exitCode rather than exit(): stdout may be a pipe, and exit() can drop
  // buffered output on the floor.
  if (code !== 0) process.exitCode = code;
  if (code === 1 || code === 130) process.exit(code);
}

/** Does the work and returns the exit code (0, 1, 2 or 130). Never calls process.exit. */
export async function executePrint(prompt: string, trust: boolean, opts: PrintOptions = {}): Promise<number> {
  const out = opts.out ?? ((s: string) => void process.stdout.write(s));
  const err = opts.err ?? ((s: string) => void process.stderr.write(s));
  const fail = (message: string): number => {
    if (opts.json) out(jsonLine({ type: "error", message }));
    err(`✗ ${message}\n`);
    return 1;
  };

  let target: Target;
  try {
    target = opts.target ?? resolveTarget(model(), { sessionId: randomUUID() });
  } catch (e) {
    if (e instanceof MissingKeyError) {
      return fail(
        `No API key for provider "${e.provider}".` +
          ` Run \`sprite\` and use /login to add one${e.envVar ? ` (or set ${e.envVar})` : ""}.`,
      );
    }
    return fail(e instanceof Error ? e.message : String(e));
  }

  let history: Message[] = [];
  let forkFile: string | null = null;
  if (opts.resume) {
    if (opts.fork) {
      forkFile = forkLatestSession();
      if (!forkFile) return fail("--fork: no previous session to fork");
    }
    history = loadLastSession();
  }
  const notice = (text: string) =>
    process.stderr.isTTY && !opts.err ? `\x1b[33m⚠ ${text}\x1b[0m\n` : `⚠ ${text}\n`;

  let denied = 0;
  const ctx = headlessContext({
    trust,
    onBash: async (command) => {
      denied++;
      err(
        `✗ bash denied (non-interactive): ${command}\n  Re-run with --trust or allowlist the command interactively.\n`,
      );
      return "no";
    },
    onWrite: async (absPath) => {
      denied++;
      err(
        `✗ write denied (non-interactive): ${absPath}\n  Writes outside the project need confirmation; re-run with --trust or allowlist the directory interactively.\n`,
      );
      return "no";
    },
  });

  const controller = new AbortController();
  const onSigint = () => {
    controller.abort();
    err("\n(cancelled)\n");
  };
  process.once("SIGINT", onSigint);

  let streamed = "";
  try {
    const messages = await runTurn(target, history, prompt, ctx, (e) => {
      if (e.type === "text") streamed += e.text;
      if (opts.json) {
        out(jsonLine(e));
        // Human-readable tool activity still goes to stderr as before.
        if (e.type === "tool_use") err(`⚙ ${e.name} ${summarizeInput(e.name, e.input)}\n`);
        else if (e.type === "tool_result") err(`${e.isError ? "✗" : "✓"} ${e.name}\n`);
        return;
      }
      if (e.type === "text") {
        // Deltas are partial chunks, not whole lines — write them verbatim and
        // emit a single trailing newline on `done`, or the output is shredded
        // into one line per streamed token.
        out(e.text);
      } else if (e.type === "tool_use") {
        err(`⚙ ${e.name} ${summarizeInput(e.name, e.input)}\n`);
      } else if (e.type === "tool_result") {
        err(`${e.isError ? "✗" : "✓"} ${e.name}\n`);
      } else if (e.type === "notice") {
        err(notice(e.text));
      } else if (e.type === "retry") {
        err(`⟳ retrying (${e.attempt}) in ${Math.round(e.delayMs / 1000)}s — ${e.reason}\n`);
      } else if (e.type === "done") {
        out("\n");
        const s = (e.durationMs / 1000).toFixed(1);
        err(`✓ done ${s}s · ${e.input} in / ${e.output} out\n`);
      }
    }, controller.signal);
    if (forkFile) writeSessionFile(forkFile, messages);
    if (opts.outputLastMessage) {
      fs.writeFileSync(opts.outputLastMessage, lastAssistantText(messages) ?? streamed);
    }
    if (denied > 0) {
      err(`✗ ${denied} tool call${denied === 1 ? "" : "s"} denied — exiting 2 (answer above may be incomplete)\n`);
      return 2;
    }
    return 0;
  } catch (e) {
    if (controller.signal.aborted) return 130;
    const msg = e instanceof Error ? e.message : String(e);
    return fail(msg);
  } finally {
    process.off("SIGINT", onSigint);
  }
}
