import { test, beforeEach, describe } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sprite-login-"));
process.env.SPRITE_CONFIG_DIR = dir;
delete process.env.SPRITE_MODEL;

const cfg = await import("../config.js");
const login = await import("./login.js");
const { resolveTarget, missingKey, modelOptions } = await import("./index.js");
const { model } = await import("../util.js");

type Handler = (req: http.IncomingMessage) => { status?: number; json?: unknown };
async function serve(h: Handler) {
  const seen: { url: string; auth?: string }[] = [];
  const srv = http.createServer((req, res) => {
    seen.push({ url: req.url!, auth: req.headers.authorization });
    const r = h(req);
    res.writeHead(r.status ?? 200, { "content-type": "application/json" });
    res.end(JSON.stringify(r.json ?? {}));
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const port = (srv.address() as any).port as number;
  return { base: `http://127.0.0.1:${port}/v1`, seen, close: () => srv.close() };
}

beforeEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  delete process.env.SPRITE_MODEL;
  delete process.env.OPENAI_API_KEY;
});

describe("providers.json writer", () => {
  test("creates the file 0600, merges, never clobbers other entries", () => {
    cfg.saveProviderEntry("mine", { type: "chat", baseUrl: "http://localhost:8080/v1" });
    assert.equal(fs.statSync(cfg.providersPath()).mode & 0o777, 0o600);
    cfg.saveProviderEntry("other", { type: "responses", baseUrl: "https://x.example/v1", apiKeyEnv: "X_KEY" });
    cfg.saveProviderModel("mine", "m1");
    cfg.saveProviderModel("mine", "m2");
    cfg.saveProviderModel("mine", "m1");
    const all = cfg.loadProviders();
    assert.equal(all.mine.baseUrl, "http://localhost:8080/v1");
    assert.deepEqual(all.mine.models?.map((m) => m.id), ["m1", "m2"]);
    assert.equal(all.other.apiKeyEnv, "X_KEY");
    assert.ok(all.anthropic && all.lmstudio, "presets still there");
  });

  test("a preset can be given a typed model without redefining it", () => {
    cfg.saveProviderModel("openrouter", "anthropic/claude-sonnet-5-5");
    const o = cfg.loadProviders().openrouter;
    assert.equal(o.baseUrl, "https://openrouter.ai/api/v1");
    assert.deepEqual(o.models?.map((m) => m.id), ["anthropic/claude-sonnet-5-5"]);
    assert.ok(modelOptions().some((m) => m.spec === "openrouter/anthropic/claude-sonnet-5-5"));
  });

  test("refuses to overwrite a malformed file", () => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(cfg.providersPath(), "{ not json");
    assert.throws(() => cfg.saveProviderEntry("x", { type: "chat", baseUrl: "http://a/v1" }), cfg.ConfigError);
    assert.equal(fs.readFileSync(cfg.providersPath(), "utf8"), "{ not json");
  });

  test("rejects bad names, bad URLs, and a plaintext apiKey", () => {
    assert.ok(cfg.validateProviderName("a/b"));
    assert.ok(cfg.validateProviderName(""));
    assert.equal(cfg.validateProviderName("my-box.1"), undefined);
    assert.ok(cfg.validateBaseUrl("ftp://x"));
    assert.ok(cfg.validateBaseUrl("nope"));
    assert.equal(cfg.validateBaseUrl("https://x.example/v1"), undefined);
    assert.throws(() => cfg.saveProviderEntry("a/b", { type: "chat", baseUrl: "http://a/v1" }), cfg.ConfigError);
    assert.throws(() => cfg.saveProviderEntry("k", { type: "chat", baseUrl: "http://a/v1", apiKey: "sk-secret" } as any), cfg.ConfigError);
    assert.equal(fs.existsSync(cfg.providersPath()), false);
  });
});

describe("keys for custom providers", () => {
  test("a stored key is found with no apiKeyEnv, never lands in providers.json", () => {
    login.commitCredentials("mybox", { custom: { name: "mybox", baseUrl: "https://box.example/v1", type: "chat" }, key: "sk-custom-123456" });
    assert.equal(cfg.loadKey("mybox"), "sk-custom-123456");
    assert.ok(!fs.readFileSync(cfg.providersPath(), "utf8").includes("sk-custom"));
    assert.equal(fs.statSync(cfg.configPath()).mode & 0o777, 0o600);
    assert.equal(missingKey("mybox/m"), undefined); // custom providers never block on a key
    resolveTarget("mybox/m"); // builds the provider with the stored key
    cfg.clearKey("mybox");
    assert.equal(cfg.loadKey("mybox"), undefined);
  });
});

