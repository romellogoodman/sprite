import test from "node:test";
import assert from "node:assert/strict";
import { repairArgs, extractTextToolCalls } from "./toolcalls.js";
import { TOOLS } from "../tools.js";

const schemaOf = (name: string) => (TOOLS.find((t: any) => t.name === name) as any).parameters;
const edit = schemaOf("edit_file");
const read = schemaOf("read_file");

test("valid args pass untouched (same object)", () => {
  const a = { path: "x", offset: 3 };
  const r = repairArgs(read, a);
  assert.equal(r.error, undefined);
  assert.equal(r.args, a);
});

test("clean numeric string -> number; unclean left and errors", () => {
  assert.deepEqual(repairArgs(read, { path: "x", offset: "20" }).args, { path: "x", offset: 20 });
  const r = repairArgs(read, { path: "x", offset: "20 lines" });
  assert.match(r.error!, /^offset: expected number, got string "20 lines"/);
});

test("integer rejects fractions", () => {
  const s = { type: "object", properties: { n: { type: "integer" } } };
  assert.match(repairArgs(s, { n: 1.5 }).error!, /n: expected integer/);
  assert.deepEqual(repairArgs(s, { n: "7" }).args, { n: 7 });
});

test("boolean strings", () => {
  const s = { type: "object", properties: { b: { type: "boolean" } } };
  assert.deepEqual(repairArgs(s, { b: "false" }).args, { b: false });
  assert.match(repairArgs(s, { b: "yes" }).error!, /b: expected boolean/);
});

test("null optional dropped; null required errors", () => {
  assert.deepEqual(repairArgs(read, { path: "x", offset: null }).args, { path: "x" });
  assert.match(repairArgs(read, { path: null }).error!, /path: required string, got null/);
  assert.match(repairArgs(read, {}).error!, /path: required string, missing/);
});

test("stringified array and object", () => {
  const r = repairArgs(edit, { path: "f", edits: JSON.stringify([{ old_str: "a", new_str: "b" }]) });
  assert.equal(r.error, undefined);
  assert.deepEqual(r.args.edits, [{ old_str: "a", new_str: "b" }]);
  const o = { type: "object", properties: { o: { type: "object", properties: { k: { type: "string" } } } } };
  assert.deepEqual(repairArgs(o, { o: '{"k":"v"}' }).args, { o: { k: "v" } });
});

test("bare string where string array expected", () => {
  const s = { type: "object", properties: { l: { type: "array", items: { type: "string" } } } };
  assert.deepEqual(repairArgs(s, { l: "one" }).args, { l: ["one"] });
});

test("whole args as JSON string", () => {
  const r = repairArgs(read, '{"path":"x"}' as any);
  assert.deepEqual(r.args, { path: "x" });
});

test("nested edits repaired and errors name the path", () => {
  const r = repairArgs(edit, { path: "f", edits: [{ old_str: "a", new_str: "b" }, { old_str: 5, new_str: "b" }] });
  assert.equal(r.error, "edits[1].old_str: expected string, got number");
  const ok = repairArgs(edit, { path: "f", edits: '[{"old_str":"a","new_str":"b"}]' });
  assert.equal(ok.error, undefined);
});

test("enum, extra properties kept, input not mutated", () => {
  const s = { type: "object", properties: { m: { type: "string", enum: ["a", "b"] }, n: { type: "number" } } };
  assert.match(repairArgs(s, { m: "c" }).error!, /m: expected one of "a", "b"/);
  const input = { m: "a", n: "5", extra: { z: 1 } };
  const copy = structuredClone(input);
  const r = repairArgs(s, input);
  assert.deepEqual(input, copy);
  assert.deepEqual(r.args, { m: "a", n: 5, extra: { z: 1 } });
  assert.equal(r.args.extra, input.extra);
});

const names = ["read_file", "bash"];

test("hermes tool_call JSON, arguments as string too", () => {
  const r = extractTextToolCalls(
    `Looking.\n<tool_call>{"name":"read_file","arguments":{"path":"a"}}</tool_call>\n<tool_call>{"name":"bash","arguments":"{\\"command\\":\\"ls\\"}"}</tool_call>\nDone`,
    names,
  );
  assert.equal(r.text, "Looking.\n\n\nDone");
  assert.deepEqual(r.calls.map((c) => [c.name, c.args]), [["read_file", { path: "a" }], ["bash", { command: "ls" }]]);
  assert.match(r.calls[0].id, /^call_[a-z0-9]{19}$/);
  assert.notEqual(r.calls[0].id, r.calls[1].id);
});

test("qwen3-coder function form, with and without wrapper; JSON-typed values", () => {
  const body = `<function=read_file>\n<parameter=path>\nsrc/a.ts\n</parameter>\n<parameter=offset>\n10\n</parameter>\n</function>`;
  for (const t of [body, `<tool_call>\n${body}\n</tool_call>`]) {
    const r = extractTextToolCalls(`hi ${t}`, names);
    assert.equal(r.text, "hi");
    assert.deepEqual(r.calls[0].args, { path: "src/a.ts", offset: 10 });
  }
});

test("invoke form with function_calls wrapper", () => {
  const r = extractTextToolCalls(
    `<function_calls><invoke name="bash"><parameter name="command">ls -la</parameter></invoke><invoke name="read_file"><parameter name="path">x</parameter></invoke></function_calls>`,
    names,
  );
  assert.equal(r.text, "");
  assert.deepEqual(r.calls.map((c) => c.args), [{ command: "ls -la" }, { path: "x" }]);
});

test("bare JSON and fenced JSON whole response; parameters key", () => {
  assert.equal(extractTextToolCalls(`{"name":"bash","arguments":{"command":"pwd"}}`, names).calls[0].args.command, "pwd");
  const f = extractTextToolCalls("```json\n{\"name\":\"bash\",\"parameters\":{\"command\":\"pwd\"}}\n```", names);
  assert.equal(f.calls.length, 1);
  assert.equal(f.text, "");
});

test("JSON inside prose is not a call", () => {
  const t = `Here: {"name":"bash","arguments":{"command":"pwd"}} ok`;
  assert.deepEqual(extractTextToolCalls(t, names), { text: t, calls: [] });
});

test("XML inside code fences is ignored", () => {
  const t = "Example:\n```xml\n<tool_call>{\"name\":\"bash\",\"arguments\":{\"command\":\"ls\"}}</tool_call>\n```\n";
  assert.deepEqual(extractTextToolCalls(t, names), { text: t, calls: [] });
  const r = extractTextToolCalls(t + `<tool_call>{"name":"bash","arguments":{"command":"ls"}}</tool_call>`, names);
  assert.equal(r.calls.length, 1);
  assert.match(r.text, /```xml/);
});

test("unknown tool ignored; malformed JSON left alone", () => {
  const u = `<tool_call>{"name":"rm_rf","arguments":{}}</tool_call>`;
  assert.deepEqual(extractTextToolCalls(u, names), { text: u, calls: [] });
  const bad = `x <tool_call>{"name":"bash","arguments":{"command":</tool_call> y`;
  assert.deepEqual(extractTextToolCalls(bad, names), { text: bad, calls: [] });
  const mixed = `<tool_call>{"name":"bash","arguments":{"command":"ls"}}</tool_call> <tool_call>{oops}</tool_call>`;
  const r = extractTextToolCalls(mixed, names);
  assert.equal(r.calls.length, 1);
  assert.equal(r.text, "<tool_call>{oops}</tool_call>");
});
