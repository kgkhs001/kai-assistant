// Kai's own desktop, as tools (mac/JarvisVoice/KaiDisplay.swift, KaiSpace.swift). Kai has a screen of its own, shown on a
// desktop of its own that he swipes to, so it can work in real Mac apps without touching his: open an app or a file
// there, look at it, use its controls. Background tasks can use it (his screen tools are off for them).
//
// There's one pointer and one keyboard. The app controls (desktop_controls, desktop_press, desktop_set_text,
// desktop_menu) need neither, so they're the way to work there while he's busy. desktop_click, desktop_type and
// desktop_keys borrow the real ones for a moment once he pauses, and put them back.

import { tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { config } from "./config.js";
import { control } from "./control.js";

type Content = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };
type Result = { content: Content[]; isError?: boolean };
const text = (t: string, isError = false): Result => ({ content: [{ type: "text", text: t }], ...(isError ? { isError: true } : {}) });
const guard = async (fn: () => Promise<string>): Promise<Result> => {
  try {
    return text(await fn());
  } catch (e) {
    return text(`Error: ${e instanceof Error ? e.message : String(e)}`, true);
  }
};

const KAI = { display: "kai" } as const;

export async function desktopLook(): Promise<{ data: string; mime: string; width: number; height: number }> {
  const r = await control<{ image: string; mime: string; width: number; height: number }>("screenshot", KAI);
  return { data: r.image, mime: r.mime || "image/jpeg", width: r.width, height: r.height };
}

