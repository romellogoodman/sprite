import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PRESETS, type ModelEntry, type ProviderConfig, type ProviderType } from "./providers/presets.js";

const DEFAULT_CONFIG_DIR = path.join(os.homedir(), ".config", "sprite");

// SPRITE_CONFIG_DIR overrides the location (read lazily so tests can stub it
// per-run); primarily a test isolation hook.
export function configDir(): string {
  return process.env.SPRITE_CONFIG_DIR || DEFAULT_CONFIG_DIR;
}

export function configPath(): string {
  return path.join(configDir(), "config.json");
}

type Config = {
  /** Saved default model spec (`provider/model` or a bare Claude id); see loadDefaultModel. */
  defaultModel?: string;
  /** Legacy: the Anthropic key, from before per-provider keys. Read always; dropped on next save. */
  apiKey?: string;
  keys?: Record<string, string>;
};

function readConfig(): Config {
  try {
    const c = JSON.parse(fs.readFileSync(configPath(), "utf8")) as Config;
    return c && typeof c === "object" ? c : {};
  } catch {
    return {};
  }
}

function writeConfig(config: Config): void {
  fs.mkdirSync(configDir(), { recursive: true, mode: 0o700 });
  fs.writeFileSync(configPath(), JSON.stringify(config, null, 2) + "\n", {
    mode: 0o600,
  });
  fs.chmodSync(configPath(), 0o600); // `mode` only applies when the file is created
}

function storedKey(provider: string): string | undefined {
  const c = readConfig();
  const k = c.keys && Object.hasOwn(c.keys, provider) ? c.keys[provider] : undefined;
  if (typeof k === "string" && k) return k;
  if (provider === "anthropic" && typeof c.apiKey === "string" && c.apiKey) return c.apiKey;
  return undefined;
}

/**
 * Resolve a provider's key: the env var named by `envVar` first, then the
 * stored key in config.json (`keys[provider]`; the legacy top-level `apiKey`
 * counts as Anthropic's).
 */
export function loadKey(provider: string, envVar?: string): string | undefined {
  if (envVar && process.env[envVar]) return process.env[envVar];
  return storedKey(provider);
}

/** Store a key under `keys[provider]` (0600). Migrates the legacy `apiKey` for anthropic. */
export function saveKey(provider: string, key: string): void {
  const { apiKey: legacy, keys, ...rest } = readConfig();
  const next: Record<string, string> = { ...(keys ?? {}) };
  if (provider === "anthropic") {
    // legacy `apiKey` is superseded by keys.anthropic
  } else if (legacy && !next.anthropic) {
    next.anthropic = legacy;
  }
  next[provider] = key;
  writeConfig({ ...rest, keys: next });
}

/** Forget a stored key (env vars are untouched). */
export function clearKey(provider: string): void {
  const { apiKey: legacy, keys, ...rest } = readConfig();
  const next: Record<string, string> = { ...(keys ?? {}) };
  if (provider !== "anthropic" && legacy && !next.anthropic) next.anthropic = legacy;
  delete next[provider];
  writeConfig({ ...rest, ...(Object.keys(next).length ? { keys: next } : {}) });
}

/** The Anthropic key (env, then stored). Kept for probe.ts and library users. */
export function loadApiKey(): string | undefined {
  return loadKey("anthropic", "ANTHROPIC_API_KEY");
}

export function saveApiKey(apiKey: string): void {
  saveKey("anthropic", apiKey);
}

export function clearApiKey(): void {
  clearKey("anthropic");
}

/**
 * The model chosen at /login, used when neither --model nor SPRITE_MODEL is
 * set. Precedence (see `model()` in util.ts): --model > SPRITE_MODEL > this >
 * the built-in default. Lives in config.json (not providers.json) because it
 * is a choice, not a provider definition.
 */
export function loadDefaultModel(): string | undefined {
  const m = readConfig().defaultModel;
  return typeof m === "string" && m ? m : undefined;
}

export function saveDefaultModel(spec: string): void {
  writeConfig({ ...readConfig(), defaultModel: spec });
}

export function clearDefaultModel(): void {
  const { defaultModel: _drop, ...rest } = readConfig();
  writeConfig(rest);
}

// --- providers.json: user-level provider definitions ---
// Read ONLY from the user config dir (never the project) so a cloned repo
// can't redirect prompts or keys. Pure data: nothing in it is ever executed
// or shell-expanded — keys come from env var *names*, headers are literals.

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

