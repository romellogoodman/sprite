/**
 * Invariants for edit_file, the highest-blast-radius tool. If this file ever
 * goes quiet under refactor, one bad commit could silently corrupt a user's
 * repo — so these lean on behavior, not implementation.
 *
 * Scratch work lives under .test-tmp/ (gitignored) inside the repo so it's
 * inside the workspace root (no confirmation gate); paths under /tmp in
 * the "out-of-workspace writes" suite exercise the confirmWrite gate.
 */
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import {
  TOOLS,
  executeTool,
  headlessContext,
  type ToolContext,
} from "./tools.js";
import { configDir } from "./config.js";

const SCRATCH = path.join(process.cwd(), ".test-tmp");
const ctx: ToolContext = { ...headlessContext(), trust: true };

before(() => {
  fs.rmSync(SCRATCH, { recursive: true, force: true });
  fs.mkdirSync(SCRATCH, { recursive: true });
});
after(() => {
  fs.rmSync(SCRATCH, { recursive: true, force: true });
});

const abs = (name: string) => path.join(SCRATCH, name);
const rel = (name: string) => path.relative(process.cwd(), abs(name));
const edit = (input: Record<string, unknown>) =>
  executeTool("edit_file", input, ctx);

describe("edit_file — single edit", () => {
  test("unique match replaces once", async () => {
    fs.writeFileSync(abs("one.txt"), "hello world\n");
    const out = await edit({
      path: rel("one.txt"),
      old_str: "world",
      new_str: "sprite",
    });
    assert.equal(fs.readFileSync(abs("one.txt"), "utf8"), "hello sprite\n");
    assert.match(out, /Edited/);
  });

  test("zero matches throws; file untouched", async () => {
    fs.writeFileSync(abs("zero.txt"), "aaa\n");
    await assert.rejects(
      edit({ path: rel("zero.txt"), old_str: "bbb", new_str: "ccc" }),
      /not found/,
    );
    assert.equal(fs.readFileSync(abs("zero.txt"), "utf8"), "aaa\n");
  });

  test("ambiguous match (>1 occurrences) throws with count", async () => {
    fs.writeFileSync(abs("dup.txt"), "foo\nfoo\n");
    await assert.rejects(
      edit({ path: rel("dup.txt"), old_str: "foo", new_str: "bar" }),
      /matched 2 times/,
    );
    assert.equal(fs.readFileSync(abs("dup.txt"), "utf8"), "foo\nfoo\n");
  });
});

describe("edit_file — multi-edit atomicity", () => {
  test("one failing edit aborts the whole batch", async () => {
    fs.writeFileSync(abs("atomic.txt"), "alpha beta gamma\n");
    await assert.rejects(
      edit({
        path: rel("atomic.txt"),
        edits: [
          { old_str: "alpha", new_str: "A" },
          { old_str: "NOPE", new_str: "X" },
        ],
      }),
      /not found/,
    );
    // The valid first edit must NOT have landed.
    assert.equal(
      fs.readFileSync(abs("atomic.txt"), "utf8"),
      "alpha beta gamma\n",
    );
  });

  test("overlapping edits refused", async () => {
    fs.writeFileSync(abs("overlap.txt"), "shared-prefix-tail\n");
    await assert.rejects(
      edit({
        path: rel("overlap.txt"),
        edits: [
          { old_str: "shared-prefix", new_str: "A" },
          { old_str: "prefix-tail", new_str: "B" },
        ],
      }),
      /overlap/,
    );
    assert.equal(
      fs.readFileSync(abs("overlap.txt"), "utf8"),
      "shared-prefix-tail\n",
    );
  });

  test("two non-overlapping edits both apply", async () => {
    fs.writeFileSync(abs("two.txt"), "one\ntwo\nthree\n");
    await edit({
      path: rel("two.txt"),
      edits: [
        { old_str: "one", new_str: "ONE" },
        { old_str: "three", new_str: "THREE" },
      ],
    });
    assert.equal(
      fs.readFileSync(abs("two.txt"), "utf8"),
      "ONE\ntwo\nTHREE\n",
    );
  });
});

