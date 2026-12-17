import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import {
  CACHE_DIRS,
  SANDBOX_EXEC,
  buildSandbox,
  canonical,
  gitDirRoots,
  looksSandboxDenied,
  sandboxArgs,
  sandboxEnabled,
  writableRoots,
} from "./sandbox.js";
import { executeTool, headlessContext, type ToolContext, TOOLS } from "./tools.js";
import { allowBashPrefix } from "./config.js";

const REAL = process.platform === "darwin" && fs.existsSync(SANDBOX_EXEC);

describe("sandbox policy generation (pure)", () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "sbx-ws-"));
  const cfg = path.join(os.homedir(), ".config", "sprite");
  const spec = buildSandbox({ workspace: ws, configDir: cfg, home: "/Users/someone" });

  test("deny by default; no paths spliced into the policy text", () => {
    assert.match(spec.policy, /\(deny default\)/);
    assert.ok(!spec.policy.includes(ws));
    assert.ok(!spec.policy.includes("/Users/someone"));
    assert.match(spec.policy, /\(subpath \(param "WRITE_0"\)\)/);
  });

  test("params are canonical paths: workspace, temp dirs, caches", () => {
    const vals = Object.entries(spec.params).filter(([k]) => k.startsWith("WRITE_")).map(([, v]) => v);
    assert.ok(vals.includes(fs.realpathSync(ws)));
    assert.ok(vals.includes("/private/tmp") || process.platform !== "darwin");
    for (const d of CACHE_DIRS) assert.ok(vals.includes(path.join("/Users/someone", d)), d);
    for (const v of vals) assert.equal(canonical(v), v, `${v} not canonical`);
    assert.equal(new Set(vals).size, vals.length, "no duplicates");
  });

  test("temp roots cover os.tmpdir() canonically", () => {
    const roots = writableRoots({ workspace: ws, configDir: cfg });
    const t = canonical(os.tmpdir());
    assert.ok(roots.some((r) => t === r || t.startsWith(r + path.sep)));
  });

  test("config dir is passed canonical and denied last", () => {
    assert.equal(spec.params.CONFIG_DIR, canonical(cfg));
    const lastDeny = spec.policy.lastIndexOf('(deny file-write* (subpath (param "CONFIG_DIR")))');
    assert.ok(lastDeny > spec.policy.lastIndexOf("(allow file-write*"));
  });

  test("a symlinked workspace is canonicalized", () => {
    const link = path.join(os.tmpdir(), `sbx-link-${process.pid}`);
    fs.symlinkSync(ws, link);
    try {
      const s = buildSandbox({ workspace: link, configDir: cfg });
      assert.equal(s.params.WRITE_0, fs.realpathSync(ws));
    } finally {
      fs.unlinkSync(link);
    }
  });

  test("a worktree's external gitdir (and commondir) become writable", () => {
    const main = fs.mkdtempSync(path.join(os.tmpdir(), "sbx-main-"));
    const gd = path.join(main, ".git", "worktrees", "w");
    fs.mkdirSync(gd, { recursive: true });
    fs.writeFileSync(path.join(gd, "commondir"), "../..\n");
    const wt = fs.mkdtempSync(path.join(os.tmpdir(), "sbx-wt-"));
    fs.writeFileSync(path.join(wt, ".git"), `gitdir: ${gd}\n`);
    assert.deepEqual(gitDirRoots(wt), [fs.realpathSync(gd), fs.realpathSync(path.join(main, ".git"))]);
    assert.deepEqual(gitDirRoots(main), []); // plain .git dir: nothing extra
  });

  test("argv: absolute-path wrapper, -D params, /bin/sh -c command last", () => {
    const a = sandboxArgs(spec, "echo 'a b'");
    assert.equal(a[0], "-p");
    assert.equal(a[1], spec.policy);
    assert.deepEqual(a.slice(-3), ["/bin/sh", "-c", "echo 'a b'"]);
    assert.ok(a.includes("-D") && a.includes(`CONFIG_DIR=${spec.params.CONFIG_DIR}`));
    assert.equal(SANDBOX_EXEC, "/usr/bin/sandbox-exec");
  });
});

