// Permission policy.
//
// Claude brain: Claude Code's auto mode does the judging (a safety classifier reviews each action),
// so routine work runs without asking. This file then only supplies:
//   - the tools that never need review (ALWAYS_ALLOW),
//   - catastrophic shell commands that are refused outright (isCatastrophic, enforced by a hook),
//   - rules Krishna made by answering "always" (remembered in jarvis.permissions.json).
// What still waits for his yes (money, deleting data, and whatever his level adds) is decided in policy.ts.
// Local brain (no auto mode): smartDecide() plays the classifier's role with simple rules.

import fs from "node:fs";
import { config, paths } from "./config.js";
import { alwaysAsk, gate, isShellTool, runnable, type Gate } from "./policy.js";

export type Decision = "allow" | "ask" | "deny";

/**
 * Tools that run without review: reading, and Jarvis's own low-risk tools. Anything that could carry
 * data off the Mac (WebFetch, open with a URL) or act for him (clicks, typing, scripts, shell) is left
 * to the auto-mode reviewer instead.
 */
export const ALWAYS_ALLOW: string[] = [
  "Read",
  "Glob",
  "Grep",
  "WebSearch",
  "TodoWrite",
  "mcp__jarvis__memory_search",
  "mcp__jarvis__memory_list",
  "mcp__jarvis__memory_save",
  "mcp__jarvis__calendar_events",
  "mcp__jarvis__reminders_list",
  "mcp__jarvis__reminders_add",
  "mcp__jarvis__notes_create",
  "mcp__jarvis__frontmost_app",
  "mcp__jarvis__clipboard_read",
  "mcp__jarvis__clipboard_write",
  "mcp__jarvis__notify",
  "mcp__jarvis__say",
  "mcp__jarvis__screenshot",
  "mcp__jarvis__ui_elements",
  "mcp__jarvis__menu_list",
  "mcp__jarvis__ocr_document",
  "mcp__jarvis__local_llm",
  "mcp__jarvis__list_shortcuts",
  "mcp__jarvis__find_contact",
  "mcp__jarvis__compose_email",
  "mcp__jarvis__canvas_courses",
  "mcp__jarvis__canvas_upcoming",
  "mcp__jarvis__canvas_todo",
  "mcp__jarvis__canvas_grades",
  "mcp__jarvis__canvas_announcements",
  // His own world: reading his projects, work list, tracker and logs, and bookkeeping in ~/.jarvis.
  // Opening a project, running its dev server/tests, and starting Claude Code (which asks before
  // editing) are routine too. Deploys always ask (ALWAYS_ASK).
  ...[
    "projects_list",
    "project_status",
    "project_open",
    "project_run",
    "project_stop",
    "project_logs",
    "code_task",
    "find_files",
    "worklist",
    "worklist_update",
    "jobs_add",
    "jobs_update",
    "jobs_list",
    "fitness_log",
    "fitness_today",
    "study_next",
    "study_log",
    "brief_today",
    // Background tasks: starting, checking on and stopping them. (What a task does is checked as it runs.)
    "background_task",
    "tasks_list",
    "tasks_result",
    "tasks_cancel",
    // Threads (the history of every ask), pictures for him, away mode, and the list of steps parked for his yes.
    // parked_answer only passes on what he said; the step itself still runs through the gate.
    "threads_list",
    "thread_history",
    "thread_rename",
    "show",
    "hud_present",
    "hud_open",
    "hud_close",
    "away_mode",
    "parked_list",
    "parked_answer",
    // Running the businesses: all reads, or bookkeeping in ~/.jarvis. These tools hold the credentials themselves, so
    // the model gets results rather than keys. Nothing here can send, pay, push or merge.
    "status_board",
    "checks_run",
    "company_info",
    "tickets_list",
    "ticket_read",
    "ticket_work",
    "money_status",
    "money_expect",
    "money_mark",
    // Real mailboxes (mail.ts): reading, searching, marking read and saving drafts. The tools hold the Keychain
    // credentials themselves. Sending (mail_send) is gated like send_imessage (policy.ts).
    "mail_accounts",
    "mail_inbox",
    "mail_search",
    "mail_read",
    "mail_mark",
    "mail_draft",
    // Marketing numbers: Google Analytics, through a key that can only read (marketing.ts).
    "marketing_ga4_report",
    "marketing_ga4_properties",
    // Growing: skills live in ~/.jarvis; self-repairs run on a branch and go through selfheal.ts's gate.
    "skills_list",
    "skill_read",
    "skill_save",
    "skill_run",
    "self_repair_request",
    "self_status",
    "cleanup_run",
    // The things around him: reversible, and the phone only ever reaches him.
    "tv",
    "devices_scan",
    "audio_devices",
    "audio_route",
    "bluetooth_devices",
    "bluetooth_connect",
    "phone_send",
    // Scripts over its own tools: a script can only call lookups and bookkeeping (codemode.ts CODE_CALLABLE), from a
    // sandbox with no files, network or keys. Tools it builds are saved scripts of the same kind.
    "run_code",
    "tool_save",
    "tools_mine",
    // Its own follow-ups, and tidying its own files (nothing of his is deleted: housekeeping.ts).
    "agenda_add",
    "agenda_list",
    "agenda_done",
    "tidy_run",
    // Looking at its own browser. Opening, pressing and typing there are reviewed like any other action.
    "desk_read",
    "desk_shot",
    "desk_close",
    // Looking at its Playwright browsers and its saved flows (pw.ts). Running steps is reviewed like any other action.
    "pw_read",
    "pw_shot",
    "pw_sessions",
    "pw_close",
    // Looking at its own desktop, and taking him over to watch. Working there is reviewed like any other action.
    "desktop_look",
    "desktop_controls",
    "desktop_show",
  ].map((n) => `mcp__jarvis__${n}`),
];

