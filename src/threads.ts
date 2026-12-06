// Threads: every ask and what became of it, kept for good.
//
// A thread is one line of work with a number and a name he can say ("thread 12, the stuck Expedia booking"). Tasks that
// belong together chain into one thread: a follow-up that names an earlier task, work on the same pull request, or a
// step that was parked and picked up again. Each thread has an append-only log of everything that happened in it:
// what he asked (word for word), what each task did, what was blocked or parked, the result, and questions he asked
// about it afterwards. tasks.json only keeps the latest tasks; this keeps all of it, so "what happened with that, and
// how does it relate to the other two?" still has an answer weeks later.

import fs from "node:fs";
import path from "node:path";
import { config, log, paths } from "./config.js";

export type EventKind =
  | "asked"
  | "started"
  | "step"
  | "blocked"
  | "parked"
  | "approved"
  | "declined"
  | "done"
  | "failed"
  | "stopped"
  | "question"
  | "answer"
  | "show"
  | "note";

export type ThreadEvent = {
  at: string;
  kind: EventKind;
  /** The task it happened in (none for questions and notes on the thread itself). */
  task?: number;
  /** One line, plain words. */
  text: string;
  /** The long form: his full instructions, the full report, the exact command. For screens, never spoken. */
  detail?: string;
  /** A parked step's id, a picture's id, a file. */
  ref?: string;
};

export type TaskRef = {
  id: number;
  title: string;
  status: string;
  createdAt: string;
  startedAt?: string;
  endedAt?: string;
  project?: string;
  branch?: string;
  cwd?: string;
  resultFile?: string;
  /** The Claude session the task ran in, so a parked step can pick up exactly where it stopped. */
  sessionId?: string;
  /** The outcome in one sentence. */
  outcome?: string;
  /** Why this counts as a major code change ("612 lines across 14 files", "changes the database schema"). */
  major?: string;
  /** The task this one continues (a parked step that got its yes, a follow-up). */
  parent?: number;
  /** Asked in the same breath as other tasks: they share this. */
  batch?: string;
  /** Kai started it on its own (a check, a self-repair). */
  auto?: boolean;
};

export type Thread = {
  id: number;
  name: string;
  createdAt: string;
  updatedAt: string;
  project?: string;
  tasks: TaskRef[];
  /** Pull requests this thread touched. */
  prs: number[];
  links: { thread: number; why: string }[];
  /** All of its tasks were Kai's own doing. */
  auto?: boolean;
};

type Index = { next: number; threads: Thread[]; byTask: Record<string, number>; lastAsk?: { at: string; batch: string }; rules?: number };

/** The filing rules below, numbered: a store built by older rules is rebuilt from the task records while nothing points at it yet. */
const RULES = 2;

let index: Index | null = null;
const nowIso = () => new Date().toISOString();

function load(): Index {
  if (index) return index;
  try {
    const s = JSON.parse(fs.readFileSync(paths.threads, "utf8")) as Partial<Index>;
    index = { next: s.next ?? 1, threads: s.threads ?? [], byTask: s.byTask ?? {}, lastAsk: s.lastAsk, rules: s.rules ?? 1 };
  } catch {
    index = { next: 1, threads: [], byTask: {}, rules: RULES };
  }
  return index;
}

