// Jarvis's own tools, exposed to the brain as an in-process MCP server named "jarvis".
// Tool names become mcp__jarvis__<name>; the approval policy in permissions.ts keys on those.

import { createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { canvas } from "./canvas.js";
import { codeTools } from "./codemode.js";
import { config } from "./config.js";
import { deskTools } from "./deskTools.js";
import { desktopTools } from "./desktopTools.js";
import { pwTools } from "./pwTools.js";
import { tidy, tidyText } from "./housekeeping.js";
import { initiativeTools } from "./initiative.js";
import * as hands from "./control.js";
import * as mac from "./mac.js";
import { lifeTools } from "./lifeTools.js";
import { mailTools } from "./mailTools.js";
import { memory } from "./memory.js";
import { noteMade, noteSearched } from "./recall.js";
import { localLlm, ocrDocument } from "./ocr.js";
import { opsTools } from "./opsTools.js";
import { gate } from "./policy.js";
import { isMac, toolAvailable } from "./platform.js";
import { threadTools, type ToolContext } from "./threadTools.js";

const run = promisify(execFile);

type Content = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };
type Result = { content: Content[]; isError?: boolean };
const text = (t: string): Result => ({ content: [{ type: "text", text: t }] });
const fail = (e: unknown): Result => ({
  content: [{ type: "text", text: `Error: ${e instanceof Error ? e.message : String(e)}` }],
  isError: true,
});
const guard = async (fn: () => Promise<string>): Promise<Result> => {
  try {
    return text(await fn());
  } catch (e) {
    return fail(e);
  }
};

