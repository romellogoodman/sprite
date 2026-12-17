import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Point config at a scratch dir BEFORE loading modules that read it.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sprite-disc-"));
process.env.SPRITE_CONFIG_DIR = dir;

const { withDiscovery, listModels, clearDiscoveryCache, lmstudioFound, ollamaFound, openrouterFound, llamacppFound, lmstudioModels, ollamaModels } =
  await import("./discover.js");
const { providersPath } = await import("../config.js");
const { usageCost, formatCost } = await import("../cost.js");

type Handler = (req: http.IncomingMessage, body: string) => { status?: number; json?: unknown };
async function serve(h: Handler) {
  const hits: string[] = [];
  const srv = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      hits.push(`${req.method} ${req.url}`);
      const r = h(req, body);
      res.writeHead(r.status ?? 200, { "content-type": "application/json" });
      res.end(JSON.stringify(r.json ?? {}));
    });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const port = (srv.address() as any).port as number;
  return { port, hits, close: () => srv.close() };
}

function writeProviders(p: Record<string, unknown>) {
  fs.mkdirSync(path.dirname(providersPath()), { recursive: true });
  fs.writeFileSync(providersPath(), JSON.stringify({ providers: p }));
}
const target = (providerId: string, model: string, extra: object = {}) =>
  ({ provider: {} as any, model, providerId, ...extra }) as any;

beforeEach(() => clearDiscoveryCache());

test("lmstudio: loaded context wins, small context + no tool-use warn", () => {
  const json = { models: [
    { type: "llm", key: "a/b", max_context_length: 131072, capabilities: { trained_for_tool_use: false },
      loaded_instances: [{ id: "a/b", config: { context_length: 8192 } }] },
    { type: "llm", key: "c", max_context_length: 262144, loaded_instances: [] },
  ] };
  const f = lmstudioFound("lmstudio/a/b", "a/b", json);
  assert.equal(f.contextWindow, 8192);
  assert.match(f.notice!, /8K of context/);
  assert.match(f.notice!, /not trained for tool use/);
  const g = lmstudioFound("lmstudio/c", "c", json);
  // Not loaded: the trained max (262K) isn't what a JIT load will get, so
  // report unknown and ask withDiscovery not to cache it.
  assert.equal(g.contextWindow, undefined);
  assert.equal(g.retry, true);
  assert.equal(g.notice, undefined);
  assert.deepEqual(lmstudioFound("x", "missing", json), {});
});

test("lmstudio listing keeps LLMs only", () => {
  assert.deepEqual(lmstudioModels({ models: [{ type: "llm", key: "m" }, { type: "embedding", key: "e" }] }), ["m"]);
  assert.deepEqual(ollamaModels({ models: [{ name: "llama3:8b" }] }), ["llama3:8b"]);
});

test("ollama: running ctx, num_ctx, and assumed 4K", () => {
  const show = { model_info: { "llama.context_length": 131072 }, parameters: "" };
  const a = ollamaFound("ollama/m", show, { models: [{ name: "m", context_length: 32768 }] }, "m");
  assert.equal(a.contextWindow, 32768);
  assert.equal(a.notice, undefined);
  const b = ollamaFound("ollama/m", { ...show, parameters: "num_ctx    8192\nstop x" }, undefined, "m");
  assert.equal(b.contextWindow, 8192);
  assert.match(b.notice!, /OLLAMA_CONTEXT_LENGTH/);
  // Not running yet, nothing pinned: unknown and re-probed, not a cached 4K guess.
  const c = ollamaFound("ollama/m", show, undefined, "m");
  assert.deepEqual(c, { retry: true });
  // Running but the server doesn't report its window: assume the 4K default.
  const d = ollamaFound("ollama/m", show, { models: [{ name: "m" }] }, "m");
  assert.equal(d.contextWindow, 4096);
  assert.match(d.notice!, /assumed 4K/);
});

