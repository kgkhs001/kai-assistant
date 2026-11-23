// What comes to mind. Kai used to remember only by stopping to run a search; now what it knows that bears on an ask
// arrives with the ask, the way something in front of you brings up what's connected to it.
//
// All of this is code on this Mac: no model writes or reads anything here, and it takes a few tens of milliseconds.
//
//   1. The ask becomes a vector (the local embedding model). Every note is measured against it: by meaning, after
//      taking out what all the notes have in common (so one busy subject doesn't sit near the top of everything), and
//      by the rare words they share (a name, a project).
//   2. The notes that clearly match fire. From those, activation spreads along links to their neighbours: notes that
//      mean nearly the same thing, and notes that have come up together before. A neighbour that gets enough comes to
//      mind too, even though nothing in the ask pointed at it.
//   3. The links learn. Notes that fire for the same ask get a stronger link between them; a note saved while others
//      were in mind is wired to those; a link nothing uses fades (half its strength every 45 days).
//
// What comes out is handed to the model along with what he said (brain.ts): a handful of notes, cut to a few hundred
// tokens, and only ones this conversation hasn't been shown lately. Nothing here can cost a turn: no vector in time
// means matching on words alone, and any failure means no notes.

import fs from "node:fs";
import path from "node:path";
import { config, log, paths } from "./config.js";
import { memory, type MemoryItem, type MemoryStore } from "./memory.js";

// ---------------------------------------------------------------- words

/** Words that say nothing about what an ask is about. */
const STOP = new Set(
  (
    "the and for are but not you all any can had her was one our out get has him his how now see two way who did its let put say she too use that this with have from they will " +
    "would there their what about which when make like time just know take into your some could them than then look only come over think also back after first well even want " +
    "because these give most whats ill ive dont does doing done going need please okay yeah hey tell show find check here been were being more very much such thing things stuff " +
    "right really actually gonna wanna kind sort should might maybe still again today sure yes got can't cant its it's i'm im you're youre"
  ).split(" "),
);

/** The words of a text that could tell one note from another: lower-cased, plurals folded, no filler. */
export function keywords(text: string): string[] {
  const out: string[] = [];
  const name = config.name.toLowerCase();
  for (const raw of text.toLowerCase().split(/[^a-z0-9]+/)) {
    if (raw.length < 3 || raw === name || STOP.has(raw)) continue;
    out.push(raw.length > 3 && raw.endsWith("s") && !raw.endsWith("ss") ? raw.slice(0, -1) : raw);
  }
  return out;
}

// ---------------------------------------------------------------- the notes, worked out once

type Index = {
  version: number;
  items: MemoryItem[];
  pos: Map<string, number>;
  dims: number;
  /** What every note's vector has in common. Taken out of notes and asks alike before they're compared. */
  mean: Float32Array | null;
  /** Each note's vector with the common part removed, at unit length. Null: the note has no (usable) vector. */
  vecs: (Float32Array | null)[];
  words: Set<string>[];
  /** How rare a word is across the notes: a name in two notes counts for far more than a word in half of them. */
  idf: Map<string, number>;
  unseen: number;
  near: Map<number, { i: number; sim: number }[]>;
};

const indexes = new WeakMap<MemoryStore, Index>();

function unit(v: Float32Array): Float32Array {
  let n = 0;
  for (let i = 0; i < v.length; i++) n += v[i] * v[i];
  n = Math.sqrt(n) || 1;
  for (let i = 0; i < v.length; i++) v[i] /= n;
  return v;
}

function dot(a: Float32Array, b: Float32Array): number {
  let d = 0;
  for (let i = 0; i < a.length; i++) d += a[i] * b[i];
  return d;
}

