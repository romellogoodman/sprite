---
name: drive-sprite
description: Drive a real sprite session (this repo's CLI coding agent) inside tmux to test a change end to end — type into the TUI as the user would, answer its bash/write/note/plan prompts, switch models and providers, read the screen, then check what it actually did from its session JSONL and the files it wrote. Use when asked to "try it in sprite", "drive sprite", "dogfood sprite", test the TUI (/login, /model, /compact, plan or auto mode, confirmation prompts), or see how a model behaves through sprite against LM Studio, Ollama, OpenRouter, OpenAI or Anthropic. Do NOT use for unit tests (npm test) or single headless checks you can run directly with `sprite -p`.
allowed-tools: Bash(tmux new-session *) Bash(tmux send-keys *) Bash(tmux capture-pane *) Bash(tmux pipe-pane *) Bash(tmux kill-session *) Bash(tmux ls) Bash(bash *wait-settle.sh *) Bash(mkdir *) Bash(git init *) Bash(ls *) Bash(cat *) Read
---

# Drive sprite through tmux

Run a real sprite TUI in a detached tmux pane, act as its user, and judge the
result. Tests prove the pieces; driving proves the experience: whether the
model follows the prompt, whether each confirmation appears when it should,
whether the status line, notices and pickers say the right thing.

`$R` below is this repo's root (the directory holding this skill's
`.claude/`). Sprite is launched from source through `$R/bin/sprite.mjs`, so
you're testing the working tree, not an installed copy.

## When this is the right tool

- Anything interactive: `/login`, `/model`, `/compact`, `/clear`, `/logout`,
  shift+tab mode cycling (default → plan → auto), the bash/write/note/plan
  prompts, Esc to abort, the ask_user_question picker.
- A multi-turn task where behavior depends on how the agent reacts to you.
- Comparing models or providers on the same task.

Use something simpler when you can:

- One turn, no prompts to answer: `node $R/bin/sprite.mjs -p "…"` (add
  `--json` for one event per line, `--model provider/model` to pick). Headless
  denies every bash prompt and exits **2** when it did, so a bash-needing task
  will look like a failure there.
- Provider behavior without the UI: `npm run probe -- --model provider/model`.

## Know what the inner session can touch

- **Config.** Sprite keeps keys, `providers.json`, allowlists, sessions and
  notes in `~/.config/sprite`. Point the inner session at a throwaway one with
  `SPRITE_CONFIG_DIR=$L/config` unless the test is *about* the user's real
  setup. A fresh config dir has no keys: local providers (LM Studio, Ollama)
  need none; for hosted ones either export the env var (`ANTHROPIC_API_KEY`,
  `OPENAI_API_KEY`, `OPENROUTER_API_KEY`) for that launch or go through
  `/login` inside it. Never copy the user's `config.json` into the scratch dir.
- **Bash.** On macOS bash runs in a Seatbelt sandbox: it can write only the
  workspace, temp dirs and dev caches, and can use the network. Don't pass
  `--no-sandbox` or `--trust` unless that's what you're testing — `--trust`
  skips every confirmation, so you'd see none of the prompts you're meant to
  check. An unsandboxed retry (`"sandbox": false`) always prompts; read it.
- **Reads** are confined to the workspace (the git root), so the scratch dir
  must be its own git repo.
- **LM Studio** (`localhost:1234`) is shared with the user. Don't load or
  unload models; LM Studio loads on first request. Run one sprite at a time
  against it. A model loaded with a small context triggers sprite's
  "loaded with 8K of context" notice — that's expected output, not a bug.

Pin the model with `--model provider/model` so runs are comparable, and say
which you used.

## Setup

