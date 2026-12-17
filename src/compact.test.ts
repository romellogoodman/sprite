import { test, describe } from "node:test";
import assert from "node:assert/strict";
import {
  compactHistory,
  pruneToolResults,
  SUMMARY_MARKER,
  SUMMARY_REQUEST,
  SUMMARY_UPDATE_REQUEST,
  PRUNE_LADDER,
} from "./compact.js";
import { buildSystemPrompt } from "./prompt.js";
import { TOOLS } from "./tools.js";
import { ContextOverflowError, ProviderError } from "./providers/errors.js";
import type { AssistantMessage, Message } from "./types.js";
import type { Provider, StreamRequest } from "./providers/types.js";

const reply = (content: AssistantMessage["content"]): AssistantMessage => ({
  role: "assistant",
  content,
  provider: "fake",
  model: "m",
  stopReason: "stop",
});

/** Fake provider: records requests, answers from `script` (a reply or a thrown error). */
function fake(script: (n: number, req: StreamRequest) => AssistantMessage | Error) {
  const seen: StreamRequest[] = [];
  const provider: Provider = {
    id: "fake",
    async stream(req) {
      seen.push(req);
      const r = script(seen.length - 1, req);
      if (r instanceof Error) throw r;
      return r;
    },
  };
  return { provider, seen };
}
const text = (t: string) => reply([{ type: "text", text: t }]);

const small: Message[] = [
  { role: "user", content: "fix the bug" },
  { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "bash", args: { command: "ls" } }], provider: "fake", model: "m", stopReason: "toolUse" },
  { role: "toolResult", toolCallId: "c1", toolName: "bash", content: "a.ts", isError: false },
  text("done"),
];

/** A long conversation: many turns, each with a tool call/result, so a cut point exists. */
function long(turns: number): Message[] {
  const out: Message[] = [];
  for (let i = 0; i < turns; i++) {
    out.push({ role: "user", content: `request ${i} ${"u".repeat(2000)}` });
    out.push({ role: "assistant", content: [{ type: "toolCall", id: `c${i}`, name: "bash", args: {} }], provider: "fake", model: "m", stopReason: "toolUse" });
    out.push({ role: "toolResult", toolCallId: `c${i}`, toolName: "bash", content: `out ${i} ${"r".repeat(4000)}`, isError: false });
    out.push(text(`reply ${i}`));
  }
  return out;
}

function wellFormed(msgs: Message[]) {
  assert.equal(msgs[0].role, "user");
  const open = new Set<string>();
  for (const m of msgs) {
    if (m.role === "assistant") for (const b of m.content) if (b.type === "toolCall") open.add(b.id);
    if (m.role === "toolResult") assert.ok(open.has(m.toolCallId), `orphan result ${m.toolCallId}`);
  }
}