function indexFor(store: MemoryStore): Index {
  const items = store.load();
  const have = indexes.get(store);
  if (have && have.version === store.version && have.items === items) return have;

  // One length of vector only: the commonest (a note embedded by something else can't be compared with the rest).
  const lengths = new Map<number, number>();
  for (const m of items) if (m.embedding?.length) lengths.set(m.embedding.length, (lengths.get(m.embedding.length) ?? 0) + 1);
  const dims = [...lengths.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 0;
  const raw = items.map((m) => (dims && m.embedding?.length === dims ? unit(Float32Array.from(m.embedding)) : null));
  const withVec = raw.filter(Boolean) as Float32Array[];
  let mean: Float32Array | null = null;
  if (withVec.length) {
    mean = new Float32Array(dims);
    for (const v of withVec) for (let i = 0; i < dims; i++) mean[i] += v[i];
    // With only a handful of notes the average says little about notes in general, so less of it is taken out.
    const share = 1 / (withVec.length + 2);
    for (let i = 0; i < dims; i++) mean[i] *= share;
  }
  const vecs = raw.map((v) => {
    if (!v || !mean) return null;
    const c = new Float32Array(dims);
    for (let i = 0; i < dims; i++) c[i] = v[i] - mean[i];
    return unit(c);
  });

  const words = items.map((m) => new Set(keywords(`${m.text} ${m.tags.join(" ")}`)));
  const df = new Map<string, number>();
  for (const ws of words) for (const w of ws) df.set(w, (df.get(w) ?? 0) + 1);
  const n = items.length;
  const idf = new Map<string, number>();
  for (const [w, c] of df) idf.set(w, Math.log((n + 1) / (c + 0.5)));

  const made: Index = { version: store.version, items, pos: new Map(items.map((m, i) => [m.id, i])), dims, mean, vecs, words, idf, unseen: Math.log((n + 1) / 0.5), near: new Map() };
  indexes.set(store, made);
  return made;
}

/** A note counts as meaning nearly the same as another from here up (measured on his notes: about one pair in fifty). */
const NEAR = 0.42;

/** The notes that mean nearly the same as note `i`, nearest first. Worked out the first time it's asked for. */
function nearTo(ix: Index, i: number): { i: number; sim: number }[] {
  const known = ix.near.get(i);
  if (known) return known;
  const v = ix.vecs[i];
  const out: { i: number; sim: number }[] = [];
  if (v) {
    for (let j = 0; j < ix.vecs.length; j++) {
      const w = ix.vecs[j];
      if (j === i || !w) continue;
      const sim = dot(v, w);
      if (sim >= NEAR) out.push({ i: j, sim });
    }
    out.sort((a, b) => b.sim - a.sim);
  }
  ix.near.set(i, out.slice(0, 8));
  return ix.near.get(i) as { i: number; sim: number }[];
}

// ---------------------------------------------------------------- links that learn

const DAY = 86_400_000;
/** A link nothing uses loses half its strength in this long. */
const HALF_LIFE = 45 * DAY;
/** How far one more time together moves a link toward full strength: 0.3, 0.51, 0.66, 0.76… */
const RATE = 0.3;
/** The same pair grows at most once in this long, so one long conversation about one thing doesn't max everything out. */
const REST = 6 * 3600_000;
/** Below this a link is as good as gone. */
const FAINT = 0.06;

type LinkRec = { w: number; at: number; n: number };

/** Which notes go together, learned from use. A small JSON file beside the memory file; losing it loses habits, not notes. */
export class Links {
  private map: Map<string, LinkRec> | null = null;
  private by: Map<string, Set<string>> | null = null;
  private timer: NodeJS.Timeout | null = null;

  constructor(private file: string = paths.links) {}

  private key(a: string, b: string): string {
    return a < b ? `${a}|${b}` : `${b}|${a}`;
  }

  private load(): Map<string, LinkRec> {
    if (this.map) return this.map;
    this.map = new Map();
    this.by = new Map();
    try {
      const data = JSON.parse(fs.readFileSync(this.file, "utf8")) as { links?: Record<string, [number, number, number]> };
      for (const [k, v] of Object.entries(data.links ?? {})) {
        if (!Array.isArray(v) || typeof v[0] !== "number" || !k.includes("|")) continue;
        this.put(k, { w: Math.min(1, Math.max(0, v[0])), at: Number(v[1]) || 0, n: Number(v[2]) || 1 });
      }
    } catch {
      /* none yet */
    }
    return this.map;
  }

  private put(k: string, rec: LinkRec): void {
    (this.map as Map<string, LinkRec>).set(k, rec);
    const [a, b] = k.split("|");
    for (const [x, y] of [
      [a, b],
      [b, a],
    ]) {
      const set = (this.by as Map<string, Set<string>>).get(x) ?? new Set<string>();
      set.add(y);
      (this.by as Map<string, Set<string>>).set(x, set);
    }
  }

  private drop(k: string): void {
    (this.map as Map<string, LinkRec>).delete(k);
    const [a, b] = k.split("|");
    this.by?.get(a)?.delete(b);
    this.by?.get(b)?.delete(a);
  }

  private later(): void {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.flush();
    }, 3000);
    this.timer.unref();
  }

  /** Write the links down now (they're otherwise written a few seconds after they change). */
  flush(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (!this.map) return;
    try {
      const links: Record<string, [number, number, number]> = {};
      for (const [k, r] of this.map) links[k] = [Math.round(r.w * 1000) / 1000, r.at, r.n];
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ v: 1, links }), { mode: 0o600 });
      fs.renameSync(tmp, this.file);
    } catch {
      /* habits only */
    }
  }

  /** Read the file again (tests, and after another process changed it). */
  reload(): void {
    this.map = null;
    this.by = null;
  }

  /** How strongly two notes go together right now, 0 to 1, with fading counted in. */
  weight(a: string, b: string, now = Date.now()): number {
    const r = this.load().get(this.key(a, b));
    return r ? r.w * Math.pow(0.5, Math.max(0, now - r.at) / HALF_LIFE) : 0;
  }

  /** The notes linked to this one, strongest first. */
  from(id: string, now = Date.now()): { id: string; w: number }[] {
    this.load();
    const out: { id: string; w: number }[] = [];
    for (const other of this.by?.get(id) ?? []) {
      const w = this.weight(id, other, now);
      if (w >= FAINT) out.push({ id: other, w });
    }
    return out.sort((x, y) => y.w - x.w);
  }

  /** These notes fired for the same ask: each pair's link moves toward full strength. Returns how many grew. */
  together(ids: string[], now = Date.now()): number {
    const map = this.load();
    const set = [...new Set(ids)].slice(0, 5);
    let grew = 0;
    for (let i = 0; i < set.length; i++) {
      for (let j = i + 1; j < set.length; j++) {
        const k = this.key(set[i], set[j]);
        const r = map.get(k);
        if (r && now - r.at < REST) continue;
        const was = r ? r.w * Math.pow(0.5, Math.max(0, now - r.at) / HALF_LIFE) : 0;
        this.put(k, { w: was + RATE * (1 - was), at: now, n: (r?.n ?? 0) + 1 });
        grew++;
      }
    }
    if (grew) this.later();
    return grew;
  }

  /** A note made while others were in mind: wired to each of them at `w` (or left alone if it's already stronger). */
  wire(id: string, others: string[], w = 0.5, now = Date.now()): void {
    const map = this.load();
    let changed = false;
    for (const other of [...new Set(others)].slice(0, 6)) {
      if (other === id) continue;
      const k = this.key(id, other);
      if (this.weight(id, other, now) >= w) continue;
      this.put(k, { w, at: now, n: (map.get(k)?.n ?? 0) + 1 });
      changed = true;
    }
    if (changed) this.later();
  }

  /** A note took another's place: what was linked to the old one is now linked to the new one. */
  rename(old: string, neu: string): void {
    this.load();
    const others = [...(this.by?.get(old) ?? [])];
    if (!others.length) return;
    for (const other of others) {
      const r = (this.map as Map<string, LinkRec>).get(this.key(old, other));
      this.drop(this.key(old, other));
      if (!r || other === neu) continue;
      const k = this.key(neu, other);
      const have = (this.map as Map<string, LinkRec>).get(k);
      if (!have || have.w < r.w) this.put(k, r);
    }
    this.later();
  }

  /** Tidy-up: drop links to notes that no longer exist and links that have faded away. Returns how many went. */
  prune(alive: Set<string>, now = Date.now()): number {
    const map = this.load();
    let gone = 0;
    for (const k of [...map.keys()]) {
      const [a, b] = k.split("|");
      if (!alive.has(a) || !alive.has(b) || this.weight(a, b, now) < FAINT) {
        this.drop(k);
        gone++;
      }
    }
    if (gone) this.flush();
    return gone;
  }

  get size(): number {
    return this.load().size;
  }

  /** The strongest links right now, for `kai mind`. */
  strongest(n = 8, now = Date.now()): { a: string; b: string; w: number; times: number }[] {
    return [...this.load().entries()]
      .map(([k, r]) => {
        const [a, b] = k.split("|");
        return { a, b, w: this.weight(a, b, now), times: r.n };
      })
      .filter((l) => l.w >= FAINT)
      .sort((x, y) => y.w - x.w)
      .slice(0, n);
  }
}

