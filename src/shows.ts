// Pictures. He's a visual person: when something has a shape (steps, a timeline, before and after, how things
// connect, a set of numbers), Kai draws it on the board instead of saying it. A show is a small spec, not an image:
// the board renders it in its own look, and it's kept with the thread it belongs to.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { log, paths } from "./config.js";
import { redact } from "./threads.js";

export type Tone = "done" | "now" | "ask" | "blocked" | "failed" | "todo";

export type ShowSpec =
  | { kind: "flow"; nodes: { id: string; label: string; sub?: string; state?: Tone }[]; edges: [string, string, string?][] }
  | { kind: "steps"; items: { label: string; sub?: string; state?: Tone }[] }
  | { kind: "timeline"; items: { when: string; label: string; sub?: string; state?: Tone }[] }
  | { kind: "compare"; columns: { title: string; items: string[]; tone?: "before" | "after" | "good" | "bad" }[] }
  | { kind: "table"; columns: string[]; rows: string[][] }
  | { kind: "numbers"; items: { label: string; value: string; sub?: string; tone?: "good" | "bad" | "warn" }[] }
  /** A picture: a web image, or a file on this Mac kept under ~/.jarvis/shows/img and served at /api/shows/img/<name>. */
  | { kind: "image"; src: string; caption?: string }
  /** A sketch Kai draws itself, as SVG. Shown as an image, so nothing in it can run. */
  | { kind: "sketch"; svg: string; caption?: string };

export type Show = {
  id: string;
  title: string;
  /** One line under the title: the takeaway. */
  note?: string;
  spec: ShowSpec;
  thread?: number;
  task?: number;
  at: string;
};

const file = () => path.join(paths.shows, "index.json");
let cache: Show[] | null = null;

function load(): Show[] {
  if (cache) return cache;
  try {
    cache = JSON.parse(fs.readFileSync(file(), "utf8")) as Show[];
  } catch {
    cache = [];
  }
  return cache;
}

export function resetShows(): void {
  cache = null;
}

const clean = (s: unknown, max: number) => redact(String(s ?? "").replace(/\s+/g, " ").trim()).slice(0, max);

/** Trim a spec to what fits on a screen, and mask anything that looks like a key. */
export function tidySpec(spec: ShowSpec): ShowSpec {
  switch (spec.kind) {
    case "flow": {
      const nodes = spec.nodes.slice(0, 24).map((n) => ({ id: clean(n.id, 40), label: clean(n.label, 60), ...(n.sub ? { sub: clean(n.sub, 110) } : {}), ...(n.state ? { state: n.state } : {}) }));
      const ids = new Set(nodes.map((n) => n.id));
      const edges = spec.edges
        .filter((e) => ids.has(String(e[0])) && ids.has(String(e[1])) && e[0] !== e[1])
        .slice(0, 40)
        .map((e) => (e[2] ? [String(e[0]), String(e[1]), clean(e[2], 30)] : [String(e[0]), String(e[1])]) as [string, string, string?]);
      return { kind: "flow", nodes, edges };
    }
    case "steps":
      return { kind: "steps", items: spec.items.slice(0, 16).map((i) => ({ label: clean(i.label, 80), ...(i.sub ? { sub: clean(i.sub, 140) } : {}), ...(i.state ? { state: i.state } : {}) })) };
    case "timeline":
      return { kind: "timeline", items: spec.items.slice(0, 20).map((i) => ({ when: clean(i.when, 24), label: clean(i.label, 80), ...(i.sub ? { sub: clean(i.sub, 140) } : {}), ...(i.state ? { state: i.state } : {}) })) };
    case "compare":
      return { kind: "compare", columns: spec.columns.slice(0, 3).map((c) => ({ title: clean(c.title, 40), items: c.items.slice(0, 10).map((x) => clean(x, 140)), ...(c.tone ? { tone: c.tone } : {}) })) };
    case "table": {
      const columns = spec.columns.slice(0, 6).map((c) => clean(c, 30));
      return { kind: "table", columns, rows: spec.rows.slice(0, 20).map((r) => columns.map((_, i) => clean(r[i], 90))) };
    }
    case "numbers":
      return { kind: "numbers", items: spec.items.slice(0, 8).map((i) => ({ label: clean(i.label, 40), value: clean(i.value, 18), ...(i.sub ? { sub: clean(i.sub, 80) } : {}), ...(i.tone ? { tone: i.tone } : {}) })) };
    case "image":
      return { kind: "image", src: String(spec.src).slice(0, 2000), ...(spec.caption ? { caption: clean(spec.caption, 140) } : {}) };
    case "sketch":
      return { kind: "sketch", svg: String(spec.svg).slice(0, 80_000), ...(spec.caption ? { caption: clean(spec.caption, 140) } : {}) };
  }
}

