// Long-term memory: an append-only JSONL file with local embeddings.
// Human-readable, greppable, and private: embeddings come from Ollama on this Mac.
// Search = cosine similarity on embeddings + a keyword score, so it still works if Ollama is off.
//
// It also looks after itself, so it doesn't fill up with things that confuse the answer:
//   - Saving a fact that restates one already there replaces the old one (a correction doesn't sit beside what it
//     corrected).
//   - What a search returns is counted. Notes that nothing has recalled in a long time are retired by tidy-up.
//   - Retired and replaced notes aren't deleted: they move to an archive file, which a search can still reach on request.
//
// Recall itself (what comes to mind for an ask, and which notes go together) is recall.ts; this file is the store.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { config, paths } from "./config.js";
import { embed as ollamaEmbed } from "./ollama.js";

export type MemoryItem = {
  id: string;
  text: string;
  tags: string[];
  createdAt: string;
  embedding?: number[] | null;
};

export type Embedder = (texts: string[]) => Promise<number[][]>;

/** The local model, as an Embedder. */
const localModel: Embedder = (texts) => ollamaEmbed(texts);

/**
 * What goes ahead of something he said before it's embedded. The embedding model is trained to take the task this
 * way for the question side only (notes are embedded as they are), and it ranks his notes noticeably better with it.
 */
const ASK_PREFIX = "Instruct: Given something the user just said to his assistant, retrieve the assistant's saved notes that bear on it\nQuery: ";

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

  constructor(
    private file: string = paths.memory,
    private embedder: Embedder | null = null,
    archiveFile?: string,
  ) {
    this.archiveFile = archiveFile ?? (file === paths.memory ? path.join(paths.archive, "memory.retired.jsonl") : `${file}.retired.jsonl`);
    this.statsFile = `${file}.stats.json`;
  }

  private async getEmbedder(): Promise<Embedder | null> {
    if (this.embedder) return this.embedder;
    if (process.env.JARVIS_EMBED === "hash") return hashEmbedder;
    if (process.env.JARVIS_EMBED === "none") return null;
    return localModel;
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
      return e ? ((await e([text]))[0] ?? null) : null;
    } catch {
      return null; // Ollama down: keyword search still works
    }
  }

  /**
   * The vector for something he said (not for a note: see ASK_PREFIX). Null when there's no model, it failed, or it
   * didn't answer within `waitMs`; the request is left to finish either way, so a model that was still loading is
   * warm, and this ask is ready, the next time.
   */
  async embedAsk(text: string, waitMs?: number): Promise<number[] | null> {
    let e: Embedder | null;
    try {
      e = await this.getEmbedder();
    } catch {
      return null;
    }
    if (!e) return null;
    const ask = e === localModel && /qwen3-embedding/i.test(config.ollama.embedModel) ? ASK_PREFIX + text : text;
    const known = this.asks.get(ask);
    if (known) return known;
    const work = e([ask]).then(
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
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<null>((done) => {
      timer = setTimeout(() => done(null), waitMs);
      timer.unref();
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
      const sem = q && m.embedding ? cosine(q, m.embedding) : 0;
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
    if (!e || !todo.length) return 0;
    const made = new Map<string, number[]>();
    try {
      for (let i = 0; i < todo.length; i += 16) {
        const batch = todo.slice(i, i + 16);
        const vectors = await e(batch.map((m) => m.text));
        batch.forEach((m, j) => {
          if (vectors[j]?.length) made.set(m.id, slim(vectors[j]) as number[]);
        });
      }
    } catch {
      /* the model went away part-way: keep what was made */
    }
    if (!made.size) return 0;
    this.reload();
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
        if (e) {
          for (let i = 0; i < bare.length; i += 16) {
            const batch = bare.slice(i, i + 16);
            const vectors = await e(batch.map((m) => m.text));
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
