import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Message } from "./types.js";
import {
  startSession,
  loadLastSession,
  notesPath,
  loadNotes,
  appendNote,
  sanitizeNote,
} from "./session.js";

let tmp: string;
let cwd: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sprite-session-test-"));
  // Point the config dir at the sandbox so nothing touches ~/.config/sprite.
  process.env.SPRITE_CONFIG_DIR = path.join(tmp, "config");
  cwd = path.join(tmp, "project");
  fs.mkdirSync(cwd, { recursive: true });
});

afterEach(() => {
  delete process.env.SPRITE_CONFIG_DIR;
  fs.rmSync(tmp, { recursive: true, force: true });
});

const asst = (text: string): Message => ({
  role: "assistant",
  content: [{ type: "text", text }],
  provider: "anthropic",
  model: "m",
  stopReason: "stop",
});

describe("startSession / loadLastSession", () => {
  test("save() round-trips history through JSONL", () => {
    const sess = startSession(cwd);
    const history: Message[] = [
      { role: "user", content: "hi" },
      asst("hello"),
    ];
    sess.save(history);
    assert.ok(fs.existsSync(sess.file));
    assert.deepEqual(loadLastSession(cwd), history);
  });

  test("session files live under SPRITE_CONFIG_DIR, not ~/.config", () => {
    const sess = startSession(cwd);
    sess.save([{ role: "user", content: "x" }]);
    assert.ok(sess.file.startsWith(process.env.SPRITE_CONFIG_DIR!));
  });

  test("returns [] when no sessions exist", () => {
    assert.deepEqual(loadLastSession(cwd), []);
  });

  test("returns [] on corrupt JSONL", () => {
    const sess = startSession(cwd);
    fs.writeFileSync(sess.file, "not json\n{also not json\n");
    assert.deepEqual(loadLastSession(cwd), []);
  });

  test("closes an interrupted turn ending on tool results", () => {
    const sess = startSession(cwd);
    sess.save([
      { role: "user", content: "do it" },
      {
        role: "assistant",
        content: [{ type: "toolCall", id: "t1", name: "bash", args: {} }],
        provider: "anthropic",
        model: "m",
        stopReason: "toolUse",
      },
      { role: "toolResult", toolCallId: "t1", toolName: "bash", content: "ok", isError: false },
    ]);
    const loaded = loadLastSession(cwd);
    assert.equal(loaded.length, 4);
    const tail = loaded[loaded.length - 1];
    assert.equal(tail.role, "assistant");
    assert.match(JSON.stringify(tail.content), /interrupted mid-turn/);
  });

  test("does not append a closer when the turn ended cleanly", () => {
    const sess = startSession(cwd);
    sess.save([
      { role: "user", content: "hi" },
      asst("done"),
    ]);
    assert.equal(loadLastSession(cwd).length, 2);
  });

  test("prunes old sessions beyond the cap", () => {
    const first = startSession(cwd);
    const dir = path.dirname(first.file);
    // Seed 25 fake sessions with sortable names older than anything real.
    for (let i = 0; i < 25; i++) {
      fs.writeFileSync(
        path.join(dir, `2000-01-01T00-00-${String(i).padStart(2, "0")}.jsonl`),
        JSON.stringify({ role: "user", content: `old ${i}` }) + "\n",
      );
    }
    startSession(cwd); // triggers pruning
    const left = fs.readdirSync(dir).filter((f) => f.endsWith(".jsonl"));
    assert.ok(left.length <= 20, `expected <=20 sessions, got ${left.length}`);
  });

  test("sessions are keyed per-cwd", () => {
    const other = path.join(tmp, "other-project");
    fs.mkdirSync(other, { recursive: true });
    startSession(cwd).save([{ role: "user", content: "project A" }]);
    startSession(other).save([{ role: "user", content: "project B" }]);
    assert.deepEqual(loadLastSession(cwd), [{ role: "user", content: "project A" }]);
    assert.deepEqual(loadLastSession(other), [{ role: "user", content: "project B" }]);
  });
});

describe("session file format", () => {
  test("new files start with a {\"v\":2} header and append only deltas", () => {
    const sess = startSession(cwd);
    sess.save([{ role: "user", content: "a" }]);
    sess.save([{ role: "user", content: "a" }, asst("b")]);
    const lines = fs.readFileSync(sess.file, "utf8").trim().split("\n");
    assert.equal(lines[0], '{"v":2}');
    assert.equal(lines.length, 3);
    assert.equal(loadLastSession(cwd).length, 2);
  });
});

