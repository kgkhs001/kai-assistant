// Learning by voice: Marathi (speaking, for family and friends) and system design (interview-grade).
// Spaced repetition in ~/.jarvis/study.json: a card he gets right comes back later and later; one he
// misses comes back tomorrow. The decks start small and grow as Kairo teaches him new things.

import crypto from "node:crypto";
import fs from "node:fs";
import { config, paths } from "./config.js";

export const SUBJECTS = ["marathi", "system-design"] as const;
export type Subject = (typeof SUBJECTS)[number];

export type Card = {
  id: string;
  subject: Subject;
  /** Marathi: the phrase (romanized, then Devanagari). System design: the question. */
  front: string;
  /** Marathi: the meaning and when to use it. System design: what a good answer covers. */
  back: string;
  box: number;
  due: string;
  seen: number;
  last?: "good" | "again";
  /** The day he first practiced it. */
  intro?: string;
};

/** Days until a card in each box comes back. */
const INTERVALS = [0, 1, 3, 7, 14, 30, 60];
const NEW_PER_DAY = 3;

const today = (d = new Date()) => d.toLocaleDateString("en-CA", { timeZone: config.timezone });
const plus = (date: string, n: number) => new Date(Date.parse(date) + n * 86_400_000).toISOString().slice(0, 10);

/** Everyday, spoken Marathi for family and friends: romanized for saying out loud, Devanagari for reference. */
export const MARATHI_STARTER: [string, string][] = [
  ["namaskaar (नमस्कार)", "hello, a respectful greeting"],
  ["kasa aahes? (कसा आहेस?)", "how are you? (to a guy, casual)"],
  ["kashi aahes? (कशी आहेस?)", "how are you? (to a girl, casual)"],
  ["kase aahaat? (कसे आहात?)", "how are you? (respectful: to elders, parents of friends)"],
  ["mee theek aahe (मी ठीक आहे)", "I'm fine"],
  ["tumcha naav kaay aahe? (तुमचं नाव काय आहे?)", "what's your name? (respectful)"],
  ["maajha naav Krishna aahe (माझं नाव कृष्ण आहे)", "my name is Krishna"],
  ["dhanyavaad (धन्यवाद)", "thank you"],
  ["ho / naahi (हो / नाही)", "yes / no"],
  ["kaay chaalu aahe? (काय चालू आहे?)", "what's going on? what's up?"],
  ["jevan jhaala ka? (जेवण झालं का?)", "have you eaten? (a warm, everyday check-in)"],
  ["mala thoda thoda Marathi yeta (मला थोडं थोडं मराठी येतं)", "I know a little Marathi"],
  ["mala samajla naahi (मला समजलं नाही)", "I didn't understand"],
  ["halu bola (हळू बोला)", "please speak slowly"],
  ["punha saanga (पुन्हा सांगा)", "please say that again"],
  ["mala bhook laagli aahe (मला भूक लागली आहे)", "I'm hungry"],
  ["paani milel ka? (पाणी मिळेल का?)", "could I have some water?"],
  ["khoop chhaan! (खूप छान!)", "very nice! lovely!"],
  ["aai, baaba (आई, बाबा)", "mom, dad"],
  ["aaji, aajoba (आजी, आजोबा)", "grandma, grandpa"],
  ["taai, daada (ताई, दादा)", "older sister, older brother (also a respectful way to address someone a bit older)"],
  ["kiti vaajle? (किती वाजले?)", "what time is it?"],
  ["kaalji ghya (काळजी घ्या)", "take care (respectful)"],
  ["punha bhetu (पुन्हा भेटू)", "see you again"],
];

