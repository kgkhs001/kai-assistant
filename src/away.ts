// Away mode, and the two lists that keep a task from ever sitting there waiting for him.
//
// Parked: a step that needs his yes (money, deleting data) when he isn't there to give it. The task doesn't wait: the
// step goes on this list, the task finishes everything else, and when he says yes the task picks up from that step.
// Blocked: a step Claude's safety check refused. Nothing to answer; it's listed so he can see exactly what was
// refused and, if it was his own system, allow that kind of step from then on.
// Away: he said he's leaving ("have these done by the time I'm back"). Nothing is spoken into an empty room, asks are
// parked at once instead of after a wait, and when he's back he gets one debrief instead of ten announcements.

import crypto from "node:crypto";
import fs from "node:fs";
import { config, log, paths } from "./config.js";
import { presence } from "./presence.js";

export type Parked = {
  id: string;
  taskId: number;
  thread?: number;
  /** The task's name, for "which one is this?". */
  title: string;
  /** What it wants to do, in plain words; and exactly (the command), for screens. */
  summary: string;
  detail: string;
  tool: string;
  kind: string;
  at: string;
  status: "open" | "approved" | "declined";
  answeredAt?: string;
  /** The task that picked the step up once he said yes. */
  resumedBy?: number;
};

export type Blocked = {
  id: string;
  taskId?: number;
  thread?: number;
  title?: string;
  tool: string;
  summary: string;
  detail: string;
  reason: string;
  at: string;
  /** He allowed this kind of step from now on (the sentence that was added to his rules). */
  allowed?: string;
};

type Store = {
  away: { on: boolean; since?: string; note?: string; backAt?: string };
  parked: Parked[];
  blocked: Blocked[];
  /** Bumped when there's something for him to look at now (a picture, the debrief): the voice app slides the board out. */
  look: number;
};

let store: Store | null = null;
const nowIso = () => new Date().toISOString();

function load(): Store {
  if (store) return store;
  try {
    const s = JSON.parse(fs.readFileSync(paths.away, "utf8")) as Partial<Store>;
    store = { away: s.away ?? { on: false }, parked: s.parked ?? [], blocked: s.blocked ?? [], look: s.look ?? 0 };
  } catch {
    store = { away: { on: false }, parked: [], blocked: [], look: 0 };
  }
  return store;
}

function save(): void {
  const s = load();
  s.parked = s.parked.slice(0, 200);
  s.blocked = s.blocked.slice(0, 120);
  fs.mkdirSync(paths.home, { recursive: true });
  fs.writeFileSync(paths.away, JSON.stringify(s, null, 2), { mode: 0o600 });
}

export function resetAway(): void {
  store = null;
}

// ---------------------------------------------------------------- away

export function awayState(): Store["away"] {
  return { ...load().away };
}

/** He said he's leaving, or that he's back. Returns what changed. */
export function setAway(on: boolean, note?: string): { changed: boolean; since?: string } {
  const s = load();
  if (s.away.on === on) return { changed: false, since: s.away.since };
  const since = s.away.since;
  s.away = on ? { on: true, since: nowIso(), note: note?.slice(0, 300) } : { on: false, since, backAt: nowIso() };
  save();
  log(on ? "away: on" : "away: off", note ?? "");
  return { changed: true, since: on ? s.away.since : since };
}

/** Is there anyone to ask right now? Away if he said so, or if the Mac hasn't been touched for ten minutes. */
export async function awayNow(): Promise<boolean> {
  if (load().away.on) return true;
  const p = await presence().catch(() => null);
  return Boolean(p?.known && !p.inCall && p.idleSec >= 600);
}

// ---------------------------------------------------------------- parked

export function park(p: Omit<Parked, "id" | "at" | "status">): Parked {
  const s = load();
  // The same step from the same task, still open: one line, not two.
  const same = s.parked.find((x) => x.status === "open" && x.taskId === p.taskId && x.tool === p.tool && x.detail === p.detail);
  if (same) return same;
  const item: Parked = { ...p, id: crypto.randomBytes(5).toString("hex"), at: nowIso(), status: "open" };
  s.parked.unshift(item);
  save();
  log("parked", `#${p.taskId}`, p.summary);
  return item;
}

