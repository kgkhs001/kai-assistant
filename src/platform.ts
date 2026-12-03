// The one place that knows which operating system this is. Everything that touches the OS directly (opening things,
// the clipboard, notifications, speech, screenshots, which window is in front, idle time, stopping a process tree,
// finding a browser) goes through here, so the rest of the engine runs the same on macOS, Windows and Linux.
//
// macOS keeps exactly the commands it always used. Windows uses PowerShell 5.1 (powershell.exe, part of every
// Windows 10 and 11), which reaches the Windows APIs we need (toasts, the clipboard, System.Speech, user32) with
// nothing to install. Linux uses the usual desktop tools (xdg-open, notify-send, wl-copy/xclip) when they're there.
// What has no equivalent fails with a plain sentence, never a crash: see MAC_ONLY_TOOLS.

import { execFile, spawn, type ChildProcess, type ExecFileOptions, type SpawnOptions } from "node:child_process";
import crossSpawn from "cross-spawn";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export type Platform = NodeJS.Platform;
export const isMac = process.platform === "darwin";
export const isWindows = process.platform === "win32";
export const isLinux = process.platform === "linux";

/** What this OS is called in a sentence ("on this Mac", "on this PC"). */
export const machineWord = (p: Platform = process.platform) => (p === "darwin" ? "Mac" : p === "win32" ? "PC" : "computer");

/**
 * Tools that need macOS (AppleScript, EventKit, Messages, Shortcuts, Contacts) or Kai.app, the macOS voice app that
 * owns the screen, mouse, keyboard, audio and Bluetooth. On any other system they're left out of the tool list, so the
 * model never reaches for something that can't work here.
 */
export const MAC_ONLY_TOOLS: readonly string[] = [
  // AppleScript and the apps it drives
  "applescript", "calendar_events", "reminders_list", "reminders_add", "notes_create", "find_contact", "send_imessage",
  "list_shortcuts", "run_shortcut",
  // the screen, mouse and keyboard (through Kai.app's accessibility permissions)
  "ui_elements", "press_element", "set_text", "click", "move_mouse", "drag", "scroll", "type_text", "press_keys",
  "menu_list", "menu_click",
  // Kai's own desktop (a virtual display on a macOS Space)
  "desktop_open", "desktop_controls", "desktop_press", "desktop_set_text", "desktop_menu", "desktop_look", "desktop_click",
  "desktop_type", "desktop_keys", "desktop_scroll", "desktop_drag", "desktop_arrange", "desktop_show",
  // speakers, headphones and Bluetooth (CoreAudio / IOBluetooth inside Kai.app)
  "audio_devices", "audio_route", "bluetooth_devices", "bluetooth_connect",
];

/** Tools that work on macOS and Windows but have no implementation on Linux yet. */
const NOT_ON_LINUX = ["screenshot", "frontmost_app"];

/** Is this tool (bare name, no mcp__jarvis__ prefix) usable on this system? */
export function toolAvailable(name: string, p: Platform = process.platform): boolean {
  if (p === "darwin") return true;
  if (MAC_ONLY_TOOLS.includes(name)) return false;
  if (p === "linux" && NOT_ON_LINUX.includes(name)) return false;
  return true;
}

// ---------------------------------------------------------------- running programs

type RunResult = { stdout: string; stderr: string };
type RunOptions = ExecFileOptions & { input?: string };

/**
 * Run a program and collect its output, like promisified execFile, but safe on Windows: npm, npx, pnpm, yarn, vercel
 * and most other Node CLIs are .cmd files there, which Node refuses to start without a shell. cross-spawn finds them on
 * PATH and quotes the arguments for cmd.exe. On macOS and Linux this is plain execFile.
 */