export function providersPath(): string {
  return path.join(configDir(), "providers.json");
}

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const ENV_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const PROVIDER_KEYS = new Set([
  "type", "baseUrl", "apiKeyEnv", "headers", "compat", "smallModel", "models",
]);
const MODEL_KEYS = new Set(["id", "contextWindow", "maxOutput", "cost"]);
const COST_KEYS = ["input", "output", "cacheRead", "cacheWrite"] as const;

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function validateModel(where: string, raw: unknown): ModelEntry {
  const fail = (m: string): never => {
    throw new ConfigError(`${providersPath()}: ${where}: ${m}`);
  };
  if (!isObj(raw)) return fail("must be an object");
  for (const k of Object.keys(raw)) if (!MODEL_KEYS.has(k)) fail(`unknown field "${k}"`);
  if (typeof raw.id !== "string" || !raw.id) fail('"id" must be a non-empty string');
  const m: ModelEntry = { id: raw.id as string };
  for (const k of ["contextWindow", "maxOutput"] as const) {
    if (raw[k] === undefined) continue;
    if (!Number.isInteger(raw[k]) || (raw[k] as number) <= 0) fail(`"${k}" must be a positive integer`);
    m[k] = raw[k] as number;
  }
  if (raw.cost !== undefined) {
    if (!isObj(raw.cost)) return fail('"cost" must be an object');
    for (const k of Object.keys(raw.cost)) {
      if (!(COST_KEYS as readonly string[]).includes(k)) fail(`unknown cost field "${k}"`);
    }
    const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    for (const k of COST_KEYS) {
      const v = raw.cost[k];
      if (v === undefined) continue;
      if (typeof v !== "number" || !Number.isFinite(v) || v < 0) fail(`cost.${k} must be a non-negative number`);
      cost[k] = v as number;
    }
    m.cost = cost;
  }
  return m;
}

/** Validate one user-supplied provider entry (a partial: presets fill the rest). */
function validateEntry(name: string, raw: unknown): Partial<ProviderConfig> {
  const fail = (m: string): never => {
    throw new ConfigError(`${providersPath()}: provider "${name}": ${m}`);
  };
  if (!isObj(raw)) return fail("must be an object");
  for (const k of Object.keys(raw)) {
    if (k === "apiKey") {
      fail('"apiKey" is not allowed here (plaintext keys don\'t belong in this file); use "apiKeyEnv" or log in');
    }
    if (!PROVIDER_KEYS.has(k)) fail(`unknown field "${k}"`);
  }
  const e: Partial<ProviderConfig> = {};
  if (raw.type !== undefined) {
    if (raw.type !== "chat" && raw.type !== "responses" && raw.type !== "anthropic") {
      fail('"type" must be "chat", "responses" or "anthropic"');
    }
    e.type = raw.type as ProviderType;
  }
  if (raw.baseUrl !== undefined) {
    if (typeof raw.baseUrl !== "string") return fail('"baseUrl" must be a string');
    let u: URL;
    try {
      u = new URL(raw.baseUrl);
    } catch {
      return fail(`"baseUrl" is not a valid URL: ${raw.baseUrl}`);
    }
    if (u.protocol !== "http:" && u.protocol !== "https:") {
      fail(`"baseUrl" must use http: or https: (got ${u.protocol})`);
    }
    e.baseUrl = raw.baseUrl;
  }
  if (raw.apiKeyEnv !== undefined) {
    if (typeof raw.apiKeyEnv !== "string" || !ENV_RE.test(raw.apiKeyEnv)) {
      fail('"apiKeyEnv" must be the NAME of an environment variable (letters, digits, underscore); commands and $expansion are not supported');
    }
    e.apiKeyEnv = raw.apiKeyEnv as string;
  }
  if (raw.headers !== undefined) {
    if (!isObj(raw.headers)) return fail('"headers" must be an object of literal strings');
    for (const [k, v] of Object.entries(raw.headers)) {
      if (typeof v !== "string") fail(`header "${k}" must be a literal string`);
    }
    e.headers = Object.fromEntries(Object.entries(raw.headers)) as Record<string, string>;
  }
  if (raw.compat !== undefined) {
    if (!isObj(raw.compat)) return fail('"compat" must be an object');
    e.compat = Object.fromEntries(Object.entries(raw.compat));
  }
  if (raw.smallModel !== undefined) {
    if (typeof raw.smallModel !== "string" || !raw.smallModel) fail('"smallModel" must be a non-empty string');
    e.smallModel = raw.smallModel as string;
  }
  if (raw.models !== undefined) {
    if (!Array.isArray(raw.models)) return fail('"models" must be an array');
    e.models = raw.models.map((m, i) => validateModel(`provider "${name}": models[${i}]`, m));
  }
  return e;
}