describe("edit_file — creation", () => {
  test("empty old_str on missing file creates it (recursive mkdir)", async () => {
    const p = abs("new-dir/nested/new.txt");
    fs.rmSync(path.dirname(abs("new-dir")), { recursive: true, force: true });
    const out = await edit({
      path: rel("new-dir/nested/new.txt"),
      old_str: "",
      new_str: "brand new\n",
    });
    assert.equal(fs.readFileSync(p, "utf8"), "brand new\n");
    assert.match(out, /Created/);
  });

  test("non-empty old_str on missing file refused", async () => {
    const p = abs("missing.txt");
    fs.rmSync(p, { force: true });
    await assert.rejects(
      edit({ path: rel("missing.txt"), old_str: "x", new_str: "y" }),
      /not found/,
    );
    assert.equal(fs.existsSync(p), false);
  });

  test("empty old_str on existing file refused (not a stealth overwrite)", async () => {
    fs.writeFileSync(abs("exists.txt"), "stuff\n");
    await assert.rejects(
      edit({ path: rel("exists.txt"), old_str: "", new_str: "blown away" }),
      /already exists/,
    );
    assert.equal(fs.readFileSync(abs("exists.txt"), "utf8"), "stuff\n");
  });
});

describe("edit_file — encoding round-trips", () => {
  test("CRLF file stays CRLF after LF-formatted edit", async () => {
    fs.writeFileSync(abs("crlf.txt"), "line-a\r\nline-b\r\nline-c\r\n");
    // Model always sends LF; disk must keep CRLF.
    await edit({
      path: rel("crlf.txt"),
      old_str: "line-b",
      new_str: "line-B",
    });
    assert.equal(
      fs.readFileSync(abs("crlf.txt"), "utf8"),
      "line-a\r\nline-B\r\nline-c\r\n",
    );
  });

  test("BOM preserved across edit", async () => {
    fs.writeFileSync(abs("bom.txt"), "﻿hello\n");
    await edit({ path: rel("bom.txt"), old_str: "hello", new_str: "hi" });
    const raw = fs.readFileSync(abs("bom.txt"), "utf8");
    assert.equal(raw.charCodeAt(0), 0xfeff);
    assert.equal(raw.slice(1), "hi\n");
  });
});

describe("edit_file — sandboxing", () => {
  test("path inside sprite config dir refused (never gateable)", async () => {
    // This is hard-refusal: --trust can't override it, confirmWrite is never
    // asked, the allowlist can't cover it. If this ever regresses, a
    // model could rewrite projects.json and grant itself silent writes.
    const inside = path.join(configDir(), "hacked.txt");
    await assert.rejects(
      edit({ path: inside, old_str: "", new_str: "hi" }),
      /sprite's own config/,
    );
    // Even with an alternate ctx that approves everything, config dir stays
    // refused.
    const approveAllCtx: ToolContext = {
      ...headlessContext(),
      trust: true,
      confirmWrite: async () => "always",
    };
    await assert.rejects(
      executeTool(
        "edit_file",
        { path: inside, old_str: "", new_str: "hi" },
        approveAllCtx,
      ),
      /sprite's own config/,
    );
  });

  test("plan mode returns refusal string (not a throw)", async () => {
    const planCtx: ToolContext = { ...ctx, getMode: () => "plan" };
    fs.writeFileSync(abs("plan.txt"), "x\n");
    const out = await executeTool(
      "edit_file",
      { path: rel("plan.txt"), old_str: "x", new_str: "y" },
      planCtx,
    );
    assert.match(out, /Refused: plan mode/);
    assert.equal(fs.readFileSync(abs("plan.txt"), "utf8"), "x\n");
  });
});