describe("sandbox switch", () => {
  test("SPRITE_SANDBOX=0 disables", () => {
    const prev = process.env.SPRITE_SANDBOX;
    process.env.SPRITE_SANDBOX = "0";
    try {
      assert.equal(sandboxEnabled(), false);
    } finally {
      if (prev === undefined) delete process.env.SPRITE_SANDBOX;
      else process.env.SPRITE_SANDBOX = prev;
    }
  });
  test("enabled by default exactly when darwin + sandbox-exec exist", () => {
    if (process.env.SPRITE_SANDBOX === "0") return;
    assert.equal(sandboxEnabled(), REAL);
  });
});

describe("denial detection", () => {
  test("recognizes sandbox write denials", () => {
    assert.ok(looksSandboxDenied("touch: /Users/x/f: Operation not permitted\n"));
    assert.ok(looksSandboxDenied("Error: EPERM: operation not permitted, open '/Users/x/f'"));
    assert.ok(looksSandboxDenied("deny(1) file-write-create /Users/x/f"));
  });
  test("ignores ordinary failures", () => {
    assert.ok(!looksSandboxDenied("cat: nope: No such file or directory\n"));
    assert.ok(!looksSandboxDenied("npm ERR! code E404"));
  });
});

describe("bash tool schema", () => {
  test("documents sandbox; tool list has no mode dependence", () => {
    const t = TOOLS.find((x) => x.name === "bash")!;
    const props = (t.parameters as { properties: Record<string, { type: string }> }).properties;
    assert.equal(props.sandbox.type, "boolean");
    assert.ok(!(t.parameters as { required: string[] }).required.includes("sandbox"));
  });
});

describe("sandbox:false gating", () => {
  let prevCfg: string | undefined;
  before(() => {
    prevCfg = process.env.SPRITE_CONFIG_DIR;
    process.env.SPRITE_CONFIG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "sprite-cfg-"));
    allowBashPrefix("echo"); // `echo …` is allowlisted for this cwd
  });
  after(() => {
    if (prevCfg === undefined) delete process.env.SPRITE_CONFIG_DIR;
    else process.env.SPRITE_CONFIG_DIR = prevCfg;
  });
  // Only meaningful where a sandbox would otherwise apply.
  const t = sandboxEnabled() ? test : test.skip;

  t("allowlisted command still prompts with unsandboxed:true", async () => {
    const seen: unknown[] = [];
    const c: ToolContext = {
      ...headlessContext(),
      confirmBash: async (_c, _r, d) => (seen.push(d), "yes"),
    };
    await executeTool("bash", { command: "echo hi" }, c);
    assert.equal(seen.length, 0, "allowlisted sandboxed run is silent");
    await executeTool("bash", { command: "echo hi", sandbox: false }, c);
    assert.equal(seen.length, 1);
    assert.equal((seen[0] as { unsandboxed?: boolean }).unsandboxed, true);
  });

  t("auto mode: prompts directly, classifier never called", async () => {
    let classified = 0;
    let asked = 0;
    const c: ToolContext = {
      ...headlessContext(),
      getMode: () => "auto",
      classifyBash: async () => (classified++, { allow: true }),
      confirmBash: async () => (asked++, "yes"),
    };
    await executeTool("bash", { command: "echo hi", sandbox: false }, c);
    assert.equal(classified, 0);
    assert.equal(asked, 1);
  });

  t('"always" on an unsandboxed prompt saves nothing; next run asks again', async () => {
    let asked = 0;
    const c: ToolContext = { ...headlessContext(), confirmBash: async () => (asked++, "always") };
    await executeTool("bash", { command: "printf zz", sandbox: false }, c);
    await executeTool("bash", { command: "printf zz", sandbox: false }, c);
    assert.equal(asked, 2);
    // …and a sandboxed run of the same command is not silently allowed either.
    await executeTool("bash", { command: "printf zz" }, c);
    assert.equal(asked, 3);
  });

  t("denied unsandboxed run does not execute", async () => {
    const c: ToolContext = { ...headlessContext(), confirmBash: async () => "no" };
    await assert.rejects(executeTool("bash", { command: "echo hi", sandbox: false }, c), /denied/);
  });

  t("--trust skips the prompt", async () => {
    const c: ToolContext = {
      ...headlessContext({ trust: true }),
      confirmBash: async () => assert.fail("must not prompt"),
    };
    const out = await executeTool("bash", { command: "echo trusted", sandbox: false }, c);
    assert.match(out, /trusted/);
  });
});

