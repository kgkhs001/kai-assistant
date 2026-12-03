# Setting up Kai

Kai is a personal assistant engine: a Claude brain (through the Claude Agent SDK), a private local memory, a web app
and board at `http://localhost:4141`, background tasks that work in their own git copies, scheduled checks, Telegram,
and hands on your computer. It runs on **macOS, Windows 10/11 and Linux**. macOS gets everything; Windows and Linux get
the engine and most tools, without the macOS-only pieces listed below.

## What you need

| | macOS | Windows 10/11 | Linux |
|---|---|---|---|
| Node.js | 22+ (`brew install node`) | 22+ (`winget install OpenJS.NodeJS.LTS`) | 22+ |
| git | ✓ (Xcode tools) | ✓ (`winget install Git.Git`, which also gives Claude Code Git Bash) | ✓ |
| Claude | a Claude Pro/Max subscription **or** an Anthropic API key | same | same |
| Optional | Ollama (memory by meaning, local OCR, local brain), Chrome/Edge (Kai's own browser), `gh` | same; Edge is already there | same; `notify-send`, `wl-copy`/`xclip` for notifications and the clipboard |

The Claude engine itself ships inside the npm dependencies (`@anthropic-ai/claude-agent-sdk-<os>-<arch>`), so there's
nothing else to install for it. The Claude Code docs list the same OS minimums: macOS 13+, Windows 10 1809+, Ubuntu 20.04+.

## Install

### macOS

```bash
git clone <this repo> ~/Developer/jarvis && cd ~/Developer/jarvis
bash mac/install.sh
```

Builds the engine, the voice app (`~/Applications/Kai.app`, needs Xcode command-line tools), the EventKit calendar
helper, LaunchAgents that keep the engine running and run the routines, and the `jarvis` / `kai` command.

### Windows

In PowerShell (no administrator rights needed):

```powershell
git clone <this repo> $HOME\Developer\jarvis; cd $HOME\Developer\jarvis
powershell -ExecutionPolicy Bypass -File windows\install.ps1
```

It checks Node, runs `npm install` and the build, creates `%USERPROFILE%\.jarvis` with template files, signs you in to
Claude (subscription or API key, typed hidden), adds `%USERPROFILE%\.jarvis\bin` to your PATH with `jarvis.cmd` and
`kai.cmd`, and registers scheduled tasks: **Kai engine** (starts at sign-in, restarts the engine if it exits) and the
routines (morning brief 7:00, wrap-up 21:30, weekly review Sunday 18:00). Then open `http://localhost:4141`.

`-NoService` skips the scheduled tasks (run `kai serve` yourself). `windows\uninstall.ps1` removes the tasks and
commands and leaves your data alone. `kai restart`, `kai logs` and `kai update` work as on the Mac.

Claude Code's shell on Windows is Git Bash when Git for Windows is installed, otherwise PowerShell. Kai's safety rules
cover both.

### Linux, or any OS by hand

```bash
npm install && npm run build
node dist/index.js setup      # creates ~/.jarvis and the template files
node dist/index.js login      # Claude subscription; or put ANTHROPIC_API_KEY in ~/.jarvis/jarvis.env
node dist/index.js serve      # http://localhost:4141
```

Keep `serve` running with your own supervisor (a `systemd --user` unit with `Restart=always` works). `kai restart` is
macOS/Windows only.

## First run

1. **Sign in.** `kai login` (Claude subscription; usage counts toward your plan) or `kai login key` (API key, billed per
   use). `kai status` shows what's connected.
2. **Tell it who you are.** Edit `~/.jarvis/JARVIS.md` (persona and standing rules), `ME.md` (who you are, what you run),
   `WORK.md` (open work), `projects.json` (your repos), `companies.json` (which GitHub/Vercel/Supabase/Stripe accounts
   belong to which company). These ship as templates; **replace their contents with your own.**
3. **Settings** are in `~/.jarvis/jarvis.env` (name, how it addresses you, models, routines, Telegram, Canvas). Restart
   after editing: `kai restart`.
4. **Optional:** `ollama pull qwen3-embedding:0.6b` for memory by meaning; `kai phone <telegram bot token>` for your
   phone; `kai desk` to sign Kai's own browser in to sites.

## What works where

| Feature | macOS | Windows | Linux |
|---|---|---|---|
| Chat in the web app, the board, the HUD (`localhost:4141`) | ✓ | ✓ | ✓ |
| Terminal chat (`kai`, `kai "question"`), one-shot commands | ✓ | ✓ | ✓ |
| Background tasks in git worktrees, threads, parked approvals, away mode | ✓ | ✓ | ✓ |
| Memory and recall (Ollama embeddings; word search without Ollama) | ✓ | ✓ | ✓ |
| Scheduled checks, tickets, money, mail (Zoho), Canvas, GA4, Telegram | ✓ | ✓ | ✓ |
| Kai's own browsers (`desk_*`, Playwright `pw_*`) | Chrome/Brave/Edge | Chrome/Brave/Edge | Chrome/Chromium |
| `run_code` scripts | ✓ + macOS network sandbox | ✓ (node `--permission` only) | ✓ (node `--permission` only) |
| Notifications | Notification Center | Windows toasts | `notify-send` |
| Clipboard, `say`, opening files/URLs/apps | ✓ | ✓ (PowerShell) | ✓ (`wl-copy`/`xclip`, `spd-say`, `xdg-open`) |
| Screenshot (look only) | ✓ | ✓ | — |
| Which app/window is in front, idle time (live vs. background decisions) | ✓ | ✓ | — |
| `find_files` | Spotlight (names + contents) | file-name search of your folders | file-name search |
| Projects: open in editor/terminal, dev servers, deploy in a terminal window | ✓ | ✓ (PowerShell window) | partly (no terminal window) |
| Self-repair apply + rollback | ✓ | ✓ (`windows\self-update.ps1`) | — |
| Secrets (mail tokens) | Keychain | DPAPI-sealed files in `.jarvis\secrets` | keyring (`secret-tool`) or a 0600 file |
| Natural voice (Kokoro TTS) | ✓ | needs a Python venv in `.jarvis\tts\venv` (no installer yet) | same |
| **Voice app (wake word, mic, pill), Kai's desktop Space** | ✓ | — | — |
| **Screen, mouse and keyboard control; menus; accessibility controls** | ✓ | — | — |
| **AppleScript, Calendar, Reminders, Notes, Contacts, iMessage, Shortcuts** | ✓ | — | — |
| **Speakers/headphones routing, Bluetooth** | ✓ | — | — |
| Reflexes (instant "volume down", "pause", "lock") | ✓ | timers and "what time is it" only; the rest go to the model | same |

The bold rows are macOS-only: they're built on the macOS voice app (`mac/JarvisVoice`, Swift) or on AppleScript/EventKit.
On Windows and Linux those tools are left out of the model's tool list entirely (`MAC_ONLY_TOOLS` in
`src/platform.ts`), so Kai never offers or attempts them, and its prompt tells it which commands exist on that OS.

## Where things live

- Code: this repo. `src/` (engine, TypeScript), `ui/` (web app and board), `skills/` (protocols), `mac/` (macOS app,
  installer, LaunchAgents), `windows/` (installer, scheduled task, self-update).
- Your data: `~/.jarvis` (`%USERPROFILE%\.jarvis` on Windows), or `JARVIS_HOME`. It lives there, not in the repo.
- OS-specific code is in one place: `src/platform.ts`. Everything that opens, notifies, speaks, copies, finds a
  browser, stops a process tree or stores a secret goes through it.

## Tests

`npm test` builds and runs the suite. `src/test/platform.test.ts` checks the Windows and Linux paths from any OS: which
tools each OS gets, the PowerShell handed to Windows (well-formed, inputs only through environment variables), the
Windows safety rules, and that the whole engine loads with the platform set to `win32`.
