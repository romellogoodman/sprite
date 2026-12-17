/**
 * Golden test for the Anthropic request bodies. golden-scenario.ts drives a
 * scripted multi-turn conversation (thinking + signature, redacted thinking,
 * parallel tool calls, a tool error, a model with adaptive thinking and one
 * without) through runTurn against a local canned-SSE server; every request
 * body the SDK sends is compared byte-for-byte (key order included) with
 * __fixtures__/anthropic-requests.json.
 *
 * Why: the prompt cache keys on the exact request prefix. A refactor that
 * reorders a key or drops a field silently turns every cache read into a
 * write. Regenerate deliberately with UPDATE_GOLDEN=1.
 */
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = path.join(here, "__fixtures__", "anthropic-requests.json");
const SCENARIO = path.join(here, "golden-scenario.ts");

function runScenario(): unknown[] {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sprite-golden-")));
  try {
    const work = path.join(tmp, "work");
    fs.mkdirSync(path.join(work, "sub"), { recursive: true });
    fs.mkdirSync(path.join(work, ".git")); // makes `work` the workspace root
    fs.writeFileSync(path.join(work, "a.txt"), "a");
    fs.writeFileSync(path.join(work, "sub", "b.txt"), "b");
    const r = spawnSync(
      process.execPath,
      ["--import", import.meta.resolve("tsx"), SCENARIO],
      {
        cwd: work,
        encoding: "utf8",
        env: {
          PATH: process.env.PATH,
          HOME: tmp,
          SPRITE_CONFIG_DIR: path.join(tmp, "cfg"),
          ANTHROPIC_API_KEY: "sk-ant-test",
        },
      },
    );
    assert.equal(r.status, 0, `scenario failed:\n${r.stderr}`);
    return JSON.parse(r.stdout) as unknown[];
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

describe("anthropic request bodies (golden)", () => {
  test("scripted conversation produces byte-identical request bodies", () => {
    const actual = runScenario();
    if (process.env.UPDATE_GOLDEN) {
      fs.writeFileSync(FIXTURE, JSON.stringify(actual, null, 2) + "\n");
    }
    const expected = JSON.parse(fs.readFileSync(FIXTURE, "utf8")) as unknown[];
    assert.equal(actual.length, expected.length);
    // Byte identity: JSON.stringify preserves key order, so string equality
    // of the compact serialisations is equality of the wire bytes.
    actual.forEach((a, i) =>
      assert.equal(JSON.stringify(a), JSON.stringify(expected[i]), `request ${i} differs`),
    );
  });

  test("cache invariant: tools+system stable, messages prefix-extend", () => {
    type Body = { tools: unknown; system: unknown; messages: unknown[] };
    const bs = runScenario() as Body[];
    // The marker also wraps a string-content user message into a one-block
    // array while it is last; collapse that back so the forms compare equal.
    const strip = (v: unknown): unknown =>
      JSON.parse(
        JSON.stringify(v, (k, x) => (k === "cache_control" ? undefined : x)),
        (_k, x) =>
          Array.isArray(x) && x.length === 1 && x[0]?.type === "text" && Object.keys(x[0]).length === 2
            ? x[0].text
            : x,
      );
    for (let i = 1; i < bs.length; i++) {
      assert.deepEqual(strip(bs[i].tools), strip(bs[0].tools));
      assert.deepEqual(bs[i].system, bs[0].system);
      const prev = strip(bs[i - 1].messages) as unknown[];
      const cur = strip(bs[i].messages) as unknown[];
      assert.deepEqual(cur.slice(0, prev.length), prev, `request ${i} prefix-extends ${i - 1}`);
    }
  });
});