describe("real Seatbelt sandbox (darwin)", { skip: !REAL }, () => {
  let ws: string;
  before(() => {
    ws = fs.mkdtempSync(path.join(os.tmpdir(), "sbx-real-"));
  });
  const run = (command: string, cwd = ws) => {
    const spec = buildSandbox({ workspace: ws, configDir: path.join(os.homedir(), ".config", "sprite") });
    return spawnSync(SANDBOX_EXEC, sandboxArgs(spec, command), { cwd, encoding: "utf8" });
  };

  test("echo hi works", () => {
    const r = run("echo hi");
    assert.equal(r.status, 0);
    assert.equal(r.stdout, "hi\n");
  });

  test("writing inside the workspace succeeds", () => {
    const r = run("echo data > f.txt && cat f.txt");
    assert.equal(r.status, 0, r.stderr);
    assert.equal(fs.readFileSync(path.join(ws, "f.txt"), "utf8"), "data\n");
  });

  test("writing to $HOME is denied", () => {
    const f = path.join(os.homedir(), `sprite-sandbox-test-${Math.random().toString(36).slice(2)}`);
    try {
      const r = run(`echo x > "${f}"`);
      assert.notEqual(r.status, 0);
      assert.match(r.stderr, /Operation not permitted/);
      assert.equal(fs.existsSync(f), false);
    } finally {
      fs.rmSync(f, { force: true });
    }
  });

  test("sprite's config dir is denied even if it were otherwise allowed", () => {
    const cfg = path.join(ws, "cfg"); // inside the workspace → allowed by WRITE_0…
    fs.mkdirSync(cfg);
    const spec = buildSandbox({ workspace: ws, configDir: cfg });
    const r = spawnSync(SANDBOX_EXEC, sandboxArgs(spec, `echo x > "${cfg}/projects.json"`), { cwd: ws, encoding: "utf8" });
    assert.notEqual(r.status, 0); // …but the explicit deny wins
    assert.equal(fs.existsSync(path.join(cfg, "projects.json")), false);
  });

  test("git status works in a repo", () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "sbx-git-"));
    spawnSync("git", ["init", "-q"], { cwd: repo });
    const spec = buildSandbox({ workspace: repo, configDir: "/nonexistent/sprite" });
    const r = spawnSync(
      SANDBOX_EXEC,
      sandboxArgs(spec, "git status --short && echo a > a && git add a && git -c user.name=t -c user.email=t@t commit -qm x && git log --oneline"),
      { cwd: repo, encoding: "utf8" },
    );
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /x$/m);
  });

  test("end to end through bash(): denial gets a note and the footer stays last", async () => {
    const f = path.join(os.homedir(), `sprite-sandbox-test-${Math.random().toString(36).slice(2)}`);
    try {
      const out = await executeTool("bash", { command: `touch "${f}"` }, headlessContext({ trust: true }));
      assert.match(out, /\[sandbox: a write outside the workspace was blocked/);
      assert.match(out.trimEnd().split("\n").at(-1)!, /^\[exit 1 · /);
      assert.equal(fs.existsSync(f), false);
      const ok = await executeTool("bash", { command: `touch "${f}" && rm "${f}" && echo done`, sandbox: false }, headlessContext({ trust: true }));
      assert.match(ok, /done/);
    } finally {
      fs.rmSync(f, { force: true });
    }
  });
});
