/**
 * Model-behavior probe: `npm run probe`.
 *
 *   npm run probe                                  # Anthropic, SPRITE_MODEL or claude-haiku-4-5
 *   npm run probe -- --model lmstudio/qwen4-35b-a3b --model openai/gpt-5
 *   SPRITE_PROBE_MODELS=lmstudio/a,openrouter/b npm run probe
 *
 * For each target: resolve it exactly as sprite does (resolveTarget +
 * withDiscovery), then run a provider-neutral battery through the real code
 * path (`runTurn` + `headlessContext` in a throwaway git workspace, plus
 * `provider.stream` for the plain checks). A missing key or an unreachable
 * server is recorded as SKIPPED with the reason, not a failure. Anthropic
 * targets also get the prompt-cache checks. One report per target goes to
 * docs/probes/<date>-<provider>-<model-slug>.md.
 *
 * Bash is denied in headless mode, so every task uses read_file/edit_file.
 * Targets run one at a time (local servers hold one model at once).
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import type { Message, AssistantMessage } from "./types.js";
import { MissingKeyError, resolveTarget, type Target } from "./providers/index.js";
import { withDiscovery } from "./providers/discover.js";
import { ProviderError } from "./providers/errors.js";

// ---------- pure helpers (unit-tested) ----------

/** `--model a --model b` plus comma-separated SPRITE_PROBE_MODELS; flags win; deduped. */
export function parseTargets(argv: string[], env: Record<string, string | undefined>): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--model" && argv[i + 1]) out.push(argv[++i]);
    else if (argv[i].startsWith("--model=")) out.push(argv[i].slice(8));
  }
  if (out.length === 0 && env.SPRITE_PROBE_MODELS) {
    out.push(...env.SPRITE_PROBE_MODELS.split(",").map((s) => s.trim()).filter(Boolean));
  }
  if (out.length === 0) out.push(env.SPRITE_MODEL || "claude-haiku-4-5");
  return [...new Set(out)];
}

export function slug(s: string): string {
  return s.replace(/[^a-z0-9.]+/gi, "-").replace(/^-+|-+$/g, "");
}

export const SEED_BUGGY = `// Sum the numbers in an array.
function sum(items) {
  let total = 0;
  for (let i = 0; i <= items.length; i++) {
    total += items[i];
  }
  return total;
}
module.exports = { sum };
`;

/** Run the file's sum() on [1,2,3]; 6 means the off-by-one is fixed. */
export function sumWorks(src: string): boolean {
  try {
    const m: { exports: { sum?: (a: number[]) => number } } = { exports: {} };
    new Function("module", "exports", src)(m, m.exports);
    return m.exports.sum?.([1, 2, 3]) === 6;
  } catch {
    return false;
  }
}

/** Is this error "couldn't reach the server" rather than "the server rejected us"? */
export function isUnreachable(err: unknown): boolean {
  if (err instanceof ProviderError && err.status !== undefined) return false;
  const text = String(err instanceof Error ? `${err.message} ${(err.cause as Error | undefined)?.message ?? ""}` : err);
  return /ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|fetch failed|connect|socket|network|timed out|ETIMEDOUT/i.test(text);
}

export type Outcome = "pass" | "fail" | "info" | "skip";
export type Result = { name: string; outcome: Outcome; detail: string; ms: number };

export function renderReport(a: {
  spec: string;
  date: string;
  target?: Target;
  skipped?: string;
  results: Result[];
  notes: string[];
}): string {
  const t = a.target;
  const head = [
    `# Probe: ${a.spec}`,
    "",
    `- Date: ${a.date}`,
    ...(t
      ? [
          `- Provider: ${t.providerId ?? t.provider.id} (${t.provider.id})`,
          `- Context window: ${t.contextWindow ? t.contextWindow.toLocaleString() : "unknown"}`,
          `- Max output: ${t.maxOutput ? t.maxOutput.toLocaleString() : "unknown"}`,
          ...(t.notice ? [`- Discovery notice: ${t.notice}`] : []),
        ]
      : []),
    "",
  ];
  if (a.skipped) return [...head, `**SKIPPED:** ${a.skipped}`, ""].join("\n");
  const label: Record<Outcome, string> = { pass: "PASS", fail: "FAIL", info: "info", skip: "n/a" };
  return [
    ...head,
    "| Check | Result | Detail | ms |",
    "|---|---|---|---|",
    ...a.results.map(
      (r) => `| ${r.name} | ${label[r.outcome]} | ${r.detail.replace(/\|/g, "\\|").replace(/\n/g, " ")} | ${r.ms || ""} |`,
    ),
    "",
    ...(a.notes.length ? ["## Observations", "", ...a.notes.map((n) => `- ${n}`), ""] : []),
    "## Implications for sprite",
    "",
    "- A FAIL on a request (400, stall, dropped reasoning, wrong usage) is a sprite/adapter bug until shown otherwise; a FAIL on the answer or the edit is usually the model.",
    "- `thinking captured` = none on a model that reasons means the adapter is dropping a reasoning field (see `reasoning` handling in the chat/responses adapters).",
    "- On Anthropic, a cache miss points at `cachedSystem`/`cachedTools`/`withCacheMarker` in agent.ts.",
    "",
  ].join("\n");
}