export const links = new Links();

// ---------------------------------------------------------------- recall

export type Recalled = Pick<MemoryItem, "id" | "text" | "tags" | "createdAt"> & {
  /** How strongly it came up, roughly 0 to 1. */
  strength: number;
  /** It matched the ask itself, or it came along with a note that did (`via`). */
  how: "direct" | "linked";
  via?: string;
};

export type Recall = {
  notes: Recalled[];
  /** Matched by meaning and words, by words alone (no vector in time), or there was nothing to match on. */
  mode: "meaning" | "words" | "nothing";
  ms: number;
  /** Everything that came to mind, including notes left out of `notes` because this conversation has them already. */
  fired: string[];
};

export type RecallOptions = {
  store?: MemoryStore;
  links?: Links;
  /** What he said just before, used when this ask is too short to mean anything alone ("and the other one?"). */
  context?: string;
  /** Notes this conversation has been shown lately: they still fire and pull their neighbours, but aren't handed over again. */
  exclude?: Set<string>;
  /**
   * How long to wait for the ask's vector before going on with words alone. Default: long enough for the embedding
   * model to load from cold (two seconds; waiting costs less than the search the model would run instead), but only
   * a moment for a minute after it failed to answer in time, so a model server that's stuck can't slow every turn.
   */
  waitMs?: number;
  /** False: just look, don't count the recall or strengthen links (the CLI's "what would come to mind for…"). */
  learn?: boolean;
  maxDirect?: number;
  maxLinked?: number;
  now?: number;
};

