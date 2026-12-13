// Hands on the Mac: Calendar, Reminders, Notes, notifications, speech, clipboard, screenshots.
// Calendar/Reminders use a small compiled EventKit helper when present (handles recurring events),
// and fall back to AppleScript otherwise.

import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { config, paths } from "./config.js";
import { applescript } from "./control.js";

const run = promisify(execFile);
export const isMac = process.platform === "darwin";

const HELPER = path.join(paths.bin, "jarvis-calendar");

/** Escape a string for use inside an AppleScript double-quoted literal. */
export function asq(s: string): string {
  return '"' + String(s).replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\r?\n/g, '" & linefeed & "') + '"';
}

/** Run AppleScript through the app (so macOS asks permission for it by name), falling back to osascript here. */
export async function osascript(script: string, timeoutMs = 90_000): Promise<string> {
  if (!isMac) throw new Error("AppleScript is only available on macOS.");
  return (await applescript(script, "applescript", Math.ceil(timeoutMs / 1000))).replace(/\n$/, "");
}

async function helper(args: string[]): Promise<Record<string, unknown>[] | null> {
  if (!isMac || !fs.existsSync(HELPER)) return null;
  let stdout = "";
  try {
    ({ stdout } = await run(HELPER, args, { timeout: 60_000, maxBuffer: 4 * 1024 * 1024 }));
  } catch (e) {
    // It exits non-zero with the reason on stdout, and the reason decides what happens next.
    stdout = String((e as { stdout?: string }).stdout ?? "");
    if (!stdout.trim()) throw e;
  }
  const rows: Record<string, unknown>[] = [];
  for (const line of stdout.split("\n")) {
    if (!line.trim()) continue;
    try {
      rows.push(JSON.parse(line));
    } catch {
      /* ignore */
    }
  }
  const err = rows.find((r) => typeof r.error === "string");
  if (err) {
    // The helper is launched by the engine, which macOS won't show a permission prompt for. That used to end every
    // calendar read, every day, so go through AppleScript in the app instead (it can ask).
    if (/not granted|denied|access/i.test(String(err.error))) return null;
    throw new Error(String(err.error));
  }
  return rows;
}

/** AppleScript's "Application isn't running" (-600): the app was closed, or macOS had just auto-quit it. */
export function appNotRunning(e: unknown): boolean {
  return /\(-600\)|isn.t running/i.test(String((e as Error)?.message ?? e));
}

/** Launch an app hidden and in the background (never in front of him), then give it a moment to answer events. */
async function launchHidden(app: string): Promise<void> {
  await run("open", ["-g", "-j", "-a", app], { timeout: 20_000 });
  await new Promise((r) => setTimeout(r, 1500));
}

/**
 * Run an AppleScript read against an app, and if the app turns out not to be running, start it hidden and try once
 * more. Calendar and Reminders quit themselves when idle, so "isn't running" is a state to fix, not an answer.
 */
export async function withAppRunning<T>(app: string, fn: () => Promise<T>, launch: (app: string) => Promise<void> = launchHidden): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (!appNotRunning(e)) throw e;
    await launch(app);
    return await fn();
  }
}

export type CalEvent = { title: string; start: string; end: string; allDay: boolean; calendar: string; location: string };

export async function calendarEvents(days = 1): Promise<CalEvent[]> {
  // Disconnected (config.calendar): nothing is read, and the Calendar app is never started.
  if (!config.calendar) return [];
  const rows = await helper(["events", String(days)]);
  if (rows) return rows as unknown as CalEvent[];
  // AppleScript fallback (note: recurring events only appear on their first occurrence)
  const out = await withAppRunning("Calendar", () => osascript(`
set startDate to current date
set hours of startDate to 0
set minutes of startDate to 0
set seconds of startDate to 0
set endDate to startDate + (${Math.max(1, Math.floor(days))} * days)
set output to ""
tell application "Calendar"
  repeat with cal in calendars
    set calName to name of cal
    try
      set evs to (every event of cal whose start date ≥ startDate and start date < endDate)
      repeat with ev in evs
        set loc to location of ev
        if loc is missing value then set loc to ""
        set output to output & calName & tab & ((start date of ev) as «class isot» as string) & tab & ((end date of ev) as «class isot» as string) & tab & (summary of ev) & tab & loc & linefeed
      end repeat
    end try
  end repeat
end tell
return output`));
  return out
    .split("\n")
    .filter(Boolean)
    .map((l) => {
      const [calendar, start, end, title, location] = l.split("\t");
      return { calendar, start, end, title, location: location ?? "", allDay: false };
    })
    .sort((a, b) => a.start.localeCompare(b.start));
}

export type Reminder = { title: string; due: string; list: string; priority?: number };

