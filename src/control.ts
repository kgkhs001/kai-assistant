// Client for the "hands" server inside Kairo.app (the voice app: the feather).
// The app owns the macOS permissions (Accessibility, Screen Recording, Automation), so screen,
// mouse, keyboard and AppleScript work runs there. Requests carry a secret token so nothing
// else on the machine (a web page, another app) can drive the mouse.

import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { config, paths } from "./config.js";
import { clipboardRead, clipboardWrite, isMac, openThing as osOpen } from "./platform.js";

const run = promisify(execFile);
const TOKEN_FILE = path.join(paths.home, "jarvis.control-token");

export class ControlUnavailable extends Error {}

export async function control<T = Record<string, unknown>>(action: string, args: Record<string, unknown> = {}, timeoutMs = 60_000): Promise<T> {
  if (!isMac) throw new ControlUnavailable(`Driving the screen, mouse and keyboard needs ${config.name}.app, which is macOS-only. On this computer, use the terminal, your own browser (desk_*, pw_run) or an API instead.`);
  let token = "";
  try {
    token = fs.readFileSync(TOKEN_FILE, "utf8").trim();
  } catch {
    throw new ControlUnavailable(`The ${config.name} app isn't running, so I can't use the screen, mouse or keyboard. Open ~/Applications/${config.name}.app.`);
  }
  let res: Response;
  try {
    res = await fetch(`http://127.0.0.1:${config.controlPort}/control`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Jarvis-Token": token },
      body: JSON.stringify({ action, ...args }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    throw new ControlUnavailable(`The ${config.name} app isn't running, so I can't use the screen, mouse or keyboard. Open ~/Applications/${config.name}.app.`);
  }
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok || typeof data.error === "string") throw new Error(String(data.error ?? `control ${action} failed (${res.status})`));
  return data as T;
}

/** Run AppleScript (or JXA) through the app so macOS attributes permissions to it; fall back to osascript here. */
export async function applescript(script: string, language: "applescript" | "javascript" = "applescript", timeoutSec = 60): Promise<string> {
  try {
    const r = await control<{ output?: string }>("applescript", { script, language, timeout: timeoutSec }, (timeoutSec + 5) * 1000);
    return String(r.output ?? "");
  } catch (e) {
    if (!(e instanceof ControlUnavailable)) throw e;
    if (!isMac) throw new Error("AppleScript is macOS-only. Use the shell (PowerShell on Windows) instead.");
    const args = language === "javascript" ? ["-l", "JavaScript", "-e", script] : ["-e", script];
    const { stdout } = await run("osascript", args, { timeout: timeoutSec * 1000, maxBuffer: 4 * 1024 * 1024 });
    return stdout.trim();
  }
}

// Coordinates: everything Claude sees and sends is in screenshot pixels. The app converts to screen
// points itself (a fixed scale per display), so ui_elements positions and clicks line up with screenshots.

export async function screenshot(): Promise<{ data: string; mime: string; width: number; height: number }> {
  const r = await control<{ image: string; mime: string; width: number; height: number }>("screenshot", {});
  return { data: r.image, mime: r.mime || "image/jpeg", width: r.width, height: r.height };
}

export async function click(x: number, y: number, button: "left" | "right" = "left", clicks = 1): Promise<void> {
  await control("click", { x, y, button, count: clicks });
}
export async function moveMouse(x: number, y: number): Promise<void> {
  await control("move", { x, y });
}
export async function drag(x1: number, y1: number, x2: number, y2: number): Promise<void> {
  await control("drag", { x1, y1, x2, y2 });
}
export async function scroll(dy: number, dx = 0, x?: number, y?: number): Promise<void> {
  await control("scroll", { dy, dx, ...(x !== undefined && y !== undefined ? { x, y } : {}) });
}
export async function typeText(text: string): Promise<void> {
  if (text.length <= 300) {
    await control("type", { text }, 120_000);
    return;
  }
  // Long text: paste it (much faster than typing), then put the clipboard back.
  let saved: string | null = null;
  try {
    saved = await clipboardRead();
  } catch {
    /* clipboard held something that isn't text */
  }
  await clipboardWrite(text);
  await control("key", { keys: "cmd+v" });
  await new Promise((r) => setTimeout(r, 400));
  if (saved !== null) await clipboardWrite(saved).catch(() => {});
}
export async function pressKeys(keys: string): Promise<void> {
  await control("key", { keys });
}
export async function uiElements(app?: string, includeText = false): Promise<string> {
  const r = await control<{ app: string; window: string; elements: string; count: number }>("ui", { app, includeText, max: 150 });
  return `${r.app}${r.window ? " — " + r.window : ""} (${r.count} controls; positions are screenshot pixels)\n${r.elements}`;
}
export async function pressElement(index: number): Promise<string> {
  const r = await control<{ how?: string }>("press", { index });
  return r.how === "clicked" ? `Clicked element ${index}.` : `Pressed element ${index}.`;
}
export async function menuList(app?: string, menuPath?: string): Promise<string> {
  const r = await control<{ app: string; path: string; items: string }>("menu", { app, path: menuPath ?? "", click: false });
  return `${r.app}${r.path ? " — " + r.path : " menu bar"}:\n${r.items || "(empty)"}`;
}
export async function menuClick(menuPath: string, app?: string): Promise<string> {
  const r = await control<{ clicked: string }>("menu", { app, path: menuPath, click: true });
  return `Chose ${r.clicked}.`;
}
export async function setElementText(index: number, text: string): Promise<void> {
  await control("setText", { index, text });
}
export async function openThing(target?: string, app?: string): Promise<string> {
  try {
    await control("open", { target, app });
  } catch (e) {
    if (!(e instanceof ControlUnavailable)) throw e;
    await osOpen(target, app);
  }
  return `Opened ${[app, target].filter(Boolean).join(" ")}`;
}
export async function controlStatus(): Promise<{ running: boolean; accessibility?: boolean; screenRecording?: boolean }> {
  try {
    const r = await control<{ accessibility: boolean; screenRecording: boolean }>("status", {}, 3000);
    return { running: true, ...r };
  } catch {
    return { running: false };
  }
}