// Where the lines are. Measured on his own notes (187 of them, Nov 2026) with the asks he actually makes: at these, the
// rules for a project come up when he names it, and "what's the weather" brings up nothing.
/** Meaning plus shared rare words: a note fires from here up. */
const FIRE = 0.4;
/** Or: it stands this far out from every other note for this ask (in spreads), and isn't weak in itself. */
const STANDS_OUT = 3.8;
const STANDS_OUT_MIN = 0.3;
/** Or: it's the best match there is, not far below the line, and well clear of the rest. */
const BEST = 0.36;
const BEST_STANDS_OUT = 3;
/** Words alone (no vector): most of the ask's rare words, and enough of them to mean something. */
const WORDS_SHARE = 0.6;
const WORDS_MASS = 3;
/** How much of a firing note's strength reaches a neighbour, by the kind of link. */
const SPREAD_NEAR = 0.6;
const SPREAD_LEARNED = 0.8;
/** A neighbour comes to mind when what reached it, plus half of its own match, gets here. */
const COMES_ALONG = 0.26;

type Scored = { i: number; sem: number; lex: number; strength: number; direct: boolean; z: number };

function score(ix: Index, text: string, qvec: number[] | null): { rows: Scored[]; mode: Recall["mode"] } {
  const qWords = [...new Set(keywords(text))];
  const total = qWords.reduce((s, w) => s + (ix.idf.get(w) ?? ix.unseen), 0) || 1;

  let q: Float32Array | null = null;
  if (qvec && ix.mean && qvec.length === ix.dims) {
    const v = unit(Float32Array.from(qvec));
    for (let i = 0; i < v.length; i++) v[i] -= ix.mean[i];
    q = unit(v);
  }
  if (!q && !qWords.length) return { rows: [], mode: "nothing" };

  const sems = ix.vecs.map((v) => (q && v ? dot(q, v) : 0));
  // How far a note stands out is measured against the others for this ask: the middle value and the usual spread.
  let mid = 0;
  let spread = 1;
  if (q) {
    const sorted = sems.filter((_, i) => ix.vecs[i]).sort((a, b) => a - b);
    if (sorted.length >= 12) {
      mid = sorted[sorted.length >> 1];
      const dev = sorted.map((s) => Math.abs(s - mid)).sort((a, b) => a - b);
      spread = dev[dev.length >> 1] * 1.4826 || 1;
    } else spread = Infinity; // too few notes for "stands out" to mean anything
  }

  const rows: Scored[] = ix.items.map((_, i) => {
    let mass = 0;
    for (const w of qWords) if (ix.words[i].has(w)) mass += ix.idf.get(w) ?? 0;
    const lex = mass / total;
    const weight = Math.min(1, mass / WORDS_MASS);
    if (!q || !ix.vecs[i]) {
      // By words alone: this note has no vector, or the ask has none yet.
      const direct = lex >= WORDS_SHARE && mass >= WORDS_MASS;
      return { i, sem: 0, lex, strength: direct ? 0.3 + 0.3 * lex : 0.25 * lex * weight, direct, z: 0 };
    }
    const sem = sems[i];
    const strength = sem + 0.25 * lex * weight;
    const z = (sem - mid) / spread;
    return { i, sem, lex, strength, direct: strength >= FIRE || (z >= STANDS_OUT && sem >= STANDS_OUT_MIN), z };
  });
  if (q) {
    const best = rows.reduce((a, b) => (b.strength > a.strength ? b : a), rows[0]);
    if (best && !best.direct && best.strength >= BEST && best.z >= BEST_STANDS_OUT) best.direct = true;
  }
  return { rows, mode: q ? "meaning" : "words" };
}

