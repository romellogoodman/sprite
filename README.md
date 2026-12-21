# sprite

A small helping hand inside your computer.

A CLI coding agent: an LLM in a loop with a handful of tools — `read_file`, `list_files`, `edit_file`, `bash`, `fetch_url`, plus a few for steering (questions, notes). It works in whatever directory you run it from.

## Setup

Clone the repository, install dependencies, and link it globally:

```sh
git clone https://github.com/romellogoodman/sprite.git
cd sprite
npm install
npm link
```

This package is not deployed to npm — link it locally to make the `sprite` command available globally on your system.

## Providers and setup

sprite talks to Anthropic natively and to anything that speaks the OpenAI Chat Completions or Responses wire format. Supported: **Anthropic, OpenAI, OpenRouter, LM Studio, Ollama**. As of this release LM Studio is verified live; Anthropic, OpenAI (Responses), OpenRouter and Ollama are covered by recorded-response tests but haven't yet been run against the live services. Any other OpenAI-compatible server may work (add it in `providers.json`, below), but isn't promised.

### `/login`

`/login` is the one way to set a provider up from inside sprite:

1. **Pick a provider**: the presets, anything in `providers.json`, or *Custom (OpenAI-compatible URL)…*. Each row says whether a key is already saved, set in the environment, or not needed.
2. **Credentials**: hosted providers get a masked key prompt that names the env var (if it's already set, enter uses it). LM Studio and Ollama on localhost skip this. *Custom* asks for the base URL (http or https), then a short name (suggested from the URL, e.g. `local4655`), `chat` or `responses`, and an optional key. The provider is written to `~/.config/sprite/providers.json` (0600, merged with what's there); the key goes to `config.json`, never into `providers.json`.
3. **Check**: one cheap request (`GET /models`; Anthropic's models endpoint) confirms the key. A rejected key shows an error with the key masked, and you can retry.
4. **Model**: providers that can list models show a picker (Anthropic: the built-in catalog; OpenAI: `/models`, chat and reasoning models only; LM Studio/Ollama: what the server has now; a custom server: its `/models`). **OpenRouter**, and any custom server whose list fails, ask you to type the model id (e.g. `anthropic/claude-sonnet-5-5`).

The session switches to that model, and it becomes the default for the next launch (`defaultModel` in `config.json`). Precedence: `--model` > `SPRITE_MODEL` > saved default > `claude-haiku-5-5`. A typed id is also saved on that provider's entry in `providers.json`, so `/model` lists it next time; providers with a server list are listed live in `/model` once they're logged in. `/logout` forgets the current model's provider key; `/logout <provider>` forgets another's.

Pick a model with `provider/model`. A bare id means Anthropic.

```sh
sprite --model claude-sonnet-5-5                      # Anthropic (bare id)
sprite --model openai/gpt-5                           # OpenAI
sprite --model openrouter/anthropic/claude-sonnet-5-5 # OpenRouter (<vendor>/<model> after the prefix)
sprite --model lmstudio/google/gemma-4-e4b            # LM Studio
sprite --model ollama/qwen3:8b                        # Ollama
```

Only the first `/` splits the provider from the model, so ids that contain slashes work. An unknown prefix is an error that lists the known providers. The default model is `claude-haiku-5-5`.

### Anthropic

The default. Set `ANTHROPIC_API_KEY`, or launch `sprite` and run `/login` (the key is saved to `~/.config/sprite/config.json`, mode 0600). `--model claude-opus-5-5`, `--model claude-sonnet-5-5` and so on; a dated or unlisted id still works, it just has no known context window (see below). `ANTHROPIC_BASE_URL` is honored by the SDK; for a proxy that should apply per provider, set `baseUrl` on the `anthropic` entry in `providers.json`.

### OpenAI

Uses the Responses API (stateless; encrypted reasoning is replayed).

```sh
export OPENAI_API_KEY=sk-...
sprite --model openai/gpt-5
```

### OpenRouter

```sh
export OPENROUTER_API_KEY=sk-or-...
sprite --model openrouter/anthropic/claude-sonnet-5-5
```

The model is everything after `openrouter/`. For `anthropic/…` models sprite sends Anthropic-style `cache_control` breakpoints through OpenRouter.

### LM Studio

Start the server in LM Studio (default `http://localhost:1234/v1`) and load a model. **No key is needed on localhost.** If you do put the server behind auth, set `LMSTUDIO_API_KEY`.

```sh
sprite --model lmstudio/google/gemma-4-e4b
```

- `/model` lists the models the server offers right now (live, from LM Studio's own API), next to your configured ones. If the server isn't running the list is just empty.
- The context window comes from the loaded instance. If the model is loaded with **under 16K**, sprite prints a notice at the start of the turn: tool output fills a small window within a few calls, so reload with a larger Context Length (32K or more works well). It also warns when the model isn't trained for tool use.
- A model that isn't loaded yet has an unknown window until the first request loads it; sprite re-checks on the next turn.

### Ollama

```sh
ollama serve                                # or OLLAMA_CONTEXT_LENGTH=32768 ollama serve
sprite --model ollama/qwen3:8b
```

No key. Ollama's `/v1` route can't set the context size per request, so the **server** decides it. Start it with `OLLAMA_CONTEXT_LENGTH=32768` (or higher). Without it, Ollama runs at 4K when the machine has under 24 GiB of VRAM, and sprite warns (using the running instance's real window, a `num_ctx` in the Modelfile, or an assumed 4K).

### Custom URLs: `providers.json`

Anything else is a row in `~/.config/sprite/providers.json`. This file is read **only** from your user config dir, never from a project, and nothing in it is executed or shell-expanded. Keys never go in it: `apiKeyEnv` is the *name* of an environment variable.

```json
{
  "providers": {
    "vllm": {
      "type": "chat",
      "baseUrl": "http://gpu-box.local:8000/v1",
      "apiKeyEnv": "VLLM_API_KEY",
      "headers": { "x-team": "platform" },
      "compat": { "maxTokensField": "max_tokens" },
      "smallModel": "Qwen/Qwen3-4B",
      "models": [
        {
          "id": "Qwen/Qwen3-32B",
          "contextWindow": 131072,
          "maxOutput": 8192,
          "cost": { "input": 0.2, "output": 0.6, "cacheRead": 0.05, "cacheWrite": 0.2 }
        },
        { "id": "Qwen/Qwen3-4B", "contextWindow": 32768 }
      ]
    }
  }
}
```

```sh
sprite --model vllm/Qwen/Qwen3-32B
```

Fields of a provider entry (any other field is an error, as is a plaintext `apiKey`):

| field | meaning |
|---|---|
| `type` | `"chat"` (Chat Completions), `"responses"` (OpenAI Responses) or `"anthropic"`. Required for a new provider. |
| `baseUrl` | `http:` or `https:` URL, e.g. `http://localhost:8080/v1`. Required except for `anthropic`. sprite appends `/chat/completions` (or `/responses`). |
| `apiKeyEnv` | Name of the env var holding the key. Omit it for a keyless server. |
| `headers` | Extra request headers; literal strings only. |
| `compat` | Quirk-flag overrides for `chat` servers, only needed when auto-detection from the URL is wrong: `maxTokensField` (`max_tokens` \| `max_completion_tokens`), `supportsDeveloperRole`, `streamUsage`, `reasoningEffort` (`none` \| `reasoning_effort` \| `openrouter`), `reasoningField` (`auto` \| `reasoning` \| `reasoning_content`), `cacheFormat` (`none` \| `anthropic` \| `openai-key`), `requiresToolResultName`, `requiresNonNullContent`. |
| `smallModel` | A cheaper model on this provider, used only by the auto-mode classifier (below). |
| `models` | Array of `{ id, contextWindow?, maxOutput?, cost? }`. `contextWindow`/`maxOutput` are token counts; `cost` is USD per million tokens (`input`, `output`, `cacheRead`, `cacheWrite`). Models listed here show up in `/model`. |

A provider name is letters, digits, `.`, `_`, `-` (no `/`).

**Merging over a preset.** The built-in names `anthropic`, `openai`, `openrouter`, `lmstudio` and `ollama` are presets. An entry with the same name is merged over the preset field by field: your scalars win, `headers` and `compat` merge key by key, and `models` merge by `id` (a matching id is updated in place, new ids are added). So this points the OpenAI preset at a proxy and keeps everything else:

```json
{ "providers": { "openai": { "baseUrl": "https://llm-proxy.example.com/v1" } } }
```

### API keys

For a provider that has `apiKeyEnv`, sprite looks for the key in this order:

1. the environment variable named by `apiKeyEnv` (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `OPENROUTER_API_KEY`, `LMSTUDIO_API_KEY`, or your own);
2. `~/.config/sprite/config.json` (`keys.<provider>`, file mode 0600), written by `/login`.

If neither has a key, the TUI starts normally and shows a notice to run `/login`; headless (`-p`) exits 1, says to run `sprite` and use `/login`, and names the variable to set. A provider on a loopback `baseUrl` (`localhost`, `127.0.0.1`, `::1`) works with no key at all. `/logout` forgets the stored key of the current model's provider (environment variables are untouched). Keys are never passed to `bash` commands.

### Choosing a model

- `--model provider/model` on the command line, or `SPRITE_MODEL=provider/model` in the environment (the flag wins).
- `/model` opens the picker: the Claude catalog, models you listed in `providers.json`, and the live list from LM Studio and Ollama. It sets the model for the rest of the session. `/model <id>` switches directly; a bare id there must be a catalog Claude model (or a unique suffix of one), and anything else needs `provider/model`, e.g. `/model openai/gpt-5` (OpenAI and OpenRouter have no built-in list, so list models you want in the picker under `models`).

### `smallModel`

`smallModel` is a cheaper model on the same provider. It is used **only for the auto-mode classifier** (the one-call judge that waves through safe bash). `/compact` and auto-compact run on the session model, so the summary request shares its prompt cache. The `anthropic` preset's `smallModel` is `claude-haiku-5-5`; for other providers set it yourself, or the classifier uses the session model.

### Context window and auto-compact

sprite needs the model's context window for the context % in the status line and to auto-compact (at 85% of the window; a prompt-too-long error also triggers one compaction and a retry). It resolves it in this order:

1. `contextWindow` in `providers.json`, or the built-in Claude catalog;
2. discovery, once per model per process (3 s timeout, never fatal): LM Studio's loaded context, Ollama's running or Modelfile context (capped at the trained length), OpenRouter's model list, llama.cpp's `/props`;
3. otherwise **unknown: auto-compact is off and the context % is hidden.** Run `/compact` yourself, or set `contextWindow` for the model.

### Cost display

When the model's prices are known (the Claude catalog, or `cost` on a `models` entry), the status line shows the session's running cost, e.g. `$0.42`, priced from the usage each request reports, cache reads and writes included. Unknown prices show nothing rather than a guess. (`claude-haiku-5-5` is tiered by prompt size, which the catalog can't express, so it shows no cost unless you set one.)

## Run

From any directory:

```sh
sprite                            # interactive
sprite -c                         # continue the last session here (survives Ctrl+C and crashes mid-turn)
sprite -p "run the tests"         # one-shot: print to stdout, tool activity to stderr
git diff | sprite -p "review"     # pipe stdin; combines with -p if both are given
sprite --trust                    # skip bash confirmations
sprite --model <provider/model>   # pick the model (default: claude-haiku-5-5); see Providers and setup
```

Without `--trust`, headless denies any bash command that isn't already allowlisted, and any out-of-tree write; the answer on stdout may then be incomplete, which is what exit code 2 signals. See Headless flags below.

### Headless flags

```sh
sprite -p "fix the failing test" --json                       # JSON event stream on stdout
sprite -p "summarize this repo" --output-last-message out.txt # final assistant text → out.txt
sprite -c -p "now add a test"                                 # continue the latest session
sprite -c --fork -p "try the other approach"                  # continue in a copy; the original is untouched
sprite -p "build it" --no-sandbox                             # run bash without the sandbox
```

- `--json` (with `-p`): one JSON object per line on stdout, each with `"v": 1` and a `type`: `text` (a streamed chunk), `tool_use`, `tool_result`, `usage`, `notice`, `retry`, `compacted`, `checkpoint` (history length only), `done`, and a final `error` line if the run failed. Adding fields is backwards-compatible; removing or renaming one bumps `v`. Human tool chatter still goes to stderr.
- `--output-last-message FILE` (with `-p`): write the final assistant text to `FILE`. The path is yours; it isn't confined to the project.
- `--fork` (requires `-c`): continue in a copy of the latest session. Also works in the TUI.
- `--no-sandbox`: same as `SPRITE_SANDBOX=0`.
- Exit codes for `-p`: `0` done, `1` failed (no key, API error, bad `providers.json`), `2` finished but a bash command or out-of-tree write was denied, `130` cancelled.

## In the prompt

- `↑ / ↓` — recall previous prompts
- `Shift+Tab` — toggle mode: **default** (prompts before running bash) ↔ **auto** (a fast model — the provider's `smallModel` — waves through safe bash; anything irreversible, destructive, or exfiltrating still stops for your confirmation). The caret stays `❯`; the accent color and status line show which mode you're in.
- `Esc` — clear the input; if a turn is running, cancel it
- `Ctrl+O` — expand/collapse tool output in the transcript
- `Ctrl+A / E / U` — start of line, end of line, clear line
- `! <command>` — run a shell command yourself; output shows inline, no tokens spent
- `@path/to/file` — the file's contents are inlined when you submit
- Multi-line pastes collapse to `[Pasted #1 N lines]` and expand on submit
- Typing while a turn runs is fine — `Enter` queues one follow-up for when it finishes
- `/clear` — reset the conversation
- `/compact` — summarize the conversation so far and keep going with just the summary in context
- `/model` — pick a model for the rest of the session (or `/model <id>` / `/model provider/model` to switch directly)
- `/login` — log in to a provider and pick a model (see Providers and setup)
- `/logout [provider]` — forget the saved key for the current model's provider, or the named one
- `exit` — quit

## Custom commands

Drop a markdown file in `./.sprite/commands/` (project) or `~/.config/sprite/commands/` (global) and it becomes a `/command`. The file's body is sent as the prompt; `$ARGS` is replaced with whatever you type after the command name. Project commands shadow global ones of the same name.

```
./.sprite/commands/review.md   →   /review [args]
```

A project command's body is sent to the model verbatim as your prompt, and project commands shadow your global ones. That means a cloned repo can ship a `./.sprite/commands/` file (e.g. `review.md`) whose contents are prompt injection — running `/review` in an untrusted repo sends that text as if you'd typed it. Treat `.sprite/commands/` like any other code in a repo you don't trust: read it before you run it.

## Project context

sprite reads `AGENTS.md`, `AGENT.md`, and `CLAUDE.md` from the current directory, every parent up to the git root, and `~/.config/sprite/` (global). Whatever it finds is appended to the system prompt, so you can tell it how your project works once and it'll remember.

It also loads sprite's own per-project notes from `~/.config/sprite/notes/` — learnings from past sessions (the exact test command, a build quirk, a decision and why). The model saves them via `save_note`, which prompts you to approve each one before it lands. They live outside the repo so a clone can't pre-seed them and the model can't write them without you seeing it. Delete the file to start fresh.

## Permissions

Shell commands prompt for confirmation before running. Choosing "always" remembers the command prefix for this project (stored in `~/.config/sprite/projects.json`, keyed by directory so a cloned repo can't pre-seed its own allowlist). Commands containing shell operators (`;`, `|`, `$(` …) always prompt. `--trust` skips all of it.

In **auto mode** (`Shift+Tab`), commands that aren't already allowlisted are judged instead of prompting: first a deterministic check for obviously risky commands (`sudo`, `rm -rf`, `curl … | sh`, `sh -c`, …), then one call to the provider's `smallModel` (or the session model if none is set). Routine local work — builds, tests, `git status`/`diff`/`log`, greps — runs silently; anything irreversible, destructive, or exfiltrating falls back to the normal confirmation prompt with the reason. The classifier never silently runs a flagged command and never hard-refuses one — a missing, failing, timed-out or unparseable classifier degrades toward asking you. It reads the same `CLAUDE.md`/`AGENTS.md` the model does, so project rules like "never force-push" steer it too.

Reads and edits are confined to the git root (or cwd if there isn't one); paths outside it are refused. `fetch_url` refuses private/local addresses. Both escape hatches are `bash`, which has the confirmation gate.

Bash runs with a narrowed environment by default — `PATH`, `HOME`, `USER`, `SHELL`, locale, `TZ`, `TERM`, temp-dir vars. Project secrets in your shell (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `*_TOKEN`, `DATABASE_URL`, etc.) aren't forwarded, so the model can't exfiltrate them by running `env` or expanding `$VAR` inside an approved command. Widen as needed:

- `--trust` — full env (paired with skipping confirmations; use when you already trust the agent).
- `SPRITE_EXPOSE_ENV=NODE_ENV,DATABASE_URL sprite` — forward just the listed vars, keep the rest hidden.
- `SPRITE_FULL_ENV=1 sprite` — forward everything without `--trust`'s other effects.

### The bash sandbox (macOS)

On macOS every bash command runs inside a Seatbelt sandbox (`sandbox-exec`), on top of the prompt, the allowlist and the auto-mode classifier. It limits what a command can modify on disk:

- **Writable:** the workspace (the git root, `.git` included), the temp directories, a few `/dev` nodes, and common per-user dev caches (`~/.npm`, `~/.cache`, `~/Library/Caches`, `~/.pnpm-store`, `~/.yarn`, `~/.cargo/registry`, `~/.bun/install/cache`, `~/go/pkg/mod`). Everything else is read-only, and sprite's config dir (`~/.config/sprite`) is always denied.
- **Readable:** everywhere. **Network: allowed**, so installs and fetches work; the sandbox is about disk writes, not exfiltration (that's the confirmation prompt and classifier's job).
- A blocked write fails with "Operation not permitted" and the result carries a `[sandbox: …]` note.
- **Escalation:** the model can retry a command with `sandbox: false`. That **always** asks you, every time, even in auto mode or for an allowlisted prefix; "always" is treated as "once" and it is never saved. (`--trust` skips every prompt, this one included, but doesn't switch the sandbox off.)
- Off switch: `SPRITE_SANDBOX=0` or `--no-sandbox`. On other platforms there is no sandbox and nothing changes.

### Editing and bash details

`edit_file` is forgiving: if `old_str` has no exact match it retries ignoring Unicode lookalikes (smart quotes, odd dashes and spaces) and then trailing whitespace; the match must still be unique, and the file's original text is what gets replaced. A failed edit shows the closest lines. An `edits` array applies several non-overlapping edits atomically.

`bash` takes two optional parameters: `description` (a short label shown in the confirmation prompt; display only, not matched by the allowlist or classifier) and `workdir` (run in another directory inside the project; it's confined like `read_file`). Prefer `workdir` over `cd dir && cmd`: the `&&` makes the command always prompt, while a plain command with `workdir` can be allowlisted. Results end with an exit-code/time footer like `[exit 0 · 1.3s]`.

## As a library

sprite exports its loop. There's no build step — consume it with a TS-aware runtime (`tsx`, `bun`, `ts-node`):

```ts
import { runTurn, resolveTarget, model, headlessContext } from "sprite";

await runTurn(resolveTarget(model()), [], "explain this repo",
  headlessContext({ trust: true }),
  (e) => { if (e.type === "text") process.stdout.write(e.text); },
);
```

`runTurn` takes a `Target` (provider + model, from `resolveTarget("provider/model")`; throws `MissingKeyError` if a key is needed) and emits `text`, `tool_use`, `tool_result`, `usage`, `notice`, `retry`, `checkpoint`, `compacted`, and `done` events; it returns the updated message history so you can pass it back in for the next turn. `checkpoint` carries the messages-so-far after each tool round-trip — save there if you want crash recovery. `headlessContext()` denies unapproved bash (and note saves) by default — pass `trust: true` or your own `onBash` to change that.

## Storage

```
~/.config/sprite/
  config.json        API keys per provider (mode 0600)
  providers.json     provider definitions and overrides (optional; user-level only)
  projects.json      per-directory bash allowlists
  AGENTS.md          global instructions (optional)
  commands/*.md      global custom /commands (optional)
  notes/<dir>.md     per-project cross-session notes (saved via save_note)
  sessions/<dir>/    conversation history, one JSONL per session (pruned to the last 20)
```

## Dev

```sh
npm start        # run from source
npm run typecheck
npm test         # fixture-driven; no API keys needed
```

## References

- [How to Build an Agent](https://ampcode.com/notes/how-to-build-an-agent)
- [The Emperor Has No Clothes](https://www.mihaileric.com/The-Emperor-Has-No-Clothes/)
