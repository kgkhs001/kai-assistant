// Modes: what Kai is mainly doing for him right now (Dec 12: "There should be modes I can put it in. I need it to be the
// best at SEO and getting things highly ranked on Google, developing SaaS applications like Kanha and TruckDay, getting
// stock exchange information and making day trading suggestions"). A mode is a lens, not a wall:
//
//   - its playbook (modes/<key>.md) goes into the system prompt: how an expert in that field works, step by step;
//   - its context is worked out live and goes in with it: the sites and Search Console for SEO, the risk settings and
//     the watchlist for trading, the projects and their docs for building;
//   - its notebook (~/.jarvis/modes/<key>/NOTES.md) is what Kai has learned doing that work, read back every time;
//   - its scouts (skills with `mode:`) run on their schedule only while it's the mode he's in;
//   - its board (~/.jarvis/modes/<key>/board.json) is what the notch shows for it when he hovers.
//
// "Everything" (auto) is the chief of staff across all of it. Whatever the mode, a request that's plainly another
// mode's work gets that mode's playbook (background tasks get it automatically: modeFor).
//
// He switches by voice ("trading mode", instant, no model needed: reflex.ts), the menu bar, `kai mode seo`, or
// asking Kai (mode_set).

import { tool } from "@anthropic-ai/claude-agent-sdk";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { config, log, paths } from "./config.js";

const here = path.dirname(fileURLToPath(import.meta.url));
export const MODES_DIR = path.join(here, "..", "modes");

export type Mode = {
  key: string;
  title: string;
  /** One line: what Kai is in this mode. */
  short: string;
  /** What he might call it out loud ("dev", "stocks"). */
  voice: string[];
  /** The playbook. */
  body: string;
  file: string;
};

export const AUTO: Mode = {
  key: "auto",
  title: "Everything",
  short: "Chief of staff across everything; each request gets the playbook it needs.",
  voice: ["auto", "normal", "default", "everything", "regular", "general", "chief of staff", "all"],
  body: "",
  file: "",
};

/** The order they're listed in (the menu, the prompt). Anything else in modes/ comes after. */
const ORDER = ["build", "seo", "trading", "ops"];

export function parseMode(raw: string, file: string): Mode | null {
  const m = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(raw);
  if (!m) return null;
  const meta: Record<string, string> = {};
  for (const line of m[1].split("\n")) {
    const kv = /^([a-z_]+):\s*(.*)$/.exec(line.trim());
    if (kv) meta[kv[1]] = kv[2].trim();
  }
  if (!meta.key || !/^[a-z][a-z0-9-]{1,20}$/.test(meta.key) || meta.key === "auto") return null;
  return {
    key: meta.key,
    title: meta.title || meta.key,
    short: meta.short || "",
    voice: (meta.voice || "").split(",").map((v) => v.trim().toLowerCase()).filter(Boolean),
    body: m[2].trim(),
    file,
  };
}

let cache: { at: number; list: Mode[] } | null = null;

/** Every mode, Everything first. Read from the repo (edits show up within a few seconds, like skills). */
export function modes(dir = MODES_DIR): Mode[] {
  if (cache && Date.now() - cache.at < 5_000 && dir === MODES_DIR) return cache.list;
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir).filter((f) => f.endsWith(".md"));
  } catch {
    /* no modes folder */
  }
  const found: Mode[] = [];
  for (const f of names) {
    try {
      const m = parseMode(fs.readFileSync(path.join(dir, f), "utf8"), path.join(dir, f));
      if (m && !found.some((x) => x.key === m.key)) found.push(m);
    } catch {
      /* unreadable */
    }
  }
  const rank = (k: string) => (ORDER.includes(k) ? ORDER.indexOf(k) : ORDER.length);
  found.sort((a, b) => rank(a.key) - rank(b.key) || a.key.localeCompare(b.key));
  const list = [AUTO, ...found];
  if (dir === MODES_DIR) cache = { at: Date.now(), list };
  return list;
}

