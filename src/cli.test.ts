import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("./cli.tsx", import.meta.url));
const run = (args: string[]) =>
  spawnSync(process.execPath, ["--import", import.meta.resolve("tsx"), cli, ...args], {
    encoding: "utf8",
    input: "",
    env: { PATH: process.env.PATH, HOME: "/nonexistent" },
  });

test("--fork without -c errors and exits 1", () => {
  const r = run(["--fork", "-p", "hi"]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /--fork requires -c/);
});

test("--help lists the new flags", () => {
  const r = run(["--help"]);
  assert.equal(r.status, 0);
  for (const f of ["--json", "--output-last-message", "--fork", "--no-sandbox"]) assert.ok(r.stdout.includes(f), f);
});