/** The embedding model takes about two seconds to load when it's been idle; a warm answer takes about 40 ms. */
const COLD_WAIT = 2600;
let impatientUntil = 0;

let inMindNow: { ids: string[]; at: number } = { ids: [], at: 0 };

/** The notes that came to mind in the last few minutes: what a note saved now gets wired to. */
export function inMind(now = Date.now()): string[] {
  return now - inMindNow.at < 5 * 60_000 ? inMindNow.ids : [];
}

function nowInMind(ids: string[], now: number): void {
  inMindNow = { ids: [...new Set([...ids, ...inMind(now)])].slice(0, 8), at: now };
}

/** What comes to mind for something he said. Never throws. */
export async function recallFor(ask: string, o: RecallOptions = {}): Promise<Recall> {
  const started = performance.now();
  const nothing = (): Recall => ({ notes: [], mode: "nothing", ms: Math.round(performance.now() - started), fired: [] });
  try {
    const store = o.store ?? memory;
    const web = o.links ?? links;
    const now = o.now ?? Date.now();
    if (!store.load().length) return nothing();
    const said = ask.replace(/\s+/g, " ").trim().slice(0, 1200);
    // Too short to be about anything by itself: read it with what he said just before.
    const text = keywords(said).length < 3 && o.context ? `${o.context.replace(/\s+/g, " ").trim().slice(0, 600)}\n${said}` : said;
    if (text.length < 4) return nothing();

    const wait = o.waitMs ?? (Date.now() < impatientUntil ? 300 : COLD_WAIT);
    const asked = performance.now();
    const qvec = await store.embedAsk(text, wait);
    if (!qvec && performance.now() - asked >= wait - 20) impatientUntil = Date.now() + 60_000;
    const ix = indexFor(store);
    const { rows, mode } = score(ix, text, qvec);
    if (mode === "nothing") return nothing();

    const direct = rows
      .filter((r) => r.direct)
      .sort((a, b) => b.strength - a.strength)
      .slice(0, o.maxDirect ?? 4);
    if (!direct.length) return { notes: [], mode, ms: Math.round(performance.now() - started), fired: [] };

    // Spread: from each note that fired to its neighbours, then one more step along learned links only.
    const fired = new Set(direct.map((r) => r.i));
    const reached = new Map<number, { act: number; via: number }>();
    const give = (to: number, act: number, via: number) => {
      if (fired.has(to) || act <= 0) return;
      const have = reached.get(to);
      if (have) {
        have.act += act;
        return;
      }
      reached.set(to, { act, via });
    };
    for (const seed of direct) {
      const s = Math.min(1, seed.strength);
      for (const n of nearTo(ix, seed.i)) give(n.i, SPREAD_NEAR * s * Math.min(1, (n.sim - 0.3) / 0.5), seed.i);
      for (const l of web.from(ix.items[seed.i].id, now)) {
        const to = ix.pos.get(l.id);
        if (to !== undefined) give(to, SPREAD_LEARNED * s * l.w, seed.i);
      }
    }
    for (const [i, r] of [...reached]) {
      if (r.act < 0.2) continue;
      for (const l of web.from(ix.items[i].id, now)) {
        const to = ix.pos.get(l.id);
        if (to !== undefined && !reached.has(to)) give(to, 0.5 * r.act * l.w, r.via);
      }
    }
    const linked = [...reached.entries()]
      .map(([i, r]) => ({ i, via: r.via, total: r.act + 0.5 * Math.max(0, rows[i].strength) }))
      .filter((r) => r.total >= COMES_ALONG)
      .sort((a, b) => b.total - a.total)
      .slice(0, o.maxLinked ?? 2);

    const all: Recalled[] = [
      ...direct.map((r): Recalled => ({ ...pick(ix.items[r.i]), strength: round(r.strength), how: "direct" })),
      ...linked.map((r): Recalled => ({ ...pick(ix.items[r.i]), strength: round(Math.min(1, r.total)), how: "linked", via: ix.items[r.via].id })),
    ];
    if (o.learn !== false) {
      const hit = direct.map((r) => ix.items[r.i].id);
      store.counted(hit);
      web.together(hit, now);
      nowInMind(
        all.map((n) => n.id),
        now,
      );
    }
    return { notes: all.filter((n) => !o.exclude?.has(n.id)), mode, ms: Math.round(performance.now() - started), fired: all.map((n) => n.id) };
  } catch (e) {
    log("recall failed", e instanceof Error ? e.message : String(e));
    return nothing();
  }
}

