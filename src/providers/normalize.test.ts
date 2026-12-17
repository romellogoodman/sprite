import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { normalizeMessages } from "./normalize.js";
import type { AssistantMessage, Message, ToolResultMessage } from "../types.js";

const ANTH = { provider: "anthropic", model: "claude-a", idPattern: /^[a-zA-Z0-9_-]+$/, maxIdLength: 64 };

function deepFreeze<T>(o: T): T {
  if (o && typeof o === "object" && !Object.isFrozen(o)) {
    Object.freeze(o);
    for (const v of Object.values(o)) deepFreeze(v);
  }
  return o;
}
const asst = (
  content: AssistantMessage["content"],
  o: Partial<AssistantMessage> = {},
): AssistantMessage => ({
  role: "assistant",
  content,
  provider: "anthropic",
  model: "claude-a",
  stopReason: "stop",
  ...o,
});
const call = (id: string, name = "bash") => ({ type: "toolCall" as const, id, name, args: { x: 1 } });
const res = (id: string, content = "ok", isError = false): ToolResultMessage => ({
  role: "toolResult",
  toolCallId: id,
  toolName: "bash",
  content,
  isError,
});
const u = (content: string): Message => ({ role: "user", content });
const run = (m: Message[], t = ANTH) => normalizeMessages(deepFreeze(structuredClone(m)), t);