const tidy = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9 ]+/g, " ")
    .replace(/\b(?:the|go|to|into|in|switch|put|it|mode|on|turn|back|be|get|let's|lets|please|kai)\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();

/** "SEO", "seo mode", "dev", "stocks", "trading": the mode he means. */
export function findMode(q: string, list = modes()): Mode | undefined {
  const raw = q.trim().toLowerCase();
  if (!raw) return undefined;
  const exact = list.find((m) => m.key === raw || m.title.toLowerCase() === raw);
  if (exact) return exact;
  const t = tidy(raw);
  if (!t) return undefined;
  return list.find((m) => m.key === t || m.title.toLowerCase() === t || m.voice.includes(t));
}

// ---------------------------------------------------------------- the mode he's in

const stateFile = () => path.join(paths.home, "mode.json");
type State = { mode: string; since: string };

function readState(): State | null {
  try {
    const s = JSON.parse(fs.readFileSync(stateFile(), "utf8")) as Partial<State>;
    return typeof s.mode === "string" ? { mode: s.mode, since: String(s.since ?? "") } : null;
  } catch {
    return null;
  }
}

export function currentMode(): Mode {
  const s = readState();
  return (s && modes().find((m) => m.key === s.mode)) || AUTO;
}

export function modeSince(): string | null {
  return readState()?.since || null;
}

const listeners: ((m: Mode, was: Mode) => void)[] = [];
/** Told when he changes mode (the live conversation picks up the new playbook on its next turn). */
export function onModeChange(fn: (m: Mode, was: Mode) => void): void {
  listeners.push(fn);
}

export function setMode(q: string): { mode: Mode; changed: boolean } {
  const m = findMode(q);
  if (!m) throw new Error(`There's no "${q}" mode. Modes: ${modes().map((x) => x.key).join(", ")}.`);
  const was = currentMode();
  if (was.key === m.key) return { mode: m, changed: false };
  fs.mkdirSync(paths.home, { recursive: true });
  fs.writeFileSync(stateFile(), JSON.stringify({ mode: m.key, since: new Date().toISOString() }));
  log("mode", `${was.key} → ${m.key}`);
  for (const fn of listeners) {
    try {
      fn(m, was);
    } catch (e) {
      log("mode listener failed", String(e));
    }
  }
  return { mode: m, changed: true };
}

// ---------------------------------------------------------------- which mode a piece of work belongs to

/** Markets: words that don't mean anything else in his world ("calls" and "support" do, so they aren't here). */
const TRADING =
  /(?:\$[A-Z]{1,5}\b)|\b(?:stocks?|tickers?|options? (?:chain|contracts?|trades?|plays?|picks?|flow)|strike (?:price)?|premarket|pre-market|after-?hours (?:move|trading)|day ?trad\w*|swing trad\w*|scalp\w*|SPY|QQQ|IWM|VIX|earnings (?:play|report|date|call)s?|share price|market (?:open|close|today|is doing)|stock market|nasdaq|nyse|s&p ?500|dow jones|bullish|bearish|vwap|rsi|macd|moving average|gap(?:per|pers| up| down)|trade ideas?|watchlist|schwab|thinkorswim|robinhood)\b/i;

const SEO =
  /\b(?:seo|search console|gsc|rank(?:s|ing|ings|ed)? (?:on|in|higher on|higher in) google|google (?:ranking|rankings|search results|business profile)|keywords?|backlinks?|serps?|meta (?:descriptions?|titles?|tags?)|schema markup|structured data|sitemaps?|robots\.txt|core web vitals|page ?speed|lighthouse|organic (?:traffic|search|clicks)|get (?:it )?indexed|indexing|canonical|local seo|citations?|gbp|google maps listing|search rankings?)\b/i;

const OPS =
  /\b(?:occupancy|adr|revpar|room rates?|rate parity|ota|channex|expedia|booking\.com|airbnb|guest reviews?|reviews? (?:on|from) (?:google|tripadvisor|expedia)|housekeeping|front desk|staffing|schedule (?:the )?shifts|payroll|gas prices?|fuel prices?|inside sales|store (?:sales|margins?|prices?)|c-?stores?|convenience stores?|shrink|vendor invoices?)\b/i;

/** Building: code and product work. With a project named, almost anything is building. */
const BUILD =
  /\b(?:build|ship|feature|bug|fix|deploy\w*|pull request|prs?|merge|refactor|migration|tests?|ci|endpoint|component|ui|onboarding|billing|schema|api|database|supabase|prisma|next\.?js|vercel|repo|codebase|code)\b/i;

const SAID_MODE = /\b(?:in|use|with) (?:the )?([a-z]+) mode\b|\b([a-z]+) mode\b/i;

/**
 * The mode a piece of work plainly belongs to, or null when it's anyone's. A project named counts toward building
 * unless the words say SEO or ops (an SEO fix lives in a site's repo, but it's SEO work).
 */
export function detectMode(text: string, project?: string): Mode | null {
  const list = modes();
  const said = SAID_MODE.exec(text);
  if (said) {
    const m = findMode(said[1] ?? said[2] ?? "", list);
    if (m && m.key !== "auto") return m;
  }
  const by = (k: string) => list.find((m) => m.key === k) ?? null;
  if (TRADING.test(text)) return by("trading");
  if (SEO.test(text)) return by("seo");
  if (OPS.test(text) && !(project && BUILD.test(text))) return by("ops");
  if (project || BUILD.test(text)) return by("build");
  return null;
}

/** The mode a background task runs in: what its words say, else the mode he's in. */
export function modeFor(text: string, project?: string): Mode {
  return detectMode(text, project) ?? currentMode();
}

// ---------------------------------------------------------------- what Kai has learned, and the board

export const modeDir = (key: string) => path.join(paths.home, "modes", key);
const notesFile = (key: string) => path.join(modeDir(key), "NOTES.md");
const boardFile = (key: string) => path.join(modeDir(key), "board.json");
const NOTES_MAX = 16_000;

/** Keep a lesson in the mode's notebook (read back into every conversation and task in that mode). */
export function addModeNote(key: string, text: string, now = new Date()): string {
  const t = text.replace(/\s+/g, " ").trim();
  if (t.length < 4) throw new Error("Say what was learned.");
  const file = notesFile(key);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let body = "";
  try {
    body = fs.readFileSync(file, "utf8");
  } catch {
    body = `# What Kai has learned in ${key} mode\n`;
  }
  if (body.toLowerCase().includes(t.toLowerCase())) return "Already in the notebook.";
  body = `${body.trimEnd()}\n- ${now.toISOString().slice(0, 10)}: ${t}\n`;
  if (body.length > NOTES_MAX) {
    // The oldest lessons go first; the heading stays.
    const lines = body.split("\n");
    const head = lines[0].startsWith("#") ? lines.shift()! : "";
    while (lines.join("\n").length > NOTES_MAX * 0.75) lines.shift();
    body = `${head}\n${lines.join("\n")}`;
  }
  fs.writeFileSync(file, body);
  return "Noted.";
}

/** The newest part of the notebook, up to max characters. */
export function modeNotes(key: string, max = 2500): string {
  try {
    const body = fs.readFileSync(notesFile(key), "utf8").trim();
    if (body.length <= max) return body;
    const tail = body.slice(-max);
    return `…${tail.slice(tail.indexOf("\n") + 1)}`;
  } catch {
    return "";
  }
}

export type Tone = "green" | "amber" | "red" | "violet" | "blue";
export type BoardRow = { key: string; text: string; sub?: string; tone?: Tone; at: string };

export function boardRows(key: string): BoardRow[] {
  try {
    const rows = JSON.parse(fs.readFileSync(boardFile(key), "utf8")) as BoardRow[];
    return Array.isArray(rows) ? rows.filter((r) => r && typeof r.key === "string" && typeof r.text === "string") : [];
  } catch {
    return [];
  }
}

/** Put rows on the mode's board (same key: replaced), take some off. Newest first, eight at most. */
export function setBoardRows(key: string, rows: Omit<BoardRow, "at">[], clear: string[] = [], now = new Date()): BoardRow[] {
  const at = now.toISOString();
  const keep = boardRows(key).filter((r) => !clear.includes(r.key) && !rows.some((n) => n.key === r.key));
  const fresh = rows.map((r) => ({ key: r.key.slice(0, 60), text: r.text.slice(0, 120), ...(r.sub ? { sub: r.sub.slice(0, 160) } : {}), ...(r.tone ? { tone: r.tone } : {}), at }));
  const all = [...fresh, ...keep].slice(0, 8);
  fs.mkdirSync(modeDir(key), { recursive: true });
  fs.writeFileSync(boardFile(key), JSON.stringify(all, null, 2));
  return all;
}

// ---------------------------------------------------------------- live context, per mode

type Ctx = () => string;
const contexts: Record<string, Ctx> = {};
/** A mode's live context (what it needs to know right now), registered by the module that knows it. */
export function registerContext(key: string, fn: Ctx): void {
  contexts[key] = fn;
}

function contextOf(key: string): string {
  const fn = contexts[key];
  if (!fn) return "";
  try {
    return fn().trim();
  } catch (e) {
    log("mode context failed", key, String(e));
    return "";
  }
}

/** The playbook, its live context and its notebook: everything a conversation or a task in this mode needs. */
export function playbook(m: Mode): string {
  if (m.key === "auto") return "";
  const ctx = contextOf(m.key);
  const notes = modeNotes(m.key);
  return [
    `## ${m.title} mode: how you work`,
    m.body,
    ctx ? `### Right now\n${ctx}` : "",
    notes ? `### What you've learned in ${m.title} mode (your notebook; add to it with mode_note)\n${notes.replace(/^# .*\n?/, "")}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}

/** For the system prompt: which mode he's in, the others, and the playbook of the one that applies. */
export function modePrompt(key?: string): string {
  const list = modes();
  const cur = currentMode();
  const m = (key && list.find((x) => x.key === key)) || cur;
  const others = list.filter((x) => x.key !== "auto").map((x) => `${x.key} (${x.short.replace(/\.$/, "")})`).join("; ");
  const head = `## Modes
${m.key === cur.key ? `${config.user} has you in ${cur.title} mode` : `This work is ${m.title} work (${config.user} has you in ${cur.title} mode)`}. Modes: ${others}. He switches by saying "<name> mode" (or mode_set when he asks you to). Work that's plainly another mode's gets that mode's playbook whatever mode he's in: mode_playbook reads it.`;
  const body = playbook(m);
  return body ? `${head}\n\n${body}` : head;
}

// ---------------------------------------------------------------- tools

type Result = { content: { type: "text"; text: string }[]; isError?: boolean };
const out = (t: string): Result => ({ content: [{ type: "text", text: t }] });
const fail = (e: unknown): Result => ({ content: [{ type: "text", text: `Error: ${e instanceof Error ? e.message : String(e)}` }], isError: true });

/** Which mode a tool call means: the one it names, else the one he's in (Everything doesn't have a notebook). */
function modeArg(name?: string): Mode {
  const m = name ? findMode(name) : currentMode();
  if (!m) throw new Error(`There's no "${name}" mode. Modes: ${modes().map((x) => x.key).join(", ")}.`);
  if (m.key === "auto") throw new Error(`Say which mode: ${modes().filter((x) => x.key !== "auto").map((x) => x.key).join(", ")}.`);
  return m;
}

export function modeTools() {
  const names = () => modes().map((m) => m.key).join(", ");
  return [
    tool(
      "mode_set",
      `Switch the mode Kai is in when ${config.user} asks ("SEO mode", "let's do trading", "back to normal"). The mode's playbook, live context, notebook, scouts and notch board take over from his next request. Modes: ${names()}.`,
      { mode: z.string().min(2).max(40) },
      async ({ mode }) => {
        try {
          const r = setMode(mode);
          return out(r.changed ? `Now in ${r.mode.title} mode: ${r.mode.short} Say it in a few words ("${r.mode.title} mode.").` : `Already in ${r.mode.title} mode.`);
        } catch (e) {
          return fail(e);
        }
      },
    ),
    tool(
      "mode_playbook",
      `Read a mode's playbook, its live context and its notebook: how to do that kind of work well. Use it when a request is plainly SEO, building his apps, trading or running the businesses and that isn't the mode he's in. Modes: ${names()}.`,
      { mode: z.string().min(2).max(40) },
      async ({ mode }) => {
        try {
          return out(playbook(modeArg(mode)));
        } catch (e) {
          return fail(e);
        }
      },
    ),
    tool(
      "mode_note",
      "Keep a lesson in a mode's notebook, read back every time Kai works in that mode: what worked and what didn't (a setup's record, a ranking change after a fix), a gotcha in a repo, a site's quirk, a number to remember. One line, with the evidence. Without mode: the one he's in.",
      { text: z.string().min(4).max(400), mode: z.string().max(40).optional() },
      async ({ text, mode }) => {
        try {
          const m = modeArg(mode);
          return out(`${addModeNote(m.key, text)} (${m.title})`);
        } catch (e) {
          return fail(e);
        }
      },
    ),
    tool(
      "mode_board",
      `What the notch shows for a mode when ${config.user} rests the mouse on it: a few rows that say where that work stands (each app's CI and open PRs, each site's audit score and clicks, the watchlist). Rows with the same key replace each other; clear takes rows off. Keep them current and short.`,
      {
        rows: z
          .array(z.object({ key: z.string().min(1).max(60), text: z.string().min(1).max(120), sub: z.string().max(160).optional(), tone: z.enum(["green", "amber", "red", "violet", "blue"]).optional() }))
          .max(8)
          .default([]),
        clear: z.array(z.string().max(60)).max(8).default([]),
        mode: z.string().max(40).optional(),
      },
      async ({ rows, clear, mode }) => {
        try {
          const m = modeArg(mode);
          const all = setBoardRows(m.key, rows, clear);
          return out(`${m.title} board: ${all.length} row${all.length === 1 ? "" : "s"}.`);
        } catch (e) {
          return fail(e);
        }
      },
    ),
  ];
}
