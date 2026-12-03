// Is he at the Mac and working right now? Read from macOS without any permission prompts:
//   - seconds since his last keypress / mouse move (IOKit's HIDIdleTime, via ioreg)
//   - the app in front (lsappinfo)
//   - whether he's on a call (a Zoom meeting process, or a call app in front)
// Every request gets one line about this, so the assistant can keep his screen his: while he works,
// anything longer than a quick step goes to a background task, and it doesn't take over the mouse.

import { execFile } from "node:child_process";
import { isWindows, windowsPresence } from "./platform.js";
import os from "node:os";

export type Presence = {
  known: boolean;
  /** Seconds since his last keyboard or mouse input. */
  idleSec: number;
  /** The app in front ("Code", "Safari"…). */
  app: string;
  /** Typing or clicking within the last couple of minutes. */
  active: boolean;
  /** In a work app (editor, terminal, docs, design, browser) and active. */
  working: boolean;
  inCall: boolean;
};

const isMac = os.platform() === "darwin";

function sh(cmd: string, args: string[], timeout = 1500): Promise<string> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout }, (err, stdout) => resolve(err ? "" : String(stdout)));
  });
}

const WORK_APPS =
  /^(code|visual studio code|cursor|windsurf|zed|xcode|android studio|intellij idea|pycharm|webstorm|datagrip|sublime text|nova|bbedit|terminal|iterm2?|warp|ghostty|kitty|alacritty|wezterm|hyper|claude|chatgpt|notion|obsidian|pages|numbers|keynote|microsoft (word|excel|powerpoint)|word|excel|powerpoint|google chrome|chrome|safari|arc|firefox|brave browser|microsoft edge|figma|sketch|tableplus|postico|pgadmin 4|postman|insomnia|docker desktop|slack|discord|linear|github desktop|tower|fork|preview|finder)$/i;
const CALL_APPS = /^(zoom\.us|facetime|microsoft teams|webex|around|tuple|google meet)$/i;

let cache: { at: number; value: Presence } | null = null;

export async function presence(): Promise<Presence> {
  if (cache && Date.now() - cache.at < 3000) return cache.value;
  const unknown: Presence = { known: false, idleSec: -1, app: "", active: false, working: false, inCall: false };
  // Tests set this: what the Mac's real idle time says must not decide whether a test task waits or parks.
  if (process.env.JARVIS_PRESENCE === "off") return unknown;
  if (isWindows) return windowsPresenceNow(unknown);
  if (!isMac) return unknown;
  const [io, front, zoom] = await Promise.all([
    sh("ioreg", ["-c", "IOHIDSystem", "-d", "4", "-r"]),
    sh("lsappinfo", ["front"]),
    sh("pgrep", ["-x", "CptHost"]),
  ]);
  const ns = /"HIDIdleTime"\s*=\s*(\d+)/.exec(io);
  const idleSec = ns ? Math.round(Number(ns[1]) / 1e9) : -1;
  let app = "";
  const asn = front.trim();
  if (asn) {
    const info = await sh("lsappinfo", ["info", "-only", "name", asn]);
    app = /"(?:LSDisplayName|name)"\s*=\s*"([^"]*)"/i.exec(info)?.[1] ?? "";
  }
  const active = idleSec >= 0 && idleSec < 120;
  const inCall = Boolean(zoom.trim()) || CALL_APPS.test(app);
  const value: Presence = {
    known: idleSec >= 0 || Boolean(app),
    idleSec,
    app,
    active,
    working: active && (WORK_APPS.test(app) || !app),
    inCall,
  };
  cache = { at: Date.now(), value };
  return value;
}

/** Windows: GetLastInputInfo and the foreground window (one PowerShell run; held 15 s because starting it isn't free). */
async function windowsPresenceNow(unknown: Presence): Promise<Presence> {
  if (cache && Date.now() - cache.at < 15_000) return cache.value;
  let value = unknown;
  try {
    const w = await windowsPresence();
    const app = w.app.replace(/\.exe$/i, "");
    const active = w.idleSec >= 0 && w.idleSec < 120;
    value = {
      known: w.idleSec >= 0 || Boolean(app),
      idleSec: w.idleSec,
      app,
      active,
      working: active && (WORK_APPS.test(app) || WIN_WORK_APPS.test(app) || !app),
      inCall: CALL_APPS.test(app) || /^(zoom( meetings| workplace)?|ms-teams|teams)$/i.test(app),
    };
  } catch {
    /* PowerShell didn't answer: unknown, which counts as "not at the keyboard" nowhere */
  }
  cache = { at: Date.now(), value };
  return value;
}

/** What the same apps call themselves on Windows (process names and file descriptions). */
const WIN_WORK_APPS = /^(code|cursor|devenv|windowsterminal|windows terminal|powershell|pwsh|cmd|windows command processor|winword|excel|powerpnt|msedge|chrome|firefox|brave|explorer|windows explorer|notepad|notepad\+\+|idea64|pycharm64|webstorm64|datagrip64|rider64|slack|discord|figma|postman|docker desktop|github desktop|obsidian|notion)$/i;

function ago(sec: number): string {
  if (sec < 60) return `${sec}s ago`;
  if (sec < 3600) return `${Math.round(sec / 60)} min ago`;
  return `${Math.round(sec / 3600)} h ago`;
}

/** One line for the start of a request: what he's doing at the Mac right now. Empty if unknown. */
export async function presenceNote(): Promise<string> {
  const p = await presence().catch(() => null);
  if (!p?.known) return "";
  const where = p.app ? ` in ${p.app}` : "";
  if (p.inCall) return `[He's on a call${where}. Don't use the screen or speakers for anything long: background task, quietly.]`;
  if (p.working)
    return `[He's working right now${where} (last input ${ago(p.idleSec)}). Keep his screen his: anything that takes more than a few seconds or more than a couple of steps → background_task, and don't click or type on his screen unless he asked for exactly that.]`;
  if (p.active) return `[He's at the Mac${where} (last input ${ago(p.idleSec)}).]`;
  return `[He's away from the keyboard (last input ${ago(p.idleSec)}); talking to you hands-free.]`;
}
