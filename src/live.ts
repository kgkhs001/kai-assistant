// Live pages: what the web pages need so they can stay current without asking over and over.
//
// The board used to be worked out again for every poll from every open page (the browser tab and the voice app's
// panel at once), on the one event loop that also streams his replies. Here it's worked out once for everyone,
// at most about once a second, and pushed to the pages only when something on it changed. While no page is open
// nothing runs at all. The pages themselves are read from disk once per version and compressed once.
//
// Nothing in this file knows about http or about the board: server.ts wires it up, and the tests use it bare.

import crypto from "node:crypto";
import fs from "node:fs";
import { promisify } from "node:util";
import zlib from "node:zlib";

// ---------------------------------------------------------------- one snapshot for everyone

export type Snapshot<T> = {
  value: T;
  /** The JSON, written out once however many pages ask. */
  body: string;
  /** Changes only when the content does: the keys that move by themselves (the "at" stamp) are left out. */
  hash: string;
  /** The hash as a weak ETag: two snapshots with the same content are the same answer, whatever their stamps say. */
  etag: string;
  /** When it was worked out (ms), and how long that took (ms). */
  at: number;
  cost: number;
};

const short = (h: crypto.Hash) => h.digest("base64url").slice(0, 20);

/** A fingerprint of what's in there, ignoring the top-level keys that change on their own. */
export function contentHash(value: unknown, volatile: readonly string[] = ["at"]): string {
  const plain = value !== null && typeof value === "object" && !Array.isArray(value);
  const stable = plain ? Object.fromEntries(Object.entries(value as Record<string, unknown>).filter(([k]) => !volatile.includes(k))) : value;
  return short(crypto.createHash("sha1").update(JSON.stringify(stable) ?? ""));
}

export function snapshot<T>(value: T, volatile?: readonly string[], at = Date.now(), cost = 0): Snapshot<T> {
  const hash = contentHash(value, volatile);
  return { value, body: JSON.stringify(value), hash, etag: `W/"${hash}"`, at, cost };
}

/**
 * How long a snapshot stays good: `base` ms, stretched when working it out was slow, so that keeping it fresh never
 * takes more than about a twentieth of the event loop (a 100 ms board is redone every 2 s, not every second).
 */
export const dutyTtl = (base: number, cost: number, max = 5000): number => Math.min(max, Math.max(base, Math.ceil(cost * 20)));

export type Memo<T> = {
  /** The current snapshot: worked out now if the last one has gone stale, otherwise the one everybody else got. */
  get: () => Snapshot<T>;
  /** Something changed (he approved a step, started a task): the next `get` works it out again. */
  stale: () => void;
};

/**
 * One snapshot shared by everyone who asks.
 * - `ttl`: it's never worked out more often than this (a number, or worked out from the last snapshot).
 * - `pulse`: a cheap fingerprint of the things that move fast (which tasks are running and what they're doing).
 *   With one, a snapshot older than `ttl` is still good while the pulse hasn't changed, so the costly work is done
 *   when something actually happened, not every second.
 * - `idle`: and at least this often anyway, for the slow things the pulse doesn't see (tickets, the minute counts).
 */
export function memo<T>(compute: () => T, opts: { ttl?: number | ((s: Snapshot<T>) => number); idle?: number; pulse?: () => string; volatile?: readonly string[]; now?: () => number } = {}): Memo<T> {
  const now = opts.now ?? Date.now;
  const ttl = opts.ttl ?? 1000;
  let snap: Snapshot<T> | undefined;
  let beat = "";
  let until = 0;
  let idleUntil = 0;
  return {
    get() {
      const t = now();
      if (snap && t < until) return snap;
      const pulse = opts.pulse?.() ?? "";
      if (snap && opts.pulse && t < idleUntil && pulse === beat) return snap;
      const value = compute();
      snap = snapshot(value, opts.volatile, t, now() - t);
      beat = pulse;
      const fresh = typeof ttl === "function" ? ttl(snap) : ttl;
      until = t + fresh;
      idleUntil = t + Math.max(fresh, opts.idle ?? fresh);
      return snap;
    },
    stale() {
      until = 0;
      idleUntil = 0;
    },
  };
}

// ---------------------------------------------------------------- "I already have that one"

