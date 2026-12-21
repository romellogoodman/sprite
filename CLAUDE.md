# sprite

A CLI coding agent — an LLM in a loop with a handful of tools, multi-provider (Anthropic, OpenAI Chat Completions, OpenAI Responses adapters). The model never touches the filesystem: it requests, the loop executes.

## Commands

- Run: `npm start`
- Typecheck: `npm run typecheck`
- Test: `npm test` (every `src/**/*.test.ts`; fixture-driven, no API keys or network needed, and none should be)
- Probe: `npm run probe` — real-API behavior battery; reports to `docs/probes/`. Live checks belong here, not in tests.
- To try a change in the real TUI, use the `drive-sprite` skill.

## Principles

- Keep the loop small; complexity belongs in tool implementations, not orchestration. No agent framework.
- Tool descriptions are load-bearing — the model reasons from them.
- Keep the capability tool set small (`read_file`, `list_files`, `edit_file`, `bash`, `fetch_url`); a new one needs a real reason, since most capabilities can go through `bash` or a script the model writes. Judge proposals on their merits rather than refusing reflexively.
- The client owns conversation state; resend the full history every turn.

## Providers

- The supported set is fixed: Anthropic, OpenAI, OpenRouter, LM Studio, Ollama. Other OpenAI-compatible servers "may work" and are documented that way; don't promise more.
- Quirks are data: a new server is a row of `Compat` flags (`compat.ts`, or the user's `compat` override), not `if (host === …)` in `openai-chat.ts`.
- `providers.json` is read from the user config dir only, never the project, because a cloned repo must not redirect prompts or keys. Config never executes anything: `apiKeyEnv` names an env var, headers are literals, a plaintext `apiKey` is rejected.
- Keys never reach the bash env (`SAFE_ENV_KEYS` must not include them when adding a provider); error text that could echo a key goes through `maskSecrets`/`redact`.
- A new adapter must call `normalizeMessages` at the top of `stream()` with that provider's id pattern and length limit, because history can cross a mid-session model/provider switch.
- A thinking block's `signature` is adapter-owned and must be replayed through the same field it came from; another adapter's encoding is dropped, not guessed at.
- The responses adapter is fixture-tested only, not verified against api.openai.com.
- Anthropic golden fixture (`providers/__fixtures__/anthropic-requests.json`) pins the exact request bytes, because the prompt cache keys on bytes. Regenerate only deliberately with `UPDATE_GOLDEN=1 npm test` and read the diff: an unexplained change is a cache-busting bug.
- Unknown context window means auto-compact off and no context %; don't guess a number.

## Permissions and sandbox

When touching any of these paths, err toward more confirmation and a smaller writable set, not less.

- Allowlists (bash prefixes, `allowWrite`) live in `~/.config/sprite/projects.json` keyed by absolute cwd, and notes in `~/.config/sprite/notes/`, because a cloned repo must not be able to pre-seed them.
- Sprite's own config dir is a hard refusal for writes that `--trust`, the allowlist and "always" can't override — checked both when persisting a prefix and at write time. In the Seatbelt policy it is denied *last* so no later widening re-opens it.
- `read_file` and `edit_file` run every check on, and write to, the canonical path (`canonicalPath`), because git stores symlinks and a cloned repo can ship `cfg -> ~/.config/sprite`.
- Reads stay strictly in-tree, because an exfil read into the transcript is silent damage; out-of-tree writes at least pass a visible prompt. `fetch_url` refuses private/loopback/link-local addresses on every redirect hop.
- Auto mode is never injected into the prompt — it changes execution gating only. A classifier that is missing, fails, times out, can't be parsed or throws synchronously counts as "flagged", so it degrades toward the human prompt, never toward a silent run.
- `sandbox:false` always prompts, skips the allowlist and the classifier (a model must not wave itself out of its sandbox), and "always" is downgraded to "once". Only `--trust` skips it. Reads and network stay allowed in the sandbox on purpose: blocking them breaks real work and the prompt/classifier cover exfil.
- A tool call whose arguments are still invalid after `repairArgs`, or that carries `argsError`, is never run — never execute a guess. Repair goes through `executeTool` and its gates, never around them.

## Prompt caching

- The tool list is identical in every mode, because tools are the first cache segment and a mode-dependent list would invalidate everything on a shift+tab flip. Keep mode differences at execution time.
- The system prompt may vary per model (family additions in `prompt.ts`; Claude gets none) but never per turn. Don't add anything per-turn-variable to the system prompt or tool defs.
- `/compact` appends the summary request to the unchanged history on the same model, so it hits the cache the loop built. That's why `smallModel` is classifier-only: summarizing on a cheaper model would miss the cache and cost more.

## UI

- `src/ui/Header.tsx` is rendered once inside `<Static>` and must not take live state (context %, mode), because Ink would repaint it every turn and it would walk down the page. Live status belongs in `App.tsx` below the input.
- All TUI colors live in `src/ui/theme.ts`.
- `src/print.ts` exits 2 when a tool call was denied, so a parent composing runs can tell "did the work" from "gave up" — keep that contract.

## Done

A change is done when `bash scripts/check.sh` passes; a Stop hook runs it at the end of each turn and sends failures back. Before saying a change works, follow the `verify` skill to exercise it for real.
