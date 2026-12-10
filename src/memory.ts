// Long-term memory: an append-only JSONL file with local embeddings.
// Human-readable, greppable, and private: embeddings are made on this Mac (embedder.ts: the native core's small model
// when it's installed, Ollama's otherwise).
// Search = cosine similarity on embeddings + a keyword score, so it still works with no model at all.
//
// It also looks after itself, so it doesn't fill up with things that confuse the answer:
//   - Saving a fact that restates one already there replaces the old one (a correction doesn't sit beside what it
//     corrected).
//   - What a search returns is counted. Notes that nothing has recalled in a long time are retired by tidy-up.
//   - Retired and replaced notes aren't deleted: they move to an archive file, which a search can still reach on request.
//
//   - It knows which model its vectors are from (a small file beside it). When the model in use changes, every note
//     is embedded again, once, and the two models are set side by side on his notes (switchEmbedder, vectors.ts).
//     The file as it was is kept in the archive.
//
// Recall itself (what comes to mind for an ask, and which notes go together) is recall.ts; this file is the store.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { config, paths } from "./config.js";
import { activeEmbedder, type Embedder } from "./embedder.js";
import { compare, type SideBySide } from "./vectors.js";

export type { Embedder } from "./embedder.js";

export type MemoryItem = {
  id: string;
  text: string;
  tags: string[];
  createdAt: string;
  embedding?: number[] | null;
};

/**
 * The model in use, for the store. `id` null: not one whose name is kept track of (a test's own, or the made-up
 * one), so its vectors go in as they are.
 */
type Using = { id: string | null; embed: Embedder };

/** Which model the vectors in the file are from, and how the last change of model went. */
type Meta = { embedder: string; switchedAt?: string; from?: string; sideBySide?: SideBySide };

export type MemorySwitch = {
  from: string;
  to: string;
  notes: number;
  /** How alike the two models see his notes (vectors.ts). */
  sideBySide: SideBySide | null;
  /** The file as it was, old vectors and all. */
  backup: string | null;
  ms: number;
  /** Set when nothing was changed, and why. */
  heldBack?: string;
};

/**
 * Below this share of each note's five nearest neighbours surviving the change of model, the new model isn't seeing
 * his notes the way the old one did at all, and the switch isn't made. (The two real models agree on about six
 * in ten on a hundred test notes; a model that's reading noise agrees on about one in twenty.)
 */
const SWITCH_FLOOR = 0.2;

/** Deterministic bag-of-words embedding used for tests and as an offline fallback. */
export const hashEmbedder: Embedder = async (texts) =>
  texts.map((t) => {
    const v = new Array<number>(256).fill(0);
    for (const word of tokenize(t)) {
      const h = crypto.createHash("md5").update(word).digest();
      v[h[0]] += 1;
      v[h[1]] += 0.5;
    }
    const n = Math.hypot(...v) || 1;
    return v.map((x) => x / n);
  });

export function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length > 2);
}

export function cosine(a: number[], b: number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return dot / (Math.sqrt(na) * Math.sqrt(nb) || 1);
}

/** How much two notes share, by their words (0 to 1). */
export function wordOverlap(a: string, b: string): number {
  const x = new Set(tokenize(a));
  const y = new Set(tokenize(b));
  if (!x.size || !y.size) return 0;
  let shared = 0;
  for (const w of x) if (y.has(w)) shared++;
  return shared / (x.size + y.size - shared);
}

/** Two notes say the same thing: close in meaning AND mostly the same words. Both, so two facts that merely sound alike stay two. */
export function sameFact(a: Pick<MemoryItem, "text" | "embedding">, b: Pick<MemoryItem, "text" | "embedding">): boolean {
  const words = wordOverlap(a.text, b.text);
  if (words >= 0.9) return true;
  if (!a.embedding || !b.embedding || a.embedding.length !== b.embedding.length) return false;
  return cosine(a.embedding, b.embedding) >= 0.93 && words >= 0.55;
}

/** Notes with these tags are standing instructions or who he is: they stay however rarely they come up. */
const KEEP_TAGS = new Set(["rule", "rules", "correction", "preference", "style", "pinned", "standing", "identity", "me", "family", "safety"]);

