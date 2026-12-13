// The big screen. When a piece of research is done, Kai doesn't read it out or leave it in a file: it lays the whole
// thing out across the screen, the way a control room puts a situation up on the wall. Blocks of figures, bars,
// comparisons, timelines and notes, with every source stacked behind them. The voice app covers the whole display
// with it (Takeover.swift); Esc, a click on 閉 or "close it" puts his desktop back.
//
// A report is a spec, like a picture (shows.ts): the page (ui/hud.html) draws it in its own look. Kept on disk, so
// "show me the VR report again" works days later.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { awayState } from "./away.js";
import { log, paths } from "./config.js";
import { presence } from "./presence.js";
import { tidySpec, type ShowSpec } from "./shows.js";
import { redact } from "./threads.js";

export type HudTone = "good" | "bad" | "warn";

export type HudBody =
  | ShowSpec
  | { kind: "bars"; unit?: string; items: { label: string; value: number; display?: string; sub?: string; tone?: HudTone }[] }
  | { kind: "text"; text?: string; points?: string[] }
  | { kind: "quote"; text: string; who?: string }
  | { kind: "media"; items: { title: string; url: string; image?: string; sub?: string }[] };

export type HudSize = "s" | "m" | "l" | "xl";

export type HudBlock = {
  title: string;
  /** The takeaway, one line under the title. */
  note?: string;
  size?: HudSize;
  /** Which sources this block came from: their numbers in the report's list, from 1. */
  cites?: number[];
  body: HudBody;
  /** What Kai says while this block is up front, walking him through it (walk.ts). */
  say?: string;
  /** One line per item (step, bar, figure, row…), said while that item is lit up. */
  says?: string[];
};

export type HudSource = { title: string; url: string; site?: string };

export type Hud = {
  id: string;
  title: string;
  /** One line under the title: the whole report in a sentence. */
  note?: string;
  /** The opening line of the walkthrough. */
  say?: string;
  blocks: HudBlock[];
  sources: HudSource[];
  thread?: number;
  task?: number;
  at: string;
};

/** What the voice app is told: which report is on the screen (none: his desktop), and a number that moves on every change. */
export type HudNow = { seq: number; open: string | null; title?: string };

type State = { seq: number; open: string | null; pending: string | null };

export const HUD_LIMITS = { blocks: 16, sources: 80 } as const;

const listFile = () => path.join(paths.hud, "index.json");
const stateFile = () => path.join(paths.hud, "state.json");
let cache: Hud[] | null = null;
let state: State | null = null;

function loadAll(): Hud[] {
  if (cache) return cache;
  try {
    cache = JSON.parse(fs.readFileSync(listFile(), "utf8")) as Hud[];
  } catch {
    cache = [];
  }
  return cache;
}

function loadState(): State {
  if (state) return state;
  try {
    const s = JSON.parse(fs.readFileSync(stateFile(), "utf8")) as Partial<State>;
    state = { seq: Number(s.seq) || 0, open: typeof s.open === "string" ? s.open : null, pending: typeof s.pending === "string" ? s.pending : null };
  } catch {
    state = { seq: 0, open: null, pending: null };
  }
  return state;
}

function write(file: string, body: unknown): void {
  try {
    fs.mkdirSync(paths.hud, { recursive: true });
    fs.writeFileSync(file, JSON.stringify(body), { mode: 0o600 });
  } catch (e) {
    log("hud not saved", String(e));
  }
}

const saveState = () => write(stateFile(), loadState());

export function resetHud(): void {
  cache = null;
  state = null;
}

const clean = (s: unknown, max: number) => redact(String(s ?? "").replace(/\s+/g, " ").trim()).slice(0, max);

/** Only real web addresses: a report never links to a file, a script or the engine itself. */
function webUrl(u: unknown): string | undefined {
  try {
    const url = new URL(String(u ?? "").trim());
    if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;
    if (/^(localhost|127\.|0\.0\.0\.0|\[::1\])/i.test(url.hostname)) return undefined;
    return url.toString().slice(0, 600);
  } catch {
    return undefined;
  }
}

