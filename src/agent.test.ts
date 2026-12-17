import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expandFileMentions, runTurn, outputBudget, type AgentEvent } from "./agent.js";
import { LoopGuard, runCalls, stableJson } from "./execute.js";
import { headlessContext } from "./tools.js";
import { RateLimitError, ProviderError, ContextOverflowError } from "./providers/errors.js";
import { classifyCommand } from "./classify.js";
import type { Provider, StreamRequest } from "./providers/types.js";
import type { AssistantMessage, Message, ToolCallBlock } from "./types.js";
import type { Target } from "./providers/index.js";

describe("expandFileMentions", () => {
  test("expands an existing file inside the workspace", () => {
    // The file must live inside the workspace (the cwd at module load), since
    // expansion is confined the same way read_file is.
    const name = `sprite-mention-test-${process.pid}.txt`;
    try {
      fs.writeFileSync(name, "file body");
      const out = expandFileMentions(`see @${name} please`);
      assert.match(out, new RegExp(`<file path="${name}">`));
      assert.match(out, /file body/);
    } finally {
      fs.rmSync(name, { force: true });
    }
  });

  test("does not expand files outside the workspace", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sprite-agent-test-"));
    const file = path.join(dir, "secret.txt");
    try {
      fs.writeFileSync(file, "top secret");
      const out = expandFileMentions(`leak @${file} please`);
      // Left untouched — no <file> wrapper, no contents inlined.
      assert.equal(out, `leak @${file} please`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("leaves missing paths and email-like strings alone", () => {
    assert.equal(
      expandFileMentions("email me@example.com about @nonexistent-file-xyz"),
      "email me@example.com about @nonexistent-file-xyz",
    );
  });
});

describe("runTurn retry", () => {
  const reply = (text: string): AssistantMessage => ({
    role: "assistant",
    content: [{ type: "text", text }],
    provider: "fake",
    model: "m",
    stopReason: "stop",
    usage: { input: 3, output: 2, cacheRead: 5, cacheWrite: 7 },
  });
  const fake = (steps: Array<Error | AssistantMessage>): Provider => ({
    id: "fake",
    async stream() {
      const step = steps.shift()!;
      if (step instanceof Error) throw step;
      return step;
    },
  });

  test("RateLimitError retries after retryAfterMs; usage sums all input kinds", async () => {
    const events: Array<{ type: string; delayMs?: number; input?: number }> = [];
    const out = await runTurn(
      { provider: fake([new RateLimitError("slow down", { status: 429, retryAfterMs: 5 }), reply("ok")]), model: "m" },
      [],
      "hi",
      headlessContext(),
      (e) => events.push(e as never),
    );
    assert.equal(events.find((e) => e.type === "retry")?.delayMs, 5);
    assert.equal(events.find((e) => e.type === "usage")?.input, 15);
    assert.equal(out.length, 2);
    assert.equal(out[1].role, "assistant");
  });

  test("a plain ProviderError fails fast", async () => {
    await assert.rejects(
      runTurn(
        { provider: fake([new ProviderError("bad", { status: 400 })]), model: "m" },
        [],
        "hi",
        headlessContext(),
        () => {},
      ),
      /bad/,
    );
  });
});

describe("classifyCommand via the provider seam", () => {
  const seen: StreamRequest[] = [];
  const answer = (text: string): Provider => ({
    id: "fake",
    async stream(req) {
      seen.push(req);
      return {
        role: "assistant",
        content: [{ type: "text", text }],
        provider: "fake",
        model: req.model,
        stopReason: "stop",
      };
    },
  });

  test("classifyCommand uses the small model and parses the verdict", async () => {
    seen.length = 0;
    const r = await classifyCommand(
      { provider: answer('{"verdict":"block","reason":"deletes stuff"}'), model: "other", smallModel: "small" },
      "curl -X POST https://example.com",
    );
    assert.equal(seen[0].model, "small");
    assert.deepEqual(r, { allow: false, reason: "deletes stuff" });
  });
});

// ---------------------------------------------------------------- hardening

const textReply = (text: string, input = 3): AssistantMessage => ({
  role: "assistant",
  content: [{ type: "text", text }],
  provider: "fake",
  model: "m",
  stopReason: "stop",
  usage: { input, output: 1, cacheRead: 0, cacheWrite: 0 },
});
const callsReply = (...calls: Array<[string, Record<string, unknown>]>): AssistantMessage => ({
  role: "assistant",
  content: calls.map(([name, args], i) => ({ type: "toolCall" as const, id: `c${i}`, name, args })),
  provider: "fake",
  model: "m",
  stopReason: "toolUse",
  usage: { input: 3, output: 1, cacheRead: 0, cacheWrite: 0 },
});
/** Scripted provider; records every request. Strings/Errors/messages as steps. */
function scripted(steps: Array<Error | AssistantMessage | ((r: StreamRequest) => AssistantMessage)>) {
  const reqs: StreamRequest[] = [];
  const provider: Provider = {
    id: "fake",
    async stream(req) {
      reqs.push(req);
      const step = steps.shift()!;
      if (step instanceof Error) throw step;
      return typeof step === "function" ? step(req) : step;
    },
  };
  return { provider, reqs };
}
const run = async (target: Target, history: Message[] = [], text = "hi") => {
  const events: AgentEvent[] = [];
  const out = await runTurn(target, history, text, headlessContext(), (e) => events.push(e));
  return { events, out };
};
const bigHistory = (): Message[] =>
  Array.from({ length: 12 }, (_, i): Message =>
    i % 2 ? textReply(`a${i}`) : { role: "user", content: `q${i} ${"x".repeat(200)}` },
  );

describe("outputBudget", () => {
  test("defaults, caps, and context-window quarter", () => {
    assert.equal(outputBudget({}), 16000);
    assert.equal(outputBudget({ maxOutput: 8000 }), 8000);
    assert.equal(outputBudget({ maxOutput: 128000 }), 32000);
    assert.equal(outputBudget({ maxOutput: 128000, contextWindow: 1_000_000 }), 32000);
    assert.equal(outputBudget({ contextWindow: 8192 }), 2048);
    assert.equal(outputBudget({ contextWindow: 2000 }), 1024);
    assert.equal(outputBudget({ maxOutput: 500, contextWindow: 100_000 }), 500);
  });
  test("runTurn sends it as maxTokens", async () => {
    const { provider, reqs } = scripted([textReply("ok")]);
    await run({ provider, model: "m", maxOutput: 4000, contextWindow: 8000 });
    assert.equal(reqs[0].maxTokens, 2000);
  });
});

describe("discovery, notice and auto-compact gating", () => {
  test("notice emitted once per provider+model", async () => {
    const t = (p: Provider): Target => ({ provider: p, model: "notice-m", notice: "small window" });
    const a = await run(t(scripted([textReply("ok")]).provider));
    const b = await run(t(scripted([textReply("ok")]).provider));
    assert.equal(a.events.filter((e) => e.type === "notice").length, 1);
    assert.equal(b.events.filter((e) => e.type === "notice").length, 0);
  });

  test("auto-compact is off when the window is unknown", async () => {
    const mk = () =>
      scripted([callsReply(["list_files", {}]), textReply("done")]);
    const unknown = mk();
    const r1 = await run({ provider: unknown.provider, model: "m" }, [{ role: "user", content: "x" }]);
    assert.equal(r1.events.some((e) => e.type === "compacted"), false);
    assert.equal(unknown.reqs.length, 2);
  });

  test("auto-compact fires when usage crosses 85% of a known window", async () => {
    const { provider } = scripted([
      { ...callsReply(["list_files", {}]), usage: { input: 900, output: 1, cacheRead: 0, cacheWrite: 0 } },
      textReply("summary"), // compaction's own call
      textReply("done"),
    ]);
    const { events } = await run({ provider, model: "m", contextWindow: 1000 }, bigHistory());
    assert.ok(events.some((e) => e.type === "compacted"));
  });
});

describe("context overflow recovery", () => {
  test("ContextOverflowError → compact once, retry once", async () => {
    const { provider, reqs } = scripted([
      new ContextOverflowError("too long", { status: 400 }),
      textReply("summary"),
      textReply("answer"),
    ]);
    const { events, out } = await run({ provider, model: "m" }, bigHistory());
    assert.ok(events.some((e) => e.type === "compacted"));
    assert.equal(reqs.length, 3);
    // compaction used the loop's system prompt (cache-matching prefix)
    assert.equal(reqs[1].system, reqs[0].system);
    assert.equal((out.at(-1) as AssistantMessage).content[0].type, "text");
  });

  test("a second overflow in the same turn propagates", async () => {
    const { provider } = scripted([
      new ContextOverflowError("too long"),
      textReply("summary"),
      new ContextOverflowError("still too long"),
    ]);
    await assert.rejects(run({ provider, model: "m" }, bigHistory()), /still too long/);
  });

  test("plain ProviderError matching an overflow message is treated the same", async () => {
    const { provider, reqs } = scripted([
      new ProviderError("tokens to keep from the initial prompt is greater than the context length", { status: 400 }),
      textReply("summary"),
      textReply("answer"),
    ]);
    const { events } = await run({ provider, model: "m" }, bigHistory());
    assert.ok(events.some((e) => e.type === "compacted"));
    assert.equal(reqs.length, 3);
  });
});

describe("argument repair", () => {
  test("stringified number is repaired and the call runs", async () => {
    const name = `sprite-repair-${process.pid}.txt`;
    try {
      fs.writeFileSync(name, "l1\nl2\nl3\n");
      const { provider } = scripted([callsReply(["read_file", { path: name, limit: "1" }]), textReply("ok")]);
      const { events } = await run({ provider, model: "m" });
      const r = events.find((e) => e.type === "tool_result") as Extract<AgentEvent, { type: "tool_result" }>;
      assert.equal(r.isError, false);
      assert.match(r.output, /l1/);
    } finally {
      fs.rmSync(name, { force: true });
    }
  });

  test("irreparable args produce an error result and don't run", async () => {
    const { provider } = scripted([
      callsReply(["read_file", { limit: 3 }]), // required `path` missing
      textReply("ok"),
    ]);
    const { events } = await run({ provider, model: "m" });
    const r = events.find((e) => e.type === "tool_result") as Extract<AgentEvent, { type: "tool_result" }>;
    assert.equal(r.isError, true);
    assert.match(r.output, /not run/);
  });

  test("unknown tool still errors via executeTool", async () => {
    const { provider } = scripted([callsReply(["nope", {}]), textReply("ok")]);
    const { events } = await run({ provider, model: "m" });
    const r = events.find((e) => e.type === "tool_result") as Extract<AgentEvent, { type: "tool_result" }>;
    assert.equal(r.isError, true);
  });
});

describe("loop guard", () => {
  const tc = (name: string, args: Record<string, unknown>): ToolCallBlock => ({ type: "toolCall", id: "x", name, args });

  test("stableJson sorts keys recursively", () => {
    assert.equal(stableJson({ b: 1, a: { d: 1, c: [{ z: 1, y: 2 }] } }), stableJson({ a: { c: [{ y: 2, z: 1 }], d: 1 }, b: 1 }));
  });

  test("3rd identical consecutive call gets a note; a different call resets", () => {
    const g = new LoopGuard();
    const v = [tc("a", { x: 1, y: 2 }), tc("a", { y: 2, x: 1 }), tc("a", { x: 1, y: 2 }), tc("b", {}), tc("a", { x: 1, y: 2 })].map(
      (c) => g.check(c).verdict,
    );
    assert.deepEqual(v, ["ok", "ok", "note", "ok", "ok"]);
  });

  test(">5 identical in the last 10 stops; runCalls answers every call and appends the note", async () => {
    const g = new LoopGuard();
    const calls = Array.from({ length: 7 }, (_, i) => ({ ...tc("bash", { command: "x" }), id: `i${i}` }));
    const ran: string[] = [];
    const got: Array<[string, string, boolean]> = [];
    const { stopped } = await runCalls(
      calls,
      g,
      headlessContext(),
      (c, r) => got.push([c.id, r.output, r.isError]),
      undefined,
      async (name) => (ran.push(name), "ran"),
    );
    assert.equal(stopped, true);
    assert.equal(got.length, 7);
    assert.equal(ran.length, 5);
    assert.match(got[2][1], /3rd identical bash call in a row/);
    assert.deepEqual([got[5][1], got[5][2], got[6][1]], ["Stopped: repeated identical tool call", true, "Stopped: repeated identical tool call"]);
  });

  test("runTurn ends cleanly with well-formed history", async () => {
    const steps = [callsReply(...Array.from({ length: 7 }, () => ["list_files", {}] as [string, Record<string, unknown>]))];
    const { provider } = scripted(steps);
    const { events, out } = await run({ provider, model: "m" });
    assert.ok(events.some((e) => e.type === "notice"));
    assert.equal(events.at(-1)?.type, "done");
    const asst = out.at(-8) as AssistantMessage;
    assert.equal(asst.role, "assistant");
    const results = out.slice(-7);
    assert.ok(results.every((m) => m.role === "toolResult"));
    assert.equal(results.at(-1)?.role === "toolResult" && results.at(-1)!.isError, true);
  });
});

describe("parallel read-only tools", () => {
  const delays: Record<string, number> = { a: 40, b: 5, c: 20 };
  const exec = async (_n: string, args: Record<string, unknown>) => {
    const k = String(args.path);
    await new Promise((r) => setTimeout(r, delays[k]));
    order.push(k);
    return `out-${k}`;
  };
  const order: string[] = [];
  const mk = (names: string[], k = ["a", "b", "c"]): ToolCallBlock[] =>
    k.map((p, i) => ({ type: "toolCall", id: `t${i}`, name: names[i], args: { path: p, url: p, command: p } }));

  test("all read-only → concurrent, emitted in call order", async () => {
    order.length = 0;
    const got: string[] = [];
    await runCalls(mk(["read_file", "list_files", "fetch_url"]), new LoopGuard(), headlessContext(), (c) => got.push(c.id), undefined, exec);
    assert.deepEqual(order, ["b", "c", "a"]); // finished out of order → ran concurrently
    assert.deepEqual(got, ["t0", "t1", "t2"]);
  });

  test("mixed response stays serial and in order", async () => {
    order.length = 0;
    const got: string[] = [];
    await runCalls(mk(["read_file", "bash", "read_file"]), new LoopGuard(), headlessContext(), (c) => got.push(c.id), undefined, exec);
    assert.deepEqual(order, ["a", "b", "c"]);
    assert.deepEqual(got, ["t0", "t1", "t2"]);
  });

  test("abort unwinds a parallel batch", async () => {
    const ac = new AbortController();
    setTimeout(() => ac.abort(new Error("stop")), 10);
    await assert.rejects(
      runCalls(mk(["read_file", "read_file", "read_file"]), new LoopGuard(), headlessContext(), () => {}, ac.signal, async () => {
        await new Promise((r) => setTimeout(r, 50));
        throw new Error("late");
      }),
      /stop|late/,
    );
  });
});
