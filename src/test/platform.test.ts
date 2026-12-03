// Windows and Linux code paths, checked from any OS: what runs where, the PowerShell we hand Windows, and the safety
// rules for Windows shells. (There's no Windows machine in CI; these pin down everything that can be checked without one.)
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { terminalFirstPrompt } from "../brain.js";
import { isCatastrophic, ruleFor, smartDecide, stealsFocus, summarize, wipesWindows } from "../permissions.js";
import { gate, isShellTool, preciousWindows, runnable } from "../policy.js";
import {
  browserCandidates,
  chromeUserDataDir,
  claudeProjectDirName,
  MAC_ONLY_TOOLS,
  parsePresence,
  PS,
  PS_PRELUDE,
  PS_SECRET,
  psArgs,
  psEncode,
  psq,
  runCmd,
  secretStore,
  toolAvailable,
  toolPath,
  trashDir,
  venvPython,
  which,
} from "../platform.js";

// ---------------------------------------------------------------- what runs where

test("macOS keeps every tool; Windows and Linux leave out what needs AppleScript or Kai.app", () => {
  for (const t of [...MAC_ONLY_TOOLS, "screenshot", "memory_search", "open"]) assert.equal(toolAvailable(t, "darwin"), true, t);
  for (const t of ["applescript", "send_imessage", "calendar_events", "click", "type_text", "desktop_open", "audio_route", "bluetooth_connect", "run_shortcut"]) {
    assert.equal(toolAvailable(t, "win32"), false, t);
    assert.equal(toolAvailable(t, "linux"), false, t);
  }
  for (const t of ["memory_search", "open", "notify", "say", "clipboard_read", "clipboard_write", "screenshot", "frontmost_app", "background_task", "desk_open", "pw_run", "run_code", "mail_inbox"]) {
    assert.equal(toolAvailable(t, "win32"), true, t);
  }
  assert.equal(toolAvailable("screenshot", "linux"), false);
  assert.equal(toolAvailable("notify", "linux"), true);
});

test("the prompt names the commands that exist on each OS", () => {
  const mac = terminalFirstPrompt("Sam", "darwin");
  assert.match(mac, /osascript/);
  assert.match(mac, /While Sam is working/);
  const win = terminalFirstPrompt("Sam", "win32");
  assert.match(win, /Windows PC/);
  assert.match(win, /PowerShell/);
  assert.doesNotMatch(win, /osascript|applescript|pmset|mdfind|pbcopy/);
  assert.doesNotMatch(terminalFirstPrompt("Sam", "linux"), /osascript|applescript/);
});

// ---------------------------------------------------------------- where things are

test("paths per OS", () => {
  const env = { PROGRAMFILES: "C:\\Program Files", "PROGRAMFILES(X86)": "C:\\Program Files (x86)", LOCALAPPDATA: "C:\\Users\\sam\\AppData\\Local" };
  const win = browserCandidates("win32", env);
  assert.ok(win.includes("C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe"));
  assert.ok(win.includes("C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe"));
  assert.ok(browserCandidates("darwin")[0].startsWith("/Applications/"));
  assert.equal(chromeUserDataDir("win32", "C:\\Users\\sam", env), "C:\\Users\\sam\\AppData\\Local\\Google\\Chrome\\User Data");
  assert.equal(venvPython("C:\\k\\tts\\venv", "win32"), "C:\\k\\tts\\venv\\Scripts\\python.exe");
  assert.equal(venvPython("/k/tts/venv", "darwin"), "/k/tts/venv/bin/python");
  assert.equal(toolPath("C:\\a;C:\\b;C:\\a", "win32"), "C:\\a;C:\\b");
  assert.ok(toolPath("/usr/bin", "darwin").split(":").includes("/opt/homebrew/bin"));
  assert.equal(trashDir("/Users/sam", "/Users/sam/.jarvis", "darwin"), "/Users/sam/.Trash");
  assert.equal(trashDir("/home/sam", "/home/sam/.jarvis", "linux"), path.join("/home/sam/.jarvis", "trash"));
});

