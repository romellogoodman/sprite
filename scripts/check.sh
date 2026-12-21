#!/usr/bin/env bash
# Every check that must pass before work is done. Runs at the end of each Claude turn
# (via .claude/hooks/on-stop.sh) and in CI. Keep it under ~2 minutes; slower checks go to CI.
# Not here: `npm run probe` hits real provider APIs with real keys — run it by hand.
cd "$(dirname "$0")/.." || exit 1
failed=()
run() { echo "== $*"; "$@" || failed+=("$*"); }

[ -d node_modules ] || run npm ci --no-audit --no-fund   # fresh clone (cloud/CI)
run npm run --silent typecheck
run npm test   # fixture-driven; sets its own throwaway SPRITE_CONFIG_DIR, no keys or network

if [ ${#failed[@]} -gt 0 ]; then
  echo "FAILED:"; printf '  %s\n' "${failed[@]}"; exit 1
fi
echo "all checks passed"
