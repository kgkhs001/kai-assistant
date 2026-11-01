// Long-term memory: an append-only JSONL file with local embeddings.
// Human-readable, greppable, and private: embeddings come from Ollama on this Mac.
// Search = cosine similarity on embeddings + a keyword score, so it still works if Ollama is off.

import crypto from "node:crypto";
import fs from "node:fs";
import { paths } from "./config.js";
import { embed as ollamaEmbed } from "./ollama.js";

export type MemoryItem = {
  id: string;
  text: string;
  tags: string[];
  createdAt: string;
  embedding?: number[] | null;
};

export type Embedder = (texts: string[]) => Promise<number[][]>;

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

export class MemoryStore {
  private items: MemoryItem[] | null = null;

  constructor(
    private file: string = paths.memory,
    private embedder: Embedder | null = null,
  ) {}

  private async getEmbedder(): Promise<Embedder | null> {
    if (this.embedder) return this.embedder;
    if (process.env.JARVIS_EMBED === "hash") return hashEmbedder;
    if (process.env.JARVIS_EMBED === "none") return null;
    return ollamaEmbed;
  }

  load(): MemoryItem[] {
    if (this.items) return this.items;
    this.items = [];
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

  private append(rec: object): void {
    fs.mkdirSync(paths.home, { recursive: true });
    fs.appendFileSync(this.file, JSON.stringify(rec) + "\n", { mode: 0o600 });
  }

  async save(text: string, tags: string[] = []): Promise<MemoryItem> {
    const items = this.load();
    const clean = text.trim();
    const dup = items.find((m) => m.text === clean);
    if (dup) return dup;
    let embedding: number[] | null = null;
    try {
      const e = await this.getEmbedder();
      if (e) embedding = (await e([clean]))[0];
    } catch {
      embedding = null; // Ollama down: keyword search still works
    }
    const item: MemoryItem = {
      id: crypto.randomBytes(4).toString("hex"),
      text: clean,
      tags: tags.map((t) => t.toLowerCase().trim()).filter(Boolean),
      createdAt: new Date().toISOString(),
      embedding,
    };
    items.push(item);
    this.append(item);
    return item;
  }

  forget(id: string): boolean {
    const items = this.load();
    const idx = items.findIndex((m) => m.id === id);
    if (idx < 0) return false;
    items.splice(idx, 1);
    this.append({ id, deleted: true, createdAt: new Date().toISOString() });
    return true;
  }

  list(limit = 50, tag?: string): MemoryItem[] {
    const items = this.load().filter((m) => !tag || m.tags.includes(tag.toLowerCase()));
    return items.slice(-limit).reverse();
  }

  async search(query: string, limit = 8): Promise<(MemoryItem & { score: number })[]> {
    const items = this.load();
    if (items.length === 0) return [];
    let q: number[] | null = null;
    try {
      const e = await this.getEmbedder();
      if (e) q = (await e([query]))[0];
    } catch {
      q = null;
    }
    const qWords = new Set(tokenize(query));
    const scored = items.map((m) => {
      const words = tokenize(m.text + " " + m.tags.join(" "));
      const hits = words.filter((w) => qWords.has(w)).length;
      const keyword = qWords.size ? hits / Math.sqrt(qWords.size * Math.max(words.length, 1)) : 0;
      const sem = q && m.embedding ? cosine(q, m.embedding) : 0;
      return { ...m, score: 0.75 * sem + 0.25 * Math.min(keyword * 3, 1) };
    });
    return scored
      .filter((m) => m.score > 0.05)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);
  }
}

export const memory = new MemoryStore();
