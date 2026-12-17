import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { buildBody, createResponsesProvider, toResponsesInput, type ResponsesProviderOptions } from "./openai-responses.js";
import { AuthError, ContextOverflowError, ProviderError, RateLimitError, TransientError } from "./errors.js";
import type { AssistantMessage, Message, ToolDef } from "../types.js";
import type { StreamEvent, StreamRequest } from "./types.js";
import * as F from "./__fixtures__/responses/streams.js";

type Reply = { status?: number; headers?: Record<string, string>; body: string | unknown[] };

async function serve(reply: Reply | ((body: any) => Reply)) {
  const bodies: any[] = [];
  const seen: http.IncomingHttpHeaders[] = [];
  const urls: string[] = [];
  const srv = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const body = JSON.parse(raw || "{}");
      bodies.push(body);
      seen.push(req.headers);
      urls.push(req.url ?? "");
      const r = typeof reply === "function" ? reply(body) : reply;
      const isSse = Array.isArray(r.body);
      res.writeHead(r.status ?? 200, { "content-type": isSse ? "text/event-stream" : "application/json", ...r.headers });
      if (isSse) {
        for (const c of r.body as unknown[]) {
          const o = c as { type?: string };
          res.write(`event: ${o?.type ?? "x"}\ndata: ${typeof c === "string" ? c : JSON.stringify(c)}\n\n`);
        }
        res.end();
      } else res.end(r.body);
    });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/v1`;
  return { url, bodies, seen, urls, close: () => srv.close() };
}

const TOOLS: ToolDef[] = [
  { name: "read_file", description: "read", parameters: { type: "object", properties: { path: { type: "string" } } } },
  { name: "list_files", description: "list", parameters: { type: "object" } },
];
const req = (over: Partial<StreamRequest> = {}): StreamRequest => ({
  model: "gpt-5.4",
  system: "sys",
  messages: [{ role: "user", content: "hi" }],
  tools: TOOLS,
  maxTokens: 1000,
  ...over,
});

async function run(reply: Reply | ((b: any) => Reply), r: Partial<StreamRequest> = {}, o: Partial<ResponsesProviderOptions> = {}) {
  const s = await serve(reply);
  const events: StreamEvent[] = [];
  try {
    const p = createResponsesProvider({ id: "oa", baseUrl: s.url, ...o });
    const msg = await p.stream(req(r), (e) => events.push(e));
    return { msg, events, s };
  } finally {
    s.close();
  }
}
const fail = async (reply: Reply, o: Partial<ResponsesProviderOptions> = {}) => {
  const s = await serve(reply);
  try {
    return await createResponsesProvider({ id: "oa", baseUrl: s.url, ...o })
      .stream(req(), () => {})
      .then(() => assert.fail("expected rejection"), (e) => e as Error);
  } finally {
    s.close();
  }
};

test("plain text streams deltas, hits /responses, usage splits cached tokens", async () => {
  const { msg, events, s } = await run({ body: F.plainText });
  assert.deepEqual(msg.content, [{ type: "text", text: "Hello" }]);
  assert.deepEqual(events, [{ type: "text", delta: "Hel" }, { type: "text", delta: "lo" }]);
  assert.equal(msg.stopReason, "stop");
  assert.equal(msg.provider, "oa");
  assert.deepEqual(msg.usage, { input: 40, output: 7, cacheRead: 60, cacheWrite: 0 });
  assert.equal(s.urls[0], "/v1/responses");
});

test("one function call: parsed from the completed item", async () => {
  const { msg } = await run({ body: F.oneCall });
  assert.deepEqual(msg.content, [{ type: "toolCall", id: "call_1", name: "read_file", args: { path: "a.ts" } }]);
  assert.equal(msg.stopReason, "toolUse");
});

test("two function calls keep order with preceding text", async () => {
  const { msg } = await run({ body: F.twoCalls });
  assert.deepEqual(msg.content.map((b) => b.type), ["text", "toolCall", "toolCall"]);
  assert.deepEqual((msg.content[2] as any).args, { path: "." });
  assert.equal(msg.stopReason, "toolUse");
});

test("bad call arguments set argsError", async () => {
  const { msg } = await run({ body: F.badArgs });
  const c = msg.content[0] as any;
  assert.deepEqual(c.args, {});
  assert.match(c.argsError, /not valid JSON/);
});

test("reasoning item: summary streams as thinking; whole item stored in signature", async () => {
  const { msg, events } = await run({ body: F.reasoningThenCall });
  assert.deepEqual(events.map((e) => e.type), ["thinking", "thinking", "thinking"]);
  assert.equal(events.map((e) => e.delta).join(""), "Plan A.\n\nThen B.");
  const t = msg.content[0] as any;
  assert.equal(t.type, "thinking");
  assert.equal(t.text, "Plan A.\n\nThen B.");
  assert.deepEqual(JSON.parse(t.signature), { f: "responses-reasoning", item: F.reasoningItem });
});

test("reasoning item round-trips unmodified, in position, on the next request", async () => {
  const first = await run({ body: F.reasoningThenCall });
  const history: Message[] = [
    { role: "user", content: "go" },
    first.msg,
    { role: "toolResult", toolCallId: "call_1", toolName: "read_file", content: "file text", isError: false },
  ];
  const { s } = await run({ body: F.plainText }, { messages: history });
  assert.deepEqual(s.bodies[0].input, [
    { role: "user", content: [{ type: "input_text", text: "go" }] },
    F.reasoningItem,
    { type: "function_call", call_id: "call_1", name: "read_file", arguments: '{"path":"a.ts"}', status: "completed" },
    { type: "function_call_output", call_id: "call_1", output: "file text" },
  ]);
  assert.deepEqual(s.bodies[0].input[1], F.reasoningItem); // byte-identical incl. encrypted_content
});

test("incomplete for max_output_tokens → stopReason length, content kept", async () => {
  const { msg } = await run({ body: F.incompleteMax });
  assert.equal(msg.stopReason, "length");
  assert.deepEqual(msg.content, [{ type: "text", text: "Partial ans" }]);
  assert.equal(msg.usage?.output, 1000);
});

test("incomplete for content_filter is a ProviderError", async () => {
  const e = await fail({ body: F.incompleteFilter });
  assert.ok(e instanceof ProviderError && /content_filter/.test(e.message));
});

test("response.failed → typed errors by code", async () => {
  const rl = await fail({ body: F.failed({ code: "rate_limit_exceeded", message: "slow down" }) });
  assert.ok(rl instanceof RateLimitError);
  const q = await fail({ body: F.failed({ code: "insufficient_quota", message: "You exceeded your current quota" }) });
  assert.ok(q instanceof ProviderError && !(q instanceof RateLimitError));
  const srv = await fail({ body: F.failed({ code: "server_error", message: "oops" }) });
  assert.ok(srv instanceof TransientError);
  const bad = await fail({ body: F.failed({ code: "invalid_prompt", message: "nope" }) });
  assert.ok(bad instanceof ProviderError && !(bad instanceof TransientError));
  const ov = await fail({ body: F.failed({ code: "context_length_exceeded", message: "Your input exceeds the context window of this model" }) });
  assert.ok(ov instanceof ContextOverflowError);
});

test("error event (top-level and nested shapes)", async () => {
  const a = await fail({ body: F.errorEvent({ code: "server_is_overloaded", message: "busy" }) });
  assert.ok(a instanceof TransientError);
  const s = await serve({ body: [{ type: "error", error: { code: "rate_limit_exceeded", message: "rl" } }] });
  const b = await createResponsesProvider({ id: "oa", baseUrl: s.url }).stream(req(), () => {}).then(() => null, (e) => e);
  s.close();
  assert.ok(b instanceof RateLimitError);
});

test("stream ending before a terminal event is transient", async () => {
  assert.ok((await fail({ body: F.noTerminal })) instanceof TransientError);
});

test("HTTP 429 carries Retry-After; quota 429 does not retry", async () => {
  const e = await fail({ status: 429, headers: { "retry-after": "7" }, body: JSON.stringify({ error: { message: "Rate limit reached", code: "rate_limit_exceeded" } }) });
  assert.ok(e instanceof RateLimitError);
  assert.equal((e as RateLimitError).retryAfterMs, 7000);
  const q = await fail({ status: 429, body: JSON.stringify({ error: { message: "You exceeded your current quota", code: "insufficient_quota" } }) });
  assert.ok(q instanceof ProviderError && !(q instanceof RateLimitError));
});

test("HTTP 401 → AuthError, 503 → TransientError, overflow → ContextOverflowError", async () => {
  assert.ok((await fail({ status: 401, body: JSON.stringify({ error: { message: "bad key" } }) })) instanceof AuthError);
  assert.ok((await fail({ status: 503, body: "down" })) instanceof TransientError);
  const o = await fail({ status: 400, body: JSON.stringify({ error: { message: "This model's maximum context length is 128000 tokens", code: "context_length_exceeded" } }) });
  assert.ok(o instanceof ContextOverflowError);
});

test("keys are masked in every error text, and sent as bearer", async () => {
  const key = "sk-proj-SECRETSECRETSECRET1234";
  const s = await serve({ status: 400, body: JSON.stringify({ error: { message: `bad request for ${key}` } }) });
  const e = await createResponsesProvider({ id: "oa", baseUrl: s.url, apiKey: key, headers: { "x-org": "org-secret-value" } })
    .stream(req(), () => {})
    .then(() => null, (x) => x as Error);
  s.close();
  assert.equal(s.seen[0].authorization, `Bearer ${key}`);
  assert.equal(s.seen[0]["x-org"], "org-secret-value");
  assert.ok(e && !e.message.includes(key));
  // event-level errors too
  const s2 = await serve({ body: F.failed({ code: "server_error", message: `leaked ${key}` }) });
  const e2 = await createResponsesProvider({ id: "oa", baseUrl: s2.url, apiKey: key }).stream(req(), () => {}).then(() => null, (x) => x as Error);
  s2.close();
  assert.ok(e2 && !e2.message.includes(key) && e2.message.includes("***"));
});

test("idle stall surfaces as TransientError", async () => {
  const srv = http.createServer((_q, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write('data: {"type":"response.created","response":{}}\n\n'); // then silence
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/v1`;
  try {
    const e = await createResponsesProvider({ id: "oa", baseUrl: url, idleTimeoutMs: 80 }).stream(req(), () => {}).then(() => null, (x) => x);
    assert.ok(e instanceof TransientError && /stalled/.test(e.message));
  } finally {
    srv.closeAllConnections();
    srv.close();
  }
});

