/**
 * providers.json merging/validation, spec parsing, key lookup, and what
 * resolveTarget fills in. Isolated via SPRITE_CONFIG_DIR; no keys, no network.
 */
import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  loadProviders, loadKey, saveKey, saveApiKey, clearKey, ConfigError, configPath,
} from "../config.js";
import {
  parseSpec, resolveTarget, missingKey, MissingKeyError, canonicalSpec, modelOptions,
} from "./index.js";
import { modelParams } from "./anthropic.js";
import { DEFAULT_MODEL } from "../util.js";

let dir: string;
const SAVED = { ...process.env };
const ENVS = ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "OPENROUTER_API_KEY", "LMSTUDIO_API_KEY", "MY_KEY"];

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "sprite-prov-"));
  process.env.SPRITE_CONFIG_DIR = dir;
  for (const e of ENVS) delete process.env[e];
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  for (const e of ["SPRITE_CONFIG_DIR", ...ENVS]) {
    if (SAVED[e] === undefined) delete process.env[e];
    else process.env[e] = SAVED[e];
  }
});

const writeProviders = (v: unknown) =>
  fs.writeFileSync(path.join(dir, "providers.json"), typeof v === "string" ? v : JSON.stringify(v));

describe("providers.json merge", () => {
  test("no file: presets only", () => {
    const p = loadProviders();
    assert.deepEqual(Object.keys(p).sort(), ["anthropic", "lmstudio", "ollama", "openai", "openrouter"]);
    assert.equal(p.anthropic.smallModel, "claude-haiku-5-5");
    assert.equal(p.lmstudio.baseUrl, "http://localhost:1234/v1");
  });

  test("user entry merges field by field over a preset", () => {
    writeProviders({ providers: { anthropic: { baseUrl: "https://proxy.example/", headers: { "x-a": "1" },
      models: [{ id: "claude-opus-4-7", maxOutput: 64000 }, { id: "custom-1" }] } } });
    const a = loadProviders().anthropic;
    assert.equal(a.baseUrl, "https://proxy.example/");
    assert.equal(a.apiKeyEnv, "ANTHROPIC_API_KEY");
    assert.equal(a.type, "anthropic");
    const opus = a.models!.find((m) => m.id === "claude-opus-4-7")!;
    assert.equal(opus.maxOutput, 64000);
    assert.equal(opus.contextWindow, 1_000_000); // kept from the preset
    assert.ok(a.models!.some((m) => m.id === "custom-1"));
    assert.equal(a.models!.filter((m) => m.id === "claude-opus-4-7").length, 1);
  });

  test("new names add providers", () => {
    writeProviders({ providers: { vllm: { type: "chat", baseUrl: "http://gpu:8000/v1", apiKeyEnv: "MY_KEY",
      smallModel: "tiny", models: [{ id: "m", contextWindow: 32768, cost: { input: 1, output: 2 } }] } } });
    const v = loadProviders().vllm;
    assert.equal(v.smallModel, "tiny");
    assert.deepEqual(v.models![0].cost, { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 });
    assert.ok(loadProviders().openai); // presets untouched
  });
});

describe("providers.json validation", () => {
  const bad = (v: unknown, re: RegExp) => {
    writeProviders(v);
    assert.throws(() => loadProviders(), (e: unknown) => {
      assert.ok(e instanceof ConfigError);
      assert.match((e as Error).message, /providers\.json/);
      assert.match((e as Error).message, re);
      return true;
    });
  };
  test("malformed JSON names the file", () => bad("{ nope", /not valid JSON/));
  test("non-http baseUrl", () => bad({ providers: { x: { type: "chat", baseUrl: "file:///etc/passwd" } } }, /http: or https:/));
  test("garbage baseUrl", () => bad({ providers: { x: { type: "chat", baseUrl: "nope" } } }, /not a valid URL/));
  test("non-string header value", () => bad({ providers: { x: { type: "chat", baseUrl: "http://h", headers: { a: 1 } } } }, /literal string/));
  test("apiKeyEnv must be a name, not a command", () => {
    bad({ providers: { x: { type: "chat", baseUrl: "http://h", apiKeyEnv: "!op read x" } } }, /NAME of an environment variable/);
    bad({ providers: { x: { type: "chat", baseUrl: "http://h", apiKeyEnv: "$KEY" } } }, /NAME/);
  });
  test("plaintext apiKey refused", () => bad({ providers: { x: { type: "chat", baseUrl: "http://h", apiKey: "sk-1" } } }, /apiKey/));
  test("new provider needs type and baseUrl", () => {
    bad({ providers: { x: { baseUrl: "http://h" } } }, /"type" is required/);
    bad({ providers: { x: { type: "chat" } } }, /"baseUrl" is required/);
  });
  test("unknown field and bad name", () => {
    bad({ providers: { x: { type: "chat", baseUrl: "http://h", exec: "ls" } } }, /unknown field "exec"/);
    bad({ providers: { "a/b": { type: "chat", baseUrl: "http://h" } } }, /invalid provider name/);
  });
  test("error text never contains a stored key", () => {
    saveKey("x", "sk-secret-123");
    writeProviders("{ nope");
    assert.throws(() => loadProviders(), (e: unknown) => !/sk-secret/.test((e as Error).message));
  });
});

