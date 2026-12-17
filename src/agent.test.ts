import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expandFileMentions, runTurn } from "./agent.js";
import { headlessContext } from "./tools.js";
import { RateLimitError, ProviderError } from "./providers/errors.js";
import { compactHistory } from "./compact.js";
import { classifyCommand } from "./classify.js";
import type { Provider, StreamRequest } from "./providers/types.js";
import type { AssistantMessage } from "./types.js";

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

describe("compactHistory / classifyCommand via the provider seam", () => {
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

  test("compactHistory sends max 4000 tokens, the compact prompt, no tools", async () => {
    seen.length = 0;
    const out = await compactHistory({ provider: answer("SUMMARY"), model: "m1" }, [
      { role: "user", content: "hi" },
    ]);
    assert.equal(seen[0].model, "m1");
    assert.equal(seen[0].maxTokens, 4000);
    assert.match(seen[0].system, /^Summarize this coding session/);
    assert.deepEqual(seen[0].tools, []);
    assert.match(String(out[0].content), /SUMMARY/);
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
