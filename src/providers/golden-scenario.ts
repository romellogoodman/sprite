/**
 * Scenario driver for anthropic.test.ts. Runs as a child process with cwd set
 * to a throwaway git-root directory, because the tools pin their workspace at
 * module load. Starts a local server speaking canned Anthropic SSE, drives a
 * scripted conversation through runTurn, and prints every request body
 * (JSON array, normalised) to stdout.
 */
import fs from "node:fs";
import http from "node:http";
import { runTurn } from "../agent.js";
import { headlessContext } from "../tools.js";
import type { Message } from "../types.js";
import { resolveTarget } from "./index.js";

// --- canned SSE -------------------------------------------------------------

type Block =
  | { type: "thinking"; thinking: string; signature: string }
  | { type: "redacted_thinking"; data: string }
  | { type: "text"; text: string }
  | { type: "tool_use"; id: string; name: string; input: unknown };

function sse(blocks: Block[], stop: string): string {
  const out: string[] = [];
  const ev = (type: string, data: object) =>
    out.push(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  ev("message_start", {
    message: {
      id: "msg_1",
      type: "message",
      role: "assistant",
      model: "mock",
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 10, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    },
  });
  blocks.forEach((b, index) => {
    if (b.type === "thinking") {
      ev("content_block_start", { index, content_block: { type: "thinking", thinking: "", signature: "" } });
      ev("content_block_delta", { index, delta: { type: "thinking_delta", thinking: b.thinking.slice(0, 5) } });
      ev("content_block_delta", { index, delta: { type: "thinking_delta", thinking: b.thinking.slice(5) } });
      ev("content_block_delta", { index, delta: { type: "signature_delta", signature: b.signature } });
    } else if (b.type === "redacted_thinking") {
      ev("content_block_start", { index, content_block: { type: "redacted_thinking", data: b.data } });
    } else if (b.type === "text") {
      ev("content_block_start", { index, content_block: { type: "text", text: "" } });
      ev("content_block_delta", { index, delta: { type: "text_delta", text: b.text.slice(0, 4) } });
      ev("content_block_delta", { index, delta: { type: "text_delta", text: b.text.slice(4) } });
    } else {
      ev("content_block_start", { index, content_block: { type: "tool_use", id: b.id, name: b.name, input: {} } });
      const j = JSON.stringify(b.input);
      ev("content_block_delta", { index, delta: { type: "input_json_delta", partial_json: j.slice(0, 3) } });
      ev("content_block_delta", { index, delta: { type: "input_json_delta", partial_json: j.slice(3) } });
    }
    ev("content_block_stop", { index });
  });
  ev("message_delta", {
    delta: { stop_reason: stop, stop_sequence: null },
    usage: { output_tokens: 20 },
  });
  ev("message_stop", {});
  return out.join("");
}

const SCRIPT: string[] = [
  // turn 1, round 1: thinking → text → two parallel tool calls (one fails)
  sse(
    [
      { type: "thinking", thinking: "I should list the dir.", signature: "SIG_ONE==" },
      { type: "text", text: "Let me look." },
      { type: "tool_use", id: "toolu_A", name: "list_files", input: { path: "." } },
      { type: "tool_use", id: "toolu_B", name: "read_file", input: { path: "does-not-exist.txt" } },
    ],
    "tool_use",
  ),
  // turn 1, round 2
  sse([{ type: "text", text: "Found a.txt and sub/." }], "end_turn"),
  // turn 2, round 1: redacted thinking + thinking + tool call
  sse(
    [
      { type: "redacted_thinking", data: "REDACTED_BLOB==" },
      { type: "thinking", thinking: "Now the subdir.", signature: "SIG_TWO==" },
      { type: "tool_use", id: "toolu_C", name: "list_files", input: { path: "sub" } },
    ],
    "tool_use",
  ),
  // turn 2, round 2
  sse([{ type: "text", text: "sub/ has b.txt." }], "end_turn"),
  // turn 3 (non-thinking model)
  sse([{ type: "text", text: "You're welcome." }], "end_turn"),
];


function normalise(raw: string, cwd: string): unknown {
  const s = raw
    .split(JSON.stringify(cwd).slice(1, -1)).join("<CWD>")
    .replace(/Today's date: \d{4}-\d{2}-\d{2}/g, "Today's date: <DATE>");
  return JSON.parse(s);
}

const work = fs.realpathSync(process.cwd());
const bodies: string[] = [];
let n = 0;
const server = http.createServer((req, res) => {
  let data = "";
  req.on("data", (c) => (data += c));
  req.on("end", () => {
    bodies.push(data);
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(SCRIPT[n++]);
  });
});
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

const ctx = headlessContext();
const events: string[] = [];
// The one place that knows how to call the loop.
const drive = (history: Message[], msg: string) =>
  runTurn(
    resolveTarget(process.env.SPRITE_MODEL!, { apiKey: "sk-ant-test" }),
    history,
    msg,
    ctx,
    (e) => events.push(e.type),
  );

process.env.SPRITE_MODEL = "claude-opus-4-7";
let h = await drive([], "what files are here?");
h = await drive(h, "and in sub?");
process.env.SPRITE_MODEL = "claude-haiku-4-5";
h = await drive(h, "thanks");

if (n !== SCRIPT.length) throw new Error("not every scripted response was consumed");
if (!events.includes("tool_result") || !events.includes("done")) throw new Error("missing events");
server.close();
process.stdout.write(JSON.stringify(bodies.map((b) => normalise(b, work))));
