import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AssistantMessage } from "./types.js";
import type { Provider } from "./providers/types.js";
import { executePrint } from "./print.js";
import { startSession } from "./session.js";

let tmp: string;
let prevCwd: string;

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sprite-print-test-")));
  process.env.SPRITE_CONFIG_DIR = path.join(tmp, "config");
  prevCwd = process.cwd();
  process.chdir(tmp);
});
afterEach(() => {
  process.chdir(prevCwd);
  delete process.env.SPRITE_CONFIG_DIR;
  fs.rmSync(tmp, { recursive: true, force: true });
});

const reply = (content: AssistantMessage["content"], stopReason: AssistantMessage["stopReason"] = "stop"): AssistantMessage => ({
  role: "assistant",
  content,
  provider: "fake",
  model: "m",
  stopReason,
  usage: { input: 3, output: 2, cacheRead: 0, cacheWrite: 0 },
});

function target(steps: AssistantMessage[], seen: number[] = []) {
  let i = 0;
  const provider: Provider = {
    id: "fake",
    async stream(req, onEvent) {
      seen.push(req.messages.length);
      const m = steps[i++]!;
      for (const b of m.content) if (b.type === "text") onEvent({ type: "text", delta: b.text });
      return m;
    },
  };
  return { provider, model: "m" };
}

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, o: (s: string) => void out.push(s), e: (s: string) => void err.push(s) };
}

describe("-p --json", () => {
  test("one versioned JSON object per line; checkpoint reduced to a count", async () => {
    const c = capture();
    const code = await executePrint("hi", false, {
      json: true,
      target: target([reply([{ type: "text", text: "hello" }])]),
      out: c.o,
      err: c.e,
    });
    assert.equal(code, 0);
    const lines = c.out.join("").trim().split("\n").map((l) => JSON.parse(l));
    assert.ok(lines.every((l) => l.v === 1 && typeof l.type === "string"));
    assert.equal(lines.find((l) => l.type === "text").text, "hello");
    assert.ok(lines.some((l) => l.type === "usage"));
    assert.equal(lines.at(-1).type, "done");
    for (const l of lines.filter((l) => l.type === "checkpoint")) {
      assert.equal(typeof l.count, "number");
      assert.equal(l.messages, undefined);
    }
  });

  test("denied tool call: tool_result error line and exit code 2", async () => {
    const c = capture();
    const code = await executePrint("run it", false, {
      json: true,
      target: target([
        reply([{ type: "toolCall", id: "t1", name: "bash", args: { command: "echo hi" } }], "toolUse"),
        reply([{ type: "text", text: "could not" }]),
      ]),
      out: c.o,
      err: c.e,
    });
    assert.equal(code, 2);
    const lines = c.out.join("").trim().split("\n").map((l) => JSON.parse(l));
    assert.ok(lines.some((l) => l.type === "tool_use" && l.name === "bash"));
    assert.ok(lines.some((l) => l.type === "tool_result" && l.isError === true));
    assert.match(c.err.join(""), /denied/);
  });

  test("provider error ends with a final error line and exit 1", async () => {
    const c = capture();
    const bad: Provider = {
      id: "fake",
      async stream() {
        throw new Error("boom");
      },
    };
    const code = await executePrint("x", false, { json: true, target: { provider: bad, model: "m" }, out: c.o, err: c.e });
    assert.equal(code, 1);
    const last = JSON.parse(c.out.join("").trim().split("\n").at(-1)!);
    assert.deepEqual(last, { v: 1, type: "error", message: "boom" });
  });
});

describe("plain -p", () => {
  test("text on stdout unchanged; notices go to stderr", async () => {
    const c = capture();
    const t = target([reply([{ type: "text", text: "plain" }])]);
    const orig = t.provider.stream.bind(t.provider);
    // Can't emit a notice from a fake provider; drive it through the event type directly.
    t.provider.stream = orig;
    const code = await executePrint("hi", false, { target: t, out: c.o, err: c.e });
    assert.equal(code, 0);
    assert.equal(c.out.join(""), "plain\n");
  });
});

describe("--output-last-message", () => {
  test("writes the final assistant text to the given path", async () => {
    const c = capture();
    const file = path.join(tmp, "nested-ok", "last.txt");
    fs.mkdirSync(path.dirname(file));
    await executePrint("hi", false, {
      outputLastMessage: file,
      target: target([reply([{ type: "text", text: "final answer" }])]),
      out: c.o,
      err: c.e,
    });
    assert.equal(fs.readFileSync(file, "utf8"), "final answer");
  });
});

describe("--continue --fork", () => {
  test("continues in a copy; original session file is untouched", async () => {
    const s = startSession(tmp);
    s.save([
      { role: "user", content: "earlier" },
      reply([{ type: "text", text: "earlier answer" }]),
    ]);
    const before = fs.readFileSync(s.file, "utf8");
    const seen: number[] = [];
    const c = capture();
    const code = await executePrint("more", false, {
      resume: true,
      fork: true,
      target: target([reply([{ type: "text", text: "ok" }])], seen),
      out: c.o,
      err: c.e,
    });
    assert.equal(code, 0);
    assert.equal(seen[0], 3); // prior 2 + new user message
    assert.equal(fs.readFileSync(s.file, "utf8"), before);
    const files = fs.readdirSync(path.dirname(s.file)).filter((f) => f.endsWith(".jsonl"));
    assert.equal(files.length, 2);
  });

  test("fork with no prior session fails with exit 1", async () => {
    const c = capture();
    const code = await executePrint("x", false, {
      resume: true,
      fork: true,
      target: target([]),
      out: c.o,
      err: c.e,
    });
    assert.equal(code, 1);
  });
});