export function runCmd(cmd: string, args: string[] = [], opts: RunOptions = {}): Promise<RunResult> {
  const { input, ...options } = opts;
  if (!isWindows) {
    return new Promise((resolve, reject) => {
      const child = execFile(cmd, args, { maxBuffer: 16 * 1024 * 1024, ...options, encoding: "utf8" }, (err, stdout, stderr) => {
        if (err) reject(Object.assign(err, { stdout, stderr }));
        else resolve({ stdout: String(stdout), stderr: String(stderr) });
      });
      if (input !== undefined) child.stdin?.end(input);
    });
  }
  return new Promise((resolve, reject) => {
    const child = crossSpawn(cmd, args, { ...(options as SpawnOptions), windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    const max = options.maxBuffer ?? 16 * 1024 * 1024;
    let stdout = "";
    let stderr = "";
    let killed = false;
    const timer = options.timeout ? setTimeout(() => ((killed = true), killTree(child.pid)), options.timeout) : null;
    child.stdout?.setEncoding("utf8").on("data", (c: string) => (stdout.length < max ? (stdout += c) : undefined));
    child.stderr?.setEncoding("utf8").on("data", (c: string) => (stderr.length < max ? (stderr += c) : undefined));
    child.on("error", (e) => {
      if (timer) clearTimeout(timer);
      reject(Object.assign(e, { stdout, stderr }));
    });
    child.on("close", (code) => {
      if (timer) clearTimeout(timer);
      if (code === 0 && !killed) return resolve({ stdout, stderr });
      reject(Object.assign(new Error(`${cmd} ${killed ? "timed out" : `exited with ${code}`}${stderr ? `: ${stderr.trim().slice(0, 500)}` : ""}`), { code, killed, stdout, stderr }));
    });
    if (input !== undefined) child.stdin?.end(input);
    else child.stdin?.end();
  });
}

/** spawn, with the same Windows care as runCmd (.cmd shims, no console window flashing up). */
export function spawnCmd(cmd: string, args: string[] = [], opts: SpawnOptions = {}): ChildProcess {
  if (!isWindows) return spawn(cmd, args, opts);
  return crossSpawn(cmd, args, { windowsHide: true, ...opts });
}

/** Stop a process and everything it started (npm → next → workers). */
export function killTree(pid: number | undefined, signal: NodeJS.Signals = "SIGTERM"): void {
  if (!pid) return;
  if (isWindows) {
    // No process groups on Windows: taskkill walks the tree. /F because console programs ignore a polite close.
    execFile("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true }, () => {});
    return;
  }
  try {
    process.kill(-pid, signal); // the whole group, when it was started detached
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      /* already gone */
    }
  }
}

/** Where a program is on PATH, or null (PATHEXT-aware on Windows). */
export function which(cmd: string, env: NodeJS.ProcessEnv = process.env, p: Platform = process.platform): string | null {
  const sep = p === "win32" ? ";" : ":";
  const exts = p === "win32" ? (env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean) : [""];
  const dirs = (env.PATH ?? env.Path ?? "").split(sep).filter(Boolean);
  const hasExt = p === "win32" && exts.some((e) => cmd.toLowerCase().endsWith(e.toLowerCase()));
  for (const d of dirs) {
    for (const e of hasExt ? [""] : exts) {
      const f = path.join(d, cmd + e);
      try {
        if (fs.statSync(f).isFile()) return f;
      } catch {
        /* not here */
      }
    }
  }
  return null;
}

// ---------------------------------------------------------------- PowerShell (Windows)

/** A script for powershell.exe -EncodedCommand: UTF-16LE, base64. No quoting problems, whatever the script holds. */
export function psEncode(script: string): string {
  return Buffer.from(script, "utf16le").toString("base64");
}

/** Every script starts here: UTF-8 output (the console default mangles anything that isn't ASCII), and stop on errors. */
export const PS_PRELUDE = "$ErrorActionPreference = 'Stop'\n$ProgressPreference = 'SilentlyContinue'\n[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false\n";

/** The arguments for one PowerShell run. Exported for tests. */
export function psArgs(script: string): string[] {
  return ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", psEncode(PS_PRELUDE + script)];
}

/**
 * Run a PowerShell script. Values go in through environment variables (KAI_*), never pasted into the script, so text
 * from a page or a person can't become code. Windows PowerShell 5.1 on purpose: the toast API is only projected there.
 */
export async function powershell(script: string, vars: Record<string, string> = {}, timeoutMs = 20_000): Promise<string> {
  const exe = process.env.SystemRoot ? path.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe") : "powershell.exe";
  const { stdout } = await new Promise<RunResult>((resolve, reject) =>
    execFile(
      fs.existsSync(exe) ? exe : "powershell.exe",
      psArgs(script),
      { env: { ...process.env, ...vars }, timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024, windowsHide: true, encoding: "utf8" },
      (err, stdout, stderr) => (err ? reject(Object.assign(err, { stdout, stderr, message: `${err.message}${stderr ? `: ${String(stderr).trim().slice(0, 400)}` : ""}` })) : resolve({ stdout, stderr })),
    ),
  );
  return stdout.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").replace(/\n$/, "");
}

/** user32 calls, compiled once per PowerShell run (Add-Type). */
const PS_USER32 = `Add-Type -Namespace Kai -Name User32 -MemberDefinition @'
[DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
[DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, System.Text.StringBuilder text, int count);
[DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);
[DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
[StructLayout(LayoutKind.Sequential)] public struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }
[DllImport("user32.dll")] static extern bool GetLastInputInfo(ref LASTINPUTINFO info);
public static uint IdleMs() { LASTINPUTINFO i = new LASTINPUTINFO(); i.cbSize = (uint)Marshal.SizeOf(i); GetLastInputInfo(ref i); return unchecked((uint)Environment.TickCount - i.dwTime); }
'@
`;

/** Scripts, kept here so tests can check them. Inputs arrive as $env:KAI_*. */
export const PS = {
  notify: `[void][Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]
[void][Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime]
$t = [System.Security.SecurityElement]::Escape($env:KAI_TITLE)
$s = [System.Security.SecurityElement]::Escape($env:KAI_SUBTITLE)
$b = [System.Security.SecurityElement]::Escape($env:KAI_BODY)
$lines = "<text>$t</text>"
if ($s) { $lines += "<text>$s</text>" }
$lines += "<text>$b</text>"
$xml = New-Object Windows.Data.Xml.Dom.XmlDocument
$xml.LoadXml("<toast><visual><binding template='ToastGeneric'>$lines</binding></visual></toast>")
$toast = New-Object Windows.UI.Notifications.ToastNotification $xml
[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($env:KAI_APPID).Show($toast)
`,
  clipboardRead: `$c = Get-Clipboard -Raw
if ($c) { [Console]::Out.Write($c) }
`,
  clipboardWrite: `$text = [System.IO.File]::ReadAllText($env:KAI_FILE, [System.Text.Encoding]::UTF8)
Set-Clipboard -Value $text
`,
  speak: `Add-Type -AssemblyName System.Speech
$voice = New-Object System.Speech.Synthesis.SpeechSynthesizer
$voice.Speak([System.IO.File]::ReadAllText($env:KAI_FILE, [System.Text.Encoding]::UTF8))
$voice.Dispose()
`,
  play: `$player = New-Object System.Media.SoundPlayer $env:KAI_FILE
$player.PlaySync()
`,
  screenshot: `${PS_USER32}[void][Kai.User32]::SetProcessDPIAware()
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
$r = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
$bmp = New-Object System.Drawing.Bitmap $r.Width, $r.Height
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen($r.Left, $r.Top, 0, 0, $bmp.Size)
$bmp.Save($env:KAI_FILE, [System.Drawing.Imaging.ImageFormat]::Png)
$g.Dispose()
$bmp.Dispose()
`,
  /** Prints: idle milliseconds, tab, app name, tab, window title. */
  presence: `${PS_USER32}$h = [Kai.User32]::GetForegroundWindow()
$sb = New-Object System.Text.StringBuilder 1024
[void][Kai.User32]::GetWindowText($h, $sb, 1024)
[uint32]$procId = 0
[void][Kai.User32]::GetWindowThreadProcessId($h, [ref]$procId)
$name = ''
try {
  $p = Get-Process -Id $procId
  $name = $p.ProcessName
  try { if ($p.MainModule.FileVersionInfo.FileDescription) { $name = $p.MainModule.FileVersionInfo.FileDescription } } catch { }
} catch { }
$title = $sb.ToString() -replace "\`t", ' '
[Console]::Out.Write("$([Kai.User32]::IdleMs())\`t$name\`t$title")
`,
  open: `if ($env:KAI_APP) {
  if ($env:KAI_TARGET) { Start-Process -FilePath $env:KAI_APP -ArgumentList ('"' + $env:KAI_TARGET + '"') }
  else { Start-Process -FilePath $env:KAI_APP }
} else {
  Start-Process -FilePath $env:KAI_TARGET
}
`,
};

/** The AUMID toasts are shown under: Windows PowerShell's own, which every Windows 10/11 has registered. */
export const TOAST_APP_ID = "{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe";

/** Write text to a scratch file for a script to read (env vars cap out around 32 KB, and files keep UTF-8 exact). */
function scratchFile(text: string, ext = ".txt"): string {
  const f = path.join(os.tmpdir(), `kai-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}${ext}`);
  fs.writeFileSync(f, text, { encoding: "utf8", mode: 0o600 });
  return f;
}

/** Run the first of these programs that exists. */
async function firstThatRuns(cands: [string, string[]][], input?: string): Promise<RunResult> {
  let last: unknown = new Error("none of the tools for this are installed");
  for (const [cmd, args] of cands) {
    if (!which(cmd)) continue;
    try {
      return await runCmd(cmd, args, { timeout: 30_000, input });
    } catch (e) {
      last = e;
    }
  }
  throw last;
}

// ---------------------------------------------------------------- the things the engine does with the OS

/** Open a file, folder or URL with its default app, or in a named app. background: don't bring it forward (macOS). */
export async function openThing(target?: string, app?: string, o: { background?: boolean } = {}): Promise<void> {
  if (!target && !app) throw new Error("Nothing to open.");
  if (isMac) {
    const args = [...(o.background ? ["-g"] : []), ...(app ? ["-a", app] : [])];
    if (target) args.push(target);
    await runCmd("open", args, { timeout: 15_000 });
    return;
  }
  if (isWindows) {
    await powershell(PS.open, { KAI_TARGET: target ?? "", KAI_APP: app ?? "" }, 15_000);
    return;
  }
  if (app) {
    spawn(app, target ? [target] : [], { stdio: "ignore", detached: true }).unref();
    return;
  }
  spawn("xdg-open", [target ?? ""], { stdio: "ignore", detached: true }).unref();
}

export async function clipboardRead(): Promise<string> {
  if (isMac) return (await runCmd("pbpaste", [], { maxBuffer: 16 * 1024 * 1024 })).stdout;
  if (isWindows) return powershell(PS.clipboardRead);
  return (await firstThatRuns([["wl-paste", ["--no-newline"]], ["xclip", ["-selection", "clipboard", "-o"]], ["xsel", ["--clipboard", "--output"]]])).stdout;
}

export async function clipboardWrite(text: string): Promise<void> {
  if (isMac) {
    await runCmd("pbcopy", [], { input: text });
    return;
  }
  if (isWindows) {
    const f = scratchFile(text);
    try {
      await powershell(PS.clipboardWrite, { KAI_FILE: f });
    } finally {
      fs.rmSync(f, { force: true });
    }
    return;
  }
  await firstThatRuns([["wl-copy", []], ["xclip", ["-selection", "clipboard"]], ["xsel", ["--clipboard", "--input"]]], text);
}

const asq = (s: string) => '"' + String(s).replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\r?\n/g, " ") + '"';

/** A desktop notification. Never throws: a notification that can't be shown isn't worth failing over. */
export async function notify(title: string, body: string, subtitle?: string): Promise<void> {
  try {
    if (isMac) {
      await runCmd("osascript", ["-e", `display notification ${asq(body)} with title ${asq(title)}${subtitle ? ` subtitle ${asq(subtitle)}` : ""}`], { timeout: 10_000 });
    } else if (isWindows) {
      await powershell(PS.notify, { KAI_TITLE: title, KAI_SUBTITLE: subtitle ?? "", KAI_BODY: body, KAI_APPID: TOAST_APP_ID }, 15_000);
    } else if (which("notify-send")) {
      await runCmd("notify-send", [title, subtitle ? `${subtitle}\n${body}` : body], { timeout: 10_000 });
    }
  } catch {
    /* no notification center (a server, a locked-down PC): the board and the phone still get it */
  }
}

/** Speak with the system's own voice. */
export async function speak(text: string): Promise<void> {
  const t = text.slice(0, 2000);
  if (isMac) {
    await runCmd("say", [t], { timeout: 120_000 });
    return;
  }
  if (isWindows) {
    const f = scratchFile(t);
    try {
      await powershell(PS.speak, { KAI_FILE: f }, 120_000);
    } finally {
      fs.rmSync(f, { force: true });
    }
    return;
  }
  await firstThatRuns([["spd-say", ["-w", t]], ["espeak-ng", [t]], ["espeak", [t]]]);
}

/** Play a WAV file and wait for it to finish. */
export async function playAudio(file: string): Promise<void> {
  if (isMac) await runCmd("afplay", [file], { timeout: 300_000 });
  else if (isWindows) await powershell(PS.play, { KAI_FILE: file }, 300_000);
  else await firstThatRuns([["paplay", [file]], ["aplay", ["-q", file]], ["pw-play", [file]]]);
}

/** Save a picture of the main screen to this PNG file. */
export async function screenshotTo(file: string): Promise<void> {
  if (isMac) await runCmd("screencapture", ["-x", "-t", "png", file], { timeout: 15_000 });
  else if (isWindows) await powershell(PS.screenshot, { KAI_FILE: file }, 20_000);
  else await firstThatRuns([["gnome-screenshot", ["-f", file]], ["grim", [file]], ["scrot", ["-o", file]], ["import", ["-window", "root", file]]]);
  if (!fs.existsSync(file)) throw new Error("The screenshot didn't save.");
}

export type WindowsPresence = { idleSec: number; app: string; window: string };

/** Windows: seconds since the last key or mouse input, and the app and window in front. Parsing exported for tests. */
export function parsePresence(out: string): WindowsPresence {
  const [ms, app = "", ...title] = out.split("\t");
  const n = Number(ms);
  return { idleSec: Number.isFinite(n) && ms.trim() !== "" ? Math.round(n / 1000) : -1, app: app.trim(), window: title.join(" ").trim() };
}

export async function windowsPresence(): Promise<WindowsPresence> {
  return parsePresence(await powershell(PS.presence, {}, 15_000));
}

// ---------------------------------------------------------------- where things are

/** Where things go instead of being deleted: the Trash on a Mac; elsewhere a folder of Kai's own that nothing empties. */
export function trashDir(home = os.homedir(), jarvisHome = path.join(home, ".jarvis"), p: Platform = process.platform): string {
  // (The Windows Recycle Bin and the freedesktop Trash both need their own bookkeeping to restore from; a plain folder
  // is simpler and just as recoverable.)
  return p === "darwin" ? path.join(home, ".Trash") : path.join(jarvisHome, "trash");
}

/** Chrome-family browsers, in order of preference, for this OS. */
export function browserCandidates(p: Platform = process.platform, env: NodeJS.ProcessEnv = process.env): string[] {
  if (p === "darwin") {
    return [
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
      "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    ];
  }
  if (p === "win32") {
    const roots = [env.PROGRAMFILES, env["PROGRAMFILES(X86)"], env.LOCALAPPDATA].filter((r): r is string => Boolean(r));
    const rel = [
      ["Google", "Chrome", "Application", "chrome.exe"],
      ["Chromium", "Application", "chrome.exe"],
      ["BraveSoftware", "Brave-Browser", "Application", "brave.exe"],
      ["Microsoft", "Edge", "Application", "msedge.exe"], // every Windows 10/11 has this one
    ];
    return rel.flatMap((r) => roots.map((root) => path.win32.join(root, ...r)));
  }
  return ["/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium", "/usr/bin/chromium-browser", "/snap/bin/chromium", "/usr/bin/brave-browser", "/usr/bin/microsoft-edge"];
}

/** Where his everyday Chrome keeps its profile (for attaching to his real browser). */
export function chromeUserDataDir(p: Platform = process.platform, home = os.homedir(), env: NodeJS.ProcessEnv = process.env): string {
  if (p === "darwin") return path.join(home, "Library", "Application Support", "Google", "Chrome");
  if (p === "win32") return path.win32.join(env.LOCALAPPDATA || path.win32.join(home, "AppData", "Local"), "Google", "Chrome", "User Data");
  return path.join(home, ".config", "google-chrome");
}

/** Where Ollama's command-line program usually is. */
export function ollamaCandidates(p: Platform = process.platform, env: NodeJS.ProcessEnv = process.env): string[] {
  if (p === "win32") return [env.LOCALAPPDATA ? path.win32.join(env.LOCALAPPDATA, "Programs", "Ollama", "ollama.exe") : "", which("ollama.exe", env, p) ?? ""].filter(Boolean);
  return ["/usr/local/bin/ollama", "/opt/homebrew/bin/ollama", "/usr/bin/ollama"];
}

/** The Python inside a virtualenv (bin/python, or Scripts\python.exe on Windows). */
export function venvPython(venv: string, p: Platform = process.platform): string {
  return p === "win32" ? path.win32.join(venv, "Scripts", "python.exe") : path.join(venv, "bin", "python");
}

/** PATH for running his projects: his own, plus the usual places tools live on this OS. */
export function toolPath(current = process.env.PATH ?? "", p: Platform = process.platform): string {
  const sep = p === "win32" ? ";" : ":";
  const extra = p === "darwin" ? ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"] : p === "linux" ? ["/usr/local/bin", "/usr/bin", "/bin"] : [];
  return [...new Set([...current.split(sep), ...extra])].filter(Boolean).join(sep);
}

/** Size of a folder in KB. du where there is one; a walk elsewhere (Windows). */
export async function dirSizeKb(p: string, timeoutMs = 120_000): Promise<number> {
  if (!isWindows) {
    const { stdout } = await runCmd("du", ["-sk", p], { timeout: timeoutMs });
    return Number(stdout.split(/\s+/)[0]) || 0;
  }
  const until = Date.now() + timeoutMs;
  let bytes = 0;
  const stack = [p];
  while (stack.length && Date.now() < until) {
    const dir = stack.pop() as string;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const f = path.join(dir, e.name);
      if (e.isDirectory()) stack.push(f);
      else if (e.isFile()) {
        try {
          bytes += fs.statSync(f).size;
        } catch {
          /* gone */
        }
      }
    }
  }
  return Math.round(bytes / 1024);
}

/** Free and total space on the disk holding this path, in GB (fs.statfs works on every OS). */
export function diskSpaceGb(p: string): { freeGb: number; totalGb: number; usedPct: number } {
  const s = fs.statfsSync(p);
  const total = s.blocks * s.bsize;
  const free = s.bavail * s.bsize;
  return { freeGb: free / 1024 ** 3, totalGb: total / 1024 ** 3, usedPct: total ? Math.round(((total - free) / total) * 100) : 0 };
}

/** The folder name Claude Code keeps a project's conversations under (~/.claude/projects/<this>). */
export function claudeProjectDirName(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9]/g, "-");
}

