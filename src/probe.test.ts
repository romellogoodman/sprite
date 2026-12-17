import { test } from "node:test";
import assert from "node:assert/strict";
import { parseTargets, slug, sumWorks, SEED_BUGGY, isUnreachable, renderReport } from "./probe.js";

test("parseTargets: flags, env, default", () => {
  assert.deepEqual(parseTargets(["--model", "a/b", "--model", "c", "--model=a/b"], {}), ["a/b", "c"]);
  assert.deepEqual(parseTargets([], { SPRITE_PROBE_MODELS: "x/y, z/w" }), ["x/y", "z/w"]);
  assert.deepEqual(parseTargets(["--model", "q"], { SPRITE_PROBE_MODELS: "x/y" }), ["q"]);
  assert.deepEqual(parseTargets([], {}), ["claude-haiku-4-5"]);
  assert.deepEqual(parseTargets([], { SPRITE_MODEL: "m" }), ["m"]);
});

test("slug", () => assert.equal(slug("google/gemma-4-e4b"), "google-gemma-4-e4b"));

test("sumWorks detects the off-by-one", () => {
  assert.equal(sumWorks(SEED_BUGGY), false);
  assert.equal(sumWorks(SEED_BUGGY.replace("<=", "<")), true);
  assert.equal(sumWorks("syntax error here"), false);
});

test("isUnreachable", () => {
  assert.equal(isUnreachable(new Error("fetch failed")), true);
  assert.equal(isUnreachable(new Error("boom")), false);
});

test("renderReport: skipped", () => {
  const md = renderReport({ spec: "a/b", date: "2026-01-01", skipped: "no key", results: [], notes: [] });
  assert.match(md, /SKIPPED:\*\* no key/);
});