describe("compactHistory", () => {
  test("request = unchanged history + one user message; same model/system/tools; not a side call", async () => {
    const { provider, seen } = fake(() => text("S"));
    await compactHistory({ provider, model: "m1" }, small);
    assert.equal(seen.length, 1);
    const r = seen[0];
    assert.equal(r.model, "m1");
    assert.equal(r.system, buildSystemPrompt(undefined, "m1")); // same bytes the loop sends for m1
    assert.equal(r.tools, TOOLS);
    assert.equal(r.sideCall, undefined);
    assert.deepEqual(r.messages.slice(0, -1), small);
    assert.equal(r.messages.length, small.length + 1);
    assert.deepEqual(r.messages.at(-1), { role: "user", content: SUMMARY_REQUEST });
  });

  test("template headings, no-tools instruction; opts.system overrides; maxTokens budget", async () => {
    const { provider, seen } = fake(() => text("S"));
    await compactHistory({ provider, model: "m", maxOutput: 64_000 }, small, undefined, { system: "SYS" });
    await compactHistory({ provider, model: "m" }, small);
    await compactHistory({ provider, model: "m", maxOutput: 8_000 }, small);
    assert.equal(seen[0].system, "SYS");
    assert.deepEqual(seen.map((r) => r.maxTokens), [32_000, 16_000, 8_000]);
    let last = -1;
    for (const h of ["Objective", "Requirements", "Decisions", "Work State", "Next Move", "Relevant Files"]) {
      const at = SUMMARY_REQUEST.indexOf(`## ${h}\n`);
      assert.ok(at > last, h);
      last = at;
    }
    assert.match(SUMMARY_REQUEST, /Do not call any tools/);
  });

  test("rebuilt history: summary first, user messages inside, tail verbatim, well formed", async () => {
    const hist = long(30);
    const { provider } = fake(() => text("THE SUMMARY"));
    const out = await compactHistory({ provider, model: "m" }, hist);
    const first = out[0];
    assert.equal(first.role, "user");
    assert.ok((first.content as string).startsWith(SUMMARY_MARKER));
    assert.match(first.content as string, /THE SUMMARY/);
    assert.match(first.content, /request 0 /); // user's earlier words, verbatim
    const tail = out.slice(1);
    assert.ok(tail.length > 0 && tail.length < hist.length);
    assert.deepEqual(tail, hist.slice(hist.length - tail.length));
    assert.equal(tail[0].role, "user");
    wellFormed(out);
  });

  test("user section keeps the most recent messages within budget, oldest first", async () => {
    const big: Message[] = [];
    for (let i = 0; i < 40; i++) {
      big.push({ role: "user", content: `m${i} ${"x".repeat(5000)}` });
      big.push(text("ok"));
    }
    const { provider } = fake(() => text("S"));
    const out = await compactHistory({ provider, model: "m" }, big);
    const c = out[0].content as string;
    assert.ok(!c.includes("m0 "));
    assert.ok(c.indexOf("m10 ") > 0 && c.indexOf("m10 ") < c.indexOf("m14 "));
    assert.ok(c.length < 20_000 * 4 + 20_000);
  });

  test("overflow ladder prunes 10/20/50/100% of tool results oldest first, then succeeds", async () => {
    const hist = long(10);
    const { provider, seen } = fake((n) => (n < 4 ? new ContextOverflowError("too big") : text("S")));
    const out = await compactHistory({ provider, model: "m" }, hist);
    assert.equal(seen.length, 5);
    const pruned = (r: StreamRequest) =>
      r.messages.filter((m) => m.role === "toolResult" && m.content.startsWith("[tool output pruned for compaction:")).length;
    const results = (r: StreamRequest) => r.messages.filter((m) => m.role === "toolResult").length;
    const counts = seen.map(pruned);
    assert.equal(counts[0], 0);
    const total = results(seen[0]);
    assert.deepEqual(counts.slice(1), PRUNE_LADDER.map((f) => Math.ceil(total * f)));
    // oldest first, pairing preserved
    const second = seen[1].messages.filter((m) => m.role === "toolResult");
    assert.match(second[0].content, /^\[tool output pruned for compaction: \d+ chars\]$/);
    assert.ok(!second.at(-1)!.content.startsWith("[tool output pruned"));
    assert.equal(results(seen[4]), total);
    assert.equal(seen[4].messages.length, seen[0].messages.length);
    assert.ok((out[0].content as string).includes("S"));
    // the real history is not mutated
    assert.ok(!hist.some((m) => m.role === "toolResult" && m.content.startsWith("[tool output pruned")));
  });

  test("overflow at 100% pruning throws; other errors propagate immediately", async () => {
    const a = fake(() => new ContextOverflowError("nope"));
    await assert.rejects(compactHistory({ provider: a.provider, model: "m" }, small), ContextOverflowError);
    assert.equal(a.seen.length, 1 + PRUNE_LADDER.length);
    const b = fake(() => new ProviderError("boom"));
    await assert.rejects(compactHistory({ provider: b.provider, model: "m" }, small), /boom/);
    assert.equal(b.seen.length, 1);
  });

  test("a later compaction updates the previous summary", async () => {
    const prev: Message[] = [
      { role: "user", content: `${SUMMARY_MARKER}\n\nOLD SUMMARY` },
      { role: "user", content: "next thing" },
      text("ok"),
    ];
    const { provider, seen } = fake(() => text("NEW"));
    const out = await compactHistory({ provider, model: "m" }, prev);
    assert.deepEqual(seen[0].messages.at(-1), { role: "user", content: SUMMARY_UPDATE_REQUEST });
    assert.match(SUMMARY_UPDATE_REQUEST, /Update that summary/);
    assert.match(SUMMARY_UPDATE_REQUEST, /Work State and Next Move/);
    const c = out[0].content as string;
    assert.match(c, /NEW/);
    assert.ok(!c.includes("OLD SUMMARY")); // not embedded again
    assert.match(c, /next thing/);
  });

  test("a tool call in the reply is ignored; text is used", async () => {
    const { provider } = fake(() =>
      reply([
        { type: "text", text: "SUM" },
        { type: "toolCall", id: "x", name: "bash", args: {} },
      ]),
    );
    const out = await compactHistory({ provider, model: "m" }, small);
    assert.match(out[0].content as string, /SUM/);
    wellFormed(out);
  });

  test("no text at all throws", async () => {
    const { provider } = fake(() => reply([{ type: "toolCall", id: "x", name: "bash", args: {} }]));
    await assert.rejects(compactHistory({ provider, model: "m" }, small), /no summary text/);
  });

  test("empty history is returned as is", async () => {
    const { provider, seen } = fake(() => text("S"));
    assert.deepEqual(await compactHistory({ provider, model: "m" }, []), []);
    assert.equal(seen.length, 0);
  });
});

test("pruneToolResults keeps ids and order", () => {
  const out = pruneToolResults(long(3), 0.5);
  assert.equal(out.length, 12);
  assert.deepEqual(
    out.flatMap((m) => (m.role === "toolResult" ? [m.toolCallId] : [])),
    ["c0", "c1", "c2"],
  );
});
