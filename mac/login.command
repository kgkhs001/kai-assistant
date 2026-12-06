#!/bin/bash
# Sign Kai back in to Claude (double-click, or: open ~/Developer/jarvis/mac/login.command). Your browser opens once:
# sign in with the account that has your Pro/Max plan. Kai restarts and picks up any work that stopped.
cd "$(dirname "$0")/.." || exit 1
for k in /usr/local/bin/kai "$HOME/.jarvis/bin/kai" /usr/local/bin/jarvis; do [ -x "$k" ] && { "$k" login; break; }; done
echo
echo "Done. You can close this window."