// ---------- battery ----------

const TURN_TIMEOUT_MS = 5 * 60_000;
const STREAM_TIMEOUT_MS = 3 * 60_000;

const textOf = (m: AssistantMessage) =>
  m.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
const calls = (m: AssistantMessage) => m.content.flatMap((b) => (b.type === "toolCall" ? [b] : []));
const thinkingChars = (msgs: Message[]) =>
  msgs.reduce(
    (n, m) =>
      m.role === "assistant"
        ? n + m.content.reduce((k, b) => k + (b.type === "thinking" ? b.text.length + (b.signature?.length ?? 0) : 0), 0)
        : n,
    0,
  );
const short = (s: string, n = 90) => s.replace(/\s+/g, " ").trim().slice(0, n);
const errText = (e: unknown) => short(e instanceof Error ? `${e.name}: ${e.message}` : String(e), 200);

class Skip extends Error {}

async function runTarget(spec: string, ws: string): Promise<{ target?: Target; skipped?: string; results: Result[]; notes: string[] }> {
  const results: Result[] = [];
  const notes: string[] = [];
  const rec = (name: string, outcome: Outcome, detail: string, ms = 0) => {
    results.push({ name, outcome, detail, ms });
    console.log(`  ${name.padEnd(34)} ${outcome.toUpperCase().padEnd(5)} ${detail}`);
  };

  let target: Target;
  try {
    target = await withDiscovery(resolveTarget(spec));
  } catch (err) {
    if (err instanceof MissingKeyError) return { skipped: `no API key (${err.envVar ?? err.provider} unset, none in config.json)`, results, notes };
    return { skipped: `could not resolve: ${errText(err)}`, results, notes };
  }
  if (target.notice) notes.push(`Discovery notice: ${target.notice}`);
  console.log(`  provider ${target.providerId}, context ${target.contextWindow ?? "unknown"}`);

  // Dynamic import: tools.ts pins its workspace at load, so cwd must already be `ws`.
  const { runTurn } = await import("./agent.js");
  const { headlessContext } = await import("./tools.js");

  // Seed the workspace.
  fs.writeFileSync(path.join(ws, "notes.txt"), "The codeword is PELICAN-42.\n");
  fs.writeFileSync(path.join(ws, "a.txt"), "alpha = 111\n");
  fs.writeFileSync(path.join(ws, "b.txt"), "beta = 222\n");
  fs.writeFileSync(path.join(ws, "sum.js"), SEED_BUGGY);

  let usageIn = 0, usageOut = 0, cacheRead = 0, cacheWrite = 0;
  const events: string[] = [];
  const turn = async (history: Message[], prompt: string) => {
    const ac = AbortSignal.timeout(TURN_TIMEOUT_MS);
    const ctx = headlessContext();
    const seenCalls: string[] = [];
    let retries = 0;
    const msgs = await runTurn(target, history, prompt, ctx, (e) => {
      if (e.type === "usage") { usageIn += e.input; usageOut += e.output; cacheRead += e.cacheRead; cacheWrite += e.cacheWrite; }
      else if (e.type === "tool_use") seenCalls.push(e.name);
      else if (e.type === "tool_result" && (e.isError || /^\[sprite|Stopped:|repair/i.test(e.output)))
        events.push(`${e.name}: ${short(e.output, 140)}`);
      else if (e.type === "retry") retries++;
    }, ac);
    if (retries) notes.push(`turn "${short(prompt, 40)}" needed ${retries} retry event(s)`);
    return { msgs, seenCalls };
  };
  const timed = async <T,>(f: () => Promise<T>) => {
    const t0 = Date.now();
    try { return { v: await f(), ms: Date.now() - t0 }; }
    catch (e) { (e as { ms?: number }).ms = Date.now() - t0; throw e; }
  };
  const failMsg = (e: unknown) => (/aborted|timeout/i.test(String(e)) ? `STALL/timeout: ${errText(e)}` : `request error: ${errText(e)}`);

  let totalMs = 0;
  let history: Message[] = [];
  try {
    // 1. Plain answer, straight through provider.stream.
    try {
      const { v, ms } = await timed(() =>
        target.provider.stream(
          { model: target.model, system: "You are a terse test assistant.", messages: [{ role: "user", content: "Reply with exactly the single word: ok" }], tools: [], maxTokens: 1024, signal: AbortSignal.timeout(STREAM_TIMEOUT_MS) },
          () => {},
        ),
      );
      totalMs += ms;
      const txt = textOf(v);
      rec("plain text answer", /\bok\b/i.test(txt) ? "pass" : "fail", `stop=${v.stopReason}, text=${JSON.stringify(short(txt, 60))}, out=${v.usage?.output ?? "?"} tok`, ms);
      if (v.usage) { usageIn += v.usage.input + v.usage.cacheRead + v.usage.cacheWrite; usageOut += v.usage.output; }
      if (thinkingChars([v])) notes.push(`plain call also returned ${thinkingChars([v])} chars of thinking`);
    } catch (e) {
      if (isUnreachable(e)) throw new Skip(`server unreachable: ${errText(e)}`);
      if (e instanceof ProviderError && (e.status === 401 || e.status === 403)) throw new Skip(`credentials rejected (${e.status}): ${errText(e)}`);
      rec("plain text answer", "fail", failMsg(e), (e as { ms?: number }).ms);
      // keep going: the loop path may behave differently
    }

    // 2. Single tool call + correct follow-up.
    try {
      const { v, ms } = await timed(() => turn(history, "Read the file notes.txt with the read_file tool and tell me the codeword in it."));
      totalMs += ms;
      const final = v.msgs[v.msgs.length - 1];
      const ans = final.role === "assistant" ? textOf(final) : "";
      const used = v.seenCalls.includes("read_file");
      rec("single tool call (read_file)", used ? "pass" : "fail", used ? `calls=[${v.seenCalls.join(",")}]` : `no read_file call; text=${JSON.stringify(short(ans, 60))}`, ms);
      rec("follow-up answer uses result", /PELICAN-42/i.test(ans) ? "pass" : "fail", `answer=${JSON.stringify(short(ans, 80))}`);
      history = v.msgs;
    } catch (e) {
      rec("single tool call (read_file)", "fail", failMsg(e), (e as { ms?: number }).ms);
    }

    // 3. Two tool calls in one turn (informational).
    try {
      const { v, ms } = await timed(() => turn([], "Read a.txt and b.txt (use read_file on each; do both at the same time if you can) and tell me the two numbers."));
      totalMs += ms;
      const perMsg = v.msgs.flatMap((m) => (m.role === "assistant" ? [calls(m).length] : []));
      const parallel = Math.max(0, ...perMsg) >= 2;
      const final = v.msgs[v.msgs.length - 1];
      const ans = final.role === "assistant" ? textOf(final) : "";
      const right = /111/.test(ans) && /222/.test(ans);
      rec("two tool calls in one turn", parallel ? "pass" : "skip", parallel ? `parallel calls in one message (${perMsg.join(",")})` : `not attempted (calls per message: ${perMsg.join(",")})`, ms);
      rec("two-file answer correct", right ? "pass" : "fail", `answer=${JSON.stringify(short(ans, 80))}`);
    } catch (e) {
      rec("two tool calls in one turn", "fail", failMsg(e), (e as { ms?: number }).ms);
    }

    // 4. Edit task, verified from disk.
    try {
      const { v, ms } = await timed(() => turn(history, "sum.js has an off-by-one bug (sum([1,2,3]) should be 6). Read it and fix it with edit_file."));
      totalMs += ms;
      const now = fs.readFileSync(path.join(ws, "sum.js"), "utf8");
      const ok = sumWorks(now);
      rec("edit task (fix off-by-one)", ok ? "pass" : "fail", ok ? `file fixed; calls=[${v.seenCalls.join(",")}]` : `file still wrong${now === SEED_BUGGY ? " (unchanged)" : " (changed, but sum([1,2,3]) != 6)"}; calls=[${v.seenCalls.join(",")}]`, ms);
      history = v.msgs;
    } catch (e) {
      rec("edit task (fix off-by-one)", "fail", failMsg(e), (e as { ms?: number }).ms);
    }

    // 5. Usage.
    const reported = usageIn > 0 && usageOut > 0;
    rec("usage reported", reported ? "pass" : "fail", `in=${usageIn}, out=${usageOut}, cacheRead=${cacheRead}, cacheWrite=${cacheWrite}`);

    // 6. Thinking captured.
    const think = thinkingChars(history);
    rec("thinking/reasoning captured", think > 0 ? "info" : "info", think > 0 ? `${think} chars retained in history` : "none (model may not reason, or the adapter dropped it — check the raw stream)");

    // 7. Second turn replays history incl. thinking.
    if (history.length > 0) {
      try {
        const { v, ms } = await timed(() => turn(history, "Without using any tools: what was the codeword in notes.txt? Answer in one line."));
        totalMs += ms;
        const final = v.msgs[v.msgs.length - 1];
        const ans = final.role === "assistant" ? textOf(final) : "";
        rec("history replay (2nd turn)", "pass", `no server error; recalled=${/PELICAN-42/i.test(ans)}; replayed ${thinkingChars(history)} chars of thinking`, ms);
        history = v.msgs;
      } catch (e) {
        rec("history replay (2nd turn)", "fail", failMsg(e), (e as { ms?: number }).ms);
      }
    } else rec("history replay (2nd turn)", "skip", "no history to replay");

    // Anthropic-only: prompt caching.
    if (target.provider.id === "anthropic") {
      rec("cache read across tool rounds", cacheRead > 0 ? "pass" : "fail", `cacheRead=${cacheRead}, cacheWrite=${cacheWrite}`);
      try {
        const big = "You are a test assistant. " + "Background context. ".repeat(600);
        const req = { model: target.model, system: big, messages: [{ role: "user", content: "Reply with exactly: ok" }] as Message[], tools: [], maxTokens: 20, signal: AbortSignal.timeout(STREAM_TIMEOUT_MS) };
        const r1 = await target.provider.stream(req, () => {});
        const r2 = await target.provider.stream(req, () => {});
        rec("prompt caching (same prefix x2)", (r2.usage?.cacheRead ?? 0) > 0 ? "pass" : "info", `created=${r1.usage?.cacheWrite ?? 0}, read=${r2.usage?.cacheRead ?? 0} (cache minimum varies by model)`);
      } catch (e) {
        rec("prompt caching (same prefix x2)", "fail", failMsg(e));
      }
    }

    rec("latency (sum of model-bound checks)", "info", `${(totalMs / 1000).toFixed(1)}s`, totalMs);
  } catch (e) {
    if (e instanceof Skip) return { target, skipped: e.message, results: [], notes };
    throw e;
  }
  // LM Studio only reports a context window once the model is loaded; refresh for the report header.
  target = await withDiscovery(target).catch(() => target);
  if (events.length) notes.push(`Loop-guard / repair / tool-error messages seen: ${events.slice(0, 6).map((x) => JSON.stringify(x)).join("; ")}`);
  return { target, results, notes };
}

async function main(): Promise<void> {
  const specs = parseTargets(process.argv.slice(2), process.env);
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sprite-probe-")));
  execFileSync("git", ["init", "-q"], { cwd: ws });
  const home = process.cwd();
  process.chdir(ws); // tools.ts pins its workspace to the git root of cwd at first import
  const date = new Date().toISOString().slice(0, 10);
  let failed = 0;
  console.log(`sprite probe — ${specs.length} target(s), workspace ${ws}\n`);
  try {
    for (const spec of specs) {
      console.log(`\n== ${spec}`);
      let r;
      try {
        r = await runTarget(spec, ws);
      } catch (e) {
        r = { skipped: undefined, results: [{ name: "probe harness", outcome: "fail" as Outcome, detail: errText(e), ms: 0 }], notes: [], target: undefined };
      }
      if (r.skipped) console.log(`  SKIPPED: ${r.skipped}`);
      if (r.results.some((x) => x.outcome === "fail")) failed++;
      const provider = r.target?.providerId ?? (spec.includes("/") ? spec.split("/")[0] : "anthropic");
      const model = spec.includes("/") && !spec.startsWith("claude") ? spec.slice(spec.indexOf("/") + 1) : spec;
      fs.mkdirSync(path.join(home, "docs", "probes"), { recursive: true });
      const file = path.join(home, "docs", "probes", `${date}-${slug(provider)}-${slug(model)}.md`);
      fs.writeFileSync(file, renderReport({ spec, date, target: r.target, skipped: r.skipped, results: r.results, notes: r.notes }));
      console.log(`  report: ${path.relative(home, file)}`);
    }
  } finally {
    process.chdir(home);
    fs.rmSync(ws, { recursive: true, force: true });
  }
  process.exit(failed ? 1 : 0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(`probe failed: ${err instanceof Error ? err.message : err}`);
    process.exit(1);
  });
}