/**
 * What background tasks can't use: anything that takes the screen, mouse, keyboard, clipboard or speakers
 * away from him while he works, opens windows in front of him, or starts or stops other tasks.
 */
export const BACKGROUND_OFF: string[] = [
  "screenshot",
  "ui_elements",
  "press_element",
  "set_text",
  "click",
  "move_mouse",
  "drag",
  "scroll",
  "type_text",
  "press_keys",
  "menu_list",
  "menu_click",
  "open",
  "run_shortcut",
  "clipboard_read",
  "clipboard_write",
  "frontmost_app",
  "say",
  "compose_email",
  "project_open",
  "code_task",
  "background_task",
  "tasks_cancel",
  "ticket_work",
  "skill_run",
  "self_apply",
  "tv",
  "audio_route",
  "bluetooth_connect",
  // Only the conversation he's in speaks for him: a task can't say he's away, or answer for him.
  "away_mode",
  "parked_answer",
  // Puts a browser window on his screen.
  "desk_show",
  // A Playwright profile on his screen, and attaching to his real Chrome (Chrome puts a question on his screen).
  "pw_show",
  "pw_attach",
  // Takes him over to Kai's desktop.
  "desktop_show",
].map((n) => `mcp__jarvis__${n}`);

/** Tools his level lets run without a question (they'd otherwise go to review). */
export function levelAllowed(level = config.autonomy): string[] {
  const out: string[] = [];
  if (level !== "careful") out.push("mcp__jarvis__project_deploy", "mcp__jarvis__self_apply");
  if (level === "money") out.push("mcp__jarvis__send_imessage", "mcp__jarvis__mail_send");
  return out;
}