function mergeModels(base: ModelEntry[] | undefined, over: ModelEntry[] | undefined): ModelEntry[] | undefined {
  if (!over) return base;
  const out = (base ?? []).map((m) => ({ ...m }));
  for (const m of over) {
    const i = out.findIndex((x) => x.id === m.id);
    if (i === -1) out.push({ ...m });
    else out[i] = { ...out[i], ...m };
  }
  return out;
}

function mergeProvider(base: ProviderConfig | undefined, over: Partial<ProviderConfig>): ProviderConfig {
  const b = base ?? ({} as Partial<ProviderConfig>);
  const merged = { ...b, ...over } as ProviderConfig;
  if (b.headers || over.headers) merged.headers = { ...b.headers, ...over.headers };
  if (b.compat || over.compat) merged.compat = { ...b.compat, ...over.compat };
  const models = mergeModels(b.models, over.models);
  if (models) merged.models = models;
  return merged;
}

/**
 * Parse providers.json text into validated partial entries. Throws
 * ConfigError naming the file and the problem. Exported for tests.
 */
export function parseProvidersFile(text: string): Record<string, Partial<ProviderConfig>> {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new ConfigError(`${providersPath()}: not valid JSON (${(err as Error).message})`);
  }
  if (!isObj(raw)) throw new ConfigError(`${providersPath()}: top level must be an object`);
  for (const k of Object.keys(raw)) {
    if (k !== "providers") throw new ConfigError(`${providersPath()}: unknown top-level field "${k}"`);
  }
  if (raw.providers === undefined) return {};
  if (!isObj(raw.providers)) throw new ConfigError(`${providersPath()}: "providers" must be an object`);
  const out: Record<string, Partial<ProviderConfig>> = Object.create(null);
  for (const [name, entry] of Object.entries(raw.providers)) {
    if (!NAME_RE.test(name)) {
      throw new ConfigError(`${providersPath()}: invalid provider name "${name}" (letters, digits, . _ - ; no "/")`);
    }
    out[name] = validateEntry(name, entry);
  }
  return out;
}

/**
 * Built-in presets with providers.json merged over them. A missing file is
 * fine; a malformed one throws ConfigError. Reads the file each call (it's
 * small) so edits show up without a restart.
 */
export function loadProviders(): Record<string, ProviderConfig> {
  let text: string | undefined;
  try {
    text = fs.readFileSync(providersPath(), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new ConfigError(`${providersPath()}: cannot read (${(err as Error).message})`);
    }
  }
  const user = text === undefined ? {} : parseProvidersFile(text);
  const out: Record<string, ProviderConfig> = Object.create(null);
  for (const [name, p] of Object.entries(PRESETS)) out[name] = mergeProvider(undefined, p);
  for (const [name, over] of Object.entries(user)) {
    const merged = mergeProvider(out[name], over);
    if (!merged.type) {
      throw new ConfigError(`${providersPath()}: provider "${name}": "type" is required for a new provider`);
    }
    if (merged.type !== "anthropic" && !merged.baseUrl) {
      throw new ConfigError(`${providersPath()}: provider "${name}": "baseUrl" is required`);
    }
    out[name] = merged;
  }
  return out;
}

// --- writing providers.json (from /login) ---

/** Why `name` can't be a provider name, or undefined if it's fine. */
export function validateProviderName(name: string): string | undefined {
  if (!name) return "a name is required";
  if (!NAME_RE.test(name)) return "use letters, digits, . _ - (start with a letter or digit; no \"/\")";
  return undefined;
}

/** Why `url` can't be a baseUrl (http or https only), or undefined if it's fine. */
export function validateBaseUrl(url: string): string | undefined {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return "not a valid URL (try http://localhost:8080/v1)";
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return "must start with http:// or https://";
  return undefined;
}

