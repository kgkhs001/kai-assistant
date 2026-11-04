#!/bin/bash
# Applies a self-repair that's already merged. Runs detached, because installing restarts the engine that started it.
# Usage: self-update.sh <previous sha> <repair id> <result file> <port>
# Writes how it went to the result file; the engine reads that when it comes back up. If the new build fails or the
# engine isn't healthy within two minutes, the repo goes back to the previous commit and that gets rebuilt.
set -u
PREV="$1"; ID="$2"; RESULT="$3"; PORT="$4"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT" || exit 1
echo "--- $(date) applying $ID (from $PREV)"

result() { printf '{"id":"%s","status":"%s","note":"%s"}\n' "$ID" "$1" "$2" > "$RESULT"; }

healthy() {
  for _ in $(seq 1 24); do
    sleep 5
    if curl -s -m 3 "http://127.0.0.1:$PORT/api/status" | grep -q '"ok":true'; then return 0; fi
  done
  return 1
}

if bash mac/install.sh && healthy; then
  result applied "Live."
  if git remote | grep -q .; then git push --quiet origin HEAD || echo "backup push failed"; fi
  echo "--- applied"
  exit 0
fi

echo "--- unhealthy: rolling back to $PREV"
git reset --hard "$PREV"
result rolled-back "The new build didn't come up healthy, so I went back."
bash mac/install.sh