/** Does the page's If-None-Match name this ETag? Weak and strong forms of the same tag count as the same. */
export function etagMatches(header: string | string[] | undefined, etag: string): boolean {
  if (!header) return false;
  const bare = (s: string) => s.trim().replace(/^W\//, "");
  return (Array.isArray(header) ? header.join(",") : header).split(",").some((t) => t.trim() === "*" || (bare(t) !== "" && bare(t) === bare(etag)));
}

export type Encoding = "br" | "gzip";

/** The compressions the client said it takes (Accept-Encoding), best first. */
export function acceptedEncodings(header: string | string[] | undefined): Encoding[] {
  const q = new Map<string, number>();
  for (const part of String(Array.isArray(header) ? header.join(",") : (header ?? "")).toLowerCase().split(",")) {
    const [name, ...params] = part.split(";").map((s) => s.trim());
    if (!name) continue;
    const weight = params.find((p) => p.startsWith("q="));
    q.set(name, weight ? Number(weight.slice(2)) : 1);
  }
  const ok = (name: string) => (q.get(name) ?? q.get("*") ?? 0) > 0;
  return (["br", "gzip"] as const).filter(ok);
}

// ---------------------------------------------------------------- the pages, from memory

export type Asset = {
  file: string;
  mtimeMs: number;
  size: number;
  raw: Buffer;
  etag: string;
  /** Compressed once per version of the file, and only kept when it came out smaller. */
  gzip?: Buffer;
  br?: Buffer;
};

const gzip = promisify(zlib.gzip);
const brotli = promisify(zlib.brotliCompress);

export class Assets {
  private cache = new Map<string, { asset: Asset; packed?: Promise<void> }>();

  /**
   * The file as it is on disk now. Read once per version (a changed modified time or size is a new version, so an
   * edit or a self-update shows up on the next load), then served from memory. With `compress`, the gzip and brotli
   * forms are made once, off the event loop, and the call waits for them.
   */
  async get(file: string, opts: { compress?: boolean } = {}): Promise<Asset> {
    const st = fs.statSync(file);
    let hit = this.cache.get(file);
    if (!hit || hit.asset.mtimeMs !== st.mtimeMs || hit.asset.size !== st.size) {
      const raw = fs.readFileSync(file);
      hit = { asset: { file, mtimeMs: st.mtimeMs, size: st.size, raw, etag: `W/"${short(crypto.createHash("sha1").update(raw))}"` } };
      this.cache.set(file, hit);
    }
    if (opts.compress) {
      const a = hit.asset;
      hit.packed ??= Promise.all([
        gzip(a.raw, { level: 9 }).then((b) => void (b.length < a.raw.length && (a.gzip = b))),
        brotli(a.raw, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: a.raw.length } }).then((b) => void (b.length < a.raw.length && (a.br = b))),
      ]).then(
        () => undefined,
        () => undefined, // couldn't compress: it goes out as it is
      );
      await hit.packed;
    }
    return hit.asset;
  }
}

/** The form of the file to send to a client that takes these encodings: the smallest one it understands. */
export function represent(asset: Asset, acceptEncoding: string | string[] | undefined): { body: Buffer; encoding?: Encoding } {
  for (const enc of acceptedEncodings(acceptEncoding)) {
    const body = enc === "br" ? asset.br : asset.gzip;
    if (body) return { body, encoding: enc };
  }
  return { body: asset.raw };
}

// ---------------------------------------------------------------- the stream

/** One kind of thing a page can listen for. `read` is cheap to call often (a memo, or a counter). */
export type Feed = { event: string; read: () => { hash: string; body: string } };

type Listener = { write: (chunk: string) => void; events: Set<string>; seen: Map<string, string> };

/** One server-sent event. The data is JSON on one line (JSON.stringify never leaves a raw newline in it). */
export const frame = (event: string, data: string): string => `event: ${event}\ndata: ${data}\n\n`;

/**
 * Everyone listening, and the one loop that looks for changes on their behalf. A page that connects gets the
 * current state at once and then only what changes. The loop runs only while somebody is connected, and it never
 * keeps the process alive.
 */
export class Hub {
  private listeners = new Set<Listener>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private lastBeat = 0;
  private readonly everyMs: number;
  private readonly heartbeatMs: number;
  private readonly now: () => number;

  constructor(
    private readonly feeds: Feed[],
    opts: { everyMs?: number; heartbeatMs?: number; now?: () => number } = {},
  ) {
    this.everyMs = opts.everyMs ?? 1000;
    this.heartbeatMs = opts.heartbeatMs ?? 15_000;
    this.now = opts.now ?? Date.now;
  }

  /** How many pages are connected, and whether the loop is going. */
  get size(): number {
    return this.listeners.size;
  }
  get running(): boolean {
    return this.timer !== undefined;
  }

  /** A page connected. `write` sends it a chunk; `events` are the feeds it wants (all of them if not said). Returns the hang-up. */
  join(write: (chunk: string) => void, events?: string[]): () => void {
    const l: Listener = { write, events: new Set(events ?? this.feeds.map((f) => f.event)), seen: new Map() };
    this.listeners.add(l);
    this.push([l]);
    if (this.listeners.has(l) && !this.timer) {
      this.lastBeat = this.now();
      this.timer = setInterval(() => this.tick(), this.everyMs);
      this.timer.unref();
    }
    return () => this.drop(l);
  }

  /** Look once, now: send each feed to whoever hasn't seen this version of it. */
  check(): void {
    this.push([...this.listeners]);
  }

  /** What the loop does each round: look for changes, and every so often say "still here" so the line isn't cut. */
  tick(): void {
    this.check();
    if (this.now() - this.lastBeat < this.heartbeatMs) return;
    this.lastBeat = this.now();
    for (const l of [...this.listeners]) this.send(l, ": ping\n\n");
  }

  private push(to: Listener[]): void {
    for (const feed of this.feeds) {
      const wanted = to.filter((l) => l.events.has(feed.event));
      if (!wanted.length) continue; // nobody listening for it: don't even work it out
      let now: { hash: string; body: string };
      try {
        now = feed.read();
      } catch {
        continue; // this feed couldn't be read this round: the others still go out
      }
      let out: string | undefined;
      for (const l of wanted) {
        if (l.seen.get(feed.event) === now.hash) continue;
        l.seen.set(feed.event, now.hash);
        this.send(l, (out ??= frame(feed.event, now.body)));
      }
    }
  }

  private send(l: Listener, chunk: string): void {
    try {
      l.write(chunk);
    } catch {
      this.drop(l); // the line is gone
    }
  }

  private drop(l: Listener): void {
    this.listeners.delete(l);
    if (!this.listeners.size && this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }
}