describe("legacy (v1, Anthropic-shaped) sessions", () => {
  // A realistic pre-refactor file: string user turn, thinking + text + two
  // tool_use blocks, a tool_result batch (one error), a final answer, a second
  // user turn, and the old interrupted-turn closer (string assistant content).
  const legacy = [
    { role: "user", content: "what files are here?" },
    {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "list it", signature: "SIG==" },
        { type: "redacted_thinking", data: "BLOB==" },
        { type: "text", text: "Looking.", citations: null },
        { type: "tool_use", id: "toolu_1", name: "list_files", input: { path: "." } },
        { type: "tool_use", id: "toolu_2", name: "read_file", input: { path: "nope" } },
      ],
    },
    {
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: "toolu_1", content: "a.txt" },
        { type: "tool_result", tool_use_id: "toolu_2", content: "ENOENT", is_error: true },
      ],
    },
    { role: "assistant", content: [{ type: "text", text: "Found a.txt." }] },
    { role: "user", content: [{ type: "text", text: "part one" }, { type: "text", text: "part two" }] },
    { role: "assistant", content: "(session was interrupted mid-turn and resumed)" },
  ];

  test("converts to neutral messages", () => {
    const sess = startSession(cwd);
    fs.writeFileSync(sess.file, legacy.map((m) => JSON.stringify(m)).join("\n") + "\n");
    const out = loadLastSession(cwd);
    assert.deepEqual(out[0], { role: "user", content: "what files are here?" });
    assert.deepEqual(out[1], {
      role: "assistant",
      content: [
        { type: "thinking", text: "list it", signature: "SIG==" },
        { type: "thinking", text: "", signature: "BLOB==", redacted: true },
        { type: "text", text: "Looking." },
        { type: "toolCall", id: "toolu_1", name: "list_files", args: { path: "." } },
        { type: "toolCall", id: "toolu_2", name: "read_file", args: { path: "nope" } },
      ],
      provider: "anthropic",
      model: "unknown",
      stopReason: "toolUse",
    });
    assert.deepEqual(out[2], {
      role: "toolResult", toolCallId: "toolu_1", toolName: "list_files", content: "a.txt", isError: false,
    });
    assert.deepEqual(out[3], {
      role: "toolResult", toolCallId: "toolu_2", toolName: "read_file", content: "ENOENT", isError: true,
    });
    assert.equal((out[4] as { stopReason: string }).stopReason, "stop");
    assert.deepEqual(out[5], { role: "user", content: "part one\npart two" });
    assert.deepEqual((out[6] as { content: unknown }).content, [
      { type: "text", text: "(session was interrupted mid-turn and resumed)" },
    ]);
    assert.equal(out.length, 7);
  });

  test("a legacy file ending on a tool_result batch gets the interrupted closer", () => {
    const sess = startSession(cwd);
    fs.writeFileSync(sess.file, legacy.slice(0, 3).map((m) => JSON.stringify(m)).join("\n") + "\n");
    const out = loadLastSession(cwd);
    assert.equal(out.length, 5);
    assert.equal(out[4].role, "assistant");
  });

  test("resuming then saving writes a v2 file", () => {
    const old = startSession(cwd);
    fs.writeFileSync(old.file, legacy.map((m) => JSON.stringify(m)).join("\n") + "\n");
    const loaded = loadLastSession(cwd);
    const next = startSession(cwd);
    next.save(loaded);
    assert.deepEqual(loadLastSession(cwd), loaded);
  });
});

describe("notes", () => {
  test("notesPath is under the config dir and keyed by cwd", () => {
    const p = notesPath(cwd);
    assert.ok(p.startsWith(process.env.SPRITE_CONFIG_DIR!));
    assert.notEqual(p, notesPath(tmp));
  });

  test("loadNotes returns '' when absent", () => {
    assert.equal(loadNotes(cwd), "");
  });

  test("appendNote creates the file and loadNotes reads it back", () => {
    const file = appendNote("uses npm test, not jest", cwd);
    assert.equal(file, notesPath(cwd));
    assert.equal(loadNotes(cwd), "- uses npm test, not jest");
    appendNote("second note", cwd);
    assert.match(loadNotes(cwd), /second note/);
  });

  test("appendNote rejects notes that sanitize to empty", () => {
    assert.throws(() => appendNote("\x1b[2K\r", cwd));
  });
});

describe("sanitizeNote", () => {
  test("strips ANSI CSI sequences wholesale", () => {
    assert.equal(sanitizeNote("\x1b[31mred\x1b[0m text"), "red text");
  });

  test("replaces control chars and collapses whitespace", () => {
    assert.equal(sanitizeNote("a\rb\nc\td"), "a b c d");
  });

  test("caps length at 200", () => {
    assert.equal(sanitizeNote("x".repeat(300)).length, 200);
  });

  test("trims to empty for control-only input", () => {
    assert.equal(sanitizeNote("\x1b[2K\x07\r\n"), "");
  });
});

describe("forkLatestSession", () => {
  test("copies the latest session to a newer file and leaves the original alone", async () => {
    const { forkLatestSession } = await import("./session.js");
    const s = startSession(cwd);
    const msgs: Message[] = [{ role: "user", content: "hi" }];
    s.save(msgs);
    const before = fs.readFileSync(s.file, "utf8");
    const copy = forkLatestSession(cwd);
    assert.ok(copy && copy !== s.file);
    assert.equal(fs.readFileSync(copy, "utf8"), before);
    assert.equal(fs.readFileSync(s.file, "utf8"), before);
    assert.ok(path.basename(copy) > path.basename(s.file));
    assert.deepEqual(loadLastSession(cwd).slice(0, 1), msgs);
  });

  test("returns null when there is no session", async () => {
    const { forkLatestSession } = await import("./session.js");
    assert.equal(forkLatestSession(cwd), null);
  });
});