/** A shell command that would bring an app to the front or press keys (background tasks must not). */
export function stealsFocus(command: string): boolean {
  for (const part of command.split(/&&|\|\||;|\||\n/)) {
    const p = part.trim().replace(/^(sudo|nohup|exec|command)\s+/, "");
    if (/^open(\s|$)/.test(p) && !/\s-[a-zA-Z]*g/.test(p)) return true;
    if (/^osascript\b/.test(p) && grabsScreen(p)) return true;
    // Windows: start / Start-Process / explorer / Invoke-Item put a window in front (unless it's started hidden), and
    // SendKeys types into whatever has focus.
    if (/^(start|start-process|saps|explorer(\.exe)?|invoke-item|ii)(\s|$)/i.test(p) && !/-windowstyle\s+hidden\b/i.test(p)) return true;
    if (/\bsendkeys\b|\bSetForegroundWindow\b|\bAppActivate\b/i.test(p)) return true;
  }
  return false;
}

/** An AppleScript that brings an app forward or drives the keyboard and mouse. */
export function grabsScreen(script: string): boolean {
  return /\bactivate\b|\bkeystroke\b|\bkey code\b|\bclick\b|set frontmost\b/i.test(script);
}

/** Tools that always put a question to Krishna at his level (policy.ts). At "money": none; money and deletion are caught by what they do. */
export const ALWAYS_ASK: string[] = alwaysAsk();

/** Only what wrecks the Mac. Everything else is his call, or the safety check's. */
const CATASTROPHIC: RegExp[] = [
  /\brm\s+(-[a-zA-Z]*r[a-zA-Z]*f|-[a-zA-Z]*f[a-zA-Z]*r)\s+("?(\/|~|\$HOME)"?\/?\*?)(\s|$)/, // rm -rf / ~ $HOME
  /\bmkfs\b|\bdiskutil\s+(erase|partition|reformat|zerodisk|secureerase)/i,
  /\bdd\s+if=.*\bof=\/dev\//,
  /:\(\)\s*\{\s*:\|:&\s*\};:/, // fork bomb
  /\bkillall\s+(WindowServer|loginwindow)\b/,
  /\bdefaults\s+(write|delete)\s+com\.apple\.security/i,
  /\bcsrutil\b|\bspctl\s+--master-disable/i,
  // Windows: wiping or repartitioning a disk, the boot configuration, every restore point, the machine's registry
  /(^|[;&|\n]\s*)format(\.com)?\s+[a-z]:/i,
  /\b(Format-Volume|Clear-Disk|Initialize-Disk|Remove-Partition)\b|(^|[;&|\n]\s*)diskpart\b/i,
  /\bbcdedit\b[^|;&\n]*\s\/(delete|deletevalue|set)\b/i,
  /\bvssadmin\b[^|;&\n]*\bdelete\s+shadows\b|\bwbadmin\b[^|;&\n]*\bdelete\b/i,
  /\breg(\.exe)?\s+delete\s+(HKLM|HKEY_LOCAL_MACHINE)\b/i,
  /\bcipher(\.exe)?\s+\/w\b/i,
  /\b(taskkill|Stop-Process)\b[^|;&\n]*\b(csrss|wininit|winlogon|lsass|smss)\b/i,
];

/**
 * Windows: a recursive delete of a whole drive, the user's profile or Windows itself. Read on the command as written
 * (quotes kept), since PowerShell paths are usually quoted: `Remove-Item -Recurse -Force "C:\"`.
 */