function save(): void {
  const s = load();
  fs.mkdirSync(path.dirname(paths.threads), { recursive: true });
  const tmp = `${paths.threads}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(s), { mode: 0o600 });
  fs.renameSync(tmp, paths.threads);
}

let saveTimer: NodeJS.Timeout | null = null;
function saveSoon(): void {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    save();
  }, 1500);
  saveTimer.unref();
}

/** Tests, and a fresh engine: read the files again. */
export function resetThreads(): void {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = null;
  index = null;
}

const logFile = (id: number) => path.join(paths.threadLogs, `${id}.jsonl`);

// ---------------------------------------------------------------- secrets never reach a screen or a prompt

const SECRET_PATTERNS: RegExp[] = [
  /\b(?:sk|rk|pk|whsec)_(?:live|test)_[A-Za-z0-9]{8,}/g,
  /\b(?:ghp|gho|ghu|ghs|github_pat)_[A-Za-z0-9_]{20,}/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{6,}/g,
  /\b(?:xox[abprs]|re)_[A-Za-z0-9_-]{16,}/g,
  /(\b(?:bearer|token|secret|password|passwd|api[_-]?key|authorization)\b["']?\s*[:=]?\s*["']?(?:bearer\s+)?)((?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]{24,})/gi,
  // Written out in a sentence ("the new database password is: …") or set in an env line (DB_PASSWORD=…).
  /(\b(?:password|passwd|passphrase|passcode|secret|token|api[ _-]?key)\b(?:\s+(?:is|was))?\s*[:=]?\s*["'`]?)((?=[^\s"'`]*\d)(?=[^\s"'`]*[A-Za-z])[^\s"'`,;)]{8,})/gi,
  /(\b[A-Z0-9_]*(?:PASSWORD|PASSWD|SECRET|TOKEN|API_?KEY|PRIVATE_KEY)[A-Z0-9_]*\s*=\s*["']?)([^\s"']{8,})/g,
];

/** Mask anything that looks like a key or token. Task reports sometimes quote one. */
export function redact(text: string): string {
  let out = text;
  for (const re of SECRET_PATTERNS) {
    out = out.replace(re, (m: string, lead?: string, secret?: string) => (typeof secret === "string" && typeof lead === "string" ? `${lead}[hidden]` : "[hidden]"));
  }
  return out;
}

// ---------------------------------------------------------------- which thread a task belongs to

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const threadName = (title: string) => cap(title.trim().replace(/^the\s+/i, "")).slice(0, 70);

/**
 * Task numbers a piece of text points at. "task 340" and lists written off it ("tasks #335/#337, #346") count, so
 * does a follow-up's "#336" and a task's own branch. A bare "#372" doesn't: in his work that's a pull request.
 */
export function mentionedTasks(text: string): number[] {
  return taskMentions(text).map((m) => m.id);
}

/** The same, with where each one first appears. */
export function taskMentions(text: string): { id: number; at: number }[] {
  const out: { id: number; at: number }[] = [];
  const add = (n: number, at: number) => {
    if (n > 0 && !out.some((x) => x.id === n)) out.push({ id: n, at });
  };
  for (const m of text.matchAll(/\btasks?\s*#?\s*(\d{1,6})\b((?:\s*(?:\/|,|&|\+|and|or)\s*(?:tasks?\s*#?|#)\s*\d{1,6}\b)*)/gi)) {
    const at = m.index ?? 0;
    add(Number(m[1]), at);
    for (const n of m[2].matchAll(/\d{1,6}/g)) add(Number(n[0]), at);
  }
  for (const m of text.matchAll(/\b(?:follow(?:ing|s|ed)?[- ]?up(?:\s+(?:to|on|from|for))?|continu\w*(?:\s+(?:of|from|on))?|builds? on|picks? up(?:\s+from)?)\s+#(\d{1,6})\b/gi)) add(Number(m[1]), m.index ?? 0);
  for (const m of text.matchAll(/\bkairo\/[a-z0-9-]+-(\d{1,6})\b/g)) add(Number(m[1]), m.index ?? 0);
  return out.sort((x, y) => x.at - y.at);
}

/** Pull request numbers a piece of text points at. */
export function mentionedPrs(text: string): number[] {
  const out: number[] = [];
  for (const m of text.matchAll(/\b(?:PRs?|pull requests?)\s*#?\s*(\d{1,6})\b|\/pull\/(\d{1,6})\b/gi)) {
    const n = Number(m[1] ?? m[2]);
    if (n > 0 && !out.includes(n)) out.push(n);
  }
  return out;
}

const BATCH_WINDOW_MS = 3 * 60_000;
const CHAIN_WINDOW_MS = 3 * 24 * 3600_000;
const MAX_CHAIN = 12;
/** A brief that points at a task this early is a follow-up to it ("Follow-up to task #348. …"). */
const LEAD_CHARS = 250;
/** Past this, a single mention is background, not what the task is about. */
const EARLY_CHARS = 600;

export type NewTask = {
  id: number;
  title: string;
  instructions: string;
  createdAt: string;
  project?: string;
  branch?: string;
  cwd?: string;
  auto?: boolean;
  parent?: number;
  /** The thread he or Kai named for it: a number, or words from its name. */
  thread?: string;
};

// Words that say what a task does, not what it's about: "fix", "finish", "the". Two tasks sharing only these aren't the
// same work.
const GENERIC = new Set(
  "the and for with from into onto after before your his her this that these those now new next add adding added fix fixing fixes fixed finish finishing finished build building built check checking checks update updating updated run running runs test testing tests merge merging ship shipping review reviewing research audit audits make making set setup get getting page pages task tasks work working step steps okayed sign signin again plus more about them one use using all how what why when where its it's out off first last final quick small big real follow followup up".split(" "),
);

/** What a task is about, as words: lowercase, no generic verbs, plural s dropped ("retitles" is "retitle"). */
export function topicWords(text: string): string[] {
  const out = new Set<string>();
  for (let w of text.toLowerCase().split(/[^a-z0-9]+/)) {
    if (w.length < 3 || /^\d+$/.test(w) || GENERIC.has(w)) continue;
    if (w.length > 4 && w.endsWith("s") && !w.endsWith("ss")) w = w.slice(0, -1);
    out.add(w);
  }
  return [...out];
}

const threadWords = (x: Thread) => new Set(topicWords([x.name, ...x.tasks.map((y) => y.title)].join(" ")));

/**
 * How much of a new task's subject (its title's topic words) a thread already covers, 0 to 1; 0 when it isn't the same
 * work. Kai names a thread for anything said while that thread was in the air, and the terms-of-use audit ended up in
 * the voice concierge thread (2026-12-05). It's the same work when two topic words are shared and they're at least a
 * quarter of the title, or one is shared, it's a third of the title, and it's rare across his threads (a name like
 * "Telnyx", not "voice" or "kanha") or the title is that short.
 */
export function workOverlap(th: Thread, title: string, threads: Thread[]): number {
  const mine = topicWords(title);
  if (!mine.length) return 1; // nothing to judge by: go with the name
  const theirs = threadWords(th);
  const shared = mine.filter((w) => theirs.has(w));
  const share = shared.length / mine.length;
  if (shared.length >= 2) return share >= 0.25 ? share : 0;
  if (!shared.length || share < 1 / 3) return 0;
  if (mine.length <= 3 && share >= 0.5) return share;
  const pool = threads.filter((x) => !x.auto);
  const seen = pool.filter((x) => threadWords(x).has(shared[0])).length;
  return seen <= Math.max(3, Math.ceil(pool.length * 0.01)) ? share : 0;
}

export const sameWork = (th: Thread, title: string, threads: Thread[]): boolean => workOverlap(th, title, threads) > 0;

/** File a new task under a thread (an existing one it belongs to, or a new one) and log what was asked. */
export function fileTask(t: NewTask, opts: { quiet?: boolean } = {}): Thread {
  const s = load();
  const text = `${t.title}\n${t.instructions}`;
  const prs = mentionedPrs(text);
  const known = (n: number) => n !== t.id && s.byTask[String(n)] !== undefined;
  const mentioned = mentionedTasks(text).filter(known);
  let home: Thread | undefined;
  let why = "";
  // A thread that was named but isn't this work: a thread of its own, linked to it, instead of mixed in.
  let namedOther: Thread | undefined;
  if (t.thread) {
    const named = findThread(t.thread);
    if (named && (t.parent !== undefined || sameWork(named, t.title, s.threads))) {
      home = named;
      why = "named";
    } else if (named) {
      // Not the named thread's work, but maybe the work that split off from it (the Telnyx build that came up in the
      // Retell design thread): the linked thread it's most plainly about, if it's still warm.
      let best = 0;
      for (const l of named.links) {
        const x = byId(l.thread);
        if (!x || x.auto || x.tasks.length >= MAX_CHAIN || Date.parse(t.createdAt) - Date.parse(x.updatedAt) >= CHAIN_WINDOW_MS) continue;
        const o = workOverlap(x, t.title, s.threads);
        if (o > best) {
          best = o;
          home = x;
        }
      }
      if (home) why = `named thread ${named.id}; same work as this one`;
      else namedOther = named;
    }
  }
  if (!home && t.parent !== undefined && s.byTask[String(t.parent)] !== undefined) {
    home = byId(s.byTask[String(t.parent)]);
    why = "continues";
  }
  // A task joins the thread it first points at when it's plainly more of that work: it opens by pointing there
  // ("Follow-up to task #348. …"), or it points there early or more than once and at least half of what it mentions
  // lives there. One passing mention deep in the brief, or a brief that draws on several threads (a checklist written
  // from today's incidents, a sweep of open pull requests), is its own thread, linked to the ones it mentions.
  const joinable = (x?: Thread) => Boolean(x && !x.auto && x.tasks.length < MAX_CHAIN && Date.parse(t.createdAt) - Date.parse(x.updatedAt) < CHAIN_WINDOW_MS);
  if (!home && !t.auto && mentioned.length) {
    const lead = taskMentions(t.instructions).find((m) => known(m.id));
    const first = byId(s.byTask[String((lead ?? { id: mentioned[0] }).id)]);
    const there = first ? mentioned.filter((n) => s.byTask[String(n)] === first.id).length : 0;
    const mostly = there * 2 >= mentioned.length;
    const at = lead?.at ?? 0; // named only in the title: that's the subject
    // Not back into a thread that was just named and turned down as other work: the brief citing where the ask came
    // from ("from the Search Console check-in, task 718") doesn't make it that work.
    // A brief that opens by pointing there is a follow-up, and so is one leaning on two of its tasks; a single mention
    // further in also has to be the same work (the bring-your-own processor feature cited the voice concierge PRD once
    // and moved in with it).
    if (joinable(first) && first!.id !== namedOther?.id && (at < LEAD_CHARS || (mostly && (there >= 2 || (at < EARLY_CHARS && sameWork(first!, t.title, s.threads)))))) {
      home = first;
      why = at < LEAD_CHARS ? "follows" : "mentions";
    }
  }
  if (!home && !t.auto && prs.length && prs.length <= 2 && t.project) {
    const cands = s.threads.filter((x) => x.project === t.project && x.prs.some((p) => prs.includes(p)));
    if (cands.length === 1 && joinable(cands[0]) && cands[0].id !== namedOther?.id) {
      home = cands[0];
      why = "same PR";
    }
  }
  if (home?.auto && !t.auto) home = undefined;
  if (!home) {
    home = { id: s.next++, name: threadName(t.title), createdAt: t.createdAt, updatedAt: t.createdAt, project: t.project, tasks: [], prs: [], links: [], auto: t.auto || undefined };
    s.threads.unshift(home);
    why = "";
  }
  // Asked in the same breath as the last one: remember that they came together.
  let batch: string | undefined;
  if (!t.auto) {
    const last = s.lastAsk;
    batch = last && Date.parse(t.createdAt) - Date.parse(last.at) < BATCH_WINDOW_MS && Date.parse(t.createdAt) >= Date.parse(last.at) ? last.batch : `b${t.id}`;
    s.lastAsk = { at: t.createdAt, batch };
  }
  home.tasks.push({ id: t.id, title: t.title, status: "queued", createdAt: t.createdAt, project: t.project, branch: t.branch, cwd: t.cwd, parent: t.parent, batch, auto: t.auto || undefined });
  home.project ??= t.project;
  home.updatedAt = t.createdAt;
  if (home.auto && !t.auto) home.auto = undefined;
  for (const p of prs) if (!home.prs.includes(p)) home.prs.push(p);
  s.byTask[String(t.id)] = home.id;
  if (namedOther && namedOther.id !== home.id) {
    link(home.id, namedOther.id, `asked while on thread ${namedOther.id}`);
    if (!why) why = `new work (named thread ${namedOther.id}, but it's about something else)`;
  }
  // Other threads this one talks about.
  for (const n of mentioned) {
    const other = s.byTask[String(n)];
    if (other !== undefined && other !== home.id) link(home.id, other, `task ${t.id} builds on task ${n}`);
  }
  for (const x of s.threads) {
    if (x.id === home.id || x.auto || !t.project || x.project !== t.project) continue;
    const shared = x.prs.filter((p) => prs.includes(p));
    if (shared.length) link(home.id, x.id, `both touch PR ${shared[0]}`);
  }
  save();
  append(home.id, { at: t.createdAt, kind: "asked", task: t.id, text: t.title, detail: t.instructions });
  if (!opts.quiet) log("thread", `#${home.id}`, home.name, `task ${t.id}`, why);
  return home;
}

function link(a: number, b: number, why: string): void {
  const A = byId(a);
  const B = byId(b);
  if (!A || !B || a === b) return;
  if (!A.links.some((l) => l.thread === b)) A.links.push({ thread: b, why });
  if (!B.links.some((l) => l.thread === a)) B.links.push({ thread: a, why });
}

const byId = (id: number): Thread | undefined => load().threads.find((t) => t.id === id);

export function threadOfTask(taskId: number): Thread | undefined {
  const id = load().byTask[String(taskId)];
  return id === undefined ? undefined : byId(id);
}

export function getThread(id: number): Thread | undefined {
  return byId(id);
}

/** Every thread, most recently active first. */
export function allThreads(): Thread[] {
  return [...load().threads].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
}

const STOP = new Set(["the", "thread", "task", "one", "that", "this", "with", "for", "and", "about", "thing", "stuff", "what", "happened"]);

/** The thread he means: "thread 12", "#12", "task 340" (its thread), "the last one", or words from its name or its tasks. */
export function findThread(query: string): Thread | undefined {
  const q = query.trim().toLowerCase();
  const viaTask = /\btask\s*#?\s*(\d+)\b/.exec(q);
  if (viaTask) return threadOfTask(Number(viaTask[1]));
  const num = /^#?\s*(\d+)$/.exec(q) ?? /\bthread\s*#?\s*(\d+)\b/.exec(q);
  if (num) return byId(Number(num[1]));
  const pool = allThreads().filter((t) => !t.auto);
  if (!q || /^(it|that|that one|this one|the last one|last|latest|the latest one)$/.test(q)) return pool[0];
  const words = q.split(/[^a-z0-9]+/).filter((w) => w.length > 2 && !STOP.has(w));
  if (!words.length) return undefined;
  let best: Thread | undefined;
  let score = 0;
  for (const t of pool) {
    const name = t.name.toLowerCase();
    const rest = `${t.project ?? ""} ${t.tasks.map((x) => x.title).join(" ")}`.toLowerCase();
    const sc = words.reduce((n, w) => n + (name.includes(w) ? 2 : rest.includes(w) ? 1 : 0), 0);
    if (sc > score) {
      best = t;
      score = sc;
    }
  }
  return best;
}

export function renameThread(id: number, name: string): Thread | undefined {
  const t = byId(id);
  if (!t || !name.trim()) return undefined;
  t.name = name.trim().slice(0, 70);
  save();
  return t;
}

// ---------------------------------------------------------------- the log

function append(threadId: number, ev: ThreadEvent): void {
  try {
    fs.mkdirSync(paths.threadLogs, { recursive: true });
    fs.appendFileSync(logFile(threadId), `${JSON.stringify(ev)}\n`, { mode: 0o600 });
  } catch (e) {
    log("thread log failed", String(e));
  }
}

const lastStep = new Map<number, string>();

/** Something happened in a task: put it in its thread's log. Steps that repeat the last one are skipped. */
export function record(taskId: number, kind: EventKind, text: string, extra: { detail?: string; ref?: string } = {}): void {
  const th = threadOfTask(taskId);
  if (!th) return;
  const line = text.trim();
  if (!line) return;
  if (kind === "step") {
    if (lastStep.get(taskId) === line) return;
    lastStep.set(taskId, line);
  } else lastStep.delete(taskId);
  const at = nowIso();
  append(th.id, { at, kind, task: taskId, text: line.slice(0, 400), ...(extra.detail ? { detail: extra.detail.slice(0, 20_000) } : {}), ...(extra.ref ? { ref: extra.ref } : {}) });
  th.updatedAt = at;
  saveSoon();
}

/** Something on the thread itself: a question he asked about it later, the answer, a picture, a note. */
export function recordOnThread(threadId: number, kind: EventKind, text: string, extra: { detail?: string; ref?: string } = {}): void {
  const th = byId(threadId);
  if (!th || !text.trim()) return;
  const at = nowIso();
  append(th.id, { at, kind, text: text.trim().slice(0, 600), ...(extra.detail ? { detail: extra.detail.slice(0, 20_000) } : {}), ...(extra.ref ? { ref: extra.ref } : {}) });
  th.updatedAt = at;
  saveSoon();
}

/** Keep a task's card in its thread up to date (status, times, branch, session, outcome, why it's major). */
export function updateTask(taskId: number, patch: Partial<TaskRef>): void {
  const th = threadOfTask(taskId);
  const ref = th?.tasks.find((t) => t.id === taskId);
  if (!th || !ref) return;
  Object.assign(ref, Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)));
  if (patch.outcome) for (const p of mentionedPrs(patch.outcome)) if (!th.prs.includes(p)) th.prs.push(p);
  th.updatedAt = nowIso();
  save();
}