describe("spec parsing", () => {
  test("bare id is anthropic", () => {
    const s = parseSpec("claude-opus-4-7");
    assert.equal(s.provider, "anthropic");
    assert.equal(s.model, "claude-opus-4-7");
  });
  test("anthropic/x", () => assert.equal(parseSpec("anthropic/claude-haiku-5-5").model, "claude-haiku-5-5"));
  test("splits on first slash only when the prefix is a provider", () => {
    const s = parseSpec("lmstudio/google/gemma-4-e4b");
    assert.equal(s.provider, "lmstudio");
    assert.equal(s.model, "google/gemma-4-e4b");
    assert.equal(parseSpec("openrouter/anthropic/claude-sonnet-5-5").model, "anthropic/claude-sonnet-5-5");
  });
  test("user-defined provider names count", () => {
    writeProviders({ providers: { vllm: { type: "chat", baseUrl: "http://h/v1" } } });
    assert.equal(parseSpec("vllm/a/b").provider, "vllm");
  });
  test("unknown prefix lists known providers", () => {
    assert.throws(() => parseSpec("google/gemma"), (e: unknown) =>
      e instanceof ConfigError && /Unknown provider "google"/.test(e.message) && /lmstudio/.test(e.message));
  });
  test("canonicalSpec", () => assert.equal(canonicalSpec("claude-haiku-5-5"), "anthropic/claude-haiku-5-5"));
});

describe("keys", () => {
  test("env beats stored", () => {
    saveKey("openrouter", "stored");
    process.env.OPENROUTER_API_KEY = "fromenv";
    assert.equal(loadKey("openrouter", "OPENROUTER_API_KEY"), "fromenv");
    delete process.env.OPENROUTER_API_KEY;
    assert.equal(loadKey("openrouter", "OPENROUTER_API_KEY"), "stored");
  });
  test("legacy top-level apiKey means anthropic", () => {
    fs.writeFileSync(configPath(), JSON.stringify({ apiKey: "legacy" }));
    assert.equal(loadKey("anthropic", "ANTHROPIC_API_KEY"), "legacy");
    assert.equal(loadKey("openai", "OPENAI_API_KEY"), undefined);
  });
  test("saving migrates the legacy key and stays 0600", () => {
    fs.writeFileSync(configPath(), JSON.stringify({ apiKey: "legacy" }));
    saveKey("openai", "oa");
    const c = JSON.parse(fs.readFileSync(configPath(), "utf8"));
    assert.deepEqual(c, { keys: { anthropic: "legacy", openai: "oa" } });
    assert.equal(fs.statSync(configPath()).mode & 0o777, 0o600);
    saveApiKey("new");
    assert.equal(JSON.parse(fs.readFileSync(configPath(), "utf8")).keys.anthropic, "new");
  });
  test("clearKey removes only that provider", () => {
    saveKey("a", "1");
    saveKey("b", "2");
    clearKey("a");
    assert.equal(loadKey("a"), undefined);
    assert.equal(loadKey("b"), "2");
  });
  test("provider name __proto__ can't poison lookup", () => {
    assert.equal(loadKey("__proto__"), undefined);
  });
});

