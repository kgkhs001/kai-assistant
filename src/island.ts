// The island: what he sees when he moves the mouse to the top centre of the screen. Four short lists, nothing to read
// twice: what needs him, what's running, what's done, and what Kai found that's worth doing. Every row can be cleared
// with its ✕ when he doesn't need it any more; a row that needs a yes has Yes and No instead.
//
// GET /api/island gives the lists (from dashboard(), the asks, and the scout's ideas); POST /api/island/clear hides
// one row. A cleared row stays hidden until it changes: a check that clears and fails again comes back.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { asksNow } from "./board.js";
import { paths } from "./config.js";
import { dashboard } from "./dashboard.js";
import { threadOfTask } from "./threads.js";
import { listIdeas, setIdea } from "./ideas.js";
import { markFinishedSeen } from "./tasks.js";

export type IslandRow = {
  id: string;
  /** need | run | done | idea */
  group: "need" | "run" | "done" | "idea";
  text: string;
  sub?: string;
  /** How the row is answered: "clear" (✕), "approve" (Yes / No), "idea" (Do it / ✕), "open" (a link). */
  act: "clear" | "approve" | "idea" | "open";
  /** For approve rows: the id /api/approve takes. For open rows: the page. */
  ref?: string;
  /** red, violet, green, amber, blue */
  tone: "red" | "violet" | "green" | "amber" | "blue";
  minutes?: number;
  /** The thread the work belongs to: the row opens it in the notch, in full. */
  thread?: number;
};

export type Island = { at: string; counts: { need: number; run: number; done: number; idea: number }; rows: IslandRow[] };

const FILE = () => path.join(paths.home, "island.json");
type Cleared = Record<string, { at: string; sig: string }>;

function readCleared(): Cleared {
  try {
    return JSON.parse(fs.readFileSync(FILE(), "utf8")).cleared ?? {};
  } catch {
    return {};
  }
}

function writeCleared(c: Cleared): void {
  // Forget clears older than two weeks: the row is long gone.
  const cutoff = Date.now() - 14 * 86_400_000;
  const kept = Object.fromEntries(Object.entries(c).filter(([, v]) => Date.parse(v.at) > cutoff));
  fs.mkdirSync(path.dirname(FILE()), { recursive: true });
  fs.writeFileSync(FILE(), JSON.stringify({ cleared: kept }, null, 2));
}

const sig = (r: IslandRow) => crypto.createHash("sha1").update(`${r.text}\n${r.sub ?? ""}`).digest("hex").slice(0, 12);
const short = (s = "", n = 90) => {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > n ? `${one.slice(0, n - 1).trimEnd()}…` : one;
};

/** Every row before clearing, newest and most urgent first in each group. */
export function islandRows(): IslandRow[] {
  const d = dashboard();
  const rows: IslandRow[] = [];
  for (const a of asksNow()) rows.push({ id: `ask:${a.id}`, group: "need", text: short(a.text), sub: short(a.sub, 70), act: a.kind === "signin" ? "open" : "approve", ref: a.id, tone: "red" });
  for (const n of d.needsYou) {
    if (n.kind === "approval") continue; // already above, as an ask
    rows.push({ id: `need:${n.id}`, group: "need", text: short(n.text), sub: short(n.sub, 70), act: "clear", tone: n.kind === "connect" ? "blue" : n.level === "bad" ? "red" : "amber" });
  }
  const th = (id: string | number) => threadOfTask(Number(id))?.id;
  for (const r of d.now) rows.push({ id: `run:${r.id}`, group: "run", text: short(r.text), sub: short(r.sub, 70), act: "clear", tone: "violet", minutes: r.minutes, thread: th(r.taskId) });
  for (const r of d.queued) rows.push({ id: `run:${r.id}`, group: "run", text: short(r.text), sub: "Waiting its turn", act: "clear", tone: "violet", thread: th(r.id) });
  for (const r of d.done) rows.push({ id: `done:${r.id}`, group: "done", text: short(r.text), sub: short(r.sub, 70), act: "clear", tone: "green", thread: th(r.id) });
  // What the scouts did on their own (a reply drafted, a fix started, groundwork laid) counts as done.
  for (const i of listIdeas().filter((x) => x.status === "done" && Date.now() - Date.parse(x.at) < 2 * 86_400_000)) rows.push({ id: `did:${i.id}`, group: "done", text: short(i.title), sub: short(i.why, 70), act: "clear", tone: "green" });
  for (const i of listIdeas().filter((x) => x.status === "suggested")) rows.push({ id: `idea:${i.id}`, group: "idea", text: short(i.title), sub: short(i.why, 70), act: "idea", tone: "amber" });
  return rows;
}

const LIMIT: Record<IslandRow["group"], number> = { need: 5, run: 5, done: 5, idea: 4 };

/** The island as he sees it: cleared rows taken out, each list kept short. */
export function island(): Island {
  const cleared = readCleared();
  const all = islandRows().filter((r) => r.group === "run" || cleared[r.id]?.sig !== sig(r));
  const counts = { need: 0, run: 0, done: 0, idea: 0 };
  const rows: IslandRow[] = [];
  for (const r of all) {
    counts[r.group]++;
    if (counts[r.group] <= LIMIT[r.group]) rows.push(r);
  }
  return { at: new Date().toISOString(), counts, rows };
}

/** He cleared a row. Done tasks are also marked seen, and an idea is set aside. Running work isn't stopped from here. */
export function clearRow(id: string): boolean {
  const row = islandRows().find((r) => r.id === id);
  if (!row) return false;
  if (row.group === "run") return false;
  const c = readCleared();
  c[id] = { at: new Date().toISOString(), sig: sig(row) };
  writeCleared(c);
  if (row.group === "done") {
    const n = Number(id.replace(/^done:/, ""));
    if (Number.isFinite(n)) markFinishedSeen([n]);
  }
  if (row.group === "idea") setIdea(id.replace(/^idea:/, ""), "dismissed");
  return true;
}