const fmtDate = (iso: string | null | undefined): string => {
  if (!iso) return "no due date";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString("en-US", {
    timeZone: config.timezone,
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
};

export function jarvisTools(ctx: ToolContext = {}) {
  const tools = [
    // ---- memory ----
    tool(
      "memory_save",
      "Save a durable fact, preference, decision or follow-up to long-term memory. Use when Krishna says to remember something, and for what you worked out that his words don't show (a gotcha, where something lives, how a thing got fixed). What he simply tells you in conversation is filed for you afterwards.",
      { text: z.string().min(3).max(2000), tags: z.array(z.string()).max(8).optional() },
      async ({ text: t, tags }) => guard(async () => {
        const item = await memory.save(t, tags ?? []);
        noteMade(item.id, { replaced: item.replaced }); // wired to whatever was in mind when it was saved
        return item.replaced ? `Saved (id ${item.id}). It replaces the older note ${item.replaced}, which said the same thing.` : `Saved (id ${item.id}).`;
      }),
      { alwaysLoad: true },
    ),
    tool(
      "memory_search",
      "Dig further into long-term memory, by meaning. What bears on the current ask has already been brought to mind with it; call this when that doesn't answer a question about Krishna's life, businesses, projects, preferences or past decisions (use different words than his), for a note in full (full: true), or for retired notes (archived: true).",
      {
        query: z.string().min(1),
        limit: z.number().int().min(1).max(20).optional(),
        full: z.boolean().optional().describe("Every hit in full. Default: the best three in full, the rest cut short"),
        archived: z.boolean().optional().describe("Also look through notes that were retired or replaced"),
      },
      async ({ query, limit, full, archived }) => guard(async () => {
        const hits = await memory.search(query, limit ?? 8);
        noteSearched(hits.map((h) => h.id));
        // The best few in full; the long tail is there to show what else exists, not to be read word for word.
        const line = (h: { id: string; createdAt: string; tags: string[]; text: string }, i: number) =>
          `[${h.id}] (${h.createdAt.slice(0, 10)}${h.tags.length ? ", " + h.tags.join(", ") : ""}) ${full || i < 3 || h.text.length <= 320 ? h.text : `${h.text.slice(0, 300).trimEnd()}… (cut: full: true for all of it)`}`;
        const out = hits.map(line);
        if (archived) out.push(...memory.searchArchive(query).map((h) => `[retired ${h.retiredAt.slice(0, 10)}: ${h.why}] ${h.text}`));
        return out.length ? out.join("\n") : "No matching memories.";
      }),
      { alwaysLoad: true },
    ),
    tool(
      "memory_list",
      "List the most recent memories, optionally filtered by tag.",
      { limit: z.number().int().min(1).max(100).optional(), tag: z.string().optional() },
      async ({ limit, tag }) => guard(async () => {
        const items = memory.list(limit ?? 30, tag);
        if (items.length === 0) return "Memory is empty.";
        return items.map((m) => `[${m.id}] (${m.createdAt.slice(0, 10)}${m.tags.length ? ", " + m.tags.join(", ") : ""}) ${m.text}`).join("\n");
      }),
    ),
    tool(
      "memory_forget",
      "Delete one memory by id (requires approval).",
      { id: z.string() },
      async ({ id }) => guard(async () => (memory.forget(id) ? `Forgot ${id}.` : `No memory with id ${id}.`)),
    ),

    // ---- local models ----
    tool(
      "ocr_document",
      "Read an image or PDF (receipt, invoice, scanned page, screenshot) with the local OCR model. mode 'text' returns the text, 'table' returns tables as markdown, 'json' extracts fields (optionally to a JSON schema). Nothing leaves the Mac.",
      {
        path: z.string(),
        mode: z.enum(["text", "table", "json"]).optional(),
        // Not z.record(): it breaks the MCP tool listing, which hides every Jarvis tool from the model.
        schema: z.looseObject({}).optional().describe("For mode 'json': a JSON Schema of the fields to extract"),
      },
      async ({ path, mode, schema }) => guard(() => ocrDocument(path, mode ?? "text", schema)),
    ),
    tool(
      "local_llm",
      "Run a prompt through the small local model on this Mac (private, offline, free, but much weaker than you). Use for text Krishna marks private, or for cheap bulk classification/summaries.",
      { prompt: z.string().min(1).max(20000), system: z.string().max(2000).optional() },
      async ({ prompt, system }) => guard(() => localLlm(prompt, system)),
    ),

    // ---- Mac ----
    tool(
      "calendar_events",
      "Events from the Mac Calendar app for the next N days (default 1 = today).",
      { days: z.number().int().min(1).max(31).optional() },
      async ({ days }) => guard(async () => {
        const evs = await mac.calendarEvents(days ?? 1);
        if (evs.length === 0) return "No events.";
        return evs
          .map((e) => `${e.allDay ? "all day" : fmtDate(e.start) + " – " + fmtDate(e.end)} | ${e.title} | ${e.calendar}${e.location ? " | " + e.location : ""}`)
          .join("\n");
      }),
    ),
    tool(
      "reminders_list",
      "Incomplete reminders from the Reminders app.",
      {},
      async () => guard(async () => {
        const rs = await mac.remindersList();
        if (rs.length === 0) return "No open reminders.";
        return rs.map((r) => `${r.list}: ${r.title}${r.due ? " (due " + fmtDate(r.due) + ")" : ""}`).join("\n");
      }),
    ),
    tool(
      "reminders_add",
      "Add a reminder (requires approval). due is an ISO date-time or anything Date.parse understands.",
      { title: z.string().min(1), due: z.string().optional(), list: z.string().optional() },
      async ({ title, due, list }) => guard(() => mac.reminderAdd(title, due, list)),
    ),
    tool(
      "notes_create",
      "Create a note in the Notes app (requires approval).",
      { title: z.string().min(1), body: z.string() },
      async ({ title, body }) => guard(() => mac.noteCreate(title, body)),
    ),
    tool(
      "notify",
      "Show a desktop notification.",
      { title: z.string().min(1), body: z.string(), subtitle: z.string().optional() },
      async ({ title, body, subtitle }) => guard(async () => {
        await mac.notify(title, body, subtitle);
        return "Notification shown.";
      }),
    ),
    tool(
      "say",
      "Speak text aloud with the computer's own voice. Keep it short.",
      { text: z.string().min(1).max(600) },
      async ({ text: t }) => guard(async () => {
        await mac.say(t);
        return "Spoken.";
      }),
    ),
    tool("clipboard_read", "Read the current clipboard text.", {}, async () =>
      guard(async () => (await mac.clipboardRead()) || "(clipboard is empty)"),
    ),
    tool(
      "clipboard_write",
      "Put text on the clipboard so Krishna can paste it.",
      { text: z.string() },
      async ({ text: t }) => guard(async () => {
        await mac.clipboardWrite(t);
        return "Copied to clipboard.";
      }),
    ),
    tool("frontmost_app", "Which app and window Krishna is looking at right now. In an editor, the window title names the open file and project (\"database-stack.ts — raser-backend\"): check it before explaining \"this file\".", {}, async () =>
      guard(async () => {
        const f = await mac.frontmostApp();
        return f.app ? `${f.app}${f.window ? " — " + f.window : ""}` : "Unknown.";
      }),
    ),

    // ---- seeing and driving the Mac (runs inside Jarvis.app) ----
    tool(
      "screenshot",
      "See the screen. Returns an image of the main display; click, drag and scroll take pixel coordinates in this image. Prefer ui_elements or applescript when they can do the job; take a fresh screenshot after acting to check the result.",
      {},
      async () => {
        try {
          if (!isMac) {
            // No Kai.app here: a plain picture of the screen, for looking only (clicking is macOS-only).
            const file = await mac.screenshot();
            const data = fs.readFileSync(file).toString("base64");
            fs.rmSync(file, { force: true });
            return { content: [{ type: "image", data, mimeType: "image/png" }, { type: "text", text: "The main screen." }] } as Result;
          }
          const shot = await hands.screenshot();
          return {
            content: [
              { type: "image", data: shot.data, mimeType: shot.mime },
              { type: "text", text: `Screen ${shot.width}x${shot.height}. Use these pixel coordinates for click, drag and scroll.` },
            ],
          } as Result;
        } catch (e) {
          return fail(e);
        }
      },
    ),
    tool(
      "ui_elements",
      "List the clickable/typeable controls (buttons, fields, links, tabs, rows) in the frontmost app's window, or a named app's, with index numbers and positions (screenshot pixels). Faster and more precise than a screenshot: use press_element / set_text with the index. include_text also lists plain text.",
      { app: z.string().optional(), include_text: z.boolean().optional() },
      async ({ app, include_text }) => guard(() => hands.uiElements(app, include_text ?? false)),
    ),
    tool(
      "press_element",
      "Press (click) a control by its index from the latest ui_elements list.",
      { index: z.number().int().min(0), what: z.string().max(120).optional().describe("What this is, e.g. 'the Send button'") },
      async ({ index }) => guard(() => hands.pressElement(index)),
    ),
    tool(
      "set_text",
      "Replace the text in a text field by its index from the latest ui_elements list.",
      { index: z.number().int().min(0), text: z.string() },
      async ({ index, text: t }) => guard(async () => {
        await hands.setElementText(index, t);
        return "Text set.";
      }),
    ),
    tool(
      "click",
      "Click at a point: pixels in the latest screenshot. button 'right' for a context menu; clicks 2 for a double-click. Always say what you're clicking in 'what'.",
      {
        x: z.number(),
        y: z.number(),
        what: z.string().max(120).optional().describe("What is being clicked, e.g. 'the Compose button'"),
        button: z.enum(["left", "right"]).optional(),
        clicks: z.number().int().min(1).max(3).optional(),
      },
      async ({ x, y, button, clicks }) => guard(async () => {
        await hands.click(x, y, button ?? "left", clicks ?? 1);
        return `Clicked (${Math.round(x)}, ${Math.round(y)}).`;
      }),
    ),
    tool(
      "move_mouse",
      "Move the pointer (e.g. to hover a menu).",
      { x: z.number(), y: z.number() },
      async ({ x, y }) => guard(async () => {
        await hands.moveMouse(x, y);
        return "Moved.";
      }),
    ),
    tool(
      "drag",
      "Drag from one point to another (e.g. move a window, select text, drop a file).",
      { from_x: z.number(), from_y: z.number(), to_x: z.number(), to_y: z.number() },
      async ({ from_x, from_y, to_x, to_y }) => guard(async () => {
        await hands.drag(from_x, from_y, to_x, to_y);
        return "Dragged.";
      }),
    ),
    tool(
      "scroll",
      "Scroll by dy lines: positive scrolls down, negative up (10 is roughly half a page). dx scrolls sideways. Optionally at a point (screenshot pixels).",
      { dy: z.number(), dx: z.number().optional(), x: z.number().optional(), y: z.number().optional() },
      async ({ dy, dx, x, y }) => guard(async () => {
        await hands.scroll(dy, dx ?? 0, x, y);
        return "Scrolled.";
      }),
    ),
    tool(
      "type_text",
      "Type text into whatever has keyboard focus, like a person typing. Use \n for Return.",
      { text: z.string().max(5000) },
      async ({ text: t }) => guard(async () => {
        await hands.typeText(t);
        return "Typed.";
      }),
    ),
    tool(
      "press_keys",
      "Press a key or shortcut, e.g. 'cmd+t', 'cmd+shift+4', 'return', 'escape', 'tab', 'down', 'cmd+space'.",
      { keys: z.string().min(1).max(60) },
      async ({ keys }) => guard(async () => {
        await hands.pressKeys(keys);
        return `Pressed ${keys}.`;
      }),
    ),
    tool(
      "menu_list",
      "Read an app's menu bar (frontmost app unless 'app' is given). No path: the top-level menus. path 'File' or 'View > Sidebar': the items in that menu, with shortcuts.",
      { app: z.string().optional(), path: z.string().optional() },
      async ({ app, path: p }) => guard(() => hands.menuList(app, p)),
    ),
    tool(
      "menu_click",
      "Choose a menu item by path, e.g. 'File > Export as PDF…' or 'Format > Font > Bold' (frontmost app unless 'app' is given). Titles match loosely.",
      { path: z.string().min(1), app: z.string().optional() },
      async ({ path: p, app }) => guard(() => hands.menuClick(p, app)),
    ),
    tool(
      "applescript",
      "Run AppleScript (or JavaScript for Automation with language 'javascript') to control scriptable apps directly: Safari/Chrome tabs and page JavaScript, Music/Spotify, Finder, Mail, Notes, Calendar, Reminders, System Events (windows, menus, volume, dark mode). Returns the script's result.",
      { script: z.string().min(1).max(20000), language: z.enum(["applescript", "javascript"]).optional() },
      async ({ script, language }) => guard(async () => (await hands.applescript(script, language ?? "applescript")) || "(done, no output)"),
    ),
    tool(
      "open",
      "Open an app, file, folder or URL. app alone launches/focuses an app (e.g. 'Spotify'); target alone opens with the default app; both opens target in that app.",
      { target: z.string().optional(), app: z.string().optional() },
      async ({ target, app }) => guard(() => hands.openThing(target, app)),
    ),
    tool("list_shortcuts", "List Krishna's Apple Shortcuts.", {}, async () =>
      guard(async () => {
        const { stdout } = await run("shortcuts", ["list"], { timeout: 20_000 });
        return stdout.trim() || "No shortcuts.";
      }),
    ),
    tool(
      "run_shortcut",
      "Run one of Krishna's Apple Shortcuts by name, optionally with text input.",
      { name: z.string().min(1), input: z.string().optional() },
      async ({ name, input }) => guard(async () => {
        const args = ["run", name];
        let file = "";
        if (input) {
          file = path.join(os.tmpdir(), `jarvis-shortcut-${Date.now()}.txt`);
          fs.writeFileSync(file, input);
          args.push("-i", file);
        }
        try {
          const { stdout } = await run("shortcuts", args, { timeout: 120_000 });
          return stdout.trim() || `Ran "${name}".`;
        } finally {
          if (file) fs.rmSync(file, { force: true });
        }
      }),
    ),
    tool(
      "find_contact",
      "Look up a person in Contacts: returns their phone numbers and emails.",
      { name: z.string().min(1) },
      async ({ name }) => guard(async () => {
        const q = name.replace(/"/g, "");
        const out = await hands.applescript(`set out to ""
tell application "Contacts"
  repeat with p in (every person whose name contains "${q}")
    set out to out & (name of p) & ": "
    repeat with ph in phones of p
      set out to out & (value of ph) & " (" & (label of ph) & "), "
    end repeat
    repeat with em in emails of p
      set out to out & (value of em) & ", "
    end repeat
    set out to out & linefeed
  end repeat
end tell
return out`);
        return out.trim() || `No contact matching "${name}".`;
      }),
    ),
    (() => {
      const t = tool(
        "send_imessage",
        "Send an iMessage/SMS from Krishna's Messages app. 'to' is a phone number or email (use find_contact first for names); 'name' is who it is. Get the recipient and wording right before you call this: it sends.",
        { to: z.string().min(3), text: z.string().min(1).max(4000), name: z.string().max(80).optional() },
        async ({ to, text: body }) => guard(async () => {
          const esc = (s: string) => s.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
          await hands.applescript(`tell application "Messages"
  set svc to 1st account whose service type = iMessage
  send "${esc(body)}" to participant "${esc(to)}" of svc
end tell`);
          return `Sent to ${to}.`;
        }),
      );
      // At the levels where sending as him waits for his yes, the engine is told so up front.
      if (gate("mcp__jarvis__send_imessage", {})) (t as { _meta?: Record<string, unknown> })._meta = { "anthropic/requiresUserInteraction": true };
      return t;
    })(),
    tool(
      "compose_email",
      "Open a new Gmail draft in the browser with recipient, subject and body filled in, for Krishna to review and send himself.",
      { to: z.string().optional(), subject: z.string().optional(), body: z.string().optional() },
      async ({ to, subject, body }) => guard(async () => {
        const u = new URL("https://mail.google.com/mail/");
        u.searchParams.set("view", "cm");
        u.searchParams.set("fs", "1");
        if (to) u.searchParams.set("to", to);
        if (subject) u.searchParams.set("su", subject);
        if (body) u.searchParams.set("body", body);
        await hands.openThing(u.toString());
        return "Draft opened in Gmail for Krishna to review.";
      }),
    ),
  ];

  if (canvas.enabled) {
    tools.push(
      tool("canvas_courses", "Active Canvas courses with current grades.", {}, async () =>
        guard(async () => {
          const cs = await canvas.courses();
          return cs.length ? cs.map((c) => `${c.code || c.name}: ${c.name}${c.score != null ? ` — ${c.score}%${c.grade ? " (" + c.grade + ")" : ""}` : ""}`).join("\n") : "No active courses.";
        }),
      ),
      tool(
        "canvas_upcoming",
        "Unsubmitted Canvas assignments due in the next N days (default 7), across all courses.",
        { days: z.number().int().min(1).max(60).optional() },
        async ({ days }) => guard(async () => {
          const as = await canvas.upcoming(days ?? 7);
          return as.length
            ? as.map((a) => `${fmtDate(a.dueAt)} | ${a.course} | ${a.name}${a.points != null ? ` (${a.points} pts)` : ""}${a.submitted ? " [submitted]" : ""}`).join("\n")
            : "Nothing due.";
        }),
      ),
      tool("canvas_todo", "Canvas to-do list (what the Canvas dashboard shows).", {}, async () =>
        guard(async () => {
          const ts = await canvas.todo();
          return ts.length ? ts.map((t) => `${fmtDate(t.dueAt)} | ${t.course} | ${t.title}`).join("\n") : "Canvas to-do list is empty.";
        }),
      ),
      tool("canvas_grades", "Current grade in each active course.", {}, async () =>
        guard(async () => {
          const cs = await canvas.courses();
          return cs.length ? cs.map((c) => `${c.code || c.name}: ${c.score != null ? c.score + "%" : "no grade yet"}${c.grade ? " (" + c.grade + ")" : ""}`).join("\n") : "No active courses.";
        }),
      ),
      tool(
        "canvas_announcements",
        "Course announcements from the last N days (default 7).",
        { days: z.number().int().min(1).max(60).optional() },
        async ({ days }) => guard(async () => {
          const an = await canvas.announcements(days ?? 7);
          return an.length ? an.map((a) => `${fmtDate(a.postedAt)} | ${a.course} | ${a.title}\n${a.text}`).join("\n\n") : "No announcements.";
        }),
      ),
    );
  }

  const tidyRun = tool(
    "tidy_run",
    "Tidy up after yourself now: fold repeated memories together, delete old conversation transcripts, dependency folders and logs, move stale scratch files to the Trash. It runs by itself once a day; use this when he asks to clean up, or asks what it would clear (dry_run). Nothing of his is deleted: anything that might be the only copy goes to the Trash or the archive.",
    { dry_run: z.boolean().optional().describe("Say what it would do, and do nothing") },
    async ({ dry_run }) => guard(async () => tidyText(await tidy({ dryRun: dry_run }))),
  );

  return hot([...tools, tidyRun, ...lifeTools(), ...mailTools(), ...opsTools(), ...threadTools(ctx), ...initiativeTools(), ...deskTools({ background: ctx.background }), ...pwTools({ background: ctx.background }), ...desktopTools({ background: ctx.background })]);
}

/**
 * The engine keeps tool descriptions out of the prompt until a tool is searched for, which costs a round trip the first
 * time each one is used. These are the ones nearly every conversation reaches for, so they're always there; the long
 * tail stays out of the way until it's wanted (and most of it is reachable through run_code anyway).
 */
const HOT = new Set([
  "memory_search", "memory_save", "calendar_events", "reminders_add", "frontmost_app", "open", "applescript", "notify",
  "background_task", "tasks_list", "status_board", "threads_list", "thread_history", "show", "agenda_add", "desk_open", "pw_run",
]);
function hot<T extends { name: string; _meta?: Record<string, unknown> }>(tools: T[]): T[] {
  for (const t of tools) if (HOT.has(t.name)) t._meta = { ...(t._meta ?? {}), "anthropic/alwaysLoad": true };
  return tools;
}

/** `without`: tool names (mcp__jarvis__…) left out entirely, so the model never sees them (background tasks). */
export function createJarvisServer(without: string[] = [], ctx: ToolContext = {}) {
  const skip = new Set(without.map((n) => n.replace(/^mcp__jarvis__/, "")));
  // Tools this OS can't run (AppleScript, the macOS app's hands) are left out, not offered and then failed.
  const direct = jarvisTools(ctx).filter((t) => !skip.has(t.name) && toolAvailable(t.name));
  return createSdkMcpServer({
    name: "jarvis",
    version: "1.0.0",
    instructions: `${config.user}'s personal tools: memory, local models, ${isMac ? "the Mac" : "this computer"}, Canvas, his own world (projects, work list, job hunt, training, learning), the threads of everything he's asked for, and pictures for the board. For two or more lookups at once, write one run_code script instead of calling them one by one.`,
    // run_code reaches the lookups and bookkeeping among them as functions (codemode.ts).
    tools: [...direct, ...codeTools(direct, { without })],
  });
}