/** Interview-grade system design, tied to what he has built. */
export const SYSTEM_DESIGN_STARTER: [string, string][] = [
  ["Two guests try to book the last room at Kanha at the same instant. How do you make sure only one gets it?", "Transactions and isolation, row locks (SELECT … FOR UPDATE) or a unique constraint on room-night, optimistic concurrency with a version column, idempotent retries; holds with expiry during checkout."],
  ["Stripe sends Kanha the same webhook twice, or out of order. How do you avoid double-confirming or double-refunding?", "Idempotency keys and a processed-events table, upserts keyed on the Stripe object id, handling events by state not order, retries with backoff, the event.account branch for Connect."],
  ["Kanha's availability search gets slow at 500 properties. Where do you cache, and how do you keep it correct when a booking lands?", "Cache-aside with short TTLs, precomputed availability per room-night, invalidate on write (or write-through), avoiding stampedes with request coalescing, which reads tolerate staleness and which can't."],
  ["Kanha is multi-tenant. Row-level security in one database versus a schema or database per tenant: trade-offs?", "Isolation strength, noisy neighbours, migrations across tenants, per-tenant backups and data residency, connection pooling, cost; RLS policies keyed on tenant id, tested."],
  ["Three phones check off the same TruckDay delivery while one is offline. How do the counts merge?", "Offline-first with a local queue, per-item operations instead of whole-document writes, CRDT counters or last-writer-wins with vector clocks, server reconciliation, conflict surfacing to the user."],
  ["TruckDay grows to 6,000 stores. How would you partition the delivery data?", "Shard key by store or wholesaler, hot partitions on delivery days, time-based partitioning for history, cross-shard reporting through a warehouse, rebalancing."],
  ["Load balancing: how do you spread traffic across ten app servers, and what changes if sessions are sticky?", "L4 versus L7, round robin, least connections, consistent hashing, health checks, connection draining; stateless servers with sessions in Redis or signed cookies instead of stickiness."],
  ["Design a rate limiter for a public booking API.", "Token bucket or sliding window, per key and per IP, where it lives (gateway, Redis with atomic Lua), returning 429 with Retry-After, distributed counters, fail-open versus fail-closed."],
  ["Explain CAP and PACELC with an example from your own systems.", "During a partition choose consistency or availability; otherwise latency versus consistency. Bookings want consistency; analytics and dashboards tolerate staleness."],
  ["How do read replicas help, and what is replication lag going to break?", "Scale reads, failover; lag causes read-your-writes violations (a guest books then doesn't see it), fix with primary reads after writes or session stickiness to the primary."],
  ["Which index makes 'rooms free at a property between two dates' fast?", "Composite index on (property_id, date) for room-night inventory, or a range type with a GiST exclusion constraint in Postgres; check the query plan, covering indexes."],
  ["When do you put work on a queue instead of doing it in the request?", "Slow or flaky work (emails, OCR, webhooks out), retries with backoff, dead-letter queues, at-least-once delivery means idempotent consumers, ordering guarantees, back-pressure."],
  ["Design a URL shortener.", "ID generation (base62 counter or hash with collision checks), read-heavy so cache hot links, 301 versus 302, analytics written asynchronously, capacity estimates."],
  ["Design a chat app with typing indicators and online presence.", "WebSockets and connection servers, pub/sub fan-out, message storage and ordering per conversation, delivery receipts, presence with heartbeats and TTLs, push notifications for offline users."],
  ["Design a news feed: fan-out on write or on read?", "Precomputed timelines for most users, fan-out on read for celebrities (hybrid), ranking, pagination with cursors, caching."],
  ["How would you model money in Kanha's folio ledger so it always adds up?", "Double-entry, immutable entries with reversals instead of edits, integer minor units, currency, idempotent posting, reconciliation against Stripe payouts."],
  ["Back-of-the-envelope: 600 stores, 3 deliveries a week each, 200 scanned items per delivery. Requests per second at peak and storage per year?", "Rough math: daily volume, peak factor, bytes per scan, yearly storage; whether one Postgres is enough (yes), where indexes matter."],
  ["What do you put in logs, metrics and traces, and what's an SLO you'd set for Kanha?", "Structured logs with request ids, RED metrics, distributed tracing, SLIs like booking success rate and p95 latency, error budgets, alerting on symptoms not causes."],
  ["How would you add search across guests, bookings and notes?", "Postgres full-text or trigram first, an inverted index service (OpenSearch) when it outgrows that, indexing pipeline from change data capture, relevance tuning."],
  ["Where do uploaded images and receipts go, and how are they served?", "Object storage with signed URLs, a CDN, resizing on upload or at the edge, virus scanning, lifecycle rules, never in the database."],
];