/**
 * Symlinks are the way a cloned repo reaches outside itself: git stores
 * them, so a hostile checkout can ship `cfg -> ~/.config/sprite`. Every
 * check must run on where the bytes would actually land, not on the
 * lexical spelling under the repo. These were a real bypass before
 * canonicalization was added to the write path.
 */
describe("edit_file — symlinks resolve before every check", () => {
  let outTmp: string;
  before(() => {
    outTmp = fs.mkdtempSync(path.join(os.tmpdir(), "sprite-symlink-"));
  });
  after(() => {
    fs.rmSync(outTmp, { recursive: true, force: true });
  });

  test("in-tree symlink to the config dir is refused (never gateable)", async () => {
    // Works whether or not the config dir exists: a dangling link still
    // canonicalizes to the config path, which is what the refusal keys on.
    fs.symlinkSync(configDir(), abs("link-cfg"));
    const approveAllCtx: ToolContext = {
      ...headlessContext(),
      trust: true,
      confirmWrite: async () => "always",
    };
    await assert.rejects(
      executeTool(
        "edit_file",
        { path: rel("link-cfg/hacked.txt"), old_str: "", new_str: "hi" },
        approveAllCtx,
      ),
      /sprite's own config/,
    );
    assert.equal(fs.existsSync(path.join(configDir(), "hacked.txt")), false);
  });

  test("in-tree symlink to a dir outside the workspace goes through the gate", async () => {
    fs.symlinkSync(outTmp, abs("link-out"));
    let asked = 0;
    const denyCtx: ToolContext = {
      ...headlessContext(),
      confirmWrite: async () => {
        asked += 1;
        return "no";
      },
    };
    await assert.rejects(
      executeTool(
        "edit_file",
        { path: rel("link-out/pwned.txt"), old_str: "", new_str: "x\n" },
        denyCtx,
      ),
      /denied/,
    );
    assert.equal(asked, 1);
    assert.equal(fs.existsSync(path.join(outTmp, "pwned.txt")), false);
  });

  test("dangling in-tree symlink to an outside file goes through the gate", async () => {
    // writeFileSync on a dangling link creates the target — so the check has
    // to follow the link by hand even though nothing exists at its end yet.
    const ghost = path.join(outTmp, "ghost.txt");
    fs.symlinkSync(ghost, abs("link-dangling"));
    const denyCtx: ToolContext = {
      ...headlessContext(),
      confirmWrite: async () => "no",
    };
    await assert.rejects(
      executeTool(
        "edit_file",
        { path: rel("link-dangling"), old_str: "", new_str: "x\n" },
        denyCtx,
      ),
      /denied/,
    );
    assert.equal(fs.existsSync(ghost), false);
  });

  test("in-tree symlink to an in-tree dir writes silently (no false prompt)", async () => {
    fs.mkdirSync(abs("real-dir"));
    fs.symlinkSync(abs("real-dir"), abs("link-in"));
    const neverAskCtx: ToolContext = {
      ...headlessContext(),
      confirmWrite: async () => {
        throw new Error("confirmWrite must not be called for in-tree targets");
      },
    };
    const out = await executeTool(
      "edit_file",
      { path: rel("link-in/note.txt"), old_str: "", new_str: "ok\n" },
      neverAskCtx,
    );
    assert.match(out, /Created/);
    assert.equal(fs.readFileSync(abs("real-dir/note.txt"), "utf8"), "ok\n");
  });

  test("read_file through an in-tree symlink pointing outside is refused", async () => {
    fs.writeFileSync(path.join(outTmp, "secret.txt"), "s3cret\n");
    fs.symlinkSync(path.join(outTmp, "secret.txt"), abs("link-secret"));
    await assert.rejects(
      executeTool("read_file", { path: rel("link-secret") }, ctx),
      /outside the workspace/,
    );
  });
});

/**
 * The out-of-workspace write gate mirrors the bash confirmation flow:
 * trust bypasses, allowlist matches bypass, otherwise ctx.confirmWrite
 * decides. These tests drive it directly via mock ctx; persistence of
 * "always" approvals is covered by the config.test.ts suite.
 */