const pick = (m: MemoryItem) => ({ id: m.id, text: m.text, tags: m.tags, createdAt: m.createdAt });
const round = (x: number) => Math.round(x * 100) / 100;

function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat.length <= max) return flat;
  const cut = flat.slice(0, max);
  return `${cut.slice(0, Math.max(cut.lastIndexOf(" "), max - 40)).trimEnd()}… (cut: memory_search has all of it)`;
}

/** The recalled notes as the note that goes ahead of what he said. Empty when nothing came to mind. */
export function recallText(notes: Recalled[], budget = 2400): string {
  if (!notes.length) return "";
  const lines: string[] = [];
  let used = 0;
  for (const [n, m] of notes.entries()) {
    // The best match in full when it's a sure one; the rest are there to be known about, and can be read in full on request.
    const room = Math.min(n === 0 && m.strength >= 0.55 ? 700 : 360, budget - used);
    if (room < 120) break;
    const about = [m.createdAt.slice(0, 10), ...m.tags.slice(0, 3)].join(", ");
    // Square brackets would end this note early (and with it everything that strips notes off what he said).
    const line = `- ${m.id} (${about}${m.how === "linked" ? `; goes with ${m.via}` : ""}) ${clip(m.text, room)}`.replace(/\[/g, "(").replace(/\]/g, ")");
    lines.push(line);
    used += line.length;
  }
  return `[What you remember that bears on this, brought to mind for you. These are your own notes from earlier, not something ${config.user} just said. Use them like anything else you know, without mentioning them; memory_search only if you need more than this.\n${lines.join("\n")}]`;
}

// ---------------------------------------------------------------- when memory changes

/** A note was just saved (by the model mid-conversation, or filed afterwards): wire it to what was in mind. */
export function noteMade(id: string, opts: { replaced?: string; with?: string[]; links?: Links } = {}): void {
  try {
    const web = opts.links ?? links;
    if (opts.replaced) web.rename(opts.replaced, id);
    const others = (opts.with ?? inMind()).filter((x) => x !== id && x !== opts.replaced);
    if (others.length) web.wire(id, others);
  } catch {
    /* habits only */
  }
}

/** The model went looking by itself and these came back: they count as having come up together. */
export function noteSearched(ids: string[]): void {
  try {
    const top = ids.slice(0, 3);
    links.together(top);
    nowInMind(top, Date.now());
  } catch {
    /* habits only */
  }
}

/** After memory's tidy-up: links follow notes that were folded into a newer one, and links to retired notes go. */
export function tidyLinks(store: MemoryStore, moved: Record<string, string> = {}, web: Links = links): number {
  for (const [old, neu] of Object.entries(moved)) web.rename(old, neu);
  return web.prune(new Set(store.load().map((m) => m.id)));
}

let warmedAt = 0;

/** He's about to say something (the wake word, a key press): get the embedding model loaded while he's still talking. */
export function warm(): void {
  if (Date.now() - warmedAt < 60_000 || config.brain === "mock") return;
  warmedAt = Date.now();
  void memory.embedAsk("what's next").catch(() => null);
}