/** Note the pull requests a finished task's report names, and link threads that share one. */
export function notePrs(taskId: number, text: string): void {
  const th = threadOfTask(taskId);
  if (!th) return;
  const prs = mentionedPrs(text);
  let changed = false;
  for (const p of prs) {
    if (th.prs.includes(p)) continue;
    th.prs.push(p);
    changed = true;
  }
  for (const x of load().threads) {
    if (x.id === th.id || x.auto || !th.project || x.project !== th.project) continue;
    const shared = x.prs.filter((p) => prs.includes(p));
    if (shared.length && !th.links.some((l) => l.thread === x.id)) {
      link(th.id, x.id, `both touch PR ${shared[0]}`);
      changed = true;
    }
  }
  if (changed) save();
}

/**
 * A thread's log as it was last read, kept until the file changes. The board asks for every visible thread's events
 * each time it's worked out, and reading and parsing forty logs for that was most of what it cost.
 */
const eventCache = new Map<string, { mtimeMs: number; size: number; rows: ThreadEvent[] }>();

export function threadEvents(id: number, opts: { kinds?: EventKind[]; limit?: number } = {}): ThreadEvent[] {
  const file = logFile(id);
  let rows: ThreadEvent[] = [];
  try {
    const st = fs.statSync(file);
    const hit = eventCache.get(file);
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) rows = hit.rows;
    else {
      rows = fs
        .readFileSync(file, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => {
          try {
            return JSON.parse(l) as ThreadEvent;
          } catch {
            return null;
          }
        })
        .filter((x): x is ThreadEvent => x !== null);
      if (eventCache.size > 400) eventCache.clear();
      eventCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, rows });
    }
  } catch {
    /* no log yet */
  }
  // Always a copy: the kept rows are shared by everyone who asks.
  const picked = opts.kinds ? rows.filter((r) => opts.kinds!.includes(r.kind)) : [...rows];
  return opts.limit ? picked.slice(-opts.limit) : picked;
}