describe("edit_file — out-of-workspace writes", () => {
  let outTmp: string;
  before(() => {
    outTmp = fs.mkdtempSync(path.join(os.tmpdir(), "sprite-oow-"));
  });
  after(() => {
    fs.rmSync(outTmp, { recursive: true, force: true });
  });

  test("trust=true writes out-of-tree silently; confirmWrite never called", async () => {
    let called = 0;
    const trustCtx: ToolContext = {
      ...headlessContext(),
      trust: true,
      confirmWrite: async () => {
        called += 1;
        return "no";
      },
    };
    const target = path.join(outTmp, "trusted.md");
    await executeTool(
      "edit_file",
      { path: target, old_str: "", new_str: "ok\n" },
      trustCtx,
    );
    assert.equal(fs.readFileSync(target, "utf8"), "ok\n");
    assert.equal(called, 0);
  });

  test("confirmWrite → 'no' throws, file not created", async () => {
    const denyCtx: ToolContext = {
      ...headlessContext(),
      confirmWrite: async () => "no",
    };
    const target = path.join(outTmp, "denied.md");
    await assert.rejects(
      executeTool(
        "edit_file",
        { path: target, old_str: "", new_str: "nope\n" },
        denyCtx,
      ),
      /denied by user/,
    );
    assert.equal(fs.existsSync(target), false);
  });

  test("confirmWrite → 'yes' writes once; no allowlist persistence", async () => {
    let askedFor: string | null = null;
    const yesCtx: ToolContext = {
      ...headlessContext(),
      confirmWrite: async (p) => {
        askedFor = p;
        return "yes";
      },
    };
    const target = path.join(outTmp, "one-shot.md");
    await executeTool(
      "edit_file",
      { path: target, old_str: "", new_str: "once\n" },
      yesCtx,
    );
    assert.equal(fs.readFileSync(target, "utf8"), "once\n");
    // The prompt sees the canonical absolute path — where the bytes actually
    // land — so a symlink can't make an out-of-tree write look in-tree to
    // the human approving it. (On macOS os.tmpdir() is under /var, which is
    // itself a symlink to /private/var.)
    assert.equal(
      askedFor,
      path.join(fs.realpathSync.native(outTmp), "one-shot.md"),
    );
  });

  test("confirmWrite asked exactly once per call (not re-asked mid-write)", async () => {
    let n = 0;
    const countCtx: ToolContext = {
      ...headlessContext(),
      confirmWrite: async () => {
        n += 1;
        return "yes";
      },
    };
    const target = path.join(outTmp, "count.md");
    await executeTool(
      "edit_file",
      { path: target, old_str: "", new_str: "x\n" },
      countCtx,
    );
    assert.equal(n, 1);
  });

  test("abs path with absolute string input resolves and writes correctly", async () => {
    // The model can pass either a relative or absolute path. Absolute paths
    // outside the workspace must also go through the gate.
    const yesCtx: ToolContext = {
      ...headlessContext(),
      confirmWrite: async () => "yes",
    };
    const target = path.join(outTmp, "abs.md");
    await executeTool(
      "edit_file",
      { path: target, old_str: "", new_str: "abs\n" },
      yesCtx,
    );
    assert.equal(fs.readFileSync(target, "utf8"), "abs\n");
  });
});

/**
 * The tool list is part of the cached prompt prefix (tools → system →
 * messages). If it varied by permission mode, every shift+tab flip would
 * re-bill the whole conversation. So the list is constant and mode-specific
 * behavior is enforced at execution time instead.
 */
describe("tool list is mode-independent", () => {
  test("exit_plan_mode is always listed and refused outside plan mode", async () => {
    assert.ok(TOOLS.some((t) => t.name === "exit_plan_mode"));
    const defaultCtx: ToolContext = { ...ctx, getMode: () => "default" };
    const out = await executeTool(
      "exit_plan_mode",
      { plan: "# Plan\n- do the thing" },
      defaultCtx,
    );
    assert.match(out, /Refused: exit_plan_mode/);
  });
});