export function desktopTools(opts: { background?: boolean } = {}) {
  const tools = [
    tool(
      "desktop_open",
      `Open an app, a file or a web page on your own desktop: a screen of your own, beside ${config.user}'s, that he can swipe over to and watch. Its window goes there, never onto his screen, and his windows stay where they are. Use it when a job needs a real Mac app (Numbers, Preview, Xcode, an app with no CLI) or a site in a full browser window; for a quick look at a website, desk_open is lighter.`,
      {
        app: z.string().max(80).optional().describe("The app, e.g. \"Numbers\""),
        target: z.string().max(2000).optional().describe("A file path or a web address to open (with the app, or its default app)"),
      },
      async ({ app, target }) =>
        guard(async () => {
          if (!app && !target) throw new Error("Give an app or something to open.");
          const r = await control<{ note?: string }>("open", { ...KAI, app, target }, 40_000);
          return `${r.note ?? "Opened on your desktop."} Next: desktop_controls to see its buttons and fields, or desktop_look for a picture.`;
        }),
    ),
    tool(
      "desktop_look",
      "See your own desktop: a picture of your screen. desktop_click, desktop_drag and desktop_scroll take pixel coordinates in this picture. Prefer desktop_controls when you can work by the app's own controls.",
      {},
      async () => {
        try {
          const shot = await desktopLook();
          return { content: [{ type: "image", data: shot.data, mimeType: shot.mime }, { type: "text", text: `Your desktop, ${shot.width}x${shot.height}. Use these pixel coordinates for desktop_click, desktop_drag and desktop_scroll.` }] } as Result;
        } catch (e) {
          return text(`Error: ${e instanceof Error ? e.message : String(e)}`, true);
        }
      },
    ),
    tool(
      "desktop_controls",
      `The buttons, fields, links, tabs and rows in an app's window on your desktop, numbered (positions are desktop_look pixels). Then desktop_press or desktop_set_text by number. These don't touch ${config.user}'s mouse or keyboard, so they're the way to work while he's busy. include_text also lists plain text.`,
      { app: z.string().min(1).max(80), include_text: z.boolean().optional() },
      async ({ app, include_text }) =>
        guard(async () => {
          const r = await control<{ app: string; window: string; elements: string; count: number }>("ui", { ...KAI, app, includeText: include_text ?? false, max: 150 });
          return `${r.app}${r.window ? " — " + r.window : ""} (${r.count} controls)\n${r.elements}`;
        }),
    ),
    tool(
      "desktop_press",
      "Press a control by its number from the latest desktop_controls list.",
      { index: z.number().int().min(0), what: z.string().max(120).describe("What this is, e.g. 'the Export button'") },
      async ({ index }) =>
        guard(async () => {
          const r = await control<{ how?: string }>("press", { ...KAI, index });
          return r.how === "clicked" ? `Clicked control ${index}.` : `Pressed control ${index}.`;
        }),
    ),
    tool(
      "desktop_set_text",
      "Put text into a field by its number from the latest desktop_controls list (it replaces what's there). Never a password or a card number: those are his to type.",
      { index: z.number().int().min(0), text: z.string().max(20_000) },
      async ({ index, text: t }) =>
        guard(async () => {
          await control("setText", { ...KAI, index, text: t });
          return "Text set.";
        }),
    ),
    tool(
      "desktop_menu",
      "Choose from the menu bar of an app on your desktop, e.g. path \"File > New Window\" or \"File > Export To > PDF…\". Without path: lists the top menus (or a menu's items with path \"File\" and list: true).",
      { app: z.string().min(1).max(80), path: z.string().max(200).optional(), list: z.boolean().optional() },
      async ({ app, path, list }) =>
        guard(async () => {
          if (!path || list) {
            const r = await control<{ app: string; path: string; items: string }>("menu", { ...KAI, app, path: path ?? "", click: false });
            return `${r.app}${r.path ? " — " + r.path : " menu bar"}:\n${r.items || "(empty)"}`;
          }
          const r = await control<{ clicked: string }>("menu", { ...KAI, app, path, click: true });
          return `Chose ${r.clicked}.`;
        }),
    ),
    tool(
      "desktop_click",
      `Click on your desktop at a point in the latest desktop_look picture. It borrows ${config.user}'s pointer for a moment once he pauses, then puts it back; prefer desktop_press when the control is in desktop_controls.`,
      {
        x: z.number(),
        y: z.number(),
        what: z.string().max(120).describe("What is being clicked, e.g. 'the chart's title'"),
        button: z.enum(["left", "right"]).optional(),
        clicks: z.number().int().min(1).max(3).optional(),
      },
      async ({ x, y, button, clicks }) =>
        guard(async () => {
          await control("click", { ...KAI, x, y, button: button ?? "left", count: clicks ?? 1 }, 40_000);
          return `Clicked (${Math.round(x)}, ${Math.round(y)}) on your desktop.`;
        }),
    ),
    tool(
      "desktop_type",
      "Type into the app you last clicked or opened on your desktop. Waits for him to pause first. Never a password or a card number.",
      { text: z.string().min(1).max(5000) },
      async ({ text: t }) =>
        guard(async () => {
          await control("type", { ...KAI, text: t }, 120_000);
          return "Typed.";
        }),
    ),
    tool(
      "desktop_keys",
      "Press keys in the app you last clicked or opened on your desktop: \"cmd+s\", \"return\", \"down down return\".",
      { keys: z.string().min(1).max(100) },
      async ({ keys }) =>
        guard(async () => {
          await control("key", { ...KAI, keys }, 40_000);
          return `Pressed ${keys}.`;
        }),
    ),
    tool(
      "desktop_scroll",
      "Scroll on your desktop: dy positive is down. x and y (desktop_look pixels) say where; default the middle.",
      { dy: z.number(), dx: z.number().optional(), x: z.number().optional(), y: z.number().optional() },
      async ({ dy, dx, x, y }) =>
        guard(async () => {
          await control("scroll", { ...KAI, dy, dx: dx ?? 0, ...(x !== undefined && y !== undefined ? { x, y } : {}) }, 40_000);
          return "Scrolled.";
        }),
    ),
    tool(
      "desktop_drag",
      "Drag on your desktop from one point to another (desktop_look pixels).",
      { x1: z.number(), y1: z.number(), x2: z.number(), y2: z.number(), what: z.string().max(120) },
      async ({ x1, y1, x2, y2 }) =>
        guard(async () => {
          await control("drag", { ...KAI, x1, y1, x2, y2 }, 40_000);
          return "Dragged.";
        }),
    ),
    tool(
      "desktop_arrange",
      "Move an app's window onto your desktop (its newest window, or all of them with all: true). For a window that opened on his screen by mistake.",
      { app: z.string().min(1).max(80), all: z.boolean().optional() },
      async ({ app, all }) =>
        guard(async () => {
          await control("kaiArrange", { ...KAI, app, all: all ?? false });
          return `Moved ${app}'s window onto your desktop.`;
        }),
    ),
  ];
  if (!opts.background) {
    tools.push(
      tool(
        "desktop_show",
        `Take ${config.user} over to your desktop so he can watch what you're doing ("show me", "let me see your desktop"). Esc brings him back.`,
        {},
        async () =>
          guard(async () => {
            await control("kaiShow", KAI);
            return "He's on your desktop now.";
          }),
      ),
    );
  }
  return tools;
}