function site(u: string): string {
  try {
    return new URL(u).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

/** A YouTube link's own thumbnail, so a video block has a picture without Kai having to find one. */
export function videoThumb(u: string): string | undefined {
  try {
    const url = new URL(u);
    const host = url.hostname.replace(/^(www\.|m\.)/, "");
    let id = "";
    if (host === "youtu.be") id = url.pathname.slice(1);
    else if (host === "youtube.com") id = url.searchParams.get("v") ?? (/^\/(shorts|embed|live)\/([^/]+)/.exec(url.pathname)?.[2] ?? "");
    return /^[\w-]{6,20}$/.test(id) ? `https://i.ytimg.com/vi/${id}/hqdefault.jpg` : undefined;
  } catch {
    return undefined;
  }
}

function tidyBody(body: HudBody): HudBody {
  switch (body.kind) {
    case "bars": {
      const items = body.items
        .filter((i) => Number.isFinite(Number(i.value)))
        .slice(0, 12)
        .map((i) => ({ label: clean(i.label, 40), value: Number(i.value), ...(i.display ? { display: clean(i.display, 18) } : {}), ...(i.sub ? { sub: clean(i.sub, 80) } : {}), ...(i.tone ? { tone: i.tone } : {}) }));
      return { kind: "bars", ...(body.unit ? { unit: clean(body.unit, 16) } : {}), items };
    }
    case "text": {
      const points = (body.points ?? []).map((p) => clean(p, 200)).filter(Boolean).slice(0, 8);
      return { kind: "text", ...(body.text ? { text: clean(body.text, 700) } : {}), ...(points.length ? { points } : {}) };
    }
    case "quote":
      return { kind: "quote", text: clean(body.text, 320), ...(body.who ? { who: clean(body.who, 60) } : {}) };
    case "media": {
      const items = body.items.flatMap((i) => {
        const url = webUrl(i.url);
        if (!url) return [];
        const image = (i.image ? webUrl(i.image) : undefined) ?? videoThumb(url);
        return [{ title: clean(i.title, 90), url, ...(image ? { image } : {}), ...(i.sub ? { sub: clean(i.sub, 80) } : {}) }];
      });
      return { kind: "media", items: items.slice(0, 6) };
    }
    default:
      return tidySpec(body);
  }
}

/** Is there anything to draw? An empty block is left out rather than put up as a blank square. */
function hasContent(b: HudBody): boolean {
  switch (b.kind) {
    case "bars":
    case "steps":
    case "timeline":
    case "numbers":
    case "media":
      return b.items.length > 0;
    case "text":
      return Boolean(b.text || b.points?.length);
    case "quote":
      return Boolean(b.text);
    case "flow":
      return b.nodes.length > 0;
    case "compare":
      return b.columns.length > 0;
    case "table":
      return b.columns.length > 0 && b.rows.length > 0;
    case "image":
      return Boolean(b.src);
    case "sketch":
      return /<svg[\s>]/i.test(b.svg);
  }
}

export function tidyHud(input: { title: string; note?: string; say?: string; blocks: HudBlock[]; sources?: HudSource[] }): Pick<Hud, "title" | "note" | "say" | "blocks" | "sources"> {
  const sources = (input.sources ?? []).flatMap((s) => {
    const url = webUrl(s.url);
    return url ? [{ title: clean(s.title, 120) || site(url), url, site: clean(s.site, 40) || site(url) }] : [];
  });
  const kept = sources.slice(0, HUD_LIMITS.sources);
  const blocks = input.blocks.slice(0, HUD_LIMITS.blocks).flatMap((b) => {
    const body = tidyBody(b.body);
    if (!hasContent(body)) return [];
    const cites = [...new Set((b.cites ?? []).map(Number).filter((n) => Number.isInteger(n) && n >= 1 && n <= kept.length))].slice(0, 12);
    const size = (["s", "m", "l", "xl"] as const).includes(b.size as HudSize) ? b.size : undefined;
    const says = (b.says ?? []).map((x) => clean(x, 320)).slice(0, 20);
    return [{ title: clean(b.title, 70), ...(b.note ? { note: clean(b.note, 180) } : {}), ...(size ? { size } : {}), ...(cites.length ? { cites } : {}), body, ...(b.say ? { say: clean(b.say, 700) } : {}), ...(says.some(Boolean) ? { says } : {}) }];
  });
  return { title: clean(input.title, 80), ...(input.note ? { note: clean(input.note, 240) } : {}), ...(input.say ? { say: clean(input.say, 500) } : {}), blocks, sources: kept };
}

const sameTitle = (a: string, b: string) => a.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim() === b.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

/**
 * Keep a report. The same report again (same task, or the same conversation, and the same title, lately) replaces the
 * one that's there instead of making a second: again is true then, and it isn't walked through a second time.
 * Dec 12: the MacBook research went up twice 20 s apart, the walkthrough started over, and then the done notice said
 * it a third time.
 */
export function addHud(input: { title: string; note?: string; say?: string; blocks: HudBlock[]; sources?: HudSource[]; thread?: number; task?: number }): Hud & { again?: boolean } {
  const t = tidyHud(input);
  if (!t.blocks.length) throw new Error("A report needs at least one block with something in it.");
  const all = loadAll();
  const within = input.task !== undefined ? 30 * 60_000 : 10 * 60_000;
  const twin = all.find((h) => h.task === input.task && Date.now() - Date.parse(h.at) < within && sameTitle(h.title, t.title));
  if (twin) {
    Object.assign(twin, t, { thread: input.thread ?? twin.thread });
    cache = all;
    write(listFile(), cache);
    const st = loadState();
    st.seq++;
    saveState();
    return { ...twin, again: true };
  }
  const hud: Hud = { id: crypto.randomBytes(4).toString("hex"), ...t, thread: input.thread, task: input.task, at: new Date().toISOString() };
  cache = [hud, ...all].slice(0, 40);
  write(listFile(), cache);
  return hud;
}

/** Has this report been walked through already (or is it being walked through now)? */
export async function walkedThrough(id: string): Promise<boolean> {
  return import("./walk.js").then((m) => m.walkState().id === id, () => false);
}

/** Did this task put a report up for him? Then he's had the walkthrough, and the done notice needn't say it again. */
export function taskPresented(taskId: number): boolean {
  return loadAll().some((h) => h.task === taskId);
}

export function getHud(id: string): Hud | undefined {
  return loadAll().find((h) => h.id === id);
}

export function recentHuds(n = 12): Hud[] {
  return loadAll().slice(0, n);
}

/** "the VR one", "last", a thread number, an id: the report he means. */
export function findHud(which?: string): Hud | undefined {
  const all = loadAll();
  const q = String(which ?? "").trim().toLowerCase();
  if (!q || /^(last|latest|that|it|the last one|this)$/.test(q)) return all[0];
  const byId = all.find((h) => h.id === q);
  if (byId) return byId;
  const n = /^(?:thread\s*)?(\d+)$/.exec(q);
  if (n) return all.find((h) => h.thread === Number(n[1]));
  const words = q.split(/[^a-z0-9]+/).filter((w) => w.length > 1 && !["the", "report", "one", "on", "about", "of", "my"].includes(w));
  if (!words.length) return all[0];
  let best: { h: Hud; score: number } | undefined;
  for (const h of all) {
    const hay = `${h.title} ${h.note ?? ""}`.toLowerCase();
    const score = words.filter((w) => hay.includes(w)).length;
    if (score && (!best || score > best.score)) best = { h, score };
  }
  return best?.h;
}

/** How a report gets onto the screen: "auto" (the default) puts it up on its own, "ask" waits for "show it". */
const mode = () => (process.env.JARVIS_HUD === "ask" ? "ask" : "auto");

/** How long he has to have let go of the keyboard and mouse before a finished report takes the screen. */
export const HUD_PAUSE_SEC = 8;

/**
 * Put a report up. `now`: he asked to see it, so it goes up straight away unless he's on a call. Otherwise (a
 * background task just finished it) it waits while he's away, or until he lets go of the keyboard for a moment.
 */
export async function presentHud(id: string, opts: { now?: boolean; walk?: boolean } = {}): Promise<"shown" | "waiting" | "call"> {
  const s = loadState();
  const p = await presence().catch(() => null);
  if (p?.inCall) {
    s.pending = id;
    saveState();
    return "call";
  }
  if (opts.now) {
    s.open = id;
    s.pending = null;
    s.seq++;
    saveState();
    if (opts.walk !== false) walkThrough(id);
    return "shown";
  }
  s.pending = id;
  saveState();
  await promotePending();
  return loadState().open === id ? "shown" : "waiting";
}

/** A report that's waiting for its moment: up when he isn't away, isn't on a call, and has paused. */
async function promotePending(): Promise<void> {
  const s = loadState();
  if (!s.pending || mode() === "ask" || awayState().on) return;
  if (!getHud(s.pending)) {
    s.pending = null;
    saveState();
    return;
  }
  const p = await presence().catch(() => null);
  if (p?.inCall) return;
  if (p?.known && p.idleSec >= 0 && p.idleSec < HUD_PAUSE_SEC) return;
  s.open = s.pending;
  s.pending = null;
  s.seq++;
  saveState();
  walkThrough(s.open);
}

/** It's up on his screen: walk him through it (walk.ts). */
function walkThrough(id: string): void {
  void import("./walk.js").then((m) => m.startWalk(id)).catch((e) => log("walk not started", String(e)));
}

export function closeHud(): boolean {
  const s = loadState();
  void import("./walk.js").then((m) => m.stopWalk()).catch(() => {});
  if (!s.open) return false;
  s.open = null;
  s.seq++;
  saveState();
  return true;
}

/** The report waiting to go up, if one is. */
export function pendingHud(): Hud | undefined {
  const id = loadState().pending;
  return id ? getHud(id) : undefined;
}

/** Asked by the voice app every second or two: what should be on the screen? */
export async function hudNow(): Promise<HudNow> {
  await promotePending();
  const s = loadState();
  const h = s.open ? getHud(s.open) : undefined;
  if (s.open && !h) {
    s.open = null;
    s.seq++;
    saveState();
  }
  return { seq: s.seq, open: h ? h.id : null, ...(h ? { title: h.title } : {}) };
}