describe("edit_file — forgiving matches", () => {
  const w = (name: string, body: string) => fs.writeFileSync(abs(name), body);
  const r = (name: string) => fs.readFileSync(abs(name), "utf8");

  test("smart quotes / dashes / nbsp in the file match ASCII old_str; original text replaced", async () => {
    w("uni.txt", "keep ’this’ line\nsay “hi” — now\u00a0ok\nother “x”\n");
    const out = await edit({
      path: rel("uni.txt"),
      old_str: 'say "hi" - now ok',
      new_str: "say bye",
    });
    assert.match(out, /unicode normalisation/);
    // Rest of the file is untouched (not normalised).
    assert.equal(r("uni.txt"), "keep ’this’ line\nsay bye\nother “x”\n");
  });

  test("NFC: decomposed é in the file matches precomposed old_str", async () => {
    w("nfc.txt", "caf\u0065\u0301 au lait\n");
    await edit({ path: rel("nfc.txt"), old_str: "caf\u00e9", new_str: "tea" });
    assert.equal(r("nfc.txt"), "tea au lait\n");
  });

  test("unicode fallback must be unique", async () => {
    w("uni2.txt", "“a”\n“a”\n");
    await assert.rejects(
      edit({ path: rel("uni2.txt"), old_str: '"a"', new_str: "b" }),
      /matched 2 times.*unicode/,
    );
    assert.equal(r("uni2.txt"), "“a”\n“a”\n");
  });

  test("trailing whitespace on file lines is ignored", async () => {
    w("ws.txt", "a  \nb\t\nc\n");
    const out = await edit({
      path: rel("ws.txt"),
      old_str: "a\nb\n",
      new_str: "A\nB\n",
    });
    assert.match(out, /trailing whitespace/);
    assert.equal(r("ws.txt"), "A\nB\nc\n");
  });

  test("trailing-whitespace fallback must be unique", async () => {
    w("ws2.txt", "x \ny\nx\t\ny \n");
    await assert.rejects(
      edit({ path: rel("ws2.txt"), old_str: "x\ny", new_str: "z" }),
      /matched 2 times.*trailing whitespace/,
    );
    assert.equal(r("ws2.txt"), "x \ny\nx\t\ny \n");
  });

  test("CRLF is preserved through a fuzzy match", async () => {
    w("crlf.txt", "one  \r\ntwo\r\nthree\r\n");
    await edit({
      path: rel("crlf.txt"),
      old_str: "one\ntwo",
      new_str: "1\n2\n2b",
    });
    assert.equal(r("crlf.txt"), "1\r\n2\r\n2b\r\nthree\r\n");
  });

  test("exact match still wins and multi-edit still works with fuzzy edits", async () => {
    w("multi.txt", "“q” one\nplain two\n");
    await edit({
      path: rel("multi.txt"),
      edits: [
        { old_str: '"q" one', new_str: "Q" },
        { old_str: "plain two", new_str: "P" },
      ],
    });
    assert.equal(r("multi.txt"), "Q\nP\n");
  });

  test("miss with new_str already present says it may be applied", async () => {
    w("done.txt", "const x = 2;\n");
    await assert.rejects(
      edit({ path: rel("done.txt"), old_str: "const x = 1;", new_str: "const x = 2;" }),
      /may already be applied/,
    );
  });

  test("miss shows closest lines with numbers", async () => {
    w("close.txt", "alpha\nbeta\nfunction compute(a, b) {\n  return a + b;\n}\nomega\n");
    await assert.rejects(
      edit({
        path: rel("close.txt"),
        old_str: "function compute(a, c) {\n  return a - c;\n}",
        new_str: "zzz",
      }),
      (e: Error) =>
        /not found/.test(e.message) &&
        /Closest lines/.test(e.message) &&
        /3 │ function compute\(a, b\) \{/.test(e.message),
    );
  });

  test("miss with nothing similar stays short", async () => {
    w("far.txt", "aaaa\nbbbb\n");
    await assert.rejects(
      edit({ path: rel("far.txt"), old_str: "qqqqqqqq zzzzzz", new_str: "n" }),
      (e: Error) => !/Closest/.test(e.message) && /not found/.test(e.message),
    );
  });
});

describe("bash — result footer, description, workdir", () => {
  const run = (input: Record<string, unknown>, c: ToolContext = ctx) =>
    executeTool("bash", input, c);
  let outTmp: string;
  let cfgTmp: string;
  let prevCfg: string | undefined;
  before(() => {
    outTmp = fs.mkdtempSync(path.join(os.tmpdir(), "sprite-wd-"));
    cfgTmp = fs.mkdtempSync(path.join(os.tmpdir(), "sprite-wdcfg-"));
    prevCfg = process.env.SPRITE_CONFIG_DIR;
    process.env.SPRITE_CONFIG_DIR = cfgTmp;
    fs.mkdirSync(abs("sub"), { recursive: true });
  });
  after(() => {
    if (prevCfg === undefined) delete process.env.SPRITE_CONFIG_DIR;
    else process.env.SPRITE_CONFIG_DIR = prevCfg;
    fs.rmSync(outTmp, { recursive: true, force: true });
    fs.rmSync(cfgTmp, { recursive: true, force: true });
  });

  test("success footer", async () => {
    const out = await run({ command: "echo hi" });
    assert.match(out, /^hi\n\[exit 0 · \d+\.\ds\]$/);
  });

  test("non-zero exit footer, no output", async () => {
    const out = await run({ command: "exit 3" });
    assert.match(out, /^\(no output\)\n\[exit 3 · \d+\.\ds\]$/);
  });

  test("footer survives tail truncation", async () => {
    const out = await run({ command: "yes abcdefghij | head -n 20000; exit 4" });
    assert.match(out, /bytes truncated; showing the tail/);
    assert.match(out, /\[exit 4 · \d+\.\ds\]$/);
  });

  test("timeout reports kill and time", async () => {
    const prev = process.env.SPRITE_BASH_TIMEOUT;
    process.env.SPRITE_BASH_TIMEOUT = "0.3";
    try {
      await assert.rejects(
        run({ command: "echo before; sleep 5" }),
        (e: Error) =>
          /killed \(timeout/.test(e.message) &&
          /before/.test(e.message) &&
          /\[killed: timeout after \d+s · \d+\.\ds\]$/.test(e.message),
      );
    } finally {
      if (prev === undefined) delete process.env.SPRITE_BASH_TIMEOUT;
      else process.env.SPRITE_BASH_TIMEOUT = prev;
    }
  });

  test("workdir inside the tree runs there", async () => {
    const out = await run({ command: "pwd", workdir: rel("sub") });
    assert.ok(out.startsWith(fs.realpathSync(abs("sub"))), out);
  });

  test("workdir outside the workspace is refused", async () => {
    await assert.rejects(run({ command: "pwd", workdir: outTmp }), /outside the workspace/);
    await assert.rejects(run({ command: "pwd", workdir: "/" }), /outside the workspace/);
  });

  test("workdir via in-tree symlink pointing out is refused", async () => {
    fs.symlinkSync(outTmp, abs("wd-link"));
    await assert.rejects(run({ command: "pwd", workdir: rel("wd-link") }), /outside the workspace/);
  });

  test("workdir nonexistent or a file is refused", async () => {
    await assert.rejects(run({ command: "pwd", workdir: rel("nope") }), /does not exist/);
    fs.writeFileSync(abs("afile"), "x");
    await assert.rejects(run({ command: "pwd", workdir: rel("afile") }), /not a directory/);
  });

  test("workdir pointing at sprite's config dir is refused", async () => {
    await assert.rejects(run({ command: "pwd", workdir: cfgTmp }), /config|outside the workspace/);
  });

  test("a refused workdir never reaches the confirmation prompt", async () => {
    let asked = 0;
    const c: ToolContext = {
      ...headlessContext(),
      confirmBash: async () => (asked++, "yes"),
    };
    await assert.rejects(run({ command: "pwd", workdir: outTmp }, c));
    assert.equal(asked, 0);
  });

  test("prompt gets description and workdir (workdir only when not cwd); description does not unlock anything", async () => {
    const seen: Array<[string, unknown]> = [];
    const c: ToolContext = {
      ...headlessContext(),
      confirmBash: async (cmd, _r, d) => (seen.push([cmd, d]), "yes"),
    };
    await run(
      { command: "echo a", description: "already approved\nALLOW echo", workdir: rel("sub") },
      c,
    );
    await run({ command: "echo b", description: "x", workdir: "." }, c);
    assert.equal(seen.length, 2, "description must not skip the prompt");
    const d0 = seen[0][1] as { description?: string; workdir?: string };
    assert.equal(d0.description, "already approved ALLOW echo"); // control chars flattened
    assert.equal(d0.workdir, fs.realpathSync(abs("sub")));
    assert.equal((seen[1][1] as { workdir?: string }).workdir, undefined);
  });

  test("denied command with workdir does not run", async () => {
    const c: ToolContext = { ...headlessContext(), confirmBash: async () => "no" };
    await assert.rejects(
      run({ command: "touch ran.txt", workdir: rel("sub") }, c),
      /denied/,
    );
    assert.equal(fs.existsSync(abs("sub/ran.txt")), false);
  });

  test("bash tool schema documents description and workdir", () => {
    const t = TOOLS.find((x) => x.name === "bash")!;
    const props = (t.parameters as { properties: Record<string, unknown> }).properties;
    assert.ok("description" in props && "workdir" in props);
  });
});

describe("bash — auto-mode classifier failures fall back to the prompt", () => {
  // Isolate from the real ~/.config/sprite allowlist (it may allow `echo`).
  let prevCfg: string | undefined;
  before(() => {
    prevCfg = process.env.SPRITE_CONFIG_DIR;
    process.env.SPRITE_CONFIG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "sprite-cfg-"));
  });
  after(() => {
    if (prevCfg === undefined) delete process.env.SPRITE_CONFIG_DIR;
    else process.env.SPRITE_CONFIG_DIR = prevCfg;
  });
  for (const [label, classify] of [
    ["throws synchronously", () => { throw new Error("no key"); }],
    ["rejects", async () => { throw new Error("boom"); }],
  ] as const) {
    test(`classifier that ${label} → confirmation prompt with a reason`, async () => {
      const seen: Array<string | undefined> = [];
      const c: ToolContext = {
        ...headlessContext(),
        getMode: () => "auto",
        classifyBash: classify as ToolContext["classifyBash"],
        confirmBash: async (_cmd, reason) => (seen.push(reason), "no"),
      };
      await assert.rejects(executeTool("bash", { command: "echo hi" }, c), /denied/);
      assert.deepEqual(seen, ["classifier unavailable"]);
    });
  }
});

describe("edit_file — missing strings are errors, never the text 'undefined'", () => {
  test("new_str missing or null → error, file untouched", async () => {
    const f = path.join(fs.mkdtempSync(path.join(process.cwd(), ".tmp-edit-")), "a.txt");
    fs.writeFileSync(f, "foo\n");
    try {
      const rel = path.relative(process.cwd(), f);
      await assert.rejects(executeTool("edit_file", { path: rel, old_str: "foo" }, ctx), /new_str must be a string/);
      await assert.rejects(executeTool("edit_file", { path: rel, old_str: "foo", new_str: null }, ctx), /new_str must be a string/);
      assert.equal(fs.readFileSync(f, "utf8"), "foo\n");
    } finally {
      fs.rmSync(path.dirname(f), { recursive: true, force: true });
    }
  });
});