type Stats = { since: string; ids: Record<string, { uses: number; last: string }> };
export type RetiredItem = MemoryItem & { retiredAt: string; why: string; replacedBy?: string };
export type MemoryTidy = {
  before: number;
  after: number;
  merged: number;
  retired: number;
  embedded: number;
  bytesBefore: number;
  bytesAfter: number;
  /** Notes folded into a newer one that says the same: old id to the id that stays (so links can follow). */
  moved: Record<string, string>;
};

const DAY = 86_400_000;
/** Five decimals is more than a cosine needs, and it halves the file. */
const slim = (v: number[] | null | undefined) => (v ? v.map((x) => Math.round(x * 1e5) / 1e5) : v);

export class MemoryStore {
  private items: MemoryItem[] | null = null;
  private stats: Stats | null = null;
  private statsTimer: NodeJS.Timeout | null = null;
  /** Goes up whenever the set of notes or their vectors may have changed, so what's worked out from them can be redone. */
  version = 0;
  /** Vectors of the last things he said: the same ask twice (a retry, a warm-up) doesn't go to the model twice. */
  private asks = new Map<string, number[]>();
  private readonly archiveFile: string;
  private readonly statsFile: string;
  private readonly metaFile: string;
  /** undefined: not read yet. null: there's no record (vectors from before there was one, or none at all). */
  private meta: Meta | null | undefined;
  /** A model the switch to was held back (it doesn't see his notes the way the last one did): not tried again. */
  private heldBack: string | null = null;
  private switching: Promise<MemorySwitch | null> | null = null;

  /**
   * `embedder`: leave out for the model in use (embedder.ts). Tests hand in their own: a bare function goes in
   * untracked; with a name (`{ id, embed }`) it's tracked like a real model, switch and all.
   */
  constructor(
    private file: string = paths.memory,
    private embedder: Embedder | { id: string; embed: Embedder } | null = null,
    archiveFile?: string,
  ) {
    this.archiveFile = archiveFile ?? (file === paths.memory ? path.join(paths.archive, "memory.retired.jsonl") : `${file}.retired.jsonl`);
    this.statsFile = `${file}.stats.json`;
    this.metaFile = `${file}.meta.json`;
  }

  private async getEmbedder(): Promise<Using | null> {
    if (typeof this.embedder === "function") return { id: null, embed: this.embedder };
    if (!this.embedder && process.env.JARVIS_EMBED === "hash") return { id: null, embed: hashEmbedder };
    if (!this.embedder && process.env.JARVIS_EMBED === "none") return null;
    const active = this.embedder ?? activeEmbedder();
    // Held back from this model (switchEmbedder): Ollama's goes on being used.
    if (active.id === this.heldBack) return activeEmbedder("ollama");
    return active;
  }

  // ---- which model the vectors are from

  private loadMeta(): Meta | null {
    if (this.meta !== undefined) return this.meta;
    try {
      const m = JSON.parse(fs.readFileSync(this.metaFile, "utf8")) as Partial<Meta>;
      this.meta = typeof m.embedder === "string" && m.embedder ? { ...m, embedder: m.embedder } : null;
    } catch {
      this.meta = null;
    }
    return this.meta;
  }