// ---------------------------------------------------------------- the story, as text and as a picture

const when = (iso?: string) =>
  iso ? new Date(iso).toLocaleString("en-US", { timeZone: config.timezone, month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : "";
const clip = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s);

/** How a thread stands, from its tasks. */
export function threadState(t: Thread, open: (taskId: number) => boolean = () => false): "running" | "needs" | "failed" | "done" | "queued" | "stopped" {
  const st = t.tasks.map((x) => x.status);
  // Something waiting on him outranks everything: that's the lamp that flashes.
  if (st.some((x) => x === "waiting") || t.tasks.some((x) => open(x.id))) return "needs";
  if (st.some((x) => x === "running")) return "running";
  if (st.some((x) => x === "queued")) return "queued";
  const last = t.tasks[t.tasks.length - 1];
  if (last?.status === "failed") return "failed";
  if (last?.status === "cancelled") return "stopped";
  return "done";
}

export function relatedText(t: Thread): string {
  const bits: string[] = [];
  for (const l of t.links) {
    const o = byId(l.thread);
    if (o) bits.push(`thread ${o.id} "${o.name}" (${l.why})`);
  }
  const batches = new Set(t.tasks.map((x) => x.batch).filter(Boolean));
  const together = load()
    .threads.filter((o) => o.id !== t.id && !o.auto && o.tasks.some((x) => x.batch && batches.has(x.batch)))
    .filter((o) => !t.links.some((l) => l.thread === o.id));
  if (together.length) bits.push(`asked together with ${together.map((o) => `thread ${o.id} "${o.name}"`).join(", ")}`);
  return bits.join("; ");
}

/**
 * The whole story of a thread in plain text, for the model: what he asked each time, what was blocked or parked, each
 * result, what it's related to, and what he's asked about it since. Secrets masked.
 */
export function digest(id: number, maxChars = 14_000): string {
  const t = byId(id);
  if (!t) return "";
  const events = threadEvents(id);
  const per = Math.max(500, Math.floor((maxChars - 600) / Math.max(1, t.tasks.length)));
  const lines: string[] = [];
  lines.push(`Thread ${t.id} "${t.name}"${t.project ? ` (${t.project})` : ""}: ${t.tasks.length} task${t.tasks.length === 1 ? "" : "s"}, started ${when(t.createdAt)}, last activity ${when(t.updatedAt)}. State: ${threadState(t)}.`);
  const rel = relatedText(t);
  if (rel) lines.push(`Related: ${rel}.`);
  if (t.prs.length) lines.push(`Pull requests: ${t.prs.map((p) => `#${p}`).join(", ")}.`);
  for (const task of t.tasks) {
    const mine = events.filter((e) => e.task === task.id);
    const asked = mine.find((e) => e.kind === "asked");
    const end = [...mine].reverse().find((e) => e.kind === "done" || e.kind === "failed" || e.kind === "stopped");
    const block: string[] = [];
    block.push(`\nTask ${task.id}: ${task.title}. ${task.status}${task.startedAt ? `, ${when(task.startedAt)}` : ""}${task.endedAt ? ` to ${when(task.endedAt)}` : ""}${task.parent ? `, continues task ${task.parent}` : ""}${task.major ? `. MAJOR CHANGE: ${task.major}` : ""}`);
    if (asked?.detail) block.push(`  He asked: ${clip(asked.detail.replace(/\s+/g, " "), Math.floor(per * 0.35))}`);
    for (const e of mine) {
      if (e.kind === "blocked") block.push(`  Blocked by the safety check: ${e.text}`);
      else if (e.kind === "parked") block.push(`  Parked for his yes: ${e.text}`);
      else if (e.kind === "approved") block.push(`  He said yes: ${e.text}`);
      else if (e.kind === "declined") block.push(`  He said no: ${e.text}`);
      else if (e.kind === "show") block.push(`  Picture drawn: ${e.text}`);
    }
    const steps = mine.filter((e) => e.kind === "step").length;
    if (steps) block.push(`  ${steps} steps logged.`);
    if (end) block.push(`  ${end.kind === "done" ? "Result" : end.kind === "failed" ? "Didn't finish" : "Stopped"}: ${clip((end.detail ?? end.text).replace(/\s+/g, " "), Math.floor(per * 0.55))}`);
    if (task.branch) block.push(`  Branch ${task.branch}.`);
    if (task.resultFile) block.push(`  Full record: ${task.resultFile}`);
    lines.push(block.join("\n"));
  }
  const qa = events.filter((e) => !e.task && (e.kind === "question" || e.kind === "answer" || e.kind === "note" || e.kind === "show"));
  if (qa.length) {
    lines.push("\nAsked about it since:");
    for (const e of qa.slice(-12)) lines.push(`  ${e.kind === "question" ? "Q" : e.kind === "answer" ? "A" : e.kind === "show" ? "Picture" : "Note"} (${when(e.at)}): ${clip((e.detail ?? e.text).replace(/\s+/g, " "), 500)}`);
  }
  return redact(clip(lines.join("\n"), maxChars));
}

/** A short list of threads for the model: number, name, state, how many tasks, the latest outcome. */
export function threadsText(opts: { days?: number; limit?: number } = {}): string {
  const since = Date.now() - (opts.days ?? 2) * 24 * 3600_000;
  const rows = allThreads()
    .filter((t) => !t.auto && (Date.parse(t.updatedAt) > since || threadState(t) === "running"))
    .slice(0, opts.limit ?? 25);
  if (!rows.length) return "No threads in that window.";
  return rows
    .map((t) => {
      const last = t.tasks[t.tasks.length - 1];
      const rel = relatedText(t);
      return redact(`Thread ${t.id} "${t.name}"${t.project ? ` (${t.project})` : ""}: ${threadState(t)}, ${t.tasks.length} task${t.tasks.length === 1 ? "" : "s"} (${t.tasks.map((x) => `#${x.id}`).join(", ")}), last ${when(t.updatedAt)}.${last?.outcome ? ` Latest: ${clip(last.outcome, 200)}` : ""}${rel ? ` Related: ${rel}.` : ""}`);
    })
    .join("\n");
}

export type FlowNode = { id: string; label: string; sub?: string; state?: "done" | "now" | "ask" | "blocked" | "failed" | "todo" };
export type FlowSpec = { nodes: FlowNode[]; edges: [string, string, string?][] };

/** "What happened", as a picture: each task in order, with what was blocked or parked hanging off it. */
export function threadFlow(id: number, liveStatus: (taskId: number) => string | undefined = () => undefined): FlowSpec {
  const t = byId(id);
  const spec: FlowSpec = { nodes: [], edges: [] };
  if (!t) return spec;
  const events = threadEvents(id, { kinds: ["blocked", "parked", "approved", "declined"] });
  let prev = "";
  for (const task of t.tasks) {
    const nid = `t${task.id}`;
    const status = liveStatus(task.id) ?? task.status;
    const state: FlowNode["state"] = status === "done" ? "done" : status === "waiting" ? "ask" : status === "running" ? "now" : status === "failed" ? "failed" : status === "queued" ? "todo" : "done";
    const sub = status === "running" ? "Working on it now" : status === "waiting" ? "Waiting for your okay" : status === "queued" ? "Hasn't started yet" : (task.outcome ?? status);
    spec.nodes.push({ id: nid, label: `#${task.id} ${threadName(task.title)}`, sub: redact(clip(sub, 90)), state });
    const from = task.parent && t.tasks.some((x) => x.id === task.parent) ? `t${task.parent}` : prev;
    if (from) spec.edges.push([from, nid]);
    prev = nid;
    const mine = events.filter((e) => e.task === task.id);
    const settled = new Set(mine.filter((e) => e.kind === "approved" || e.kind === "declined").map((e) => e.ref));
    let n = 0;
    for (const e of mine) {
      if (e.kind !== "blocked" && e.kind !== "parked") continue;
      if (++n > 3) break;
      const eid = `${nid}-${n}`;
      const answered = e.kind === "parked" && e.ref && settled.has(e.ref);
      spec.nodes.push({ id: eid, label: e.kind === "blocked" ? "Blocked by safety check" : answered ? "Parked, then answered" : "Parked for your yes", sub: redact(clip(e.text, 90)), state: e.kind === "blocked" ? "blocked" : answered ? "done" : "ask" });
      spec.edges.push([nid, eid]);
    }
  }
  return spec;
}

// ---------------------------------------------------------------- filling in the past

type OldTask = {
  id: number;
  title: string;
  instructions?: string;
  status: string;
  createdAt: string;
  startedAt?: string;
  endedAt?: string;
  summary?: string;
  error?: string;
  resultFile?: string;
  project?: string;
  branch?: string;
  cwd?: string;
  origin?: string;
};

const firstSentence = (text = "", max = 220) => {
  const plain = text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/[*_`#>]+/g, "")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
  const m = /^(.+?[.!?])(\s|$)/.exec(plain);
  return clip(m ? m[1] : plain, max);
};

/** One of the Markdown records in ~/.jarvis/tasks, read back into a task. */
export function parseResultFile(file: string): OldTask | null {
  const name = path.basename(file);
  const m = /^(\d{4})-(\d{2})-(\d{2})-(\d+)-/.exec(name);
  if (!m) return null;
  let raw = "";
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
  const title = /^# Task \d+: (.+)$/m.exec(raw)?.[1]?.trim() ?? name;
  const head = /^- (Done|Didn't finish) · started (.+?) · ended (.+)$/m.exec(raw);
  const section = (h: string) => {
    const i = raw.indexOf(`\n## ${h}\n`);
    if (i < 0) return "";
    const rest = raw.slice(i + h.length + 5);
    const j = rest.search(/\n## (What you asked|Report|Code)\n/);
    return (j < 0 ? rest : rest.slice(0, j)).trim();
  };
  const year = m[1];
  const at = (s?: string) => {
    const d = s ? new Date(`${s.replace(",", `, ${year}`)}`) : new Date(NaN);
    return Number.isNaN(d.getTime()) ? `${m[1]}-${m[2]}-${m[3]}T12:00:00.000Z` : d.toISOString();
  };
  const proj = /^- Project: (.+?)(?: · branch (.+))?$/m.exec(raw);
  const report = section("Report");
  return {
    id: Number(m[4]),
    title,
    instructions: section("What you asked"),
    status: head?.[1] === "Done" ? "done" : "failed",
    createdAt: at(head?.[2]),
    startedAt: at(head?.[2]),
    endedAt: at(head?.[3]),
    summary: report === "(no report)" ? "" : report,
    error: /^- Note: (.+)$/m.exec(raw)?.[1],
    resultFile: file,
    project: proj?.[1]?.trim(),
    branch: proj?.[2]?.trim(),
    origin: /^the self-repair:/i.test(title) ? "auto" : undefined,
  };
}

/**
 * First start with threads: build them from what's already on disk (tasks.json and every record in ~/.jarvis/tasks),
 * oldest first, so the chains and links come out the way they would have live. Does nothing once threads exist.
 */
export function backfillThreads(recent: OldTask[] = [], opts: { untouched?: boolean } = {}): number {
  let s = load();
  if (s.threads.length || s.next > 1) {
    if ((s.rules ?? 1) >= RULES) return 0;
    // Built by older filing rules. Refile from the task records while nothing points at a thread number yet (the
    // caller vouches for tasks, pictures and parked steps; a thread he renamed shows here). Otherwise leave it be.
    const renamed = s.threads.some((x) => x.tasks.length > 0 && x.name !== threadName(x.tasks[0].title));
    if (!opts.untouched || renamed) {
      s.rules = RULES;
      save();
      return 0;
    }
    try {
      for (const f of fs.readdirSync(paths.threadLogs)) if (f.endsWith(".jsonl")) fs.rmSync(path.join(paths.threadLogs, f), { force: true });
    } catch {
      /* no logs yet */
    }
    index = { next: 1, threads: [], byTask: {}, rules: RULES };
    s = index;
    log("threads refiled", "newer filing rules");
  }
  s.rules = RULES;
  const all = new Map<number, OldTask>();
  try {
    for (const f of fs.readdirSync(paths.taskResults)) {
      if (!f.endsWith(".md")) continue;
      const t = parseResultFile(path.join(paths.taskResults, f));
      if (t) all.set(t.id, t);
    }
  } catch {
    /* no records yet */
  }
  for (const t of recent) all.set(t.id, { ...all.get(t.id), ...t });
  const ordered = [...all.values()].sort((a, b) => a.id - b.id);
  for (const t of ordered) {
    fileTask({ id: t.id, title: t.title, instructions: t.instructions ?? "", createdAt: t.createdAt, project: t.project, branch: t.branch, cwd: t.cwd, auto: t.origin === "auto" }, { quiet: true });
    const th = threadOfTask(t.id);
    if (!th) continue;
    const finished = t.status === "done" || t.status === "failed" || t.status === "cancelled";
    const outcome = t.status === "done" ? firstSentence(t.summary) : t.status === "failed" ? firstSentence(t.error ?? "didn't finish", 160) : undefined;
    const ref = th.tasks.find((x) => x.id === t.id);
    if (ref) Object.assign(ref, { status: t.status, startedAt: t.startedAt, endedAt: t.endedAt, resultFile: t.resultFile, outcome });
    if (finished) {
      const at = t.endedAt ?? t.createdAt;
      append(th.id, { at, kind: t.status === "done" ? "done" : t.status === "failed" ? "failed" : "stopped", task: t.id, text: outcome || t.status, detail: t.summary || t.error });
      th.updatedAt = at;
      if (t.summary) for (const p of mentionedPrs(t.summary)) if (!th.prs.includes(p)) th.prs.push(p);
    }
  }
  // Threads that share a pull request, now that every report has been read.
  for (const a of s.threads) {
    for (const b of s.threads) {
      if (a.id >= b.id || a.auto || b.auto || !a.project || a.project !== b.project) continue;
      const shared = a.prs.filter((p) => b.prs.includes(p));
      if (shared.length) link(a.id, b.id, `both touch PR ${shared[0]}`);
    }
  }
  save();
  if (ordered.length) log("threads built from history", `${ordered.length} tasks`, `${s.threads.length} threads`);
  return ordered.length;
}