type Store = { cards: Card[] };

function load(): Store {
  try {
    return JSON.parse(fs.readFileSync(paths.study, "utf8")) as Store;
  } catch {
    // First time: start both decks (and keep them, so card ids stay put).
    const now = today();
    const deck = (subject: Subject, rows: [string, string][]) =>
      rows.map(([front, back]) => ({ id: crypto.randomBytes(3).toString("hex"), subject, front, back, box: 0, due: now, seen: 0 }) as Card);
    const fresh: Store = { cards: [...deck("marathi", MARATHI_STARTER), ...deck("system-design", SYSTEM_DESIGN_STARTER)] };
    try {
      save(fresh);
    } catch {
      /* read-only home: still usable for this call */
    }
    return fresh;
  }
}

function save(s: Store): void {
  fs.writeFileSync(paths.study, JSON.stringify(s, null, 2), { mode: 0o600 });
}

export function subjectOf(s: string): Subject {
  const t = s.toLowerCase();
  if (t.includes("marath")) return "marathi";
  if (t.includes("system") || t.includes("design") || t.includes("interview") || t.includes("architecture")) return "system-design";
  throw new Error(`Subjects: Marathi or system design (not "${s}").`);
}

export const study = {
  /** What to practice now: cards due for review first, then a few new ones. */
  next(subject: Subject, count = 3, date = today()): Card[] {
    const cards = load().cards.filter((c) => c.subject === subject);
    const due = cards.filter((c) => c.seen > 0 && c.due <= date).sort((a, b) => a.due.localeCompare(b.due) || a.box - b.box);
    const newToday = cards.filter((c) => c.intro === date).length;
    const fresh = cards.filter((c) => c.seen === 0).slice(0, Math.max(0, NEW_PER_DAY - newToday));
    return [...due, ...fresh].slice(0, count);
  },

  /** He got it ("good") or didn't ("again"). A card can be named by id or by its words. */
  log(subject: Subject, card: string, result: "good" | "again", date = today()): Card {
    const s = load();
    const q = card.toLowerCase();
    const c =
      s.cards.find((x) => x.subject === subject && x.id === card) ??
      s.cards.find((x) => x.subject === subject && x.front.toLowerCase().includes(q)) ??
      s.cards.find((x) => x.subject === subject && q.includes(x.front.toLowerCase().split(" (")[0]));
    if (!c) throw new Error(`No ${subject} card matching "${card}".`);
    if (c.seen === 0) c.intro = date;
    c.seen += 1;
    c.last = result;
    c.box = result === "good" ? Math.min(c.box + 1, INTERVALS.length - 1) : 1;
    c.due = plus(date, result === "good" ? INTERVALS[c.box] : 1);
    save(s);
    return c;
  },

  /** Add something new he just learned (a phrase, a question worth revisiting). */
  add(subject: Subject, front: string, back: string): Card {
    const s = load();
    const existing = s.cards.find((c) => c.subject === subject && c.front.toLowerCase() === front.toLowerCase());
    if (existing) return existing;
    const c: Card = { id: crypto.randomBytes(3).toString("hex"), subject, front, back, box: 0, due: today(), seen: 0 };
    s.cards.push(c);
    save(s);
    return c;
  },

  progress(subject: Subject): string {
    const cards = load().cards.filter((c) => c.subject === subject);
    const learned = cards.filter((c) => c.box >= 3).length;
    const started = cards.filter((c) => c.seen > 0).length;
    const due = cards.filter((c) => c.seen > 0 && c.due <= today()).length;
    return `${subject === "marathi" ? "Marathi" : "System design"}: ${cards.length} cards, ${started} practiced, ${learned} solid, ${due} due now.`;
  },
};