export async function remindersList(): Promise<Reminder[]> {
  const rows = await helper(["reminders"]);
  if (rows) return rows as unknown as Reminder[];
  const out = await withAppRunning("Reminders", () => osascript(`
set output to ""
tell application "Reminders"
  repeat with l in lists
    set ln to name of l
    repeat with r in (reminders of l whose completed is false)
      set d to due date of r
      if d is missing value then
        set ds to ""
      else
        set ds to (d as «class isot» as string)
      end if
      set output to output & ln & tab & (name of r) & tab & ds & linefeed
    end repeat
  end repeat
end tell
return output`));
  return out
    .split("\n")
    .filter(Boolean)
    .map((l) => {
      const [list, title, due] = l.split("\t");
      return { list, title, due: due ?? "" };
    });
}

export async function reminderAdd(title: string, due?: string, list?: string): Promise<string> {
  const iso = due ? new Date(due) : null;
  if (due && (!iso || Number.isNaN(iso.getTime()))) throw new Error(`Could not parse due date: ${due}`);
  const rows = await helper(["add-reminder", title, iso ? iso.toISOString() : "", list ?? ""]);
  if (rows) return `Reminder added: ${title}${iso ? ` (due ${iso.toLocaleString()})` : ""}`;
  let dateSetup = "";
  let props = `{name:${asq(title)}}`;
  if (iso) {
    dateSetup = `
set d to current date
set year of d to ${iso.getFullYear()}
set month of d to ${iso.getMonth() + 1}
set day of d to ${iso.getDate()}
set hours of d to ${iso.getHours()}
set minutes of d to ${iso.getMinutes()}
set seconds of d to 0`;
    props = `{name:${asq(title)}, due date:d}`;
  }
  await osascript(`${dateSetup}
tell application "Reminders"
  ${list ? `set theList to list ${asq(list)}` : "set theList to default list"}
  tell theList to make new reminder with properties ${props}
end tell`);
  return `Reminder added: ${title}${iso ? ` (due ${iso.toLocaleString()})` : ""}`;
}

export async function noteCreate(title: string, body: string): Promise<string> {
  const html =
    `<h1>${escapeHtml(title)}</h1>` +
    body
      .split(/\n{2,}/)
      .map((p) => `<p>${escapeHtml(p).replace(/\n/g, "<br>")}</p>`)
      .join("");
  await osascript(`tell application "Notes"
  make new note with properties {name:${asq(title)}, body:${asq(html)}}
end tell`);
  return `Note created: ${title}`;
}

export async function notify(title: string, body: string, subtitle?: string): Promise<void> {
  if (!isMac) return;
  await osascript(
    `display notification ${asq(body)} with title ${asq(title)}${subtitle ? ` subtitle ${asq(subtitle)}` : ""}`,
    10_000,
  );
}

/** A real text, via Messages/iMessage (falls back to SMS itself if the recipient isn't on iMessage). Same pattern as the send_imessage tool, for callers (like phone_send) that need to reach an actual phone, not just this Mac. */
export async function sendIMessage(to: string, body: string): Promise<void> {
  if (!isMac) throw new Error("iMessage is only available on macOS.");
  await osascript(`tell application "Messages"
  set svc to 1st account whose service type = iMessage
  send ${asq(body)} to participant ${asq(to)} of svc
end tell`);
}

export async function say(text: string): Promise<void> {
  if (!isMac) return;
  await run("say", [text.slice(0, 2000)], { timeout: 120_000 });
}

export async function clipboardRead(): Promise<string> {
  if (!isMac) return "";
  const { stdout } = await run("pbpaste", [], { maxBuffer: 4 * 1024 * 1024 });
  return stdout;
}

export async function clipboardWrite(text: string): Promise<void> {
  if (!isMac) return;
  await new Promise<void>((resolve, reject) => {
    const p = execFile("pbcopy", [], (err) => (err ? reject(err) : resolve()));
    p.stdin?.end(text);
  });
}

export async function frontmostApp(): Promise<{ app: string; window: string }> {
  if (!isMac) return { app: "", window: "" };
  const out = await osascript(`tell application "System Events"
  set p to first application process whose frontmost is true
  set appName to name of p
  set winName to ""
  try
    set winName to name of front window of p
  end try
end tell
return appName & tab & winName`, 10_000);
  const [app, window] = out.split("\t");
  return { app, window: window ?? "" };
}

export async function screenshot(): Promise<string> {
  if (!isMac) throw new Error("Screenshots are only available on macOS.");
  fs.mkdirSync(paths.workspace, { recursive: true });
  const file = path.join(paths.workspace, `screenshot-${Date.now()}.png`);
  await run("screencapture", ["-x", "-t", "png", file], { timeout: 15_000 });
  return file;
}

export async function openTarget(target: string, app?: string): Promise<string> {
  if (!isMac) throw new Error("open is only available on macOS.");
  const args = app ? ["-a", app] : [];
  if (target) args.push(target);
  await run("open", args, { timeout: 15_000 });
  return `Opened ${app ? app + " " : ""}${target}`;
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