describe("resolveTarget", () => {
  test("MissingKeyError names provider and env var", () => {
    assert.throws(() => resolveTarget("claude-haiku-5-5"), (e: unknown) =>
      e instanceof MissingKeyError && e.provider === "anthropic" && e.envVar === "ANTHROPIC_API_KEY" &&
      /ANTHROPIC_API_KEY/.test(e.message));
    assert.deepEqual(missingKey("openrouter/x/y"), { provider: "openrouter", envVar: "OPENROUTER_API_KEY" });
  });
  test("loopback provider needs no key; ollama has no key at all", () => {
    assert.equal(missingKey("lmstudio/foo"), undefined);
    assert.equal(missingKey("ollama/foo"), undefined);
    assert.equal(resolveTarget("lmstudio/google/gemma-4-e4b").model, "google/gemma-4-e4b");
  });
  test("non-loopback chat provider with env var set resolves", () => {
    process.env.OPENROUTER_API_KEY = "k";
    const t = resolveTarget("openrouter/anthropic/claude-sonnet-5-5", { sessionId: "s1" });
    assert.equal(t.providerId, "openrouter");
    assert.equal(t.provider.id, "openrouter");
    assert.equal(t.model, "anthropic/claude-sonnet-5-5");
    assert.equal(t.contextWindow, undefined);
    assert.equal(t.cost, undefined);
  });
  test("loopback with a custom key env but none set: no key needed; ipv6 too", () => {
    writeProviders({ providers: { local: { type: "chat", baseUrl: "http://[::1]:8080/v1", apiKeyEnv: "MY_KEY" } } });
    assert.equal(missingKey("local/m"), undefined);
    writeProviders({ providers: { remote: { type: "chat", baseUrl: "http://example.com/v1", apiKeyEnv: "MY_KEY" } } });
    assert.ok(missingKey("remote/m"));
  });
  test("responses type is not available yet", () => {
    process.env.OPENAI_API_KEY = "k";
    assert.throws(() => resolveTarget("openai/gpt-x"), /Responses adapter isn't available yet/);
  });
  test("fills fields from the Claude catalog", () => {
    process.env.ANTHROPIC_API_KEY = "k";
    const t = resolveTarget("claude-opus-5-5");
    assert.equal(t.providerId, "anthropic");
    assert.equal(t.smallModel, "claude-haiku-5-5");
    assert.equal(t.contextWindow, 1_000_000);
    assert.equal(t.maxOutput, 128_000);
    assert.deepEqual(t.cost, { input: 4, output: 20, cacheWrite: 5, cacheRead: 0.2 });
    assert.equal(resolveTarget("claude-haiku-5-5").cost, undefined); // tiered pricing: show nothing
    assert.equal(resolveTarget("claude-haiku-4-5").contextWindow, 200_000);
  });
  test("unknown model: window/maxOutput/cost stay undefined", () => {
    process.env.ANTHROPIC_API_KEY = "k";
    const t = resolveTarget("claude-future-9");
    assert.equal(t.contextWindow, undefined);
    assert.equal(t.maxOutput, undefined);
    assert.equal(t.cost, undefined);
  });
  test("fills fields from providers.json", () => {
    writeProviders({ providers: { lmstudio: { smallModel: "qwen-small",
      models: [{ id: "google/gemma-4-e4b", contextWindow: 32768, maxOutput: 8192, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }] } } });
    const t = resolveTarget("lmstudio/google/gemma-4-e4b");
    assert.equal(t.smallModel, "qwen-small");
    assert.equal(t.contextWindow, 32768);
    assert.equal(t.maxOutput, 8192);
    assert.deepEqual(t.cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  });
});

describe("picker options and defaults", () => {
  test("lists providers with models; 5.x before 4.x; bare ids for anthropic", () => {
    writeProviders({ providers: { lmstudio: { models: [{ id: "g/x" }] } } });
    const o = modelOptions();
    assert.equal(o[0].spec, "claude-fable-5-2");
    assert.ok(o.findIndex((m) => m.spec === "claude-haiku-5-5") < o.findIndex((m) => m.spec === "claude-opus-4-7"));
    assert.ok(o.some((m) => m.spec === "lmstudio/g/x"));
    assert.ok(!o.some((m) => m.provider === "openrouter")); // no models list
  });
  test("default model", () => assert.equal(DEFAULT_MODEL, "claude-haiku-5-5"));
});

describe("modelParams", () => {
  for (const m of ["claude-fable-5-2", "claude-opus-5-5", "claude-sonnet-5-5"]) {
    test(`${m}: adaptive + high`, () =>
      assert.deepEqual(modelParams(m), { thinking: { type: "adaptive" }, output_config: { effort: "high" } }));
  }
  test("haiku 5.x sends nothing", () => assert.deepEqual(modelParams("claude-haiku-5-5"), {}));
  test("4.x unchanged", () => {
    assert.deepEqual(modelParams("claude-opus-4-7"), { thinking: { type: "adaptive" }, output_config: { effort: "xhigh" } });
    assert.deepEqual(modelParams("claude-sonnet-4-6"), { thinking: { type: "adaptive" }, output_config: { effort: "high" } });
    assert.deepEqual(modelParams("claude-haiku-4-5"), {});
  });
});
