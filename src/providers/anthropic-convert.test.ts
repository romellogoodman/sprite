import { test, describe } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type Anthropic from "@anthropic-ai/sdk";
import { withCacheMarker, toAnthropicMessages, createAnthropicProvider } from "./anthropic.js";
import {
  AuthError,
  ContextOverflowError,
  ProviderError,
  RateLimitError,
  TransientError,
} from "./errors.js";
import type { Message } from "../types.js";

describe("withCacheMarker", () => {
  test("empty history passes through", () => {
    assert.deepEqual(withCacheMarker([]), []);
  });

  test("wraps string content into a cached text block", () => {
    const msgs: Anthropic.MessageParam[] = [{ role: "user", content: "hi" }];
    const out = withCacheMarker(msgs);
    assert.deepEqual(out[0].content, [
      { type: "text", text: "hi", cache_control: { type: "ephemeral" } },
    ]);
    // Original untouched.
    assert.equal(msgs[0].content, "hi");
  });

  test("marks only the final block of the final message", () => {
    const msgs: Anthropic.MessageParam[] = [
      { role: "user", content: "first" },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "a", content: "one" },
          { type: "tool_result", tool_use_id: "b", content: "two" },
        ],
      },
    ];
    const out = withCacheMarker(msgs);
    assert.equal(out[0].content, "first"); // earlier message untouched
    const blocks = out[1].content as Anthropic.ToolResultBlockParam[];
    assert.equal((blocks[0] as { cache_control?: unknown }).cache_control, undefined);
    assert.deepEqual((blocks[1] as { cache_control?: unknown }).cache_control, {
      type: "ephemeral",
    });
  });

  test("skips the marker when the tail block is thinking", () => {
    const msgs = [
      {
        role: "assistant",
        content: [{ type: "thinking", thinking: "hmm", signature: "s" }],
      },
    ] as Anthropic.MessageParam[];
    const out = withCacheMarker(msgs);
    const block = (out[0].content as unknown as Array<Record<string, unknown>>)[0];
    assert.equal(block.cache_control, undefined);
  });

  test("does not mutate the stored history", () => {
    const msgs: Anthropic.MessageParam[] = [
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "a", content: "x" }],
      },
    ];
    const snapshot = JSON.stringify(msgs);
    withCacheMarker(msgs);
    assert.equal(JSON.stringify(msgs), snapshot);
  });
});


describe("toAnthropicMessages", () => {
  test("groups consecutive toolResults into one user message; errors carry is_error", () => {
    const msgs: Message[] = [
      { role: "user", content: "go" },
      {
        role: "assistant",
        content: [
          { type: "thinking", text: "hm", signature: "S" },
          { type: "thinking", text: "", signature: "RED", redacted: true },
          { type: "thinking", text: "foreign, unsigned" },
          { type: "text", text: "ok" },
          { type: "toolCall", id: "a", name: "bash", args: { command: "ls" } },
          { type: "toolCall", id: "b", name: "bash", args: {} },
        ],
        provider: "anthropic",
        model: "m",
        stopReason: "toolUse",
      },
      { role: "toolResult", toolCallId: "a", toolName: "bash", content: "out", isError: false },
      { role: "toolResult", toolCallId: "b", toolName: "bash", content: "boom", isError: true },
    ];
    assert.deepEqual(toAnthropicMessages(msgs), [
      { role: "user", content: "go" },
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "hm", signature: "S" },
          { type: "redacted_thinking", data: "RED" },
          { type: "text", text: "ok" },
          { type: "tool_use", id: "a", name: "bash", input: { command: "ls" } },
          { type: "tool_use", id: "b", name: "bash", input: {} },
        ],
      },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "a", content: "out" },
          { type: "tool_result", tool_use_id: "b", content: "boom", is_error: true },
        ],
      },
    ]);
  });
});

describe("error mapping", () => {
  async function failWith(
    status: number,
    body: object,
    headers: Record<string, string> = {},
  ): Promise<unknown> {
    const server = http.createServer((_req, res) => {
      // x-should-retry: false stops the SDK's own retries so the test is fast.
      res.writeHead(status, { "content-type": "application/json", "x-should-retry": "false", ...headers });
      res.end(JSON.stringify(body));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const p = createAnthropicProvider({
        apiKey: "k",
        baseURL: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
      });
      await p.stream(
        { model: "claude-haiku-4-5", system: "s", messages: [{ role: "user", content: "x" }], tools: [], maxTokens: 10 },
        () => {},
      );
      return null;
    } catch (e) {
      return e;
    } finally {
      server.close();
    }
  }
  const err = (type: string, message: string) => ({ type: "error", error: { type, message } });

  test("429 → RateLimitError with retry-after seconds", async () => {
    const e = await failWith(429, err("rate_limit_error", "slow"), { "retry-after": "7" });
    assert.ok(e instanceof RateLimitError);
    assert.equal((e as RateLimitError).retryAfterMs, 7000);
    assert.equal((e as RateLimitError).status, 429);
  });
  test("401 → AuthError", async () => {
    assert.ok((await failWith(401, err("authentication_error", "no"))) instanceof AuthError);
  });
  test("529 and 500 → TransientError", async () => {
    assert.ok((await failWith(529, err("overloaded_error", "busy"))) instanceof TransientError);
    assert.ok((await failWith(500, err("api_error", "oops"))) instanceof TransientError);
  });
  test("400 prompt too long → ContextOverflowError", async () => {
    const e = await failWith(400, err("invalid_request_error", "prompt is too long: 250000 tokens > 200000 maximum"));
    assert.ok(e instanceof ContextOverflowError);
  });
  test("other 400 → plain ProviderError", async () => {
    const e = await failWith(400, err("invalid_request_error", "bad field"));
    assert.ok(e instanceof ProviderError && e.constructor === ProviderError);
  });
});

test("createAnthropicProvider stamps the configured provider name", async () => {
  const { createAnthropicProvider } = await import("./anthropic.js");
  assert.equal(createAnthropicProvider({ apiKey: "k" }).id, "anthropic");
  assert.equal(createAnthropicProvider({ apiKey: "k", id: "myproxy" }).id, "myproxy");
});