/**
 * Add or update one provider entry in the user-level providers.json: merged
 * over any existing entry of that name, every other entry untouched. The file
 * is created 0600 in the config dir. The merged entry goes through the same
 * validation as a hand-edited file (so `apiKey` is rejected and a plaintext key
 * can never land here), and an existing file that doesn't parse is NOT
 * overwritten — ConfigError instead.
 */
export function saveProviderEntry(name: string, entry: Partial<ProviderConfig>): void {
  const bad = validateProviderName(name);
  if (bad) throw new ConfigError(`invalid provider name "${name}": ${bad}`);
  let existing: Record<string, Partial<ProviderConfig>> = {};
  try {
    existing = parseProvidersFile(fs.readFileSync(providersPath(), "utf8"));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  const merged = mergeProvider(existing[name] as ProviderConfig | undefined, entry);
  const providers: Record<string, unknown> = { ...existing, [name]: merged };
  const text = JSON.stringify({ providers }, null, 2) + "\n";
  parseProvidersFile(text); // validate before touching disk
  fs.mkdirSync(configDir(), { recursive: true, mode: 0o700 });
  fs.writeFileSync(providersPath(), text, { mode: 0o600 });
  fs.chmodSync(providersPath(), 0o600);
}

/** Remember a model id (typed at /login) so /model lists it for that provider. */
export function saveProviderModel(name: string, id: string): void {
  if (!id) return;
  saveProviderEntry(name, { models: [{ id }] });
}

// --- per-project bash allowlist, stored in the USER config dir ---
// Keyed by absolute cwd so a cloned repo can't pre-seed its own allowances.

const projectsPath = () => path.join(configDir(), "projects.json");

type ProjectSettings = {
  allowBash?: string[];
  /**
   * Absolute directories in which `edit_file` may write without prompting.
   * Populated by user-approved "always" choices on the write-confirmation
   * prompt. Only consulted for paths outside the workspace; in-workspace
   * writes never touch this list.
   */
  allowWrite?: string[];
};

type ProjectsFile = Record<string, ProjectSettings>;

function projectKey(): string {
  return fs.realpathSync(process.cwd());
}

// Parsed projects.json is cached in memory — isBashAllowed/isWriteAllowed are
// hit on every bash call and every out-of-tree write. Keyed by the file path
// (which follows SPRITE_CONFIG_DIR) so test isolation still works. The cache
// is owned by this process: writeProjects refreshes it, so it only goes stale
// if another process edits the file, which the per-cwd keying makes moot.
const projectsCache = new Map<string, ProjectsFile>();

function readProjects(): ProjectsFile {
  const file = projectsPath();
  const cached = projectsCache.get(file);
  if (cached) return cached;
  let parsed: ProjectsFile;
  try {
    parsed = JSON.parse(fs.readFileSync(file, "utf8")) as ProjectsFile;
  } catch {
    parsed = {};
  }
  projectsCache.set(file, parsed);
  return parsed;
}

function writeProjects(p: ProjectsFile): void {
  fs.mkdirSync(configDir(), { recursive: true, mode: 0o700 });
  fs.writeFileSync(projectsPath(), JSON.stringify(p, null, 2) + "\n", {
    mode: 0o600,
  });
  projectsCache.set(projectsPath(), p);
}

// Shell control operators — commands containing these always require
// confirmation so an allowed prefix can't be chained into something else.
const SHELL_META = /[;&|`<>\n]|\$\(/;

/**
 * `allow` is injectable for tests. In the real call path it's read from the
 * per-project entry in projects.json; tests pass their own list to avoid
 * touching ~/.config.
 */
export function isBashAllowed(
  command: string,
  allow?: readonly string[],
): boolean {
  if (SHELL_META.test(command)) return false;
  const cmd = command.trim();
  const prefixes =
    allow ?? readProjects()[projectKey()]?.allowBash ?? [];
  return prefixes.some((p) => {
    const prefix = p.trim();
    if (!prefix) return false;
    return cmd === prefix || cmd.startsWith(prefix + " ");
  });
}

export function allowBashPrefix(prefix: string): void {
  const clean = prefix.trim();
  if (!clean) return;
  const all = readProjects();
  const key = projectKey();
  const entry = all[key] ?? {};
  const allow = entry.allowBash ?? [];
  if (!allow.includes(clean)) allow.push(clean);
  all[key] = { ...entry, allowBash: allow };
  writeProjects(all);
}

// Commands that execute whatever follows them. Allowlisting any of these as
// a prefix is equivalent to allowlisting everything, so we only ever suggest
// the full exact command instead.
const BARE_WRAPPERS = new Set([
  "bash", "sh", "zsh", "fish",
  "sudo", "doas",
  "env", "nice", "nohup", "time", "timeout",
  "xargs", "exec", "eval",
  "python", "python3", "node", "perl", "ruby", "awk", "find",
]);

/**
 * Suggest a prefix to save for "always allow". Uses the second token only
 * when it looks like a subcommand (git log, npm run, cargo build) — not a
 * flag, path, or argument — so `rm -rf foo` suggests `rm`, not `rm -rf`.
 */
export function suggestBashPrefix(command: string): string {
  const parts = command.trim().split(/\s+/);
  const [cmd, arg] = parts;
  if (!cmd) return "";
  if (BARE_WRAPPERS.has(cmd)) return command.trim();
  if (arg && /^[a-z][\w-]*$/.test(arg)) return `${cmd} ${arg}`;
  return cmd;
}

// --- per-project write allowlist, parallel to the bash one above ---
// Used only for edit_file writes *outside* the workspace. In-workspace writes
// go through without consulting this list. No shell-meta short-circuit —
// filesystem paths don't have shell semantics; a directory-prefix match is
// safe on its own.

/** Does `parent` contain `child` (strictly below it, no equality)? */
function isInsideDir(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/**
 * Is this absolute path covered by any entry in the write allowlist? The
 * match is by directory-prefix: allow `/a/b` permits writes to `/a/b/c.txt`,
 * `/a/b/sub/d.txt`, etc., but not `/a/sibling` or `/a/bc`.
 *
 * `allow` is injectable for tests (skips the projects.json read).
 */
export function isWriteAllowed(
  absPath: string,
  allow?: readonly string[],
): boolean {
  const dirs =
    allow ?? readProjects()[projectKey()]?.allowWrite ?? [];
  return dirs.some((d) => {
    const dir = d.trim();
    if (!dir) return false;
    return absPath === dir || isInsideDir(dir, absPath);
  });
}

/**
 * Persist a directory as user-approved for out-of-workspace writes.
 *
 * Defense-in-depth: we refuse to store any prefix that would cover the
 * sprite config dir. The edit_file hard-refusal on CONFIG_DIR catches the
 * actual write regardless, but this keeps the allowlist from looking
 * dangerous in `projects.json`, and stops `isWriteAllowed` returning `true`
 * for a path whose write would then throw.
 */
export function allowWriteDir(absDir: string): void {
  const clean = absDir.trim();
  if (!clean || !path.isAbsolute(clean)) return;
  // Refuse any prefix that would allow silent writes to sprite's own
  // config dir (either equal to or an ancestor of CONFIG_DIR). The hard
  // refusal in edit_file catches the write itself, but suppressing the
  // allowlist write too keeps projects.json from encoding a prefix whose
  // implied allowance is a lie.
  const cfg = configDir();
  if (clean === cfg || isInsideDir(clean, cfg)) {
    return;
  }
  const all = readProjects();
  const key = projectKey();
  const entry = all[key] ?? {};
  const allow = entry.allowWrite ?? [];
  if (!allow.includes(clean)) allow.push(clean);
  all[key] = { ...entry, allowWrite: allow };
  writeProjects(all);
}

/**
 * Suggest the directory to save for "always allow writes under …".
 *
 * When the target file's parent chain includes ancestors that don't yet
 * exist, return the shallowest such ancestor — i.e. the directory the write
 * is about to create. This makes scaffolding a new project approvable in
 * one click: the first write under `~/Desktop/new-proj/` (which doesn't
 * exist yet) suggests `~/Desktop/new-proj`, covering every subsequent
 * write into its subtree.
 *
 * When every ancestor already exists, return the immediate parent — the
 * narrowest sensible scope.
 */
export function suggestWriteDir(absFilePath: string): string {
  const immediate = path.dirname(absFilePath);
  let dir = immediate;
  while (true) {
    const parent = path.dirname(dir);
    if (parent === dir) return immediate; // hit filesystem root
    if (fs.existsSync(parent)) return dir;
    dir = parent;
  }
}