describe("saved default model and precedence", () => {
  test("--model/SPRITE_MODEL > saved default > built-in", () => {
    assert.equal(model(), "claude-haiku-5-5");
    login.commitModel("openrouter", "anthropic/claude-sonnet-5-5", true);
    assert.equal(cfg.loadDefaultModel(), "openrouter/anthropic/claude-sonnet-5-5");
    assert.equal(model(), "openrouter/anthropic/claude-sonnet-5-5");
    process.env.SPRITE_MODEL = "lmstudio/x";
    assert.equal(model(), "lmstudio/x");
    delete process.env.SPRITE_MODEL;
    cfg.clearDefaultModel();
    assert.equal(model(), "claude-haiku-5-5");
  });

  test("keys and the default coexist in config.json; anthropic is bare; listed models aren't stored", () => {
    cfg.saveKey("openai", "sk-aaaaaaaa");
    assert.equal(login.commitModel("anthropic", "claude-opus-5-5", false), "claude-opus-5-5");
    assert.equal(login.commitModel("openai", "gpt-5", false), "openai/gpt-5");
    assert.equal(cfg.loadKey("openai"), "sk-aaaaaaaa");
    assert.equal(cfg.loadDefaultModel(), "openai/gpt-5");
    assert.equal(fs.existsSync(cfg.providersPath()), false);
  });
});

describe("model lists", () => {
  test("parseOpenAIList and the OpenAI chat filter", () => {
    const ids = login.parseOpenAIList({ data: [{ id: "gpt-5" }, { id: "text-embedding-3-small" }, { id: "o3" }, { id: "whisper-1" }, { id: "gpt-5-2025-08-07" }, { id: "gpt-4o-mini-tts" }, { id: "dall-e-3" }, { id: "gpt-5" }, { id: 7 }] });
    assert.equal(ids.length, 7);
    assert.deepEqual(login.filterOpenAIChat(ids), ["o3", "gpt-5"]);
    assert.deepEqual(login.parseOpenAIList({ models: [] }), []);
    assert.deepEqual(login.parseOpenAIList("x"), []);
  });

  test("custom provider: lists GET /models with the bearer key", async () => {
    const s = await serve(() => ({ json: { data: [{ id: "a" }, { id: "b" }] } }));
    try {
      const c = { type: "chat" as const, baseUrl: s.base };
      assert.deepEqual(await login.fetchModelList("mybox", c, "sk-test-key-1"), { ids: ["a", "b"] });
      assert.equal(s.seen[0].url, "/v1/models");
      assert.equal(s.seen[0].auth, "Bearer sk-test-key-1");
    } finally { s.close(); }
  });

  test("custom provider: failure or wrong shape ⇒ empty list with a reason (type the id)", async () => {
    const bad = await serve(() => ({ status: 500 }));
    const odd = await serve(() => ({ json: { nope: true } }));
    try {
      const a = await login.fetchModelList("x", { type: "chat", baseUrl: bad.base });
      assert.deepEqual(a.ids, []);
      assert.match(a.error!, /HTTP 500/);
      const b = await login.fetchModelList("x", { type: "chat", baseUrl: odd.base });
      assert.deepEqual(b.ids, []);
      assert.match(b.error!, /OpenAI shape/);
      const c = await login.fetchModelList("x", { type: "chat", baseUrl: "http://127.0.0.1:1/v1" });
      assert.deepEqual(c.ids, []);
      assert.ok(c.error);
    } finally { bad.close(); odd.close(); }
  });

  test("anthropic lists the catalog; openrouter is not listable", () => {
    const all = cfg.loadProviders();
    assert.equal(login.isListable("anthropic", all.anthropic), true);
    assert.equal(login.isListable("openrouter", all.openrouter), false);
    assert.equal(login.isListable("openai", all.openai), true);
    assert.equal(login.isListable("mybox", { type: "chat", baseUrl: "https://openrouter.ai/api/v1" }), false);
  });

  test("lmstudio: fetchModelList uses the live listing", async () => {
    const s = await serve((req) =>
      req.url === "/api/v1/models" ? { json: { models: [{ type: "llm", key: "google/gemma" }, { type: "embedding", key: "emb" }] } } : { status: 404 });
    const port = new URL(s.base).port;
    cfg.saveProviderEntry("lmstudio", { baseUrl: `http://localhost:${port}/v1` });
    try {
      const r = await login.fetchModelList("lmstudio", cfg.loadProviders().lmstudio);
      assert.deepEqual(r.ids, ["google/gemma"]);
    } finally { s.close(); }
  });
});

