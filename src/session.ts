import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import type { AssistantMessage, Message } from "./types.js";
import { configDir } from "./config.js";

function cwdSlug(cwd: string): string {
  const real = fs.realpathSync(cwd);
  const hash = crypto.createHash("sha256").update(real).digest("hex").slice(0, 12);
  return `${path.basename(real)}-${hash}`;
}

function sessionDir(cwd: string): string {
  return path.join(configDir(), "sessions", cwdSlug(cwd));
}

// --- per-project notes ---
// Lives in the user config dir, not the repo, so a cloned repo can't pre-seed
// it and edit_file (which refuses the config dir) can't reach it. Writes go
// through the save_note tool, which prompts for approval.

/** Path to this project's notes file. Keyed by absolute cwd like the bash allowlist. */
export function notesPath(cwd: string = process.cwd()): string {
  return path.join(configDir(), "notes", `${cwdSlug(cwd)}.md`);
}

/** Read this project's notes, or "" if none. */
export function loadNotes(cwd: string = process.cwd()): string {
  try {
    return fs.readFileSync(notesPath(cwd), "utf8").trim();
  } catch {
    return "";
  }
}

// Hard cap so a note stays a one-liner and can't quietly eat the context budget.
const NOTE_MAX = 200;

/**
 * Collapse a model-proposed note to one line of printable text. Strips ANSI
 * escape sequences and all C0/C1 control chars so what NoteConfirm renders is
 * byte-for-byte what lands in the file — a `\r` or `ESC[K` can't hide part of
 * the note from the approval prompt. The same function runs on the way to the
 * display and the way to disk, so there's one definition of "clean."
 */
export function sanitizeNote(raw: string): string {
  return raw
    // CSI sequences ("\x1b[...m", "\x1b[2K", …) removed wholesale so the
    // payload doesn't leave stray "[2K" garbage behind.
    .replace(/\x1b\[[0-9;:?<=>]*[!-/]*[@-~]/g, "")
    // Any remaining C0/C1 control char (lone ESC, CR, BS, DEL, 0x80-0x9f).
    .replace(/[\x00-\x1f\x7f-\x9f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, NOTE_MAX)
    .trim();
}

/** Append a note as a bullet line. Creates the file and its directory lazily. */
export function appendNote(note: string, cwd: string = process.cwd()): string {
  const clean = sanitizeNote(note);
  if (!clean) throw new Error("appendNote: note is empty after sanitization.");
  const file = notesPath(cwd);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.appendFileSync(file, `- ${clean}\n`, { mode: 0o600 });
  return file;
}

export type Session = {
  file: string;
  save: (history: Message[]) => void;
};

// Each /clear and each launch writes a new JSONL; without a cap the per-project
// directory grows forever. Keep a generous tail and drop the rest.
const KEEP_SESSIONS = 20;

function pruneSessions(dir: string): void {
  let files: string[];
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith(".jsonl")).sort();
  } catch {
    return;
  }
  for (const old of files.slice(0, Math.max(0, files.length - KEEP_SESSIONS))) {
    try {
      fs.unlinkSync(path.join(dir, old));
    } catch {
      // best effort
    }
  }
}

/**
 * Session file format. v2 (current): first line is the header `{"v":2}`, every
 * following line is one neutral `Message` (src/types.ts) as JSON. A file whose
 * first line isn't a header is v1 — Anthropic `MessageParam` lines written
 * before the provider refactor — and is converted on load (see
 * `parseSessionLines`). Loading never rewrites a file; the next save starts a
 * fresh v2 file.
 */
const SESSION_HEADER = JSON.stringify({ v: 2 });

/**
 * Start a new session file for this cwd. Returns a save() that appends only
 * the messages added since the last call — JSONL is append-friendly, so the
 * common per-round-trip checkpoint is an O(delta) write rather than an
 * O(history) rewrite. When the history shrinks or its prefix changes (e.g.
 * /compact replaces the head with a summary) we fall back to a full rewrite,
 * so the file stays a faithful snapshot.
 */
export function startSession(cwd: string = process.cwd()): Session {
  const dir = sessionDir(cwd);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  pruneSessions(dir);
  const file = path.join(dir, `${new Date().toISOString().replace(/[:.]/g, "-")}.jsonl`);
  const serialize = (m: Message) => JSON.stringify(m);
  let written = 0;
  return {
    file,
    save(history) {
      if (written > 0 && history.length > written) {
        // Pure growth since the last save: append the new tail only.
        const delta = history.slice(written);
        fs.appendFileSync(file, delta.map(serialize).join("\n") + "\n", {
          mode: 0o600,
        });
      } else {
        // First write, or the history was rewritten (compaction/clear): full
        // snapshot. history.length === written is also handled here as a
        // (cheap) no-change rewrite.
        const body =
          SESSION_HEADER + "\n" +
          (history.length === 0 ? "" : history.map(serialize).join("\n") + "\n");
        fs.writeFileSync(file, body, { mode: 0o600 });
      }
      written = history.length;
    },
  };
}

type LegacyBlock = {
  type: string;
  text?: string;
  thinking?: string;
  signature?: string;
  data?: string;
  id?: string;
  name?: string;
  input?: unknown;
  tool_use_id?: string;
  content?: string | { type: string; text?: string }[];
  is_error?: boolean;
};
type LegacyMessage = { role: "user" | "assistant"; content: string | LegacyBlock[] };

