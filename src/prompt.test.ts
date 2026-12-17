import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildSystemPrompt, buildEnvironment, familyFor, FAMILY_ADDITIONS, BASE_SYSTEM_PROMPT } from "./prompt.js";

const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "sprite-prompt-"));

describe("model families", () => {
  const cases: Array<[string, string]> = [
    ["gpt-5", "openai"],
    ["GPT-4.1-mini", "openai"],
    ["openai/gpt-oss-20b", "openai"],
    ["o3-mini", "openai"],
    ["o4-mini", "openai"],
    ["gemini-2.5-pro", "gemini"],
    ["google/gemini-flash", "gemini"],
    ["qwen3-coder-30b", "qwen"],
    ["QwQ-32B", "qwen"],
    ["gemma-3-27b", "gemma"],
    ["llama-3.3-70b-instruct", "llama"],
    ["mistral-small-3", "mistral"],
    ["devstral-small", "mistral"],
    ["deepseek-r1-distill", "deepseek"],
    ["some-unknown-finetune", "local"],
    ["claude-opus-4-7", "claude"],
    ["claude-haiku-4-5", "claude"],
    ["anthropic/claude-sonnet-4", "claude"],
  ];
  for (const [id, fam] of cases) {
    test(`${id} → ${fam}`, () => assert.equal(familyFor(id).family, fam));
  }

  test("local families carry the failure-mode rules", () => {
    for (const f of ["qwen", "gemma", "llama", "mistral", "deepseek", "local"]) {
      const text = (FAMILY_ADDITIONS.find((x) => x.family === f) ?? familyFor("zzz")).lines.join("\n");
      assert.match(text, /native tool-calling/);
      assert.match(text, /one tool call at a time/);
      assert.match(text, /old_str exactly/);
      assert.match(text, /<think>/);
    }
  });

  test("Claude gets no addition and no model line: bytes equal the no-model prompt", () => {
    for (const m of ["claude-opus-4-7", "claude-haiku-4-5"]) {
      assert.equal(buildSystemPrompt(cwd, m), buildSystemPrompt(cwd));
      assert.ok(!buildSystemPrompt(cwd, m).includes("Model:"));
    }
  });

  test("non-Claude gets a model line and its family notes", () => {
    const p = buildSystemPrompt(cwd, "qwen3-coder");
    assert.ok(p.startsWith(BASE_SYSTEM_PROMPT));
    assert.match(p, /- Model: qwen3-coder\n/);
    assert.match(p, /Model notes:/);
  });

  test("deterministic per model", () => {
    for (const m of ["gpt-5", "gemini-2.5-pro", "llama-3", "mystery"]) {
      assert.equal(buildEnvironment(cwd, m), buildEnvironment(cwd, m));
    }
  });
});