export function openParked(): Parked[] {
  return load().parked.filter((p) => p.status === "open");
}

export function allParked(): Parked[] {
  return [...load().parked];
}

/** The parked step he means: its id, a task number, "the refund", or the only one there is. */
export function findParked(query: string): Parked | undefined {
  const open = openParked();
  const q = query.trim().toLowerCase();
  const byId = load().parked.find((p) => p.id === q);
  if (byId) return byId;
  const num = /#?\s*(\d+)/.exec(q);
  if (num) {
    const hit = open.find((p) => p.taskId === Number(num[1]) || p.thread === Number(num[1]));
    if (hit) return hit;
  }
  if (open.length === 1 && (!q || /^(it|that|that one|yes|the one|the parked one)$/.test(q))) return open[0];
  const words = q.split(/[^a-z0-9]+/).filter((w) => w.length > 2);
  let best: Parked | undefined;
  let score = 0;
  for (const p of open) {
    const hay = `${p.title} ${p.summary} ${p.kind}`.toLowerCase();
    const sc = words.filter((w) => hay.includes(w)).length;
    if (sc > score) {
      best = p;
      score = sc;
    }
  }
  return best;
}

export function settleParked(id: string, yes: boolean, resumedBy?: number): Parked | undefined {
  const p = load().parked.find((x) => x.id === id);
  if (!p || p.status !== "open") return undefined;
  p.status = yes ? "approved" : "declined";
  p.answeredAt = nowIso();
  if (resumedBy) p.resumedBy = resumedBy;
  save();
  return p;
}

export function noteResumed(id: string, taskId: number): void {
  const p = load().parked.find((x) => x.id === id);
  if (!p) return;
  p.resumedBy = taskId;
  save();
}

// ---------------------------------------------------------------- blocked by the safety check

export function noteBlocked(b: Omit<Blocked, "id" | "at">): Blocked {
  const s = load();
  const same = s.blocked.find((x) => x.taskId === b.taskId && x.tool === b.tool && x.detail === b.detail);
  if (same) return same;
  const item: Blocked = { ...b, id: crypto.randomBytes(5).toString("hex"), at: nowIso() };
  s.blocked.unshift(item);
  save();
  return item;
}

export function recentBlocked(hours = 48): Blocked[] {
  const since = Date.now() - hours * 3600_000;
  return load().blocked.filter((b) => Date.parse(b.at) > since);
}

export function findBlocked(id: string): Blocked | undefined {
  return load().blocked.find((b) => b.id === id);
}

export function markAllowed(id: string, sentence: string): void {
  const b = load().blocked.find((x) => x.id === id);
  if (!b) return;
  b.allowed = sentence;
  save();
}

/** A rule in plain words for a blocked step, for him to edit: what it was doing, and that it's his to allow. */
export function suggestRule(b: Pick<Blocked, "tool" | "summary" | "detail">): string {
  const day = new Date().toLocaleDateString("en-US", { timeZone: config.timezone, month: "short", day: "numeric", year: "numeric" });
  const head =
    b.tool === "Bash" || b.tool === "PowerShell"
      ? b.detail
          .trim()
          .split(/\s+/)
          .filter((w) => !/^[A-Z_]+=/.test(w))
          .slice(0, 5)
          .join(" ")
          .replace(/["'`]/g, "")
          .slice(0, 60)
      : b.tool.replace(/^mcp__[^_]+__/, "").replace(/_/g, " ");
  const what = b.summary.replace(/[.]$/, "");
  return `${what.charAt(0).toUpperCase()}${what.slice(1)} (commands like \`${head}\`) is allowed on ${config.user}'s own systems: he approved it on ${day}.`;
}

// ---------------------------------------------------------------- "look at this"

export function lookSeq(): number {
  return load().look;
}

/** Something he should look at now: the voice app slides the board out (never during a call). */
export async function askToLook(): Promise<void> {
  const p = await presence().catch(() => null);
  if (p?.inCall) return;
  load().look++;
  save();
}
