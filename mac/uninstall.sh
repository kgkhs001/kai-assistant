#!/bin/bash
# Removes the assistant's services, app, Quick Actions and commands. Keeps your data in ~/.jarvis.
set -uo pipefail
JHOME="${JARVIS_HOME:-$HOME/.jarvis}"
NAME="$(cat "$JHOME/.app-name" 2>/dev/null || echo Jarvis)"
LOWER="$(printf '%s' "$NAME" | tr '[:upper:]' '[:lower:]')"
for name in com.krishna.jarvis com.krishna.jarvis-brief com.krishna.jarvis-evening com.krishna.jarvis-weekly com.krishna.jarvis-voice; do
  launchctl bootout "gui/$(id -u)/$name" >/dev/null 2>&1
  rm -f "$HOME/Library/LaunchAgents/$name.plist"
done
for n in Jarvis "$NAME"; do
  rm -rf "$HOME/Library/Services/Ask $n.workflow" "$HOME/Library/Services/Open $n.workflow" "$HOME/Applications/$n.app"
done
/System/Library/CoreServices/pbs -flush 2>/dev/null
for f in /usr/local/bin/jarvis "/usr/local/bin/$LOWER" "$JHOME/bin/jarvis" "$JHOME/bin/$LOWER" "$JHOME/bin/jarvis-calendar"; do
  [ -L "$f" ] || [ "$f" = "$JHOME/bin/jarvis" ] || [ "$f" = "$JHOME/bin/jarvis-calendar" ] && rm -f "$f"
done
echo "$NAME's services were removed. Your memory, settings and briefs are still in $JHOME (delete that folder to remove everything)."