test("Claude Code's folder name for a project: same as before on macOS, and right for Windows paths", () => {
  assert.equal(claudeProjectDirName("/Users/k/.jarvis/workspace"), "/Users/k/.jarvis/workspace".replace(/[/.]/g, "-"));
  assert.equal(claudeProjectDirName("C:\\Users\\k\\.jarvis\\workspace"), "C--Users-k--jarvis-workspace");
});

test("which() honours PATHEXT on Windows", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kai-which-"));
  fs.writeFileSync(path.join(dir, "vercel.cmd"), "@echo off\n");
  fs.writeFileSync(path.join(dir, "tool"), "");
  try {
    assert.equal(which("vercel", { PATH: dir, PATHEXT: ".COM;.EXE;.BAT;.CMD" }, "win32")?.toLowerCase(), path.join(dir, "vercel.cmd").toLowerCase());
    assert.equal(which("vercel.cmd", { PATH: dir, PATHEXT: ".EXE;.CMD" }, "win32"), path.join(dir, "vercel.cmd"));
    assert.equal(which("nope", { PATH: dir }, "win32"), null);
    assert.equal(which("tool", { PATH: dir }, "linux"), path.join(dir, "tool"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- the PowerShell we hand Windows

test("PowerShell scripts go in encoded, so nothing in them needs quoting", () => {
  const script = `Write-Output "it's \u00e9 \"quoted\" & | ; $env:X"`;
  const args = psArgs(script);
  assert.deepEqual(args.slice(0, 5), ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand"]);
  assert.equal(Buffer.from(args[5], "base64").toString("utf16le"), PS_PRELUDE + script);
  assert.equal(psEncode("a"), Buffer.from("a", "utf16le").toString("base64"));
  assert.equal(psq("O'Brien"), "'O''Brien'");
});

/** Rough PowerShell syntax checks: balanced brackets outside strings, here-strings closed at column 0. */
function shapeOf(script: string): string[] {
  const problems: string[] = [];
  const lines = script.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const open = /@(['"])\s*$/.exec(lines[i]);
    if (open) {
      const end = lines.findIndex((l, j) => j > i && l.startsWith(`${open[1]}@`));
      if (end < 0) problems.push(`here-string at line ${i + 1} never closes`);
      else i = end;
    }
  }
  // Strip strings with a real scanner: '…' (no escapes, '' is a quote), "…" (` escapes), here-strings, # comments.
  const src = script.replace(/@'[\s\S]*?\n'@/g, "''").replace(/@"[\s\S]*?\n"@/g, "''");
  let body = "";
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (ch === "'") {
      for (i++; i < src.length && !(src[i] === "'" && src[i + 1] !== "'"); i++) if (src[i] === "'") i++;
      continue;
    }
    if (ch === '"') {
      for (i++; i < src.length && src[i] !== '"'; i++) if (src[i] === "`") i++;
      continue;
    }
    if (ch === "`") {
      i++;
      continue;
    }
    if (ch === "#" && (i === 0 || /\s/.test(src[i - 1]))) {
      while (i < src.length && src[i] !== "\n") i++;
      continue;
    }
    body += ch;
  }
  const pairs: Record<string, string> = { ")": "(", "]": "[", "}": "{" };
  const stack: string[] = [];
  for (const ch of body) {
    if ("([{".includes(ch)) stack.push(ch);
    else if (ch in pairs && stack.pop() !== pairs[ch]) problems.push(`unbalanced ${ch}`);
  }
  if (stack.length) problems.push(`unclosed ${stack.join("")}`);
  return problems;
}

test("every Windows script is well-formed and takes its inputs from the environment, never pasted in", () => {
  for (const [name, script] of Object.entries({ ...PS, ...PS_SECRET })) {
    assert.deepEqual(shapeOf(script), [], name);
    assert.doesNotMatch(script, /\$\{|undefined|\[object /, `${name}: leftover template text`);
    assert.doesNotMatch(script, /\$pid\b/i, `${name}: $PID is read-only in PowerShell`);
  }
  assert.match(PS.notify, /SecurityElement\]::Escape\(\$env:KAI_BODY\)/, "toast text is XML-escaped");
  assert.match(PS.presence, /^'@$/m);
  assert.match(PS.presence, /`t/, "fields are tab-separated");
  assert.deepEqual(shapeOf(PS_PRELUDE), []);
});

test("Windows presence output is parsed", () => {
  assert.deepEqual(parsePresence("4200\tCode\tplatform.ts - kai"), { idleSec: 4, app: "Code", window: "platform.ts - kai" });
  assert.deepEqual(parsePresence("0\t\t"), { idleSec: 0, app: "", window: "" });
  assert.equal(parsePresence("").idleSec, -1);
});

test("the Windows install scripts are well-formed", () => {
  const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "windows");
  for (const f of fs.readdirSync(dir).filter((f) => f.endsWith(".ps1"))) {
    const text = fs.readFileSync(path.join(dir, f), "utf8");
    assert.deepEqual(shapeOf(text.replace(/<#[\s\S]*?#>/g, "").replace(/^\s*#.*$/gm, "")), [], f);
    // Windows PowerShell 5.1 has none of these (they're PowerShell 7).
    assert.doesNotMatch(text, /\?\?|\s&&\s|\s\|\|\s|\?\s*\S+\s*:\s*\S+\s*$/m, `${f}: PowerShell 7-only syntax`);
  }
});

test("the Windows push-to-talk popup speaks the engine's own chat contract", () => {
  const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
  const ps = fs.readFileSync(path.join(root, "windows", "talk.ps1"), "utf8");
  const cs = fs.readFileSync(path.join(root, "windows", "talk.cs"), "utf8");
  const server = fs.readFileSync(path.join(root, "src", "server.ts"), "utf8");
  // The same request the macOS voice app makes, to endpoints the server really has.
  for (const route of ["/api/chat", "/api/approve"]) {
    assert.ok(ps.includes(route), `talk.ps1 uses ${route}`);
    assert.ok(server.includes(`p === "${route}"`), `server has ${route}`);
  }
  assert.match(ps, /channel = 'voice'; resumeChannel = \$true; voice = \$true/);
  // Every event it handles is one the server sends (text and done directly, the rest through onEvent/approval).
  for (const ev of ["text", "session", "tool", "approval", "done"]) assert.ok(ps.includes(`'${ev}' {`), `handles ${ev}`);
  assert.ok(server.includes('send("approval"') && server.includes('send("text"') && server.includes('send("done"'));
  // talk.cs is compiled by the C# 5 compiler in .NET Framework (Add-Type in Windows PowerShell 5.1).
  const code = cs.replace(/\/\/.*$/gm, "").replace(/"(?:[^"\\]|\\.)*"/g, '""');
  assert.doesNotMatch(code, /\$"|\?\.|=>|\bnameof\b|\bis\s+not\b/, "C# 6+ syntax in talk.cs");
  // It's started at sign-in, restarted with the engine, and removed on uninstall.
  const svc = fs.readFileSync(path.join(root, "windows", "service.ps1"), "utf8");
  assert.match(svc, /\$TalkTask = 'Kai talk'/);
  assert.match(svc, /'restart' \{[\s\S]*?Stop-Talk[\s\S]*?Start-Talk/);
  assert.match(svc, /foreach \(\$n in @\(\$TaskName, \$TalkTask/);
});

// ---------------------------------------------------------------- running programs and secrets

test("runCmd runs a program and returns its output", async () => {
  const r = await runCmd(process.execPath, ["-e", "process.stdout.write('hi ' + process.argv[1])", "there"]);
  assert.equal(r.stdout, "hi there");
  const echo = await runCmd(process.execPath, ["-e", "process.stdin.pipe(process.stdout)"], { input: "piped" });
  assert.equal(echo.stdout, "piped");
  await assert.rejects(runCmd(process.execPath, ["-e", "process.exit(3)"]));
});

test("secrets outside the macOS Keychain stay in a private file when there's no keyring", { skip: process.platform === "win32" }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kai-secrets-"));
  try {
    const s = secretStore("kai-mail-test", dir);
    assert.equal(await s.get("a@b.c"), null);
    await s.set("a@b.c", "token-1");
    assert.equal(await s.get("a@b.c"), "token-1");
    const f = fs.readdirSync(dir)[0];
    assert.equal(fs.statSync(path.join(dir, f)).mode & 0o777, 0o600);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- safety rules for Windows shells

test("PowerShell is a shell tool: the same checks as Bash", () => {
  assert.equal(isShellTool("PowerShell"), true);
  assert.equal(isShellTool("Bash"), true);
  assert.equal(isShellTool("Read"), false);
  assert.equal(smartDecide("PowerShell", { command: "Get-ChildItem ~\\Downloads" }), "allow");
  assert.equal(smartDecide("PowerShell", { command: 'Remove-Item -Recurse -Force "C:\\"' }), "deny");
  assert.equal(ruleFor("PowerShell", { command: "git status" }), "PowerShell(git status *)");
  assert.equal(summarize("PowerShell", { command: "x", description: "List the files" }), "list the files");
});

test("wiping a Windows drive, the profile or Windows itself is refused outright", () => {
  for (const c of [
    'Remove-Item -Recurse -Force "C:\\"',
    "Remove-Item -Path C:\\* -Recurse -Force",
    "rm -r -fo $env:USERPROFILE",
    'Remove-Item -Recurse "$env:USERPROFILE\\"',
    "rd /s /q C:\\",
    "del /s /q %USERPROFILE%\\*",
    "Get-ChildItem | Remove-Item -Recurse ~",
    "format C: /q",
    "Format-Volume -DriveLetter D",
    "diskpart /s wipe.txt",
    "vssadmin delete shadows /all /quiet",
    "bcdedit /delete {current}",
    "reg delete HKLM\\SOFTWARE\\Foo /f",
    "taskkill /f /im lsass.exe",
    'powershell -Command "Remove-Item -Recurse -Force C:\\Windows"',
  ]) {
    assert.equal(isCatastrophic(c), true, c);
  }
  for (const c of [
    "Remove-Item -Recurse .\\node_modules",
    'Remove-Item -Recurse -Force "C:\\Users\\sam\\.jarvis\\worktrees\\x\\dist"',
    "rd /s /q build",
    "del notes.txt",
    "git rm -r --cached C:",
    'echo "Remove-Item -Recurse C:\\" > notes.md',
    "Get-ChildItem C:\\",
    "npm run format",
  ]) {
    assert.equal(isCatastrophic(c), false, c);
  }
  assert.equal(wipesWindows("rd /s /q C:\\Windows"), true);
});

test("deleting one of his real folders on Windows waits for his yes", () => {
  const home = "C:\\Users\\sam";
  const scratch = ["C:\\Users\\sam\\.jarvis\\workspace", "C:\\Users\\sam\\.jarvis\\worktrees", "C:\\Users\\sam\\AppData\\Local\\Temp"];
  assert.equal(preciousWindows("C:\\Users\\sam\\Documents\\Taxes", undefined, home, scratch), true);
  assert.equal(preciousWindows("c:/users/SAM/desktop", undefined, home, scratch), true);
  assert.equal(preciousWindows("~\\Downloads\\*", undefined, home, scratch), true);
  assert.equal(preciousWindows("$env:USERPROFILE\\Developer\\kanha", undefined, home, scratch), true);
  assert.equal(preciousWindows("%USERPROFILE%\\.ssh", undefined, home, scratch), true);
  assert.equal(preciousWindows("D:\\", undefined, home, scratch), true);
  assert.equal(preciousWindows("C:\\Users\\sam\\Developer\\kanha\\node_modules", undefined, home, scratch), false);
  assert.equal(preciousWindows("C:\\Users\\sam\\.jarvis\\worktrees\\t1\\out", undefined, home, scratch), false);
  assert.equal(preciousWindows("C:\\Users\\sam\\AppData\\Local\\Temp\\x", undefined, home, scratch), false);
  assert.equal(preciousWindows(".\\build", undefined, home, scratch), false);
  assert.equal(preciousWindows("$env:SOMEDIR\\x", undefined, home, scratch), false);
  assert.equal(preciousWindows("\\\\server\\share\\x", undefined, home, scratch), false);
});

test("a PowerShell delete of a real folder is gated like rm -rf (on the OS that has those folders)", () => {
  const docs = path.join(os.homedir(), "Documents", "Taxes 2026");
  const g = gate("PowerShell", { command: `Remove-Item -Recurse -Force "${docs}"` });
  assert.equal(g?.kind, "delete");
  assert.equal(gate("PowerShell", { command: "Remove-Item -Recurse .\\dist" }), null);
  assert.equal(gate("PowerShell", { command: "Get-ChildItem ~\\Documents" }), null);
});

test("powershell -Command, iex and cmd /c are read for what they run", () => {
  assert.match(runnable('powershell -NoProfile -Command "Remove-Item -Recurse C:\\x"'), /Remove-Item -Recurse/);
  assert.match(runnable('pwsh -c "stripe refunds create"'), /stripe refunds create/);
  assert.match(runnable('cmd /c "rd /s /q C:\\x"'), /rd \/s \/q/);
  assert.doesNotMatch(runnable('Write-Output "Remove-Item -Recurse C:\\x"'), /Remove-Item/);
});

test("background tasks can't bring a Windows app forward or type into it", () => {
  for (const c of ["start https://example.com", "Start-Process notepad", "explorer.exe .", "ii report.pdf", "(New-Object -ComObject WScript.Shell).SendKeys('hi')"]) {
    assert.equal(stealsFocus(c), true, c);
  }
  for (const c of ["Start-Process node -WindowStyle Hidden", "git start", "npm start", "Get-Process"]) {
    assert.equal(stealsFocus(c), false, c);
  }
});

test("the engine loads as if on Windows: Mac-only tools gone, Windows prompt, nothing throws at import", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "kai-win-"));
  const dist = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
  const code = `
Object.defineProperty(process, "platform", { value: "win32" });
const { createJarvisServer, jarvisTools } = await import(${JSON.stringify(pathToFileURL(path.join(dist, "tools.js")).href)});
const plat = await import(${JSON.stringify(pathToFileURL(path.join(dist, "platform.js")).href)});
const brain = await import(${JSON.stringify(pathToFileURL(path.join(dist, "brain.js")).href)});
await import(${JSON.stringify(pathToFileURL(path.join(dist, "monitors.js")).href)});
await import(${JSON.stringify(pathToFileURL(path.join(dist, "server.js")).href)});
createJarvisServer([], {});
const names = jarvisTools({}).map((t) => t.name).filter((n) => plat.toolAvailable(n));
const prompt = brain.systemPrompt();
process.stdout.write(JSON.stringify({ win: plat.isWindows, names, desktop: /desktop_open/.test(prompt), windowsPc: /Windows PC/.test(prompt) }));`;
  try {
    const r = await runCmd(process.execPath, ["--input-type=module", "-e", code], { env: { ...process.env, JARVIS_HOME: home, JARVIS_ALERTS: "off", JARVIS_PRESENCE: "off" }, timeout: 60_000 });
    const out = JSON.parse(r.stdout.trim().split("\n").pop() ?? "{}") as { win: boolean; names: string[]; desktop: boolean; windowsPc: boolean };
    assert.equal(out.win, true);
    for (const t of ["applescript", "click", "send_imessage", "desktop_open"]) assert.ok(!out.names.includes(t), t);
    for (const t of ["memory_search", "open", "notify", "screenshot", "clipboard_write"]) assert.ok(out.names.includes(t), t);
    assert.equal(out.desktop, false);
    assert.equal(out.windowsPc, true);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
