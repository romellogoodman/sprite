---
name: verify
description: Use after a change to sprite, before saying it's done — runs the checks, then runs sprite headless from source on a throwaway config and project and shows real output.
---

# Verify a change

Everything here uses a throwaway config dir and project folder, never `~/.config/sprite`.

1. Checks (same as the Stop hook):
   ```sh
   bash scripts/check.sh      # npm ci if needed, typecheck, npm test (fixtures only, no keys, no network)
   ```
   A change to an adapter's request bytes shows up as a golden-fixture diff in `npm test`; regenerate with `UPDATE_GOLDEN=1 npm test` only on purpose, and read the diff.
2. Set up a scratch run (from a fresh clone too: `npm ci` first):
   ```sh
   R=$PWD; P=$(mktemp -d); export SPRITE_CONFIG_DIR=$(mktemp -d)
   cd $P && git init -q && echo 'hello' > a.txt
   ```
3. Exercise the change headless, from source:
   ```sh
   node $R/bin/sprite.mjs --help
   node $R/bin/sprite.mjs -p "read a.txt and say what it holds" --model lmstudio/<loaded model> --json | tail -5; echo "exit $?"
   ```
   A real turn needs a model: LM Studio on `localhost:1234` (check `curl -s localhost:1234/v1/models`), or a key in the env (`ANTHROPIC_API_KEY`, …). If none is up, say so and stop at the checks; don't pull keys from the user's config.
   `-p` exit codes: 0 ok, 1 failed, 2 a tool call was denied, 130 cancelled. Headless denies every bash prompt, so a bash-needing task exits 2 unless you pass `--trust`.
4. Try one thing that should fail, and show it does:
   ```sh
   node $R/bin/sprite.mjs -p "say hi"; echo "exit $?"   # empty config → "No API key for provider "anthropic"…", exit 1
   ```
5. Anything interactive (`/login`, `/model`, prompts, auto mode): use the `drive-sprite` skill.
6. Report what you ran and the output you saw, and what you couldn't run (e.g. no model up). Delete `$P` and `$SPRITE_CONFIG_DIR`.
