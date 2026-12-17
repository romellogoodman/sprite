# sprite

A CLI coding agent — an LLM in a loop with a handful of tools. It works in whatever directory you run it from.

## Architecture

1. Read user input
2. Send history + tool definitions to the model, through a `Provider`
3. If the response has tool calls, execute them locally, append tool results
4. Repeat 2–3 until the model stops calling tools
5. Print the response; go to 1

The model never touches the filesystem — it requests, the loop executes.

Sprite is multi-provider. The loop, sessions and UI speak only the neutral `Message` types (`src/types.ts`: user / assistant with text, thinking and `toolCall` blocks / `toolResult`). A `Provider` (`providers/types.ts`) has one method, `stream(req, onEvent)`, which resolves with a complete `AssistantMessage`; each adapter owns its wire format and maps failures onto the typed errors in `providers/errors.ts`. Three adapters: Anthropic Messages, OpenAI Chat Completions (LM Studio, Ollama, OpenRouter, …) and OpenAI Responses. A model spec (`provider/model`, bare id = Anthropic) resolves to a `Target` (provider + model + context window, cost, `smallModel`, notice).

## Stack

TypeScript/Node (ESM), `@anthropic-ai/sdk` (Anthropic adapter only; the OpenAI-style adapters are hand-written `fetch` + SSE, no `openai` package), `ink`+React for the TUI.

- Run: `npm start`
- Typecheck: `npm run typecheck`
- Test: `npm test` (every `src/**/*.test.ts`; fixture-driven, no API keys or network needed)
- Probe: `npm run probe` — real-API behavior battery (tool calls, caching, thinking); reports to `docs/probes/`

## Layout

- `src/cli.tsx` — entry; routes to `<App />`, stdin pipe, or headless `runPrint()`; owns the `--help` text
- `src/index.ts` — library entry for `import { runTurn } from "sprite"`
- `src/types.ts` — the neutral `Message`/`ToolDef`/`Usage` types everything speaks
- `src/util.ts` — `model()` (`SPRITE_MODEL` or the default), `withTimeout`
- `src/agent.ts` — `runTurn()` loop, `@path` expansion, `AgentEvent`; wires discovery, overflow recovery, auto-compact and the loop guard
- `src/execute.ts` — per-call execution: argument repair, `LoopGuard`, parallel read-only batches
- `src/prompt.ts` — `buildSystemPrompt(cwd, model)`, plan-mode reminder, per-model-family prompt additions
- `src/context.ts` — loads `AGENTS.md`/`CLAUDE.md`/notes into the system prompt (shared by the loop and the classifier)
- `src/compact.ts` — `/compact` and auto-compact: cache-sharing summary request, overflow pruning
- `src/classify.ts` — auto-mode bash classifier: deterministic pre-check, then one small-model call
- `src/sandbox.ts` — macOS Seatbelt policy and `sandbox-exec` argv for bash
- `src/cost.ts` — `usageCost`/`formatCost` for the status-line cost
- `src/tools.ts` — tool defs + execution, `ToolContext`, `headlessContext()`, 50 KB output cap, bash/edit gates
- `src/commands.ts` — custom `/command` loader (`.sprite/commands/*.md`)
- `src/models.ts` — Claude catalog (context window, max output, prices) for the picker and the `anthropic` preset
- `src/print.ts` — `-p` one-shot mode, `--json` event stream (v1); exits 2 when a tool call was denied so a parent composing runs can tell "did the work" from "gave up"
- `src/session.ts` — JSONL persistence under `~/.config/sprite/sessions/`, cross-session notes under `~/.config/sprite/notes/`, `--fork`
- `src/config.ts` — per-provider keys + saved default model (`config.json`), `providers.json` loading/validation/merge and writing (`saveProviderEntry`), per-project bash and write allowlists
- `src/providers/login.ts` — non-UI half of `/login`: provider choices, credential check (`verifyCredential`), model lists (`fetchModelList`), `commitCredentials`/`commitModel`; tested against loopback servers
- `src/providers/` — the adapter layer
  - `index.ts` — `parseSpec`, `resolveTarget`, `missingKey`, `modelOptions`; builds the `Target`
  - `presets.ts` — built-in provider presets (anthropic, openai, openrouter, lmstudio, ollama)
  - `types.ts` — the `Provider` interface and `StreamRequest` (frozen)
  - `errors.ts` — typed errors adapters throw (auth, rate limit, transient, context overflow)
  - `anthropic.ts` — Messages adapter: cache breakpoints, per-model thinking params
  - `openai-chat.ts` — Chat Completions adapter, driven by `Compat`
  - `openai-responses.ts` — Responses adapter (stateless, `store:false`, encrypted reasoning replay)
  - `http.ts` — shared fetch error classification and secret masking
  - `sse.ts` — SSE reader
  - `assemble.ts` — streamed tool-call delta assembler (chat)
  - `toolcalls.ts` — `repairArgs` against a tool's schema; recovery of tool calls a model printed as text
  - `normalize.ts` — `normalizeMessages`: history clean-up before every request
  - `compat.ts` — quirk flags per server (`Compat`) and `detectCompat`
  - `overflow.ts` — recognizes "prompt too long" errors across servers
  - `discover.ts` — context-window discovery per server kind, live model listing for the picker
  - `golden-scenario.ts` — the scripted turn the Anthropic golden fixture is generated from
  - `__fixtures__/` — test fixtures (`anthropic-requests.json` golden, `chat/streams.ts`, `responses/streams.ts`)