test("request body: multi-turn mapping", () => {
  const assistant: AssistantMessage = {
    role: "assistant",
    provider: "oa",
    model: "gpt-5.4",
    stopReason: "toolUse",
    content: [
      { type: "thinking", text: "chat-style", signature: JSON.stringify({ f: "reasoning" }) }, // other provider: dropped
      { type: "thinking", text: "x", signature: JSON.stringify({ f: "responses-reasoning", item: F.reasoningItem }) },
      { type: "text", text: "Let me look." },
      { type: "toolCall", id: "call_9", name: "read_file", args: { path: "b" } },
    ],
  };
  const dangling: AssistantMessage = {
    ...assistant,
    stopReason: "stop",
    content: [{ type: "thinking", text: "", signature: JSON.stringify({ f: "responses-reasoning", item: F.reasoningItem }) }],
  };
  const input = toResponsesInput([
    { role: "user", content: "q1" },
    assistant,
    { role: "toolResult", toolCallId: "call_9", toolName: "read_file", content: "", isError: true },
    dangling,
    { role: "user", content: "q2" },
  ]);
  assert.deepEqual(input, [
    { role: "user", content: [{ type: "input_text", text: "q1" }] },
    F.reasoningItem,
    { type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Let me look.", annotations: [] }] },
    { type: "function_call", call_id: "call_9", name: "read_file", arguments: '{"path":"b"}', status: "completed" },
    { type: "function_call_output", call_id: "call_9", output: "(no output)" },
    { role: "user", content: [{ type: "input_text", text: "q2" }] },
  ]);
});

test("body always has store:false + include, never previous_response_id", async () => {
  for (const r of [req(), req({ model: "gpt-4.1", sideCall: true, tools: [] })]) {
    const b = buildBody(r, { sessionId: "sess" });
    assert.equal(b.store, false);
    assert.deepEqual(b.include, ["reasoning.encrypted_content"]);
    assert.equal("previous_response_id" in b, false);
    assert.equal(b.stream, true);
    assert.equal(b.max_output_tokens, 1000);
  }
  const { s } = await run({ body: F.plainText });
  assert.equal(s.bodies[0].store, false);
  assert.equal("previous_response_id" in s.bodies[0], false);
});

test("body: instructions, strict:false tools, reasoning summary, cache key", () => {
  const b = buildBody(req(), { sessionId: "sess" });
  assert.equal(b.instructions, "sys");
  assert.equal("messages" in b, false);
  assert.deepEqual(b.tools[0], { type: "function", name: "read_file", description: "read", parameters: TOOLS[0].parameters, strict: false });
  assert.deepEqual(b.reasoning, { summary: "auto" });
  assert.equal(b.prompt_cache_key, "sess");
  const side = buildBody(req({ sideCall: true }), { sessionId: "sess" });
  assert.equal("reasoning" in side, false);
  assert.equal("prompt_cache_key" in side, false);
  assert.equal("reasoning" in buildBody(req({ model: "gpt-4.1" }), {}), false);
  assert.ok("reasoning" in buildBody(req({ model: "openai/o3-mini" }), {}));
  assert.equal("prompt_cache_key" in buildBody(req(), {}), false);
});

test("history is normalized: another provider's reasoning item is not replayed", async () => {
  const sig = JSON.stringify({ f: "responses-reasoning", item: F.reasoningItem });
  const history: Message[] = [
    { role: "user", content: "q" },
    {
      role: "assistant",
      provider: "azure", // a different Responses-type provider
      model: "x",
      stopReason: "stop",
      content: [
        { type: "thinking", text: "", signature: sig },
        { type: "text", text: "a" },
      ],
    },
    { role: "user", content: "next" },
  ];
  const { s } = await run({ body: F.plainText }, { messages: history });
  const input = JSON.stringify(s.bodies[0].input);
  assert.ok(!input.includes('"type":"reasoning"'), "foreign reasoning item must be dropped");
  assert.ok(input.includes('"a"'), "the text is kept");
});