const WIN_DELETE = /(^|[;&|\n({]\s*|\s-(?:c|command)\s+["']?|\s\/[ck]\s+["']?)(Remove-Item|ri|rm|rmdir|rd|del|erase)\s[^;&|\n]*/gi;
const WIN_RECURSIVE = /\s(-r[a-z]*|-fr|\/s)(\s|$)/i;
const WIN_ROOT = /\s["']?([a-z]:[\\/]?|[a-z]:[\\/](Windows|Users|Program Files( \(x86\))?)[\\/]?|\$env:(USERPROFILE|SystemRoot|windir|SystemDrive|HOMEDRIVE)[\\/]?|%(USERPROFILE|SystemRoot|windir|SystemDrive)%[\\/]?|\$HOME[\\/]?|~[\\/]?)(\*(\.\*)?)?["']?(?=\s|$)/i;
export function wipesWindows(command: string): boolean {
  for (const m of command.matchAll(WIN_DELETE)) {
    const seg = m[0] + " ";
    if (WIN_RECURSIVE.test(seg) && WIN_ROOT.test(seg)) return true;
  }
  return false;
}

/** Things the local brain should confirm first (auto mode handles these for the Claude brain). */
const RISKY_BASH: RegExp[] = [
  // Windows equivalents
  /(^|[;&|]\s*)(Remove-Item|ri|rd|rmdir|del|erase)\s/i,
  /(^|[;&|]\s*)(Stop-Process|spps|taskkill)\s/i,
  /\b(Restart-Computer|Stop-Computer)\b|(^|[;&|]\s*)shutdown(\.exe)?\s+\/[srp]\b/i,
  /\b(iwr|irm|Invoke-WebRequest|Invoke-RestMethod)\b[^;&]*\|\s*(iex|Invoke-Expression)\b/i,
  /\bSet-ExecutionPolicy\b|\breg(\.exe)?\s+(add|delete)\b|\b(Remove-ItemProperty|Set-ItemProperty)\b[^;&|]*HKLM:/i,
  /\b(winget|choco|scoop)\s+(uninstall|remove)\b/i,
  /(^|[;&|]\s*)sudo\s/,
  /\b(curl|wget)\b[^|;&]*\|\s*(sudo\s+)?(ba|z|)sh\b/, // download | shell
  /(^|[;&|]\s*)(rm|rmdir|unlink|shred|srm)\s/,
  /(^|[;&|]\s*)(kill|killall|pkill)\s/,
  /(^|[;&|]\s*)(shutdown|reboot|halt)\b/,
  /\blaunchctl\s+(bootout|unload|remove|disable)/,
  /\bgit\s+(push|reset\s+--hard|clean\s+-[a-z]*f|checkout\s+--\s|restore\s+\.|stash\s+(drop|clear)|branch\s+-D)/,
  /\b(brew|npm|pnpm|yarn|pip3?|uv\s+pip)\s+(uninstall|remove|rm)\b/,
  /\b(curl|wget)\b.*\s(-d|--data|--data-\w+|-F|--form|-T|--upload-file|-X\s*(POST|PUT|PATCH|DELETE))\b/,
  /(^|[;&|]\s*)(scp|sftp|ssh|rsync|nc|ncat|telnet|ftp)\s/,
  /\bosascript\b.*\b(send|delete|empty trash|do shell script)\b/i,
  /\bchmod\s+-R\b|\bchown\s+-R\b/,
];

/**
 * Would this wreck the Mac? Judged on what the command actually runs here: a word inside a file it's writing, a
 * quoted string, or a command meant for a container doesn't count.
 */
export function isCatastrophic(command: string): boolean {
  const bare = runnable(command);
  return CATASTROPHIC.some((re) => re.test(bare)) || wipesWindows(command) || wipesWindows(bare);
}

/** What an approval question says for a gated action ("Okay to …?"). */
export function gateSummary(g: Gate, toolName: string, input: Record<string, unknown>): string {
  switch (g.kind) {
    case "money":
      return `move money: ${g.why}`;
    case "delete":
      return /^(delete|reset|drop|truncate)/.test(g.why) ? g.why : `delete data: ${g.why}`;
    default:
      return summarize(toolName, input);
  }
}

/** Asked at every level when there's no safety classifier to judge them. */
const RISKY_ALWAYS: RegExp[] = [
  /(^|[;&|]\s*)sudo\s/,
  /\b(curl|wget)\b[^|;&]*\|\s*(sudo\s+)?(ba|z|)sh\b/,
  /(^|[;&|]\s*)(shutdown|reboot|halt)\b/,
  /\b(Restart-Computer|Stop-Computer)\b/i,
  /\b(iwr|irm|Invoke-WebRequest|Invoke-RestMethod|curl|wget)\b[^;&]*\|\s*(iex|Invoke-Expression)\b/i,
  /(^|[;&|]\s*)(runas|Start-Process\b[^;&|]*-Verb\s+RunAs)\b/i,
];

/**
 * The stand-in for the safety classifier (local brain, or auto mode unavailable). What needs his yes at his level
 * asks; at "careful" so does anything hard to undo; the rest runs.
 */
export function smartDecide(toolName: string, input: Record<string, unknown>, level = config.autonomy): Decision {
  if (isShellTool(toolName) && isCatastrophic(String(input.command ?? ""))) return "deny";
  if (alwaysAsk(level).includes(toolName) || gate(toolName, input, { level })) return "ask";
  if (toolName === "NotebookEdit") return "deny";
  const careful = level === "careful";
  if (isShellTool(toolName)) {
    const cmd = String(input.command ?? "");
    if (isCatastrophic(cmd)) return "deny";
    if ((careful ? RISKY_BASH : RISKY_ALWAYS).some((re) => re.test(cmd))) return "ask";
    return "allow";
  }
  if (toolName === "mcp__jarvis__applescript") {
    const script = String(input.script ?? "");
    return careful && /\b(send|delete|empty trash|do shell script|quit)\b/i.test(script) ? "ask" : "allow";
  }
  if (toolName === "mcp__jarvis__memory_forget") return careful ? "ask" : "allow";
  return "allow";
}

/** @deprecated kept for tests and the mock brain */
export const decide = smartDecide;

// ---------- "always" rules ----------

const RULES_FILE = () => paths.home + "/jarvis.permissions.json";

export function rememberedRules(): string[] {
  try {
    const data = JSON.parse(fs.readFileSync(RULES_FILE(), "utf8")) as { allow?: string[] };
    return (data.allow ?? []).filter((r) => typeof r === "string");
  } catch {
    return [];
  }
}

/** Turn an approved action into a reusable allow rule, e.g. "git push origin main" -> "Bash(git push *)". */
export function ruleFor(toolName: string, input: Record<string, unknown>): string | null {
  // Never a standing rule for what must be asked each time: money, deleting data, a question meant for him.
  if (ALWAYS_ASK.includes(toolName) || toolName === "AskUserQuestion" || gate(toolName, input)) return null;
  if (isShellTool(toolName)) {
    const words = String(input.command ?? "").trim().split(/\s+/).filter(Boolean);
    if (words.length === 0) return null;
    const head = ["git", "npm", "pnpm", "yarn", "brew", "docker", "gh", "python", "python3", "node", "npx", "uv", "launchctl"].includes(words[0]) && words[1]
      ? `${words[0]} ${words[1]}`
      : words[0];
    return `${toolName}(${head} *)`;
  }
  return toolName;
}

export function remember(rule: string): void {
  const rules = new Set(rememberedRules());
  rules.add(rule);
  fs.mkdirSync(paths.home, { recursive: true });
  fs.writeFileSync(RULES_FILE(), JSON.stringify({ allow: [...rules].sort() }, null, 2), { mode: 0o600 });
}

export function forgetRules(): void {
  fs.rmSync(RULES_FILE(), { force: true });
}

// ---------- words for people ----------

const PATH_RE = /(?:~|\/(?:Users|Volumes|Applications|Library|System|private|tmp|var|opt|usr|etc|home))(?:\/[^\s\/"'`,;:()<>|]+)*\/(\w[^\s\/"'`,;:()<>|]*)\/?/g;

/** Replace file paths with just their last part: "/Users/k/Desktop/report.pdf" -> "report.pdf". */
export function dePath(s: string): string {
  return s.replace(PATH_RE, "$1");
}

const clip = (v: unknown, max = 200): string => {
  const str = typeof v === "string" ? v : v === undefined ? "" : JSON.stringify(v);
  return str.length > max ? str.slice(0, max - 1) + "…" : str;
};
const base = (v: unknown): string => dePath(String(v ?? "")).split("/").filter(Boolean).pop() ?? "";
const lowerFirst = (s: string): string => (/^[A-Z][a-z]/.test(s) ? s[0].toLowerCase() + s.slice(1) : s);
const appIn = (script: unknown): string => (String(script ?? "").match(/tell application (?:id )?"([^"]+)"/) ?? [])[1] ?? "";
const host = (u: unknown): string => {
  try {
    return new URL(String(u)).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
};

/** "mcp__dev_arm__move_to" → { device: "arm", tool: "move to" } */
function deviceTool(toolName: string): { device: string; tool: string } | null {
  const m = toolName.match(/^mcp__dev_([a-z0-9_]+?)__(.+)$/);
  return m ? { device: m[1].replace(/_/g, " "), tool: m[2].replace(/_/g, " ") } : null;
}

/**
 * What the assistant says when it needs a yes/no: short, speakable, no paths or commands.
 * Used after "Okay to …?", so it starts with a verb.
 */
export function summarize(toolName: string, input: Record<string, unknown>): string {
  const dev = deviceTool(toolName);
  if (dev) {
    const args = Object.entries(input)
      .filter(([, v]) => v !== undefined && v !== null && typeof v !== "object")
      .map(([k, v]) => (["pose", "action", "name", "target", "state"].includes(k) ? String(v) : `${k.replace(/_/g, " ")} ${v}`))
      .slice(0, 4)
      .join(", ");
    return `${dev.tool}${args ? " " + clip(args, 80) : ""} on the ${dev.device}`;
  }
  switch (toolName) {
    case "Bash":
    case "PowerShell":
      return input.description ? lowerFirst(dePath(clip(input.description, 120))).replace(/[.]$/, "") : "run a Terminal command";
    case "Write":
      return `save ${base(input.file_path) || "a file"}`;
    case "Edit":
    case "MultiEdit":
      return `edit ${base(input.file_path) || "a file"}`;
    case "mcp__jarvis__send_imessage":
      return `text ${clip(input.name || input.to, 60)}: "${clip(input.text, 300)}"`;
    case "mcp__jarvis__mail_send":
      return `${input.send_at ? "schedule an email" : "email"} ${clip(input.to, 60)}: "${clip(input.subject || "(reply)", 120)}"`;
    case "mcp__jarvis__reminders_add":
      return `add a reminder to ${lowerFirst(clip(input.title, 120))}`;
    case "mcp__jarvis__notes_create":
      return `make a note called ${clip(input.title, 80)}`;
    case "mcp__jarvis__open":
      return `open ${clip(input.app, 60) || host(input.target) || base(input.target) || "that"}`;
    case "mcp__jarvis__applescript":
      return appIn(input.script) ? `control ${appIn(input.script)}` : "run an AppleScript";
    case "mcp__jarvis__memory_forget":
      return "forget one of your saved memories";
    case "mcp__jarvis__click":
    case "mcp__jarvis__press_element":
      return input.what ? `click ${clip(input.what, 80)}` : "click on the screen";
    case "mcp__jarvis__menu_click":
      return `choose ${clip(input.path, 80)}`;
    case "mcp__jarvis__type_text":
      return `type "${clip(input.text, 80)}"`;
    case "mcp__jarvis__set_text":
      return `fill in "${clip(input.text, 80)}"`;
    case "mcp__jarvis__press_keys":
      return `press ${clip(input.keys, 40)}`;
    case "mcp__jarvis__run_shortcut":
      return `run the shortcut ${clip(input.name, 60)}`;
    case "mcp__jarvis__project_deploy":
      return `deploy ${clip(input.project, 60)} to production`;
    case "mcp__jarvis__code_task":
      return `have Claude Code work on ${clip(input.project, 40)}: ${clip(input.task, 120)}`;
    case "WebFetch":
      return `open ${host(input.url) || "a web page"}`;
    default:
      return `use ${toolName.replace(/^mcp__[^_]+__/, "").replace(/_/g, " ")}`;
  }
}

/** The full technical detail, for screens (web app, Telegram, logs) — never spoken. */
export function detail(toolName: string, input: Record<string, unknown>): string {
  switch (toolName) {
    case "Bash":
    case "PowerShell":
      return clip(input.command, 2000);
    case "Write":
    case "Edit":
    case "MultiEdit":
    case "Read":
      return clip(input.file_path, 500);
    case "mcp__jarvis__applescript":
      return clip(input.script, 2000);
    case "mcp__jarvis__send_imessage":
      return `To: ${clip(input.to, 80)}\n${clip(input.text, 2000)}`;
    case "mcp__jarvis__mail_send":
      return `To: ${clip(input.to, 80)}${input.cc ? `\nCc: ${clip(input.cc, 80)}` : ""}${input.send_at ? `\nSend at: ${clip(input.send_at, 40)}` : ""}\nSubject: ${clip(input.subject || "(reply)", 200)}\n\n${clip(input.body, 2000)}`;
    default:
      return clip(input, 1000);
  }
}

/** What the feather shows while a tool runs: a few friendly words. */
export function activity(toolName: string, input: Record<string, unknown>): string {
  const dev = deviceTool(toolName);
  if (dev) return `Using the ${dev.device}…`;
  const t = toolName.replace(/^mcp__[^_]+__/, "");
  switch (t) {
    case "Bash":
    case "PowerShell":
      return input.description ? `${dePath(clip(input.description, 60)).replace(/[.]$/, "")}…` : "Working in Terminal…";
    case "Read":
      return `Reading ${base(input.file_path) || "a file"}…`;
    case "Write":
      return `Saving ${base(input.file_path) || "a file"}…`;
    case "Edit":
    case "MultiEdit":
      return `Editing ${base(input.file_path) || "a file"}…`;
    case "Glob":
    case "Grep":
      return "Searching files…";
    case "WebSearch":
      return "Searching the web…";
    case "WebFetch":
      return `Reading ${host(input.url) || "a web page"}…`;
    case "TodoWrite":
      return "Planning…";
    case "Task":
    case "Agent":
      return "Working on it…";
    case "run_code":
      return "Pulling it together…";
    case "tool_save":
      return "Building a tool for that…";
    case "desk_open":
      return `Opening ${host(input.url) || "a page"} on its own desk…`;
    case "desk_read":
    case "desk_shot":
      return "Reading the page on its desk…";
    case "desk_click":
    case "desk_type":
      return "Working on its own desk…";
    case "pw_run":
    case "pw_flow_run":
      return "Running it in its own browser…";
    case "pw_read":
    case "pw_shot":
      return "Reading the page in its browser…";
    case "pw_attach":
      return "Connecting to your Chrome…";
    case "desktop_open":
      return "Opening it on its own desktop…";
    case "desktop_look":
    case "desktop_controls":
      return "Looking at its desktop…";
    case "desktop_show":
      return "Taking you to its desktop…";
    case "desktop_press":
    case "desktop_set_text":
    case "desktop_menu":
    case "desktop_click":
    case "desktop_type":
    case "desktop_keys":
    case "desktop_scroll":
    case "desktop_drag":
    case "desktop_arrange":
      return "Working on its own desktop…";
    case "agenda_add":
      return "Noting that for later…";
    case "tidy_run":
      return "Tidying up…";
    case "memory_search":
    case "memory_list":
      return "Checking memory…";
    case "memory_save":
      return "Remembering that…";
    case "memory_forget":
      return "Forgetting that…";
    case "calendar_events":
      return "Checking your calendar…";
    case "reminders_list":
      return "Checking reminders…";
    case "reminders_add":
      return "Adding a reminder…";
    case "notes_create":
      return "Making a note…";
    case "ocr_document":
      return "Reading the document…";
    case "local_llm":
      return "Thinking on this Mac…";
    case "clipboard_read":
      return "Reading the clipboard…";
    case "clipboard_write":
      return "Copying to the clipboard…";
    case "frontmost_app":
    case "screenshot":
      return "Looking at the screen…";
    case "ui_elements":
      return "Reading the window…";
    case "menu_list":
      return "Reading the menus…";
    case "menu_click":
      return `Choosing ${clip(String(input.path ?? "").split(">").pop()?.trim(), 40)}…`;
    case "click":
    case "press_element":
      return input.what ? `Clicking ${clip(input.what, 40)}…` : "Clicking…";
    case "move_mouse":
      return "Moving the pointer…";
    case "drag":
      return "Dragging…";
    case "scroll":
      return "Scrolling…";
    case "type_text":
    case "set_text":
      return "Typing…";
    case "press_keys":
      return `Pressing ${clip(input.keys, 30)}…`;
    case "applescript":
      return appIn(input.script) ? `Using ${appIn(input.script)}…` : "Running a script…";
    case "open":
      return `Opening ${clip(input.app, 40) || host(input.target) || base(input.target) || "it"}…`;
    case "list_shortcuts":
      return "Checking your Shortcuts…";
    case "run_shortcut":
      return `Running ${clip(input.name, 40)}…`;
    case "find_contact":
      return `Looking up ${clip(input.name, 40)}…`;
    case "send_imessage":
      return `Texting ${clip(input.name || input.to, 40)}…`;
    case "mail_inbox":
    case "mail_search":
    case "mail_accounts":
      return "Checking the inbox…";
    case "mail_read":
      return "Reading that email…";
    case "mail_mark":
      return "Tidying the inbox…";
    case "mail_draft":
      return "Drafting the email…";
    case "mail_send":
      return input.send_at ? "Scheduling the email…" : `Emailing ${clip(input.to, 40)}…`;
    case "projects_list":
    case "project_status":
      return input.project ? `Checking ${clip(input.project, 40)}…` : "Checking your projects…";
    case "project_open":
      return `Opening ${clip(input.project, 40)}…`;
    case "project_run":
      return `Running ${clip(input.script, 30)} in ${clip(input.project, 30)}…`;
    case "project_stop":
      return `Stopping ${clip(input.project, 40)}…`;
    case "project_logs":
      return `Reading ${clip(input.project, 40)}'s logs…`;
    case "project_deploy":
      return `Deploying ${clip(input.project, 40)}…`;
    case "code_task":
      return `Handing it to Claude Code in ${clip(input.project, 30)}…`;
    case "find_files":
      return `Looking for ${clip(input.query, 40)}…`;
    case "worklist":
      return "Checking your work list…";
    case "worklist_update":
      return "Updating your work list…";
    case "jobs_add":
    case "jobs_update":
      return "Updating your job tracker…";
    case "jobs_list":
      return "Checking your job pipeline…";
    case "fitness_log":
      return "Logging that…";
    case "fitness_today":
      return "Checking today's training…";
    case "study_next":
    case "study_log":
      return "Picking what to practice…";
    case "brief_today":
      return "Reading this morning's brief…";
    case "background_task":
      return "Starting it in the background…";
    case "tasks_list":
      return "Checking your tasks…";
    case "tasks_result":
      return "Reading the report…";
    case "tasks_cancel":
      return "Stopping the task…";
    case "threads_list":
    case "thread_history":
      return "Reading the thread…";
    case "thread_rename":
      return "Renaming the thread…";
    case "show":
      return "Drawing it…";
    case "hud_present":
      return "Putting it on your screen…";
    case "hud_open":
      return "Pulling it up…";
    case "hud_close":
      return "Closing it…";
    case "away_mode":
      return "Noting that…";
    case "parked_list":
      return "Checking what's waiting for you…";
    case "parked_answer":
      return "Passing that on…";
    case "compose_email":
      return "Drafting the email…";
    case "notify":
      return "Sending a notification…";
    case "say":
      return "Speaking…";
    default:
      return t.startsWith("canvas_") ? "Checking Canvas…" : "Working…";
  }
}