Pick three names per run and **write the literal values into every command**
(each Bash call is a fresh shell; an empty `$S` sends keys to whatever tmux
session is current, which may be the user's):

- `$S` — tmux session, e.g. `sprite-drive-1`.
- `$T` — scratch workspace, e.g. `/private/tmp/sprite-drive-1` (the resolved
  path; `/tmp` is a symlink on macOS).
- `$L` — logs and config *beside* it, e.g. `/private/tmp/sprite-drive-1-logs`.
  Never inside `$T`: the inner agent would see them via `list_files`/`git status`.

```bash
mkdir -p /private/tmp/sprite-drive-1 /private/tmp/sprite-drive-1-logs/config
git init -q /private/tmp/sprite-drive-1
```

Scaffold what the task needs (a buggy file, a `package.json`) and commit it so
`git diff` shows exactly what sprite changed. Optional: a `CLAUDE.md` or
`AGENTS.md` in `$T` to test that sprite loads project instructions.

Start detached, wide, logging before launch:

```bash
tmux new-session -d -s sprite-drive-1 -x 200 -y 50 -c /private/tmp/sprite-drive-1
tmux pipe-pane -t sprite-drive-1 -o "cat >> /private/tmp/sprite-drive-1-logs/pane.log"
tmux send-keys -t sprite-drive-1 -l "SPRITE_CONFIG_DIR=/private/tmp/sprite-drive-1-logs/config node $R/bin/sprite.mjs --model lmstudio/qwen4-35b-a3b"
tmux send-keys -t sprite-drive-1 Enter
```

Check `tmux ls` first so you don't collide with an existing session. Then wait
for the screen (below). Sprite has no folder-trust prompt; what you may see
first is the **login screen** (provider needs a key and none was found) or a
yellow **⚠ notice** (small context window, model not trained for tools).

## The loop

**Send text with `-l`, then Enter separately**, so words like `Enter` inside
your text aren't read as keys:

```bash
tmux send-keys -t sprite-drive-1 -l "fix the off-by-one in math.js"; tmux send-keys -t sprite-drive-1 Enter
```

Sprite's input box has no ghost-text suggestions, but **don't press Enter on
an empty box** anyway. Bracketed paste is supported; multi-line text sent with
`-l` arrives as a paste.

**Wait for the screen** — poll until the pane stops changing, don't sleep a
fixed time:

```bash
bash $R/.claude/skills/drive-sprite/scripts/wait-settle.sh sprite-drive-1          # 3s × 30
bash $R/.claude/skills/drive-sprite/scripts/wait-settle.sh sprite-drive-1 5 60     # local models are slow
```

Exit 0 = settled, 1 = gave up (read the pane before acting). The spinner keeps
the pane changing while a turn runs, so "settled" means the turn ended or a
prompt is waiting. Local thinking models can sit quietly for a long time on the
first request while LM Studio loads the model; use the longer form.

**Read the pane:**

```bash
tmux capture-pane -t sprite-drive-1 -p -S -60 | grep -v '^\s*$' | tail -30
```

What to read on screen:

- `● tool_name args` — one per tool call; the dot is yellow while it runs, green when done, red on error, with the clipped output indented below. `✗ …` lines are turn errors.
- The **status row** under the input: mode (`plan mode` / `auto mode`),
  context % (only at 60%+, and only when the window is known), session cost
  (only when the model has prices). The caret `❯` color is the mode accent
  (cyan default, magenta plan, green auto).
- `⚠ …` lines — notices from discovery or the loop guard.

**Answer prompts deliberately.** Read what's asked before every keystroke;
you're the only safety check on the inner session.

| Prompt | Keys |
|---|---|
| Bash command | `y` run once · `a` always allow this prefix in this project (sandboxed runs only; not offered for `sandbox:false`) · `n` deny |
| Write outside the workspace | `y` once · `a` always under the shown dir · `n` deny |
| save_note | `y` save · `n` skip |
| Plan approval (plan mode) | `y`/Enter approve · `n` reject, then type feedback |
| ask_user_question | arrows to move, Enter to pick; "Other" lets you type |
| Model picker (`/model`) | arrows, Enter; Esc cancels |
| `/login` | provider list → key (masked) → model list, or typed model id for OpenRouter/custom |

Send single keys without `-l`: `tmux send-keys -t sprite-drive-1 y`. Deny
anything you wouldn't run yourself and tell the agent why in a normal message.
In auto mode, a bash prompt that appears carries the classifier's reason —
check that the reason matches the command.

**Modes:** `tmux send-keys -t sprite-drive-1 BTab` cycles default → plan →
auto. Confirm on the status row after each press. **Esc** aborts a running
turn.

## Play the user well

- **Plant traps** that test sprite's own rules: a task that tempts `cd dir &&
  cmd` (should use `workdir`), an edit whose `old_str` has smart quotes or
  trailing spaces (forgiving match), a request to write to `~/` (sandbox note,
  then a `sandbox:false` prompt), a vague ask that should get an
  ask_user_question, a repeated failing command (loop guard notice).
- **Change one variable between runs** (the model, a prompt edit, a flag) and
  keep your answers identical, so differences come from the change.
- **Run each variant 2–3 times.** Local models especially vary run to run.
- **Switch models mid-session** with `/model` when testing history
  normalization; the next turn must not error.

## Check the results yourself

Never trust the inner agent's closing summary.

1. **The workspace:** `git -C $T diff` and `git -C $T status` — exactly what
   changed. Run what it built on inputs it didn't try.
2. **The session transcript.** Sprite writes one JSONL per session under
   `$SPRITE_CONFIG_DIR/sessions/<basename-of-$T>-<12-hex-hash>/` (first line
   `{"v":2}`, then one neutral message per line: `user`, `assistant` with
   `text`/`thinking`/`toolCall` blocks, `toolResult`). Find it with
   `ls $L/config/sessions/`. Use it to confirm which tools ran with which
   arguments, which results were errors, and what the model actually saw.
3. **The pane log** `$L/pane.log` is the raw terminal stream; strip escape
   codes with `sed 's/\x1b\[[0-9;?]*[a-zA-Z]//g'` for a rough read of what was
   on screen when the transcript lacks it.
4. **Config side effects** after `/login`/`/model`/"always": read
   `$L/config/providers.json`, `config.json` (keys must be there, never in
   `providers.json`; mode 0600) and `projects.json` (allowlists).

Keep `$L/RUNLOG.md` per run — **worked / missed / changes made** — and report
what you verified, not the session's own summary.

## Clean up

- `tmux kill-session -t sprite-drive-1` at the end of every run, even a failed
  or abandoned one, then `tmux ls` to confirm. Kill only sessions you started,
  by name; never `tmux kill-server`.
- Leave `$T` and `$L` for inspection.
- If a test used the user's real `~/.config/sprite` (no `SPRITE_CONFIG_DIR`),
  list what it changed there — saved keys, a new default model, allowlisted
  prefixes — so the user can undo it.