/** PowerShell's single-quoted literal: nothing inside is expanded. */
export const psq = (s: string): string => `'${String(s).replace(/'/g, "''")}'`;

/**
 * Windows: run a PowerShell script in a new console window he can watch (the counterpart of a macOS Terminal window).
 * The script is passed encoded, so nothing in it needs quoting; extra values go in as environment variables.
 */
export async function windowsConsole(script: string, vars: Record<string, string> = {}): Promise<void> {
  await powershell(
    "Start-Process -FilePath powershell.exe -ArgumentList @('-NoExit', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', $env:KAI_B64)",
    { ...vars, KAI_B64: psEncode(script) },
    15_000,
  );
}

// ---------------------------------------------------------------- secrets (where macOS uses the Keychain)

export type SecretStore = { get(account: string): Promise<string | null>; set(account: string, value: string): Promise<void> };

/** Scripts for Windows' Data Protection API: only this Windows user, on this PC, can read what it wrote. */
export const PS_SECRET = {
  seal: `$s = ConvertTo-SecureString -String $env:KAI_SECRET -AsPlainText -Force
[Console]::Out.Write((ConvertFrom-SecureString -SecureString $s))
`,
  open: `$s = ConvertTo-SecureString -String ([System.IO.File]::ReadAllText($env:KAI_FILE).Trim())
$b = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($s)
try { [Console]::Out.Write([Runtime.InteropServices.Marshal]::PtrToStringBSTR($b)) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($b) }
`,
};