const IMG_TYPES: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", heic: "image/heic", svg: "image/svg+xml" };

/**
 * Turn what Kai has into something the page can show: a web image stays a link; a file on this Mac or a data URL is
 * copied under ~/.jarvis/shows/img and served from there (the page can't read his disk). Returns the src to keep.
 */
export function keepImage(source: string): string {
  const src = source.trim();
  if (/^https?:\/\//i.test(src)) return src;
  const dir = path.join(paths.shows, "img");
  fs.mkdirSync(dir, { recursive: true });
  const data = /^data:image\/([a-z+]+);base64,(.+)$/i.exec(src);
  let bytes: Buffer;
  let ext: string;
  if (data) {
    ext = data[1].toLowerCase().replace("svg+xml", "svg").replace("jpeg", "jpg");
    bytes = Buffer.from(data[2], "base64");
  } else {
    const file = src.replace(/^file:\/\//, "").replace(/^~(?=\/)/, process.env.HOME ?? "~");
    ext = path.extname(file).slice(1).toLowerCase();
    if (!IMG_TYPES[ext]) throw new Error(`Not an image file Kai can show: ${path.basename(file)}`);
    bytes = fs.readFileSync(file);
  }
  if (!IMG_TYPES[ext]) throw new Error("Not an image Kai can show.");
  if (bytes.length > 8_000_000) throw new Error("That image is over 8 MB.");
  const name = `${crypto.createHash("sha1").update(bytes).digest("hex").slice(0, 16)}.${ext}`;
  fs.writeFileSync(path.join(dir, name), bytes, { mode: 0o600 });
  return `/api/shows/img/${name}`;
}

/** A kept image, for GET /api/shows/img/<name>. */
export function readImage(name: string): { type: string; bytes: Buffer } | null {
  if (!/^[0-9a-f]{16}\.[a-z]{3,4}$/.test(name)) return null;
  try {
    return { type: IMG_TYPES[name.split(".")[1]] ?? "application/octet-stream", bytes: fs.readFileSync(path.join(paths.shows, "img", name)) };
  } catch {
    return null;
  }
}

export function addShow(input: { title: string; note?: string; spec: ShowSpec; thread?: number; task?: number }): Show {
  const shows = load();
  const show: Show = { id: crypto.randomBytes(4).toString("hex"), title: clean(input.title, 80), ...(input.note ? { note: clean(input.note, 200) } : {}), spec: tidySpec(input.spec), thread: input.thread, task: input.task, at: new Date().toISOString() };
  shows.unshift(show);
  cache = shows.slice(0, 150);
  try {
    fs.mkdirSync(paths.shows, { recursive: true });
    fs.writeFileSync(file(), JSON.stringify(cache), { mode: 0o600 });
  } catch (e) {
    log("show not saved", String(e));
  }
  return show;
}

export function getShow(id: string): Show | undefined {
  return load().find((s) => s.id === id);
}

export function showsForThread(thread: number): Show[] {
  return load().filter((s) => s.thread === thread);
}

/** What's on the screen: the newest picture, if it's from the last while. */
export function latestShow(maxAgeMs = 6 * 3600_000): Show | undefined {
  const s = load()[0];
  return s && Date.now() - Date.parse(s.at) < maxAgeMs ? s : undefined;
}

export function recentShows(n = 12): Show[] {
  return load().slice(0, n);
}