  private saveMeta(m: Meta): void {
    fs.mkdirSync(path.dirname(this.metaFile), { recursive: true });
    const tmp = `${this.metaFile}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(m), { mode: 0o600 });
    fs.renameSync(tmp, this.metaFile);
    this.meta = m;
    this.asks.clear();
    this.version++;
  }

  /**
   * Which model the notes' vectors are from. With no record it's the Ollama model: every vector made before there
   * was a record came from it. Null: no note has a vector.
   */
  vectorsFrom(): string | null {
    const meta = this.loadMeta();
    if (meta) return meta.embedder;
    return this.load().some((m) => m.embedding?.length) ? `ollama:${config.ollama.embedModel}` : null;
  }

  /**
   * May this model's vectors go beside the ones already in the file? Yes when they're its own, or there are none yet
   * (and it's put on record as the one). No: the notes are another model's until switchEmbedder has run, and until
   * then nothing from this one is saved or compared with them.
   */
  private fits(e: Using): boolean {
    if (e.id === null) return true;
    const from = this.vectorsFrom();
    if (from === e.id) {
      if (!this.loadMeta()) this.saveMeta({ embedder: e.id });
      return true;
    }
    if (from === null || !this.load().some((m) => m.embedding?.length)) {
      this.saveMeta({ embedder: e.id });
      return true;
    }
    return false;
  }

  load(): MemoryItem[] {
    if (this.items) return this.items;
    this.items = [];
    this.version++;
    if (fs.existsSync(this.file)) {
      for (const line of fs.readFileSync(this.file, "utf8").split("\n")) {
        if (!line.trim()) continue;
        try {
          const rec = JSON.parse(line) as MemoryItem & { deleted?: boolean };
          if (rec.deleted) this.items = this.items.filter((m) => m.id !== rec.id);
          else this.items.push(rec);
        } catch {
          /* skip bad line */
        }
      }
    }
    return this.items;
  }

  /** Tests, and after the file was rewritten by another process: read it again. */
  reload(): void {
    this.items = null;
    this.stats = null;
    this.meta = undefined;
    this.version++;
  }

  private append(rec: object): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.appendFileSync(this.file, JSON.stringify(rec) + "\n", { mode: 0o600 });
  }

  private archive(items: RetiredItem[]): void {
    if (!items.length) return;
    fs.mkdirSync(path.dirname(this.archiveFile), { recursive: true, mode: 0o700 });
    // The archive is for reading back, not for ranking: the vectors would only be weight.
    fs.appendFileSync(this.archiveFile, items.map((m) => JSON.stringify({ ...m, embedding: undefined })).join("\n") + "\n", { mode: 0o600 });
  }

  // ---- what gets recalled

  private loadStats(): Stats {
    if (this.stats) return this.stats;
    try {
      const s = JSON.parse(fs.readFileSync(this.statsFile, "utf8")) as Partial<Stats>;
      this.stats = { since: s.since ?? new Date().toISOString(), ids: s.ids ?? {} };
    } catch {
      this.stats = { since: new Date().toISOString(), ids: {} };
    }
    return this.stats;
  }

  private saveStats(): void {
    if (!this.stats) return;
    try {
      fs.writeFileSync(this.statsFile, JSON.stringify(this.stats), { mode: 0o600 });
    } catch {
      /* counting only */
    }
  }

  /** These notes just came to mind for something: counted, so tidy-up knows which ones nothing ever asks for. */
  counted(ids: string[]): void {
    if (ids.length) this.noteRecall(ids);
  }

  private noteRecall(ids: string[]): void {
    const s = this.loadStats();
    const now = new Date().toISOString();
    for (const id of ids) s.ids[id] = { uses: (s.ids[id]?.uses ?? 0) + 1, last: now };
    if (this.statsTimer) return;
    this.statsTimer = setTimeout(() => {
      this.statsTimer = null;
      this.saveStats();
    }, 5000);
    this.statsTimer.unref();
  }

  // ---- saving

  private async embedOne(text: string): Promise<number[] | null> {
    try {
      const e = await this.getEmbedder();
      return e && this.fits(e) ? ((await e.embed([text], "note"))[0] ?? null) : null;
    } catch {
      return null; // no model answering: keyword search still works
    }
  }

  /**
   * The vector for something he said (not for a note: some models take the two differently, see embedder.ts). Null
   * when there's no model, it failed, the notes' vectors are another model's, or it didn't answer within `waitMs`;
   * the request is left to finish either way, so a model that was still loading is warm, and this ask is ready, the
   * next time.
   */
  async embedAsk(text: string, waitMs?: number): Promise<number[] | null> {
    let e: Using | null;
    try {
      e = await this.getEmbedder();
      if (!e || !this.fits(e)) return null;
    } catch {
      return null;
    }
    const ask = `${e.id ?? ""}\n${text}`;
    const known = this.asks.get(ask);
    if (known) return known;
    const work = e.embed([text], "ask").then(
      (v) => {
        const vec = v[0]?.length ? v[0] : null;
        if (vec) {
          this.asks.set(ask, vec);
          if (this.asks.size > 48) this.asks.delete(this.asks.keys().next().value as string);
        }
        return vec;
      },
      () => null,
    );
    if (!waitMs) return work;
    // Not unref'd: it's the thing being waited on (it's cleared the moment the model answers first).
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<null>((done) => {
      timer = setTimeout(() => done(null), waitMs);
    });
    return Promise.race([work, late]).finally(() => clearTimeout(timer));
  }

  /**
   * Save a note. If it restates one that's already there, it takes that one's place (`replaced` is the old id);
   * with `ifNew`, the one that's there is left alone and returned instead (`same`), for notes nobody asked to save.
   */
  async save(text: string, tags: string[] = [], opts: { ifNew?: boolean } = {}): Promise<MemoryItem & { replaced?: string; same?: boolean }> {
    const items = this.load();
    const clean = text.trim();
    const dup = items.find((m) => m.text === clean);
    if (dup) return opts.ifNew ? { ...dup, same: true } : dup;
    const item: MemoryItem = {
      id: crypto.randomBytes(4).toString("hex"),
      text: clean,
      tags: tags.map((t) => t.toLowerCase().trim()).filter(Boolean),
      createdAt: new Date().toISOString(),
      embedding: slim(await this.embedOne(clean)),
    };
    const old = items.find((m) => sameFact(m, item));
    if (old && opts.ifNew) return { ...old, same: true };
    if (old) {
      item.tags = [...new Set([...old.tags, ...item.tags])].slice(0, 12);
      items.splice(items.indexOf(old), 1);
      this.append({ id: old.id, deleted: true, createdAt: item.createdAt });
      this.archive([{ ...old, retiredAt: item.createdAt, why: "replaced by a newer note", replacedBy: item.id }]);
    }
    items.push(item);
    this.append(item);
    this.version++;
    return old ? { ...item, replaced: old.id } : item;
  }

  forget(id: string): boolean {
    const items = this.load();
    const idx = items.findIndex((m) => m.id === id);
    if (idx < 0) return false;
    items.splice(idx, 1);
    this.version++;
    this.append({ id, deleted: true, createdAt: new Date().toISOString() });
    return true;
  }

  list(limit = 50, tag?: string): MemoryItem[] {
    const items = this.load().filter((m) => !tag || m.tags.includes(tag.toLowerCase()));
    return items.slice(-limit).reverse();
  }

  // ---- searching

  private score(items: MemoryItem[], query: string, q: number[] | null): (MemoryItem & { score: number })[] {
    const qWords = new Set(tokenize(query));
    return items.map((m) => {
      const words = tokenize(m.text + " " + m.tags.join(" "));
      const hits = words.filter((w) => qWords.has(w)).length;
      const keyword = qWords.size ? hits / Math.sqrt(qWords.size * Math.max(words.length, 1)) : 0;
      const sem = q && m.embedding?.length === q.length ? cosine(q, m.embedding) : 0;
      return { ...m, score: 0.75 * sem + 0.25 * Math.min(keyword * 3, 1) };
    });
  }

  async search(query: string, limit = 8): Promise<(MemoryItem & { score: number })[]> {
    const items = this.load();
    if (items.length === 0) return [];
    const q = await this.embedAsk(query);
    const top = this.score(items, query, q)
      .filter((m) => m.score > 0.05)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);
    this.noteRecall(top.map((m) => m.id));
    return top;
  }

  /** What was retired or replaced: by words only (the archive keeps no vectors). For "didn't you used to know…". */
  searchArchive(query: string, limit = 5): (RetiredItem & { score: number })[] {
    return (this.score(this.retired(), query, null) as (RetiredItem & { score: number })[])
      .filter((m) => m.score > 0.02)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);
  }

  retired(): RetiredItem[] {
    try {
      return fs
        .readFileSync(this.archiveFile, "utf8")
        .split("\n")
        .filter(Boolean)
        .flatMap((l) => {
          try {
            return [JSON.parse(l) as RetiredItem];
          } catch {
            return [];
          }
        });
    } catch {
      return [];
    }
  }

  // ---- looking after itself

  /** How many notes have no vector (saved while the local model was off): recall can only match those by their words. */
  bare(): number {
    return this.load().filter((m) => !m.embedding?.length).length;
  }

  /**
   * Give the notes that have no vector one, now, without waiting for the nightly tidy-up. The slow part (the model)
   * runs first, on a copy; the file is then re-read and rewritten in one go, so a note saved or forgotten in the
   * meantime is neither lost nor brought back.
   */
  async fillVectors(): Promise<number> {
    const e = await this.getEmbedder().catch(() => null);
    const todo = this.load().filter((m) => !m.embedding?.length).map((m) => ({ id: m.id, text: m.text }));
    if (!e || !todo.length || !this.fits(e)) return 0;
    const made = new Map<string, number[]>();
    try {
      for (let i = 0; i < todo.length; i += 16) {
        const batch = todo.slice(i, i + 16);
        const vectors = await e.embed(batch.map((m) => m.text), "note");
        batch.forEach((m, j) => {
          if (vectors[j]?.length) made.set(m.id, slim(vectors[j]) as number[]);
        });
      }
    } catch {
      /* the model went away part-way: keep what was made */
    }
    if (!made.size) return 0;
    this.reload();
    // The model the notes are embedded with was changed while this one was working: these are the wrong vectors now.
    if (!this.fits(e)) return 0;
    let filled = 0;
    const fresh = this.load();
    for (const m of fresh) {
      const v = made.get(m.id);
      if (v && !m.embedding?.length) {
        m.embedding = v;
        filled++;
      }
    }
    if (!filled) return 0;
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, fresh.map((m) => JSON.stringify(m)).join("\n") + "\n", { mode: 0o600 });
    fs.renameSync(tmp, this.file);
    this.version++;
    return filled;
  }

  /** The notes' vectors are from another model than the one in use now (switchEmbedder puts that right). */
  async needsSwitch(): Promise<boolean> {
    const e = await this.getEmbedder().catch(() => null);
    if (!e || e.id === null) return false;
    const from = this.vectorsFrom();
    return from !== null && from !== e.id && this.load().some((m) => m.embedding?.length);
  }

  /**
   * Change the model the notes are embedded with to the one in use now. Null: there was nothing to change.
   *
   * Every note is embedded again first, in memory, and nothing is touched unless all of them come back: a file with
   * two models' vectors in it can't be compared with itself. Then the two models are set side by side on his notes
   * (does each note keep its neighbours, and do the closest pairs sit at the same similarities?); a model that
   * doesn't see his notes the way the last one did is not switched to. The file as it was goes to the archive (the
   * way back, with JARVIS_EMBED=ollama), and the notes are rewritten in one go, so a note saved or forgotten
   * meanwhile is neither lost nor brought back.
   */
  switchEmbedder(): Promise<MemorySwitch | null> {
    this.switching ??= this.doSwitch().finally(() => {
      this.switching = null;
    });
    return this.switching;
  }

  private async doSwitch(): Promise<MemorySwitch | null> {
    const started = Date.now();
    const e = await this.getEmbedder();
    if (!e || e.id === null) return null;
    this.reload();
    const from = this.vectorsFrom();
    const before = this.load().map((m) => ({ id: m.id, text: m.text, old: m.embedding?.length ? m.embedding : null }));
    if (from === null || from === e.id || !before.some((b) => b.old)) return null;

    const made: number[][] = [];
    for (let i = 0; i < before.length; i += 16) {
      const batch = before.slice(i, i + 16);
      const vectors = await e.embed(batch.map((m) => m.text), "note");
      batch.forEach((_, j) => {
        if (!vectors[j]?.length) throw new Error("the new model gave no vector for a note");
        made.push(slim(vectors[j]) as number[]);
      });
    }

    // Already this model's (a switch that was cut off between rewriting the notes and recording it): record it.
    const same = before.filter((b, i) => b.old?.length === made[i].length);
    if (same.length === before.filter((b) => b.old).length && same.slice(0, 24).every((b) => cosine(b.old as number[], made[before.indexOf(b)]) > 0.999)) {
      this.saveMeta({ embedder: e.id, switchedAt: new Date().toISOString(), from });
      return { from, to: e.id, notes: before.length, sideBySide: null, backup: null, ms: Date.now() - started };
    }

    const side = compare(
      before.map((b) => b.old),
      made,
    );
    if (side && side.notes >= 40 && side.neighbours < SWITCH_FLOOR) {
      this.heldBack = e.id;
      return { from, to: e.id, notes: before.length, sideBySide: side, backup: null, ms: Date.now() - started, heldBack: "the new model doesn't put his notes near the ones the old model did" };
    }

    let backup: string | null = null;
    if (fs.existsSync(this.file)) {
      const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..*$/, "");
      backup = path.join(path.dirname(this.archiveFile), `${path.basename(this.file, ".jsonl")}.before-switch.${stamp}.jsonl`);
      fs.mkdirSync(path.dirname(backup), { recursive: true, mode: 0o700 });
      fs.copyFileSync(this.file, backup);
      fs.chmodSync(backup, 0o600);
    }

    const vec = new Map(before.map((b, i) => [b.id, { text: b.text, v: made[i] }]));
    this.reload();
    const fresh = this.load();
    for (const m of fresh) {
      const n = vec.get(m.id);
      // Saved or reworded while the model was working: no vector for now (fillVectors gives it one).
      m.embedding = n && n.text === m.text ? n.v : null;
    }
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, fresh.map((m) => JSON.stringify(m)).join("\n") + (fresh.length ? "\n" : ""), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
    this.saveMeta({ embedder: e.id, switchedAt: new Date().toISOString(), from, sideBySide: side ?? undefined });
    this.items = fresh;
    if (fresh.some((m) => !m.embedding?.length)) await this.fillVectors().catch(() => 0);
    return { from, to: e.id, notes: before.length, sideBySide: side, backup, ms: Date.now() - started };
  }

  /**
   * The housekeeping pass: give notes that have no vector one (when the local model is up), fold together notes that
   * say the same thing (the newer wording wins, tags are kept), retire notes nothing has recalled in `retireDays`
   * (only once recall has been counted for that long, and never rules, corrections or who he is), then rewrite the
   * file without its dead lines. Nothing is thrown away: what leaves goes to the archive.
   */
  async tidy(opts: { dryRun?: boolean; retireDays?: number; now?: number } = {}): Promise<MemoryTidy> {
    const now = opts.now ?? Date.now();
    const retireDays = opts.retireDays ?? 60;
    this.reload();
    const items = [...this.load()];
    const bytesBefore = fs.existsSync(this.file) ? fs.statSync(this.file).size : 0;
    const result: MemoryTidy = { before: items.length, after: items.length, merged: 0, retired: 0, embedded: 0, bytesBefore, bytesAfter: bytesBefore, moved: {} };

    // 1. Vectors for the notes saved while the local model was off.
    const bare = items.filter((m) => !m.embedding);
    if (bare.length && !opts.dryRun) {
      try {
        const e = await this.getEmbedder();
        if (e && this.fits(e)) {
          for (let i = 0; i < bare.length; i += 16) {
            const batch = bare.slice(i, i + 16);
            const vectors = await e.embed(batch.map((m) => m.text), "note");
            batch.forEach((m, j) => {
              if (vectors[j]) {
                m.embedding = slim(vectors[j]);
                result.embedded++;
              }
            });
          }
        }
      } catch {
        /* still off: next time */
      }
    }

    // 2. The same fact twice: the newer one stays.
    const gone: RetiredItem[] = [];
    const stamp = new Date(now).toISOString();
    const keep: MemoryItem[] = [];
    for (const m of [...items].sort((a, b) => b.createdAt.localeCompare(a.createdAt))) {
      const twin = keep.find((k) => sameFact(k, m));
      if (twin) {
        twin.tags = [...new Set([...twin.tags, ...m.tags])].slice(0, 12);
        gone.push({ ...m, retiredAt: stamp, why: "said again in a newer note", replacedBy: twin.id });
        result.moved[m.id] = twin.id;
        result.merged++;
      } else keep.push(m);
    }

    // 3. Notes nothing has asked for in a long time.
    const stats = this.loadStats();
    const counted = now - Date.parse(stats.since) >= retireDays * DAY;
    const kept: MemoryItem[] = [];
    for (const m of keep) {
      const last = Date.parse(stats.ids[m.id]?.last ?? m.createdAt);
      const standing = m.tags.some((t) => KEEP_TAGS.has(t));
      if (counted && !standing && now - last > retireDays * DAY) {
        gone.push({ ...m, retiredAt: stamp, why: `not recalled in ${retireDays} days` });
        result.retired++;
      } else kept.push(m);
    }
    kept.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    result.after = kept.length;

    const body = kept.map((m) => JSON.stringify({ ...m, embedding: slim(m.embedding) })).join("\n") + (kept.length ? "\n" : "");
    result.bytesAfter = Buffer.byteLength(body);
    if (opts.dryRun) return result;

    this.archive(gone);
    // Notes saved while this pass was thinking (the embedding calls take a while) must not be lost: re-read and carry
    // over anything that wasn't there at the start.
    const known = new Set(items.map((m) => m.id));
    this.reload();
    const late = this.load().filter((m) => !known.has(m.id));
    const lateBody = late.map((m) => JSON.stringify(m)).join("\n") + (late.length ? "\n" : "");
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, body + lateBody, { mode: 0o600 });
    fs.renameSync(tmp, this.file);
    result.after += late.length;
    result.bytesAfter += Buffer.byteLength(lateBody);
    this.reload();
    for (const id of Object.keys(stats.ids)) if (!kept.some((m) => m.id === id) && !late.some((m) => m.id === id)) delete stats.ids[id];
    this.stats = stats;
    this.saveStats();
    return result;
  }
}

export const memory = new MemoryStore();