test("openrouter and llama.cpp parsers", () => {
  const f = openrouterFound("x/y", { data: [{ id: "x/y", context_length: 64000, top_provider: { max_completion_tokens: 8000 } }] });
  assert.deepEqual(f, { contextWindow: 64000, maxOutput: 8000 });
  assert.equal(llamacppFound({ default_generation_settings: { n_ctx: 4096 } }).contextWindow, 4096);
});

test("withDiscovery: explicit config wins and makes no request", async () => {
  const s = await serve(() => ({ json: {} }));
  writeProviders({ local: { type: "chat", baseUrl: `http://127.0.0.1:${s.port}/v1` } });
  const t = await withDiscovery(target("local", "m", { contextWindow: 1234 }));
  assert.equal(t.contextWindow, 1234);
  assert.equal(s.hits.length, 0);
  s.close();
});

test("withDiscovery: llama.cpp /props, cached per provider+model", async () => {
  const s = await serve((req) => (req.url === "/props" ? { json: { default_generation_settings: { n_ctx: 32768 } } } : { status: 404 }));
  writeProviders({ local: { type: "chat", baseUrl: `http://127.0.0.1:${s.port}/v1` } });
  const t1 = await withDiscovery(target("local", "m"));
  const t2 = await withDiscovery(target("local", "m"));
  assert.equal(t1.contextWindow, 32768);
  assert.equal(t2.contextWindow, 32768);
  assert.equal(s.hits.length, 1);
  s.close();
});

test("withDiscovery: failure is cached, never throws, leaves fields undefined", async () => {
  const s = await serve(() => ({ status: 500 }));
  writeProviders({ local: { type: "chat", baseUrl: `http://127.0.0.1:${s.port}/v1` } });
  const t = await withDiscovery(target("local", "m"));
  assert.equal(t.contextWindow, undefined);
  const n = s.hits.length;
  assert.ok(n <= 2);
  await withDiscovery(target("local", "m"));
  assert.equal(s.hits.length, n);
  s.close();
  // connection refused
  writeProviders({ gone: { type: "chat", baseUrl: `http://127.0.0.1:${s.port}/v1` } });
  assert.equal((await withDiscovery(target("gone", "m"))).contextWindow, undefined);
});

test("withDiscovery: lmstudio by :1234 path is covered via name; listModels live", async () => {
  const s = await serve((req) =>
    req.url === "/api/v1/models"
      ? { json: { models: [{ type: "llm", key: "g", max_context_length: 100000, loaded_instances: [{ id: "g", config: { context_length: 4096 } }] }, { type: "embedding", key: "e" }] } }
      : { status: 404 },
  );
  writeProviders({ lmstudio: { baseUrl: `http://127.0.0.1:${s.port}/v1` } });
  const t = await withDiscovery(target("lmstudio", "g"));
  assert.equal(t.contextWindow, 4096);
  assert.match(t.notice!, /lmstudio\/g is loaded with 4K of context/);
  assert.deepEqual(await listModels("lmstudio"), ["g"]);
  s.close();
});

test("listModels: ollama /api/tags; down server ⇒ []", async () => {
  const s = await serve((req) => (req.url === "/api/tags" ? { json: { models: [{ name: "q:7b" }] } } : { status: 404 }));
  writeProviders({ ollama: { baseUrl: `http://127.0.0.1:${s.port}/v1` } });
  assert.deepEqual(await listModels("ollama"), ["q:7b"]);
  s.close();
  assert.deepEqual(await listModels("ollama"), []);
});

test("cost: uncached = input - cacheRead - cacheWrite", () => {
  const c = { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 };
  const d = usageCost(c, { input: 1_000_000, output: 100_000, cacheRead: 600_000, cacheWrite: 200_000 });
  assert.ok(Math.abs(d - (0.2 * 2 + 0.6 * 0.1 + 0.2 * 2.5 + 0.1 * 10)) < 1e-9);
  assert.equal(formatCost(0.001), "<$0.01");
  assert.equal(formatCost(0.04), "$0.04");
  assert.equal(formatCost(12.345), "$12.35");
});
