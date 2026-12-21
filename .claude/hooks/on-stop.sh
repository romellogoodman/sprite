#!/usr/bin/env bash
# Stop hook: run scripts/check.sh when the repo changed since the last passing run.
# Exit 0 lets Claude stop. Exit 2 sends stderr back to Claude and it keeps working.
# Any other exit code is treated as a broken hook, so failures must exit 2.
cd "${CLAUDE_PROJECT_DIR:-.}" || exit 2
git_dir=$(git rev-parse --absolute-git-dir 2>/dev/null) || { echo "not a git repo; skipping checks"; exit 0; }
stamp="$git_dir/claude-check-pass"
tries="$git_dir/claude-check-tries"

# Fingerprint: HEAD, the diff against it, and the untracked files (name, size, mtime).
state=$( {
  git rev-parse HEAD 2>/dev/null
  git diff HEAD 2>/dev/null
  git ls-files --others --exclude-standard -z | xargs -0 ls -ld 2>/dev/null
} | cksum )

if [ -f "$stamp" ] && [ "$(cat "$stamp")" = "$state" ]; then
  echo "no changes since the last passing check"
  exit 0
fi

log=$(mktemp)
if bash scripts/check.sh >"$log" 2>&1; then
  echo "$state" >"$stamp"
  rm -f "$tries" "$log"
  echo "checks passed"
  exit 0
fi

n=$(( $(cat "$tries" 2>/dev/null || echo 0) + 1 ))
echo "$n" >"$tries"
if [ "$n" -ge 3 ]; then
  # Give up after three tries in a row so a stuck check can't loop forever.
  rm -f "$tries" "$log"
  echo '{"systemMessage":"scripts/check.sh failed three times in a row; stopping anyway. Run it before you push."}'
  exit 0
fi
tail -n 80 "$log" | tail -c 8000 >&2
rm -f "$log"
echo "Checks failed (scripts/check.sh). Fix them before stopping." >&2
echo "checks failed"
exit 2