- `src/completion.ts`, `src/poem.ts` — typeahead matches, spinner phrases
- `src/probe.ts` — `npm run probe`; model-behavior reports to `docs/probes/`
- `src/ui/theme.ts` — all TUI colors (brand/mode accents/warn) in one place
- `src/ui/` — Ink/React components
  - `App.tsx` — top-level state, slash commands, event loop wiring; owns the single `accent` color shared by the prompt caret and the status line below the input (renders "plan mode"/"auto mode", context % only at 60%+, and session cost when prices are known; always one row so it can't jump the layout)
  - `Line.tsx` — renders one transcript row; owns `DisplayLine`
  - `Markdown.tsx` — marked→Ink renderer for assistant text
  - `PromptInput.tsx` — input: cursor, history, bracketed paste
  - `Header.tsx` — frozen masthead, no live props. Rendered once as item 0 of the transcript `<Static>` so it prints at the top and scrolls away. Do NOT add live state here (context %, mode) — Ink would repaint it every turn and it'd walk down the page; live status belongs in `App.tsx` below the input
  - `ProviderLogin.tsx` — `/login` state machine (provider → credentials → check → model); `CredentialPrompt.tsx` — masked key input shared with first-run `Login.tsx`
  - `BashConfirm.tsx`, `WriteConfirm.tsx`, `NoteConfirm.tsx`, `Login.tsx`, `ModelPicker.tsx`, `QuestionPrompt.tsx`, `PlanApproval.tsx`

See README.md for user-facing flags and commands.

## Tools

Capability tools: `read_file`, `list_files`, `edit_file`, `bash`, `fetch_url`. Control-flow tools: `ask_user_question` (multi-choice, always available), `exit_plan_mode` (plan mode only), `save_note` (confirmation-gated; writes to `~/.config/sprite/notes/` so `edit_file` can't reach it and a cloned repo can't pre-seed it). Keep the capability set small — additions need a real reason, not just convenience. Most new capabilities should go through `bash` or a script the model writes. Evaluate proposals on their merits; don't refuse reflexively.

## Providers

- The supported set is fixed: Anthropic, OpenAI, OpenRouter, LM Studio, Ollama. Everything else OpenAI-compatible "may work" and is documented that way; don't promise it.
- **Quirks are data.** A new server is a row of `Compat` flags (`compat.ts`, or the user's `compat` override), not a new code path in the adapter. If you reach for `if (host === …)` inside `openai-chat.ts`, add a flag instead.
- `providers.json` is read from the user config dir only, never the project (a cloned repo must not redirect prompts or keys). Config never executes anything: `apiKeyEnv` is the *name* of an env var, headers are literals, a plaintext `apiKey` field is rejected. Presets merge field by field under a user entry (`loadProviders`).
- Keys come from the env var, then `config.json` (0600), and never reach the bash env (`SAFE_ENV_KEYS` doesn't include them; keep it that way when adding a provider). Error text that could echo a key goes through `maskSecrets`/`redact`.
- `normalizeMessages` runs at the top of every adapter's `stream()`, so any history — including one that crossed a mid-session model/provider switch — is valid for the target. New adapter ⇒ call it with that provider's id pattern and length limit.
- A thinking block's `signature` is opaque, adapter-owned state, and replay must go back through the same field it came from: Anthropic keeps the API's signature verbatim (redacted thinking stores its `data` there); chat stores JSON `{"f":"reasoning"|"reasoning_content"}` (echo `text` through that field), `{"f":"reasoning_details","d":[…]}` (echo `d` untouched) or `{"f":"think"}` (from `<think>` tags, never echoed); responses stores `{"f":"responses-reasoning","item":<whole reasoning item>}`. Another adapter's encoding is dropped, not guessed at.
- Tests are fixture-driven: recorded streams under `providers/__fixtures__/` and local fakes; no key or network is needed, and none should be. Live checks belong in `npm run probe`. The responses adapter is fixture-tested only, not verified against api.openai.com.
- **Anthropic golden fixture.** `providers/__fixtures__/anthropic-requests.json` pins the exact request bytes the Anthropic adapter sends for `golden-scenario.ts` (the prompt cache keys on bytes). Regenerate it only deliberately, with `UPDATE_GOLDEN=1 npm test`, and read the diff: it must contain only what you meant to change. An unexplained diff is a cache-busting bug.
- Context window: explicit config/catalog → discovery (`withDiscovery`, once per turn, cached, never throws) → unknown. Unknown means auto-compact off and no context %; don't guess a number.

## Permissions

Three modes, cycled with shift+tab (`default → plan → auto`): the caret stays `❯`; the mode reads from the accent color (cyan/magenta/green) and the status line. Plan mode refuses `edit_file` and non-read-only `bash`; the turn ends with `exit_plan_mode(plan)` which prompts for approval and drops back to `default`. The mode is read live via `ctx.getMode()` so mid-turn flips apply to the next tool call. `modeReminder` injects a plan-mode notice for the model; `auto` injects nothing — the model never learns it's in auto mode, because auto only changes execution gating, not what the model should do.

`bash` prompts for confirmation; "always" saves a prefix to `~/.config/sprite/projects.json` keyed by absolute cwd (so a cloned repo can't pre-seed its own allowlist). Commands with shell operators always prompt. `--trust` skips it all. When touching this path, err toward more confirmation, not less.

`edit_file` writes inside the workspace (the git root) run silently. Writes outside prompt with the same `y/a/n` shape — "always" saves the suggested directory to `allowWrite` in the same `projects.json`. The suggested dir is the shallowest non-existing ancestor of the target (the root of a project being scaffolded), falling back to the immediate parent. Sprite's own config dir is a hard refusal that `--trust`, the allowlist, and "always" can't override — the allowlist writer itself refuses to persist a prefix that would cover CONFIG_DIR, and the write path refuses it again even if somehow stored. Headless refuses out-of-tree writes (no confirmation channel); pass `onWrite` to `headlessContext` to handle it yourself. Both `read_file` and `edit_file` canonicalize the target first (`canonicalPath`: realpath of the deepest existing ancestor, symlinks at the tip followed by hand so dangling ones resolve too) and run every check on — and write to — that canonical path. Git stores symlinks, so a cloned repo can ship `cfg -> ~/.config/sprite`; before this, that passed both write checks on its lexical spelling.

Auto mode (`classifyCommand` in `classify.ts`, wired as `ctx.classifyBash`) trades the bash prompt for a classifier: for a command that isn't `--trust`'d or already allowlisted, it first runs a deterministic pre-check (`precheckCommand`: a quote- and operator-aware splitter plus readable rules — sudo, `rm -rf`, `curl | sh`, `sh -c`/`eval`, `git push`, …; a hit never reaches the model), then one `sideCall` on `target.smallModel` (the session model if none) that judges it irreversible/destructive/exfiltrating. The command goes to the model in a delimited untrusted block; a block verdict must quote its `evidence`, and evidence that isn't a substring of the command is itself a block. Safe → runs silently; flagged → falls back to the normal confirmation prompt carrying the reason (never a silent run, never a hard refusal). Missing/failed/timed-out/unparseable classifier — and a classifier that throws *synchronously* — ⇒ flagged, so it degrades toward the human (the call site wraps it, so a throw can't skip the prompt). The classifier reads the same project context (`loadProjectContext`) the main loop does, so a "never force-push" line in CLAUDE.md steers it too. Headless (`headlessContext`) pins mode to `default`, so auto is a TUI-only path today.

`bash` runs under a macOS Seatbelt sandbox (`sandbox.ts`), an extra layer under every gate above — allowlisted and `--trust`ed commands included. Deny-by-default writes: the workspace (canonical git root, `.git` too), temp dirs, a few `/dev` nodes and the dev caches in `CACHE_DIRS` are writable; sprite's config dir is denied *last* so no later widening re-opens it. Reads and the network stay allowed on purpose (the prompt and classifier cover exfil; blocking either breaks real work). Paths are passed as `-D` params, canonicalized, never spliced into the policy; `sandbox-exec` is invoked by absolute path. `sandbox:false` is the model's escalation: it **always** prompts, skips the allowlist and the classifier (a model must not wave itself out of its own sandbox), and "always" is downgraded to "once" — it is never saved. Only `--trust` skips that prompt. `SPRITE_SANDBOX=0`/`--no-sandbox` is the user's off switch; other platforms have no sandbox. When widening the writable set, err toward less.

`bash`'s `workdir` goes through the same confinement as `read_file` (`resolveWorkdir` → `assertReadable`, must be an existing directory) *before* any prompt, and only changes the spawn dir: the allowlist and its prefix matching see the bare command. That's why `workdir` beats `cd x && cmd` (shell operators always prompt). `description` is display-only; nothing keys off it.

The loop is guarded against a model stuck repeating itself (`LoopGuard` in `execute.ts`): the 3rd identical consecutive call gets a hint appended to its result, and more than 5 identical calls in the last 10 are not executed and end the turn. Tool arguments are repaired against the tool's schema (`repairArgs`: stringified numbers/arrays/objects, etc.) before execution — through `executeTool` and all its gates, never around them. A call whose arguments are still invalid after repair is **never run** (the model gets the error back); neither is a call carrying `argsError` (the adapter couldn't parse the arguments, e.g. cut off by the output limit) — never execute a guess.

Bash is spawned with a narrow env whitelist by default (`SAFE_ENV_KEYS` in `tools.ts`) — PATH/HOME/locale/etc., no secrets. `--trust` or `SPRITE_FULL_ENV=1` forwards `process.env`; `SPRITE_EXPOSE_ENV=VAR1,VAR2` widens just those vars. Closes the "model runs `env | grep KEY`" and "approved-prefix with `$VAR` expansion" exfil paths.

`read_file`/`list_files` are confined to the workspace, symlink-aware (`assertReadable`) — reads stay strictly in-tree because an exfil read into the transcript is silent damage, whereas an out-of-tree write at least passes through a visible confirmation. `fetch_url` refuses private/loopback/link-local addresses via a DNS-pinned lookup so the checked address is the connected address, re-applied on every redirect hop (`ssrfLookup`). The escape hatch for reads is `bash` — it has the confirmation gate. These close the "prompt injection in a cloned README reads `~/.ssh/` or hits the cloud metadata endpoint" exfil paths.

## Prompt caching

The Anthropic adapter (`providers/anthropic.ts`: `cachedSystem`/`cachedTools`/`withCacheMarker`) sets three cache breakpoints per request: the last tool def, the system block, and the final content block of the last message — the moving marker means the whole growing history re-reads from cache each round-trip. Side calls (`sideCall: true`) get none, and no thinking params. The mode reminder is injected into the user message, not the system prompt, so shift+tab flips don't bust the cache. The tool list (`TOOLS`) is the same in every mode for the same reason — tools are the *first* segment of the prefix, so a mode-dependent list would invalidate tools, system, and every message on the flip; `exit_plan_mode` stays listed and is refused at execution outside plan mode. The system prompt may vary **per model** (the family additions in `prompt.ts`; Claude gets none, so its bytes are unchanged) but never per turn. Don't add anything per-turn-variable to the system prompt or tool defs.

`/compact` and auto-compact append the summary request to the *unchanged* history, on the same model with the same system prompt and tools, so the request hits the cache the loop already built. That is why `smallModel` is classifier-only: summarizing on a cheaper model would miss the cache and cost more. Other adapters: OpenRouter with `anthropic/…` models gets `cache_control` markers (`cacheFormat: "anthropic"`, same moving breakpoint on the last message); `api.openai.com` gets `prompt_cache_key` = the session id on Chat Completions and Responses (not on side calls). Servers with `cacheFormat: "none"` get nothing.

## Principles

- Keep the loop small. Complexity belongs in tool implementations, not orchestration.
- Tool descriptions are load-bearing — the model reasons from them. Write them with care.
- The client owns conversation state; resend the full history every turn.
- No agent framework. If you reach for one, reread the references.

## References

- https://ampcode.com/notes/how-to-build-an-agent
- https://www.mihaileric.com/The-Emperor-Has-No-Clothes/