/**
 * A place for secrets on Windows and Linux. Windows: sealed with DPAPI in ~/.jarvis/secrets (unreadable to anyone but
 * this user on this PC). Linux: the desktop keyring through secret-tool when there is one, else a 0600 file there.
 */
export function secretStore(service: string, dir: string): SecretStore {
  const file = (account: string, ext: string) => path.join(dir, `${service}--${account.replace(/[^\w.@-]/g, "_")}${ext}`);
  const write = (f: string, body: string) => {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(f, body, { mode: 0o600 });
  };
  if (isWindows) {
    return {
      async get(account) {
        const f = file(account, ".dpapi");
        if (!fs.existsSync(f)) return null;
        try {
          return (await powershell(PS_SECRET.open, { KAI_FILE: f })) || null;
        } catch {
          return null;
        }
      },
      async set(account, value) {
        write(file(account, ".dpapi"), await powershell(PS_SECRET.seal, { KAI_SECRET: value }));
      },
    };
  }
  const keyring = isLinux && which("secret-tool");
  return {
    async get(account) {
      if (keyring) {
        const r = await runCmd("secret-tool", ["lookup", "service", service, "account", account], { timeout: 10_000 }).catch(() => null);
        if (r?.stdout.trim()) return r.stdout.trim();
      }
      try {
        return fs.readFileSync(file(account, ".secret"), "utf8").trim() || null;
      } catch {
        return null;
      }
    },
    async set(account, value) {
      if (keyring) {
        try {
          await runCmd("secret-tool", ["store", `--label=${service} (${account})`, "service", service, "account", account], { input: value, timeout: 10_000 });
          return;
        } catch {
          /* no keyring daemon (a server): fall through to the file */
        }
      }
      write(file(account, ".secret"), value);
    },
  };
}
