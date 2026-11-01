#!/bin/bash
# Rebuild and restart the assistant from ~/Developer/jarvis (double-click, or: open ~/Developer/jarvis/mac/update.command).
# Runs in its own Terminal window so it can restart the engine that launched it.
cd "$(dirname "$0")/.." || exit 1
if [ ! -d .git ] && command -v git >/dev/null 2>&1; then
  # Keep the assistant's own code under git, so its background tasks can work on a branch instead of writing patch files.
  git init -q && git add -A && git commit -qm "Baseline" >/dev/null 2>&1 \
    || git -c user.name="Kai" -c user.email="kai@localhost" commit -qm "Baseline" >/dev/null 2>&1 || true
fi
# Save what's about to be installed, so its own change branches start from the code that's actually running.
if [ -d .git ] && [ -n "$(git status --porcelain 2>/dev/null)" ]; then
  git add -A && { git commit -qm "Update $(date '+%Y-%m-%d %H:%M')" >/dev/null 2>&1 \
    || git -c user.name="Kai" -c user.email="kai@localhost" commit -qm "Update $(date '+%Y-%m-%d %H:%M')" >/dev/null 2>&1 || true; }
fi
bash mac/install.sh
echo
echo "Done. You can close this window."