/** v1 (Anthropic MessageParam) line → neutral messages. `toolNames` maps tool_use ids to names. */
function convertLegacy(m: LegacyMessage, toolNames: Map<string, string>): Message[] {
  if (m.role === "user") {
    if (typeof m.content === "string") return [{ role: "user", content: m.content }];
    const out: Message[] = [];
    const texts: string[] = [];
    for (const b of m.content) {
      if (b.type === "tool_result") {
        const c = b.content;
        out.push({
          role: "toolResult",
          toolCallId: b.tool_use_id ?? "",
          toolName: toolNames.get(b.tool_use_id ?? "") ?? "unknown",
          content:
            typeof c === "string"
              ? c
              : (c ?? []).map((x) => x.text ?? "").join("\n"),
          isError: b.is_error === true,
        });
      } else if (b.type === "text" && b.text) texts.push(b.text);
    }
    if (texts.length) out.push({ role: "user", content: texts.join("\n") });
    return out;
  }
  const content: AssistantMessage["content"] = [];
  if (typeof m.content === "string") {
    content.push({ type: "text", text: m.content });
  } else {
    for (const b of m.content) {
      if (b.type === "text") content.push({ type: "text", text: b.text ?? "" });
      else if (b.type === "thinking")
        content.push({ type: "thinking", text: b.thinking ?? "", signature: b.signature });
      else if (b.type === "redacted_thinking")
        content.push({ type: "thinking", text: "", signature: b.data, redacted: true });
      else if (b.type === "tool_use") {
        toolNames.set(b.id ?? "", b.name ?? "");
        content.push({
          type: "toolCall",
          id: b.id ?? "",
          name: b.name ?? "",
          args: (b.input ?? {}) as Record<string, unknown>,
        });
      }
    }
  }
  const hasTools = content.some((b) => b.type === "toolCall");
  return [
    {
      role: "assistant",
      content,
      provider: "anthropic",
      model: "unknown",
      stopReason: hasTools ? "toolUse" : "stop",
    },
  ];
}

/** Parse the lines of a session file (v2 or legacy v1) into neutral messages. Throws on bad JSON. */
export function parseSessionLines(lines: string[]): Message[] {
  const rows = lines.filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
  const first = rows[0];
  if (first && first.role === undefined && first.v === 2) return rows.slice(1) as unknown as Message[];
  const toolNames = new Map<string, string>();
  return rows.flatMap((r) => convertLegacy(r as unknown as LegacyMessage, toolNames));
}

/** Load the most recent session's history for this cwd, or [] if none. */
export function loadLastSession(cwd: string = process.cwd()): Message[] {
  const dir = sessionDir(cwd);
  let files: string[];
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith(".jsonl")).sort();
  } catch {
    return [];
  }
  const last = files[files.length - 1];
  if (!last) return [];
  let messages: Message[];
  try {
    messages = parseSessionLines(
      fs.readFileSync(path.join(dir, last), "utf8").split("\n"),
    );
  } catch {
    return [];
  }
  // A mid-turn checkpoint can leave the file ending on tool results. The API
  // requires roles to alternate, so close the interrupted turn rather than
  // dropping the tool work.
  const tail = messages[messages.length - 1];
  if (tail?.role === "toolResult") {
    messages.push({
      role: "assistant",
      content: [{ type: "text", text: "(session was interrupted mid-turn and resumed)" }],
      provider: "sprite",
      model: "none",
      stopReason: "stop",
    });
  }
  return messages;
}

function latestSessionFile(cwd: string): string | null {
  const dir = sessionDir(cwd);
  let files: string[];
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith(".jsonl")).sort();
  } catch {
    return null;
  }
  const last = files[files.length - 1];
  return last ? path.join(dir, last) : null;
}

/**
 * Fork the latest session for this cwd: copy its JSONL byte-for-byte to a new
 * session file and return the copy's path (null if there is no session). The
 * copy gets a fresh timestamped name that sorts after every existing file, so
 * `loadLastSession` picks it up and the original is never written again.
 */
export function forkLatestSession(cwd: string = process.cwd()): string | null {
  const src = latestSessionFile(cwd);
  if (!src) return null;
  const dir = path.dirname(src);
  let name = `${new Date().toISOString().replace(/[:.]/g, "-")}.jsonl`;
  // Same-millisecond collision with the source: bump until it sorts later.
  while (name <= path.basename(src) || fs.existsSync(path.join(dir, name))) {
    name = `${new Date(Date.now() + 1).toISOString().replace(/[:.]/g, "-")}-fork.jsonl`;
    if (name <= path.basename(src)) name = path.basename(src).replace(/\.jsonl$/, "-fork.jsonl");
  }
  const dest = path.join(dir, name);
  fs.copyFileSync(src, dest, fs.constants.COPYFILE_EXCL);
  fs.chmodSync(dest, 0o600);
  return dest;
}

/** Write `history` to `file` as a full v2 snapshot (used to persist a forked headless run). */
export function writeSessionFile(file: string, history: Message[]): void {
  const body =
    SESSION_HEADER + "\n" + (history.length === 0 ? "" : history.map((m) => JSON.stringify(m)).join("\n") + "\n");
  fs.writeFileSync(file, body, { mode: 0o600 });
}