describe("normalizeMessages", () => {
  test("identity on well-formed same-provider history (same array, thinking kept)", () => {
    const m: Message[] = deepFreeze([
      u("hi"),
      asst([{ type: "thinking", text: "hm", signature: "sig==" }, { type: "text", text: "ok" }, call("toolu_01AbC-_")], {
        model: "claude-b",
        stopReason: "toolUse",
      }),
      res("toolu_01AbC-_"),
      asst([{ type: "thinking", text: "", signature: "d", redacted: true }, { type: "text", text: "done" }]),
      u("more"),
    ]);
    const out = normalizeMessages(m, ANTH);
    assert.equal(out, m);
    assert.deepEqual(out, structuredClone(m));
  });

  test("empty history", () => {
    const m: Message[] = [];
    assert.equal(normalizeMessages(m, ANTH), m);
  });

  test("rule 1: error/aborted dropped with their results, even if calls had results", () => {
    const m: Message[] = [
      u("a"),
      asst([call("c1")], { stopReason: "error" }),
      res("c1"),
      asst([{ type: "text", text: "x" }], { stopReason: "aborted" }),
      u("b"),
    ];
    assert.deepEqual(run(m), [u("a"), u("b")]);
  });

  test("rule 2: empty assistant dropped", () => {
    assert.deepEqual(run([u("a"), asst([]), u("b")]), [u("a"), u("b")]);
  });

  test("rule 3: cross-provider drops thinking, keeps text and calls", () => {
    const m: Message[] = [
      u("a"),
      asst([{ type: "thinking", text: "t", signature: "s" }, { type: "text", text: "x" }, call("c1")], {
        provider: "openai",
        stopReason: "toolUse",
      }),
      res("c1"),
    ];
    const out = run(m) as AssistantMessage[];
    assert.deepEqual(out[1].content, [{ type: "text", text: "x" }, call("c1")]);
    assert.equal(out.length, 3);
  });

  test("rule 3: same provider, different model keeps thinking", () => {
    const a = asst([{ type: "thinking", text: "t", signature: "s" }, { type: "text", text: "x" }], { model: "other" });
    const m: Message[] = [u("a"), a];
    assert.equal(run(m).length, 2);
    assert.deepEqual((run(m)[1] as AssistantMessage).content, a.content);
  });

  test("cross-provider thinking-only message becomes empty and is dropped", () => {
    const m: Message[] = [u("a"), asst([{ type: "thinking", text: "t" }], { provider: "openai" }), u("b")];
    assert.deepEqual(run(m), [u("a"), u("b")]);
  });

  test("rule 4: orphan call gets synthetic result after existing results", () => {
    const m: Message[] = [u("a"), asst([call("c1"), call("c2", "read_file")], { stopReason: "toolUse" }), res("c1"), u("b")];
    const out = run(m);
    assert.equal(out.length, 5);
    assert.deepEqual(out[2], res("c1"));
    const syn = out[3] as ToolResultMessage;
    assert.equal(syn.role, "toolResult");
    assert.equal(syn.toolCallId, "c2");
    assert.equal(syn.toolName, "read_file");
    assert.equal(syn.isError, true);
    assert.match(syn.content, /No result/);
    assert.deepEqual(out[4], u("b"));
  });

  test("rule 4: trailing orphan call at end of history", () => {
    const out = run([u("a"), asst([call("c1")], { stopReason: "toolUse" })]);
    assert.equal(out.length, 3);
    assert.equal((out[2] as ToolResultMessage).toolCallId, "c1");
  });

  test("rule 4: orphan result dropped", () => {
    assert.deepEqual(run([u("a"), res("nope"), asst([{ type: "text", text: "x" }])]), [
      u("a"),
      asst([{ type: "text", text: "x" }]),
    ]);
  });

  test("rule 5: invalid chars rewritten consistently in call and result", () => {
    const id = "call|abc.def";
    const out = run([u("a"), asst([call(id)], { stopReason: "toolUse" }), res(id)]);
    const newId = ((out[1] as AssistantMessage).content[0] as { id: string }).id;
    assert.notEqual(newId, id);
    assert.match(newId, ANTH.idPattern);
    assert.equal((out[2] as ToolResultMessage).toolCallId, newId);
  });

  test("rule 5: long ids truncated to maxIdLength", () => {
    const id = "a".repeat(200);
    const out = run([asst([call(id)], { stopReason: "toolUse" }), res(id)]);
    const newId = ((out[0] as AssistantMessage).content[0] as { id: string }).id;
    assert.equal(newId.length, 64);
    assert.equal((out[1] as ToolResultMessage).toolCallId, newId);
  });

  test("rule 5: distinct originals that sanitize alike stay distinct", () => {
    const m: Message[] = [
      asst([call("a.b"), call("a|b")], { stopReason: "toolUse" }),
      res("a.b"),
      res("a|b"),
    ];
    const out = run(m);
    const ids = (out[0] as AssistantMessage).content.map((b) => (b as { id: string }).id);
    assert.notEqual(ids[0], ids[1]);
  });

  test("rule 5: duplicate id across turns renames the later pair", () => {
    const m: Message[] = [
      u("a"),
      asst([call("dup")], { stopReason: "toolUse" }),
      res("dup", "first"),
      asst([call("dup")], { stopReason: "toolUse" }),
      res("dup", "second"),
    ];
    const out = run(m);
    assert.equal(((out[1] as AssistantMessage).content[0] as { id: string }).id, "dup");
    assert.equal((out[2] as ToolResultMessage).toolCallId, "dup");
    const id2 = ((out[3] as AssistantMessage).content[0] as { id: string }).id;
    assert.notEqual(id2, "dup");
    assert.match(id2, ANTH.idPattern);
    assert.deepEqual(out[4], res(id2, "second"));
  });

  test("Mistral-style: 9 alphanumerics", () => {
    const t = { provider: "mistral", model: "m", idPattern: /^[a-zA-Z0-9]+$/, maxIdLength: 9 };
    const m: Message[] = [
      asst([call("toolu_01-abc.def")], { provider: "mistral", stopReason: "toolUse" }),
      res("toolu_01-abc.def"),
    ];
    const out = normalizeMessages(m, t);
    const id = ((out[0] as AssistantMessage).content[0] as { id: string }).id;
    assert.match(id, /^[a-zA-Z0-9]{9}$/);
    assert.equal((out[1] as ToolResultMessage).toolCallId, id);
  });

  test("interaction: orphan inside a renamed-id pair", () => {
    const m: Message[] = [
      asst([call("x.1"), call("x.2")], { stopReason: "toolUse" }),
      res("x.1"),
      u("go"),
    ];
    const out = run(m);
    const ids = (out[0] as AssistantMessage).content.map((b) => (b as { id: string }).id);
    assert.equal((out[1] as ToolResultMessage).toolCallId, ids[0]);
    const syn = out[2] as ToolResultMessage;
    assert.equal(syn.toolCallId, ids[1]);
    assert.match(syn.toolCallId, ANTH.idPattern);
    assert.equal(syn.isError, true);
    assert.deepEqual(out[3], u("go"));
  });

  test("interaction: error message reusing an id doesn't disturb a later live call", () => {
    const m: Message[] = [
      asst([call("same")], { stopReason: "error" }),
      res("same", "stale"),
      asst([call("same")], { stopReason: "toolUse" }),
      res("same", "real"),
    ];
    assert.deepEqual(run(m), [asst([call("same")], { stopReason: "toolUse" }), res("same", "real")]);
  });

  test("deterministic across calls", () => {
    const m: Message[] = [
      asst([call("a|b"), call("dup")], { stopReason: "toolUse" }),
      res("a|b"),
      res("dup"),
      asst([call("dup")], { stopReason: "toolUse" }),
    ];
    assert.deepEqual(run(m), run(m));
  });

  test("does not mutate input (deep-frozen) and result of a change is a new array", () => {
    const m: Message[] = deepFreeze([asst([call("a|b")], { stopReason: "toolUse" }), res("a|b")]);
    const out = normalizeMessages(m, ANTH);
    assert.notEqual(out, m);
    assert.equal((m[1] as ToolResultMessage).toolCallId, "a|b");
  });
});