describe("verifyCredential", () => {
  test("ok, rejected key (masked), no /models route, unreachable", async () => {
    const key = "sk-super-secret-key-999";
    const ok = await serve((req) => (req.headers.authorization === `Bearer ${key}` ? { json: { data: [] } } : { status: 401 }));
    const none = await serve(() => ({ status: 404 }));
    try {
      const c = { type: "chat" as const, baseUrl: ok.base };
      assert.deepEqual(await login.verifyCredential("mybox", c, key), { ok: true });
      const bad = await login.verifyCredential("mybox", c, "sk-wrong-key-000000");
      assert.equal(bad.ok, false);
      assert.match((bad as any).error, /rejected the key/);
      assert.ok(!(bad as any).error.includes("sk-wrong"));
      const nr = await login.verifyCredential("mybox", { type: "chat", baseUrl: none.base }, undefined);
      assert.equal(nr.ok, true);
      assert.match((nr as any).note, /no \/models route/);
      const down = await login.verifyCredential("mybox", { type: "chat", baseUrl: "http://127.0.0.1:1/v1" }, key);
      assert.equal(down.ok, false);
      assert.ok(!(down as any).error.includes(key));
      const hosted = await login.verifyCredential("openai", { type: "responses", baseUrl: none.base }, key);
      assert.equal(hosted.ok, false); // a hosted provider with a missing /models is an error, not "unverifiable"
    } finally { ok.close(); none.close(); }
  });

  test("anthropic: x-api-key against /v1/models", async () => {
    let hdr: string | string[] | undefined;
    const s = await serve((req) => { hdr = req.headers["x-api-key"]; return { json: { data: [] } }; });
    try {
      const base = s.base.replace(/\/v1$/, "");
      const r = await login.verifyCredential("anthropic", { type: "anthropic", baseUrl: base }, "sk-ant-abc123456");
      assert.equal(r.ok, true);
      assert.equal(hdr, "sk-ant-abc123456");
      assert.match(s.seen[0].url, /^\/v1\/models/);
    } finally { s.close(); }
  });
});

describe("provider choices and the live picker set", () => {
  test("status reflects stored keys, env, and loopback", () => {
    process.env.OPENAI_API_KEY = "sk-env-1234567";
    cfg.saveKey("openrouter", "sk-or-v1-abcdefgh");
    const by = Object.fromEntries(login.providerChoices().map((c) => [c.id, c.status]));
    assert.equal(by.openai, "$OPENAI_API_KEY set");
    assert.equal(by.openrouter, "key saved");
    assert.equal(by.anthropic, "");
    assert.equal(by.lmstudio, "no key needed");
    assert.equal(by.ollama, "no key needed");
    const live = login.pickerProviders().map((p) => p.id);
    assert.ok(live.includes("openai") && live.includes("lmstudio") && live.includes("ollama"));
    assert.ok(!live.includes("openrouter") && !live.includes("anthropic"));
  });
});

test("suggestProviderName: a name to offer for a custom base URL", async () => {
  const { suggestProviderName } = await import("./login.js");
  assert.equal(suggestProviderName("http://127.0.0.1:4655/v1"), "local4655");
  assert.equal(suggestProviderName("http://localhost:8080/v1"), "local8080");
  assert.equal(suggestProviderName("https://api.together.xyz/v1"), "together");
  assert.equal(suggestProviderName("https://inference.example.co/v1"), "example");
  assert.equal(suggestProviderName("http://127.0.0.1:4655/v1", ["local4655"]), "local4655-2");
  assert.equal(suggestProviderName("not a url"), "custom");
});

test("keyOptional: custom entries and loopback servers don't need a key", async () => {
  const { keyOptional } = await import("./login.js");
  assert.equal(keyOptional({ type: "chat", baseUrl: "http://127.0.0.1:4655/v1" }), true);
  assert.equal(keyOptional({ type: "chat", baseUrl: "https://inference.example.co/v1" }), true); // no apiKeyEnv
  assert.equal(keyOptional({ type: "chat", baseUrl: "http://localhost:1234/v1", apiKeyEnv: "LMSTUDIO_API_KEY" }), true);
  assert.equal(keyOptional({ type: "chat", baseUrl: "https://openrouter.ai/api/v1", apiKeyEnv: "OPENROUTER_API_KEY" }), false);
});

test("verifyCredential: an unreachable server is flagged as such, not as a bad key", async () => {
  const { verifyCredential } = await import("./login.js");
  const r = await verifyCredential("x", { type: "chat", baseUrl: "http://127.0.0.1:9/v1" }, undefined);
  assert.equal(r.ok, false);
  assert.equal(!r.ok && r.unreachable, true);
  assert.match(!r.ok ? r.error : "", /is the server running/);
});
