import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { createChatProvider, ThinkSplitter, maskSecrets, type ChatProviderOptions } from "./openai-chat.js";
import { detectCompat } from "./compat.js";
import { isOverflowMessage } from "./overflow.js";
import { readSse } from "./sse.js";
import { ToolCallAssembler } from "./assemble.js";
import { AuthError, ContextOverflowError, ProviderError, RateLimitError, TransientError } from "./errors.js";
import type { Message, ToolDef } from "../types.js";
import type { StreamRequest, StreamEvent } from "./types.js";
import * as F from "./__fixtures__/chat/streams.js";

type Reply = { status?: number; headers?: Record<string, string>; body: string | unknown[]; delayMs?: number };

async function serve(reply: Reply | ((body: any) => Reply)) {
  const bodies: any[] = [];
  const seenHeaders: http.IncomingHttpHeaders[] = [];
  const srv = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const body = JSON.parse(raw || "{}");
      bodies.push(body);
      seenHeaders.push(req.headers);
      const r = typeof reply === "function" ? reply(body) : reply;
      const isSse = Array.isArray(r.body);
      res.writeHead(r.status ?? 200, { "content-type": isSse ? "text/event-stream" : "application/json", ...r.headers });
      if (isSse) {
        for (const c of r.body as unknown[]) res.write(`data: ${typeof c === "string" ? c : JSON.stringify(c)}\n\n`);
        res.end();
      } else res.end(r.body);
    });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/v1`;
  return { url, bodies, seenHeaders, close: () => srv.close() };
}

const TOOLS: ToolDef[] = [
  { name: "read_file", description: "read", parameters: { type: "object" } },
  { name: "list_files", description: "list", parameters: { type: "object" } },
];
const req = (over: Partial<StreamRequest> = {}): StreamRequest => ({
  model: "m",
  system: "sys",
  messages: [{ role: "user", content: "hi" }],
  tools: TOOLS,
  maxTokens: 1000,
  ...over,
});

async function run(reply: Reply | ((b: any) => Reply), r: Partial<StreamRequest> = {}, o: Partial<ChatProviderOptions> = {}) {
  const s = await serve(reply);
  const events: StreamEvent[] = [];
  try {
    const p = createChatProvider({ id: "t", baseUrl: s.url, ...o });
    const msg = await p.stream(req(r), (e) => events.push(e));
    return { msg, events, s };
  } finally {
    s.close();
  }
}
const fail = async (reply: Reply, o: Partial<ChatProviderOptions> = {}) => {
  const s = await serve(reply);
  try {
    return await createChatProvider({ id: "t", baseUrl: s.url, ...o })
      .stream(req(), () => {})
      .then(() => assert.fail("expected rejection"), (e) => e as Error);
  } finally {
    s.close();
  }
};

test("plain text + usage with cached tokens", async () => {
  const { msg, events, s } = await run({ body: F.plainText });
  assert.deepEqual(msg.content, [{ type: "text", text: "Hello" }]);
  assert.equal(msg.stopReason, "stop");
  assert.equal(msg.provider, "t");
  assert.deepEqual(msg.usage, { input: 6, output: 2, cacheRead: 4, cacheWrite: 0 });
  assert.deepEqual(events.map((e) => e.delta), ["Hel", "lo"]);
  assert.equal(s.bodies[0].stream_options.include_usage, true);
});

test("one tool call, args split across chunks", async () => {
  const { msg } = await run({ body: F.oneToolCall });
  assert.deepEqual(msg.content, [{ type: "toolCall", id: "call_a", name: "read_file", args: { path: "a.ts" } }]);
  assert.equal(msg.stopReason, "toolUse");
});

test("two tool calls in one response", async () => {
  const { msg } = await run({ body: F.twoToolCalls });
  const calls = msg.content.filter((b) => b.type === "toolCall");
  assert.deepEqual(calls.map((c: any) => [c.id, c.name, c.args]), [
    ["call_a", "read_file", { path: "a" }],
    ["call_b", "list_files", { path: "." }],
  ]);
});

test("deltas with no index", async () => {
  const { msg } = await run({ body: F.noIndex });
  const calls = msg.content.filter((b) => b.type === "toolCall") as any[];
  assert.deepEqual(calls.map((c) => [c.id, c.args]), [["call_a", { path: "a" }], ["call_b", {}]]);
});

test("truncated args: argsError set, still toolUse so the model hears about it", async () => {
  const { msg } = await run({ body: F.truncatedArgs });
  const c = msg.content[0] as any;
  assert.deepEqual(c.args, {});
  assert.match(c.argsError, /cut off/);
  assert.equal(msg.stopReason, "toolUse");
});

test("stop with tool calls → toolUse", async () => {
  const { msg } = await run({ body: F.stopWithToolCalls });
  assert.equal(msg.stopReason, "toolUse");
});

test("length without calls → length; unknown finish → stop", async () => {
  const a = await run({ body: [{ choices: [{ delta: { content: "x" }, finish_reason: "length" }] }, "[DONE]"] });
  assert.equal(a.msg.stopReason, "length");
  const b = await run({ body: [{ choices: [{ delta: { content: "x" }, finish_reason: "content_filter" }] }, "[DONE]"] });
  assert.equal(b.msg.stopReason, "stop");
});

test("mid-stream error on HTTP 200", async () => {
  const e = await fail({ body: F.midStreamError });
  assert.ok(e instanceof TransientError, String(e));
  assert.match(e.message, /upstream provider disconnected/);
  const e2 = await fail({ body: [{ error: { message: "maximum context length is 10 tokens" } }] });
  assert.ok(e2 instanceof ContextOverflowError);
});

test("reasoning / reasoning_content fields round-trip", async () => {
  for (const field of ["reasoning", "reasoning_content"]) {
    const { msg, events } = await run({ body: F.reasoningField(field) });
    assert.equal(events.filter((e) => e.type === "thinking").map((e) => e.delta).join(""), "think hard");
    assert.deepEqual(msg.content[0], { type: "thinking", text: "think hard", signature: JSON.stringify({ f: field }) });
    assert.deepEqual(msg.content[1], { type: "text", text: "answer" });
    // replay echoes through the same field
    const s = await serve({ body: F.plainText });
    await createChatProvider({ id: "t", baseUrl: s.url }).stream(
      req({ messages: [{ role: "user", content: "q" }, msg, { role: "user", content: "again" }] }),
      () => {},
    );
    s.close();
    const a = s.bodies[0].messages[2];
    assert.equal(a.content, "answer");
    assert.equal(a[field], "think hard");
  }
});

test("reasoning_details kept unmodified and replayed", async () => {
  const { msg } = await run({ body: F.reasoningDetails });
  const th = msg.content[0] as any;
  assert.equal(th.text, "abc");
  const sig = JSON.parse(th.signature);
  assert.equal(sig.f, "reasoning_details");
  assert.equal(sig.d.length, 2);
  const s = await serve({ body: F.plainText });
  await createChatProvider({ id: "t", baseUrl: s.url }).stream(req({ messages: [{ role: "user", content: "q" }, msg] }), () => {});
  s.close();
  assert.deepEqual(s.bodies[0].messages[2].reasoning_details, sig.d);
});

test("<think> tags split across chunks; not echoed on replay", async () => {
  const { msg, events } = await run({ body: F.thinkTags });
  assert.equal(msg.content[0].type, "thinking");
  assert.equal((msg.content[0] as any).text, "plan and go");
  assert.deepEqual(msg.content[1], { type: "text", text: "Done." });
  assert.equal(events.filter((e) => e.type === "text").map((e) => e.delta).join(""), "Done.");
  const s = await serve({ body: F.plainText });
  await createChatProvider({ id: "t", baseUrl: s.url }).stream(req({ messages: [{ role: "user", content: "q" }, msg] }), () => {});
  s.close();
  const a = s.bodies[0].messages[2];
  assert.equal(a.content, "Done.");
  assert.equal(Object.keys(a).filter((k) => k.startsWith("reasoning")).length, 0);
});

test("ThinkSplitter: byte-at-a-time, and a quoted tag mid-answer stays text", () => {
  const sp = new ThinkSplitter();
  let t = "", k = "";
  for (const ch of "<think>abc</think>hi <think>x") for (const p of sp.push(ch)) (p.kind === "text" ? (t += p.text) : (k += p.text));
  for (const p of sp.flush()) (p.kind === "text" ? (t += p.text) : (k += p.text));
  assert.equal(k, "abc");
  assert.equal(t, "hi <think>x");
});

test("request mapping for a multi-turn history", async () => {
  const history: Message[] = [
    { role: "user", content: "do it" },
    {
      role: "assistant", provider: "t", model: "m", stopReason: "toolUse",
      content: [
        { type: "text", text: "ok" },
        { type: "toolCall", id: "c1", name: "read_file", args: { path: "a" } },
        { type: "toolCall", id: "c2", name: "list_files", args: {} },
      ],
    },
    { role: "toolResult", toolCallId: "c1", toolName: "read_file", content: "A", isError: false },
    { role: "toolResult", toolCallId: "c2", toolName: "list_files", content: "", isError: false },
    { role: "assistant", provider: "t", model: "m", stopReason: "toolUse", content: [{ type: "toolCall", id: "c3", name: "read_file", args: {} }] },
    { role: "toolResult", toolCallId: "c3", toolName: "read_file", content: "B", isError: true },
  ];
  const { s } = await run({ body: F.plainText }, { messages: history, maxTokens: 777 }, { compat: { requiresToolResultName: true } });
  const b = s.bodies[0];
  assert.deepEqual(b.messages, [
    { role: "system", content: "sys" },
    { role: "user", content: "do it" },
    { role: "assistant", content: "ok", tool_calls: [
      { id: "c1", type: "function", function: { name: "read_file", arguments: '{"path":"a"}' } },
      { id: "c2", type: "function", function: { name: "list_files", arguments: "{}" } } ] },
    { role: "tool", tool_call_id: "c1", content: "A", name: "read_file" },
    { role: "tool", tool_call_id: "c2", content: "(no output)", name: "list_files" },
    { role: "assistant", content: null, tool_calls: [{ id: "c3", type: "function", function: { name: "read_file", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "c3", content: "B", name: "read_file" },
  ]);
  assert.equal(b.max_completion_tokens, 777); // unknown host default
  assert.equal(b.parallel_tool_calls, true);
  assert.deepEqual(b.tools[0], { type: "function", function: { name: "read_file", description: "read", parameters: { type: "object" } } });
  assert.equal("store" in b, false);
  assert.equal("prompt_cache_key" in b, false);
});

test("requiresNonNullContent, no tools ⇒ no parallel_tool_calls, maxTokens 0 omitted, developer role", async () => {
  const history: Message[] = [
    { role: "user", content: "x" },
    { role: "assistant", provider: "t", model: "m", stopReason: "toolUse", content: [{ type: "toolCall", id: "c", name: "read_file", args: {} }] },
    { role: "toolResult", toolCallId: "c", toolName: "read_file", content: "r", isError: false },
  ];
  const { s } = await run({ body: F.plainText }, { messages: history, tools: [], maxTokens: 0 }, {
    compat: { requiresNonNullContent: true, supportsDeveloperRole: true, maxTokensField: "max_tokens" },
  });
  const b = s.bodies[0];
  assert.equal(b.messages[0].role, "developer");
  assert.equal(b.messages[2].content, "");
  assert.equal("parallel_tool_calls" in b, false);
  assert.equal("tools" in b, false);
  assert.equal("max_tokens" in b || "max_completion_tokens" in b, false);
});

test("cache markers per cacheFormat", async () => {
  const msgs: Message[] = [{ role: "user", content: "first" }, { role: "user", content: "last" }];
  const anth = await run({ body: F.plainText }, { messages: msgs }, { compat: { cacheFormat: "anthropic" }, sessionId: "S" });
  const m = anth.s.bodies[0].messages;
  assert.deepEqual(m[0].content, [{ type: "text", text: "sys", cache_control: { type: "ephemeral" } }]);
  assert.equal(m[1].content, "first");
  assert.deepEqual(m[2].content, [{ type: "text", text: "last", cache_control: { type: "ephemeral" } }]);
  assert.equal("prompt_cache_key" in anth.s.bodies[0], false);

  const side = await run({ body: F.plainText }, { messages: msgs, sideCall: true }, { compat: { cacheFormat: "anthropic" } });
  assert.equal(side.s.bodies[0].messages[0].content, "sys");

  const key = await run({ body: F.plainText }, { messages: msgs }, { compat: { cacheFormat: "openai-key" }, sessionId: "S" });
  assert.equal(key.s.bodies[0].prompt_cache_key, "S");
  assert.equal(key.s.bodies[0].messages[0].content, "sys");

  const none = await run({ body: F.plainText }, { messages: msgs }, { sessionId: "S" });
  assert.equal("prompt_cache_key" in none.s.bodies[0], false);
  assert.equal(none.s.bodies[0].messages[2].content, "last");
});

test("no usage chunk ⇒ chars/4 estimate", async () => {
  const { msg } = await run({ body: F.noUsage });
  assert.ok(msg.usage!.input > 0);
  assert.equal(msg.usage!.output, 3); // "twelve chars" = 12 chars
});

test("429 with Retry-After seconds and date; quota 429 is plain ProviderError", async () => {
  const e = await fail({ status: 429, headers: { "retry-after": "7" }, body: '{"error":{"message":"slow down"}}' });
  assert.ok(e instanceof RateLimitError);
  assert.equal((e as RateLimitError).retryAfterMs, 7000);
  const e2 = await fail({ status: 429, headers: { "retry-after": new Date(Date.now() + 30_000).toUTCString() }, body: "{}" });
  const ms = (e2 as RateLimitError).retryAfterMs!;
  assert.ok(ms > 20_000 && ms <= 30_000, String(ms));
  const e3 = await fail({ status: 429, body: '{"error":{"message":"You exceeded your current quota","code":"insufficient_quota"}}' });
  assert.ok(!(e3 instanceof RateLimitError) && e3 instanceof ProviderError);
});

test("auth, 5xx, overflow, network errors", async () => {
  assert.ok((await fail({ status: 401, body: "{}" })) instanceof AuthError);
  assert.ok((await fail({ status: 403, body: "{}" })) instanceof AuthError);
  assert.ok((await fail({ status: 503, body: "down" })) instanceof TransientError);
  const o = await fail({ status: 400, body: '{"error":{"message":"This model\'s maximum context length is 8192 tokens. However, your messages resulted in 9000 tokens."}}' });
  assert.ok(o instanceof ContextOverflowError);
  const bad = await fail({ status: 400, body: '{"error":{"message":"bad param"}}' });
  assert.ok(bad instanceof ProviderError && !(bad instanceof TransientError));
  const net = await createChatProvider({ id: "t", baseUrl: "http://127.0.0.1:1/v1" })
    .stream(req(), () => {}).then(() => null, (e) => e);
  assert.ok(net instanceof TransientError);
});

test("isOverflowMessage", () => {
  for (const t of [
    "context length exceeded", "prompt is too long: 250000 tokens > 200000 maximum", "Too many tokens in the request",
    "Trying to keep the first 4000 tokens when context the overflows. However, the model is loaded with context length of only 2048 tokens, which is not enough",
    "tokens to keep from the initial prompt is greater than the context length",
  ]) assert.ok(isOverflowMessage(t), t);
  for (const t of ["Rate limit reached for tokens per minute", "invalid api key", "insufficient_quota", ""]) assert.ok(!isOverflowMessage(t), t);
});

test("API key is masked in error messages", async () => {
  const key = "sk-secret-abcdef123456";
  const e = await fail({ status: 400, body: `{"error":{"message":"bad key ${key} and Bearer ${key}"}}` }, { apiKey: key });
  assert.ok(!e.message.includes(key), e.message);
  assert.match(e.message, /\*\*\*/);
  assert.ok(!maskSecrets("x".repeat(2000), []).includes("x".repeat(700)));
  // key is sent as a header
  const { s } = await run({ body: F.plainText }, {}, { apiKey: key, headers: { "x-title": "sprite" } });
  assert.equal(s.seenHeaders[0].authorization, `Bearer ${key}`);
  assert.equal(s.seenHeaders[0]["x-title"], "sprite");
});

test("abort propagates untouched", async () => {
  const ac = new AbortController();
  const s = await serve({ body: F.plainText, delayMs: 0 });
  ac.abort(new Error("stop it"));
  const e = await createChatProvider({ id: "t", baseUrl: s.url }).stream(req({ signal: ac.signal }), () => {}).then(() => null, (e) => e);
  s.close();
  assert.equal((e as Error).message, "stop it");
});

test("SSE reader: multi-line data, comments, CRLF, idle stall", async () => {
  const mk = (parts: string[], hang = false) =>
    new Response(new ReadableStream({
      start(c) { for (const p of parts) c.enqueue(new TextEncoder().encode(p)); if (!hang) c.close(); },
    }));
  const out: string[] = [];
  for await (const d of readSse(mk([": hi\r\ndata: a\r\ndata: b\r", "\n\r\ndata:c\n\n", "data: [DONE]\n\ndata: no\n\n"]))) out.push(d);
  assert.deepEqual(out, ["a\nb", "c"]);
  await assert.rejects(async () => { for await (const _ of readSse(mk(["data: 1\n\n"], true), { idleMs: 30 })); }, TransientError);
});

test("assembler: late id, index reuse, empty args, length with half-cap", () => {
  const a = new ToolCallAssembler();
  a.push({ index: 0, name: "x", args: '{"a"' });
  a.push({ index: 0, id: "late", args: ":1}" });
  a.push({ index: 0, id: "second", name: "y" }); // index reused
  const r = a.finish({ finishReason: "tool_calls", maxTokens: 100 });
  assert.deepEqual(r.calls.map((c) => [c.id, c.name, c.args]), [["late", "x", { a: 1 }], ["second", "y", {}]]);
  assert.equal(r.truncated, false);
  const b = new ToolCallAssembler();
  b.push({ index: 0, id: "i", name: "x", args: "{bad" });
  const rb = b.finish({ finishReason: "tool_calls", outputTokens: 60, maxTokens: 100 });
  assert.equal(rb.truncated, true);
  assert.ok(rb.calls[0].argsError);
  const c = new ToolCallAssembler();
  c.push({ index: 0, id: "i", name: "x", args: "{bad}" });
  const rc = c.finish({ finishReason: "tool_calls", outputTokens: 5, maxTokens: 100 });
  assert.equal(rc.truncated, false);
  assert.ok(rc.calls[0].argsError);
});

test("text-emitted tool calls hook is called only without native calls", async () => {
  // extractTextToolCalls is a no-op stub until the P2-b track merges; this just
  // checks the plain-text path stays intact and a native call is untouched.
  const { msg } = await run({ body: F.oneToolCall });
  assert.equal(msg.content.filter((b) => b.type === "toolCall").length, 1);
});

test("detectCompat", () => {
  assert.deepEqual(detectCompat("https://api.openai.com/v1", "gpt-5").cacheFormat, "openai-key");
  assert.equal(detectCompat("https://api.openai.com/v1", "gpt-5").supportsDeveloperRole, true);
  assert.equal(detectCompat("https://api.openai.com/v1", "gpt-4o").supportsDeveloperRole, false);
  assert.equal(detectCompat("https://openrouter.ai/api/v1", "anthropic/claude-x").cacheFormat, "anthropic");
  assert.equal(detectCompat("https://openrouter.ai/api/v1", "openai/gpt-x").cacheFormat, "none");
  assert.equal(detectCompat("http://localhost:1234/v1", "m").maxTokensField, "max_tokens");
  assert.equal(detectCompat("http://127.0.0.1:11434/v1", "m").maxTokensField, "max_tokens");
  assert.equal(detectCompat("https://api.deepseek.com/v1", "m").reasoningField, "reasoning_content");
  assert.equal(detectCompat("https://api.together.xyz/v1", "m").maxTokensField, "max_tokens");
  assert.equal(detectCompat("https://example.com/v1", "m").maxTokensField, "max_completion_tokens");
  assert.equal(detectCompat("http://localhost:1234/v1", "m", { maxTokensField: "max_completion_tokens" }).maxTokensField, "max_completion_tokens");
});

test("assembler: a server that repeats one id across calls gets distinct ids", async () => {
  const { ToolCallAssembler } = await import("./assemble.js");
  const a = new ToolCallAssembler();
  a.push({ index: 0, id: "call_0", name: "read_file", args: '{"path":"a"}' });
  a.push({ index: 1, id: "call_0", name: "read_file", args: '{"path":"b"}' });
  const { calls } = a.finish({ finishReason: "tool_calls", maxTokens: 1000 });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].id, "call_0");
  assert.notEqual(calls[1].id, "call_0");
  assert.deepEqual(calls.map((c) => c.args.path), ["a", "b"]);
});

test("in-stream error codes: string client codes are not retried as transient", async () => {
  const { streamErrorStatus, classify } = await import("./http.js");
  const { TransientError, RateLimitError, ContextOverflowError } = await import("./errors.js");
  assert.equal(streamErrorStatus({ code: "invalid_request_error" }), 400);
  assert.ok(!(classify(streamErrorStatus({ code: "invalid_request_error" }), "bad tool schema") instanceof TransientError));
  assert.ok(classify(streamErrorStatus({ code: "rate_limit_exceeded" }), "slow down") instanceof RateLimitError);
  assert.ok(classify(streamErrorStatus({ code: "server_error" }), "oops") instanceof TransientError);
  assert.ok(classify(streamErrorStatus({}), "upstream dropped") instanceof TransientError);
  assert.ok(classify(streamErrorStatus({ code: "context_length_exceeded" }), "maximum context length exceeded") instanceof ContextOverflowError);
  assert.equal(streamErrorStatus({ code: 502 }), 502);
});
