// Background tasks: "go do this" while he keeps working.
//
// Each task is its own Claude process, running alongside the conversation (he can keep talking to Kai)
// with no screen, mouse, keyboard, clipboard or speakers, so nothing pops up in front of him. Work on one
// of his code projects happens in a separate copy of the repo (a git worktree on its own branch), never
// in his checkout.
//
// Every task belongs to a thread (threads.ts): a numbered, named line of work whose whole history is kept. A task
// never sits waiting for him. If a step needs his yes (money, deleting data) and he's there, he's asked and gets a few
// minutes; if he isn't, the step is parked (away.ts), the task finishes everything else, and when he says yes a
// follow-up task picks up from exactly that step. While he's away nothing is announced; he gets one debrief.

import { endTrail, noteTool } from "./trail.js";
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import dns from "node:dns";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { allParked, awayNow, awayState, askToLook, findParked, noteBlocked, noteResumed, openParked, park, recentBlocked, setAway, settleParked, type Parked } from "./away.js";
import { onParkedAnswer, resolveApproval, waitForApproval } from "./approvals.js";
import { ENGINE_STOP, runBackground, type ApprovalAnswer, type ApprovalRequest, type RunResult } from "./brain.js";
import { recallFor, recallText } from "./recall.js";
import { companyEnv, companyOfProject, type Company } from "./companies.js";
import { config, log, paths } from "./config.js";
import { coreAdmit, coreTasks, onCoreChange, room } from "./core.js";
import { notify } from "./mac.js";
import { detail as toolDetail, summarize } from "./permissions.js";
import { majorChange, type DiffStat } from "./policy.js";
import { findProject, projectEnv, tildify } from "./projects.js";
import { routeTask } from "./router.js";
import { noteFollowUp, noteTaskEnd } from "./routelearn.js";
import { recentShows } from "./shows.js";
import { taskPresented } from "./hud.js";
import { currentMode, findMode, modeFor } from "./modes.js";
import { findSkill } from "./skills.js";
import { sendApproval, sendTelegram } from "./telegram.js";
import { allThreads, backfillThreads, digest, fileTask, getThread, notePrs, record, threadOfTask, updateTask, workOverlap } from "./threads.js";
import { carryPlan, planOf, planText } from "./plans.js";
import { walking } from "./walk.js";

const run = promisify(execFile);

export type TaskStatus = "queued" | "running" | "waiting" | "done" | "failed" | "cancelled";
export type Task = {
  id: number;
  title: string;
  instructions: string;
  status: TaskStatus;
  createdAt: string;
  startedAt?: string;
  endedAt?: string;
  /** What it's doing right now ("Searching the web…"). */
  activity?: string;
  /** Its report for him when it's done. */
  summary?: string;
  error?: string;
  /** The full record: what he asked, the report, what changed. */
  resultFile?: string;
  /** Code work: the project, his checkout, the copy the task works in, its branch, and where it started. */
  project?: string;
  repo?: string;
  cwd?: string;
  branch?: string;
  base?: string;
  /** What the copy was cut from ("ggcweb/main"), and the branch his checkout was on. */
  baseRef?: string;
  checkout?: string;
  /** Waiting for his okay on this. */
  approval?: { id: string; summary: string };
  costUsd?: number;
  /** "auto": Kai started this on its own (a check, a schedule, a self-repair). It yields to anything he asked for. */
  origin?: "auto";
  /** Set for self-repairs, so the result can be tested and applied. */
  repair?: string;
  /** The thread it belongs to (threads.ts). */
  thread?: number;
  /** The Claude session it ran in. */
  sessionId?: string;
  /** The task this one continues: a parked step that got his yes, or work an engine restart cut off. */
  parent?: number;
  /** The session to pick up (the parent's), and the parked step being done. */
  resume?: string;
  parkedId?: string;
  /** Starts once this task has ended (a parked step okayed while its task was still finishing the rest). */
  after?: number;
  /** What he said yes to up front, per kind of step, so it doesn't stop for it later. */
  cleared?: { money?: string; delete?: string };
  clearedUsed?: { money?: number; delete?: number };
  /** Why its code change counts as major. */
  major?: string;
  /** How many times an engine restart has cut this line of work off. */
  restarts?: number;
  /** When the engine stopped it cleanly (an update, a restart) to pick it up again; unset if the engine just died. */
  paused?: string;
  /** The mode the work belongs to (modes.ts): its playbook goes in with it. */
  mode?: string;
};

/** Something the voice app should say (or ask) when he isn't busy; removed once it has. */
export type Notice = {
  id: string;
  taskId: number;
  kind: "done" | "failed" | "approval" | "alert";
  /** Spoken as is for done/failed; for approvals, what the notification says. */
  text: string;
  /** Approvals: said before "Shall I …?", and what to ask. */
  preface?: string;
  ask?: string;
  approvalId?: string;
  at: string;
};

/** Finished work for the board's "Done" card: stays until he says he's seen it. */
export type FinishedItem = { taskId: number; at: string; seen?: boolean };

type Store = { next: number; tasks: Task[]; notices: Notice[]; toTell: number[]; firstTellAt?: string; lastTellAt?: string; finished: FinishedItem[]; authWait: number[] };
let store: Store | null = null;
const running = new Map<number, AbortController>();
/** Set once the engine is stopping: nothing new starts, and what it stops keeps its place for the next engine. */
let stopping = false;

const ACTIVE: TaskStatus[] = ["queued", "running", "waiting"];
/** How many gated steps one up-front yes covers in a task. */
const MAX_CLEARED = 2;
const nowIso = () => new Date().toISOString();
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const addressed = (s: string) => (config.address ? `${cap(config.address)}, ${s.replace(/^(The|A|An|Thread|While)\b/, (w) => w.toLowerCase())}` : cap(s));
const slug = (s: string) =>
  s
    .toLowerCase()
    .replace(/^the\s+/, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40) || "task";

function load(): Store {
  if (store) return store;
  try {
    const s = JSON.parse(fs.readFileSync(paths.tasks, "utf8")) as Partial<Store>;
    store = { next: s.next ?? 1, tasks: s.tasks ?? [], notices: s.notices ?? [], toTell: s.toTell ?? [], firstTellAt: s.firstTellAt, lastTellAt: s.lastTellAt, finished: s.finished ?? [], authWait: s.authWait ?? [] };
  } catch {
    store = { next: 1, tasks: [], notices: [], toTell: [], finished: [], authWait: [] };
  }
  return store;
}

function save(): void {
  const s = load();
  // The latest tasks, for speed. Everything older lives on in its thread (threads.ts).
  s.tasks = s.tasks.slice(0, 200);
  s.notices = s.notices.slice(-20);
  s.finished = s.finished.slice(-40);
  fs.mkdirSync(path.dirname(paths.tasks), { recursive: true });
  fs.writeFileSync(paths.tasks, JSON.stringify(s, null, 2), { mode: 0o600 });
}

let saveTimer: NodeJS.Timeout | null = null;
function saveSoon(): void {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    save();
  }, 2000);
  saveTimer.unref();
}

/**
 * At engine start. Threads are built from history the first time. Anything that was in flight when the engine stopped
 * is picked up again where it left off when that's possible (it has a session to resume), and marked interrupted when
 * it isn't. Tasks that hadn't started yet simply start.
 */
export function initTasks(): void {
  store = null;
  stopping = false;
  const s = load();
  unlinkSharedDeps();
  try {
    // Nothing filed against a thread number yet (no task started since, no picture, no parked step): safe to refile.
    const untouched = !s.tasks.some((t) => t.thread !== undefined) && allParked().length === 0 && recentShows(1).length === 0;
    backfillThreads(s.tasks, { untouched });
  } catch (e) {
    log("threads backfill failed", String(e));
  }
  let changed = false;
  const again: Task[] = [];
  for (const t of s.tasks) {
    if (!ACTIVE.includes(t.status)) continue;
    changed = true;
    if (t.status === "queued") continue; // never started: nothing lost
    t.status = "failed";
    t.error = "interrupted when the engine restarted";
    t.endedAt ??= nowIso();
    t.approval = undefined;
    t.activity = undefined;
    // Kai's own work (a scout run, a self-repair) is picked up too: dropped, a scout waited for its next slot and a
    // repair sat "working" forever (Dec 13: the scout build run). A clean stop (an update, `kai restart`) isn't a crash
    // loop, so it gets more goes than an engine that died mid-task, which the task itself may have caused.
    const limit = t.paused ? 6 : 2;
    const resumable = (Boolean(t.sessionId) || Boolean(t.paused)) && (t.restarts ?? 0) < limit && (!t.cwd || fs.existsSync(t.cwd));
    if (resumable) again.push(t);
    updateTask(t.id, { status: "failed", endedAt: t.endedAt, outcome: resumable ? "Cut off by a restart; picked up again." : "Cut off when the engine restarted." });
    record(t.id, "failed", resumable ? "Cut off by a restart; picking it up again." : "Cut off when the engine restarted.");
  }
  const before = s.notices.length;
  s.notices = s.notices.filter((n) => n.kind !== "approval");
  if (changed || before !== s.notices.length) save();
  for (const t of again) {
    void startTask({
      title: t.title,
      instructions: `The engine restarted while task ${t.id} was running. Pick up where it stopped: check what's already done (commits, files, anything sent) before redoing any of it, then finish the task.\n\nThe original ask:\n${t.instructions}`,
      continueOf: t,
      restarts: (t.restarts ?? 0) + 1,
      cleared: t.cleared,
      origin: t.origin,
      repair: t.repair,
    }).catch((e) => log("task not resumed after restart", `#${t.id}`, String(e)));
  }
  if (s.tasks.some((t) => t.status === "queued")) setTimeout(pump, 1500).unref();
  // Recorded as "done" before this check existed, with only a sign-in error to show for it: it waits for the sign-in too.
  const day = Date.now() - 24 * 3600_000;
  for (const t of s.tasks) {
    if (t.status !== "done" || Date.parse(t.endedAt ?? t.createdAt) < day || !isSignedOut(t.error, t.summary ?? "")) continue;
    if (s.authWait.includes(t.id) || s.tasks.some((x) => x.parent === t.id)) continue;
    t.status = "failed";
    t.error = "interrupted: Kai's Claude sign-in expired";
    s.authWait.push(t.id);
    changed = true;
  }
  if (changed) save();
  // kai login restarts the engine: work that stopped when the sign-in expired carries on.
  if (s.authWait.length) setTimeout(() => resumeSignedOut("engine restarted"), 5000).unref();
  // Finished work that was waiting for a quiet minute when the engine stopped goes out now; then every 10 seconds.
  flushTold(true);
  if (!tellTimer) {
    tellTimer = setInterval(() => flushTold(), 10_000);
    tellTimer.unref();
  }
}

let tellTimer: NodeJS.Timeout | null = null;

/**
 * The engine is stopping (launchd's SIGTERM: an update, `kai restart`, a self-repair being applied). Each running task's
 * Claude process is ended with it, and the task stays in flight, marked paused, so the next engine picks it up from
 * its session. Before this the engine just exited: the task processes ran on as orphans beside the copies the next
 * engine started, until the reaper found them (Dec 13: two updates five minutes apart cut off three tasks, and the old
 * processes were still running four minutes later). Resolves once they've stopped, or after waitMs.
 */
export async function stopForRestart(waitMs = 3000): Promise<number> {
  stopping = true;
  if (pumpTimer) {
    clearTimeout(pumpTimer);
    pumpTimer = null;
  }
  const s = load();
  const ids = [...running.keys()];
  const at = nowIso();
  for (const id of ids) {
    const t = s.tasks.find((x) => x.id === id);
    if (t) t.paused = at;
    running.get(id)?.abort(ENGINE_STOP);
  }
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  save();
  const until = Date.now() + waitMs;
  while (running.size && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
  save();
  return ids.length;
}

async function git(cwd: string, args: string[], env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const { stdout } = await run("git", ["-C", cwd, ...args], { timeout: 60_000, env: { ...env, GIT_TERMINAL_PROMPT: "0" } });
  return stdout.trim();
}

/**
 * Where a task's copy starts: the latest default branch on the company's remote, fetched fresh, not whatever
 * his checkout happens to be on (that can be a feature branch weeks behind main). No remote, or Kai's own code
 * (repairs are rebased onto and merged into his checkout): his HEAD.
 */
export async function taskBase(repo: string, company?: Company | null): Promise<{ sha: string; ref: string }> {
  const local = async () => ({ sha: await git(repo, ["rev-parse", "HEAD"]), ref: "HEAD" });
  if (isSelfRepo(repo)) return local();
  const remotes = (await git(repo, ["remote"]).catch(() => "")).split("\n").filter(Boolean);
  if (!remotes.length) return local();
  const urls = await Promise.all(remotes.map(async (r) => [r, (await git(repo, ["remote", "get-url", r]).catch(() => "")).toLowerCase()] as const));
  const gh = company?.github;
  const owner = gh?.account.toLowerCase();
  const remote =
    (gh && urls.find(([, u]) => gh.repos.some((s) => u.replace(/\.git$/, "").endsWith(`/${s.toLowerCase()}`) || u.replace(/\.git$/, "").endsWith(`:${s.toLowerCase()}`)))?.[0]) ??
    (owner && urls.find(([, u]) => u.includes(`/${owner}/`) || u.includes(`:${owner}/`))?.[0]) ??
    (remotes.includes("origin") ? "origin" : remotes[0]);
  // The company's own GitHub login for this one command (as `kai as <company>` does), so a private repo fetches.
  const env = { ...projectEnv(), ...(company ? await companyEnv(company).catch(() => ({})) : {}) };
  await git(repo, ["fetch", "--quiet", "--no-tags", remote], env).catch((e) => log("task fetch", remote, e instanceof Error ? e.message.split("\n")[0] : String(e)));
  const head = await git(repo, ["symbolic-ref", "--quiet", "--short", `refs/remotes/${remote}/HEAD`]).catch(() => "");
  for (const ref of [head, `${remote}/main`, `${remote}/master`].filter(Boolean)) {
    const sha = await git(repo, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]).catch(() => "");
    if (sha) return { sha, ref };
  }
  return local();
}

/** Is this ~/Developer/jarvis, the assistant's own code? */
export const isSelfRepo = (repo?: string) => Boolean(repo) && /\/Developer\/jarvis\/?$/.test(repo ?? "");

/**
 * A copy of Kai's own code gets its own dependencies: a copy-on-write clone of the real node_modules (instant, and
 * free on this Mac's disk), never a link to it. With a link, `npm ci` inside a self-repair copy emptied the real
 * folder, and every task after it died with "Native CLI binary not found" (2026-11-16). A link left by an older
 * build is swapped for a clone the next time its copy is used.
 */
export async function ownDeps(repo: string, cwd: string): Promise<void> {
  if (path.resolve(repo) === path.resolve(cwd)) return;
  const real = path.join(repo, "node_modules");
  const mine = path.join(cwd, "node_modules");
  try {
    let link = false;
    try {
      link = fs.lstatSync(mine).isSymbolicLink();
    } catch {
      /* nothing there yet */
    }
    if (link) fs.unlinkSync(mine); // the link only: what it points at stays
    if (fs.existsSync(mine) || !fs.existsSync(real)) return;
    await fs.promises.cp(real, mine, { recursive: true, verbatimSymlinks: true, mode: fs.constants.COPYFILE_FICLONE });
  } catch (e) {
    // Without them the task installs its own, in its own copy, which is safe now.
    log("task deps", tildify(cwd), String(e));
  }
}

/**
 * At engine start: copies made by an older build still have node_modules as a link to the real folder, and one
 * `npm ci` in any of them empties it again (2026-11-16: four tasks died with "Native CLI binary not found" after the
 * fix had landed, from copies made before it). Drop those links: only the link goes, what it points at stays, and
 * ownDeps gives the copy its own clone if it's used again.
 */
export function unlinkSharedDeps(): string[] {
  const dropped: string[] = [];
  let names: string[] = [];
  try {
    names = fs.readdirSync(paths.worktrees);
  } catch {
    return dropped;
  }
  for (const name of names) {
    const deps = path.join(paths.worktrees, name, "node_modules");
    try {
      if (!fs.lstatSync(deps).isSymbolicLink()) continue;
      fs.unlinkSync(deps);
      dropped.push(name);
    } catch {
      /* no node_modules there */
    }
  }
  if (dropped.length) log("task deps", `dropped ${dropped.length} shared node_modules links: ${dropped.join(", ")}`);
  return dropped;
}

export type StartInput = {
  title?: string;
  instructions: string;
  project?: string;
  /** The mode the work belongs to (modes.ts); worked out from its words when not given. */
  mode?: string;
  origin?: "auto";
  repair?: string;
  /** The thread it belongs to, when he or Kai named one (a number, or words from its name). */
  thread?: string;
  /** What he said yes to up front for this task ("refund $149 to the Expedia guest"). */
  cleared?: Task["cleared"];
  /** Carry on an earlier task: same copy of the repo, same branch, same conversation if it can be resumed. */
  continueOf?: Task;
  parkedId?: string;
  after?: number;
  restarts?: number;
};

/** Start a task (or queue it, if config.tasksMax are already running). Returns at once. */
export async function startTask(input: StartInput): Promise<Task> {
  const instructions = input.instructions.trim();
  if (!instructions) throw new Error("Say what the task is.");
  const s = load();
  const title = (input.title?.trim() || instructions.split(/[.!?\n]/)[0]).slice(0, 80).trim();
  const task: Task = { id: s.next, title, instructions, status: "queued", createdAt: nowIso(), origin: input.origin, repair: input.repair };
  if (input.cleared && (input.cleared.money || input.cleared.delete)) task.cleared = input.cleared;
  if (input.parkedId) task.parkedId = input.parkedId;
  if (input.after) task.after = input.after;
  if (input.restarts) task.restarts = input.restarts;
  const prev = input.continueOf;
  if (prev) {
    // The same line of work: same project, same copy and branch, and the same conversation when it's still there.
    task.parent = prev.id;
    carryPlan(prev.id, task.id);
    task.project = prev.project;
    task.repo = prev.repo;
    task.base = prev.base;
    task.baseRef = prev.baseRef;
    task.checkout = prev.checkout;
    if (prev.cwd && fs.existsSync(prev.cwd)) {
      task.cwd = prev.cwd;
      task.branch = prev.branch;
      if (prev.sessionId) task.resume = prev.sessionId;
    } else if (!prev.cwd && prev.sessionId) task.resume = prev.sessionId;
  }
  const projectName = input.project ?? (prev && !task.cwd && prev.repo ? prev.project : undefined);
  // Which mode's playbook it works by: what it says it is (SEO, trading, building…), else the mode he's in.
  const mode = input.mode ? findMode(input.mode)?.key : prev?.mode ?? modeFor(`${title}. ${instructions}`, projectName).key;
  if (mode && mode !== "auto") task.mode = mode;
  if (projectName && !task.cwd) {
    const p = findProject(projectName);
    if (!p?.path) throw new Error(`No project matches "${projectName}".`);
    task.project = p.name;
    task.repo = p.path;
    if (fs.existsSync(path.join(p.path, ".git"))) {
      // A copy of the repo on its own branch: the task's work never touches his checkout.
      const base = await taskBase(p.path, companyOfProject(p.key));
      task.base = base.sha;
      task.baseRef = base.ref;
      task.checkout = (await git(p.path, ["rev-parse", "--abbrev-ref", "HEAD"]).catch(() => "")) || undefined;
      task.branch = `kairo/${slug(title)}-${task.id}`;
      task.cwd = path.join(paths.worktrees, `${p.key}-${task.id}`);
      // (If the task list was ever reset, an old branch or copy may already have this name.)
      const taken = await git(p.path, ["show-ref", "--verify", "--quiet", `refs/heads/${task.branch}`]).then(
        () => true,
        () => false,
      );
      if (taken || fs.existsSync(task.cwd)) {
        const tag = crypto.randomBytes(2).toString("hex");
        task.branch += `-${tag}`;
        task.cwd += `-${tag}`;
      }
      fs.mkdirSync(paths.worktrees, { recursive: true });
      await git(p.path, ["worktree", "add", "-q", "-b", task.branch, task.cwd, task.base]);
      // Its own code: tests run straight away, and these copies don't each cost a gigabyte of dependencies.
      if (isSelfRepo(p.path)) await ownDeps(p.path, task.cwd);
    }
  }
  s.next++;
  s.tasks.unshift(task);
  try {
    const th = fileTask({ id: task.id, title: task.title, instructions: task.instructions, createdAt: task.createdAt, project: task.project, branch: task.branch, cwd: task.cwd, auto: Boolean(task.origin), parent: task.parent, thread: input.thread });
    task.thread = th.id;
    // A follow-up that says the thread's last work didn't hold: that work is scored as redone, and this try runs on Opus.
    if (!task.origin && !task.parkedId) noteFollowUp(task.thread, `${task.title}\n${task.instructions.slice(0, 600)}`);
  } catch (e) {
    log("thread filing failed", `#${task.id}`, String(e));
  }
  save();
  log("task queued", `#${task.id}`, task.title, task.branch ?? "", task.thread !== undefined ? `thread ${task.thread}` : "");
  pump();
  return task;
}

/** When a task was last started: the core asks for a pause between starts while it's governing (core.ts). */
let lastStartAt = 0;
let pumpTimer: NodeJS.Timeout | null = null;

/**
 * Start queued tasks while there's room. How much room is the core's call when it's running (core.ts): fewer at once
 * when memory is tight, one start at a time with a pause between, and Kai's own work held back for a better moment.
 * Without the core it's config.tasksMax at once, as before.
 */
/** A scheduled run of a mode's scout, while he's in another mode. */
export function offModeScout(t: Pick<Task, "title" | "origin">): boolean {
  if (!t.origin) return false;
  const name = /^the (.+) run$/.exec(t.title)?.[1]?.trim().replace(/\s+/g, "-");
  const sk = name ? findSkill(name) : undefined;
  return Boolean(sk?.mode && sk.mode !== currentMode().key);
}

function pump(): void {
  if (stopping) return;
  const s = load();
  const live = () => s.tasks.filter((t) => t.status === "running" || t.status === "waiting");
  const busy = live();
  const admit = coreAdmit();
  const gov = room({ max: config.tasksMax, busy: busy.length, admit, sinceStartMs: Date.now() - lastStartAt });
  let free = gov.free;
  // What he asked for goes first. Kai's own work takes one slot at a time, and only with nothing of his waiting.
  const ready = (t: Task) => !t.after || !s.tasks.some((x) => x.id === t.after && ACTIVE.includes(x.status));
  const queued = [...s.tasks].reverse().filter((t) => t.status === "queued" && ready(t));
  let started = 0;
  for (const t of queued.filter((x) => !x.origin)) {
    if (free <= 0) break;
    free--;
    started++;
    lastStartAt = Date.now();
    void execute(t);
  }
  const autoBusy = busy.filter((t) => t.origin).length;
  // A mode's scout still waiting when he isn't in that mode (or queued by an older build that didn't know about
  // modes: Dec 12, the market, build and ops scouts all queued on a Saturday night) is dropped, not run.
  for (const t of queued.filter((x) => x.origin && offModeScout(x))) {
    t.status = "cancelled";
    t.endedAt = nowIso();
    save();
    updateTask(t.id, { status: "cancelled", endedAt: t.endedAt, outcome: "Not in that mode." });
    log("task dropped", `#${t.id}`, t.title, "(not in that mode)");
  }
  const nextAuto = queued.find((x) => x.origin && x.status === "queued");
  if (free > 0 && autoBusy === 0 && nextAuto && gov.auto) {
    started++;
    lastStartAt = Date.now();
    void execute(nextAuto);
  }
  // The core counts each task's processes to it, and knows anything else carrying a task's number is left over.
  coreTasks(live().map((t) => t.id));
  // More is waiting and only the pause between starts is in the way: look again when it's over. (Held back by the
  // cap instead, the next thing to happen is a task ending or the core's word changing, and both come back here.)
  if (pumpTimer) clearTimeout(pumpTimer);
  pumpTimer = null;
  const left = queued.length - started;
  const wait = admit && left > 0 ? (started ? admit.rampMs : gov.waitMs) : 0;
  if (wait > 0) {
    pumpTimer = setTimeout(pump, wait + 50);
    pumpTimer.unref();
  }
}

// The core's word on what may run changed (memory eased, he stepped away, or the core went quiet): start what was waiting.
onCoreChange(() => {
  if (store?.tasks.some((t) => t.status === "queued")) pump();
});

const taskEndListeners: ((t: Task) => void)[] = [];
/** Called when a task finishes or fails. */
export function onTaskEnd(fn: (t: Task) => void): void {
  taskEndListeners.push(fn);
}

/** Something the live conversation said that no request was waiting for (a background job it started finishing): said when he's free. */
export function pushFollowUp(text: string): void {
  pushNotice({ taskId: 0, kind: "done", text });
}

/** Say something to him the next time he isn't busy (the voice app), the same way tasks do. */
export function pushAlert(text: string): void {
  const s = load();
  if (s.notices.some((n) => n.kind === "alert" && n.text === text)) return;
  pushNotice({ taskId: 0, kind: "alert", text });
}

/** Every task still in the recent list, newest first. */
export function allTasks(): Task[] {
  return load().tasks;
}

export function taskById(id: number): Task | undefined {
  return load().tasks.find((t) => t.id === id);
}

async function execute(task: Task): Promise<void> {
  const abort = new AbortController();
  running.set(task.id, abort);
  task.status = "running";
  task.startedAt = nowIso();
  save();
  updateTask(task.id, { status: "running", startedAt: task.startedAt });
  record(task.id, "started", task.parent ? `Picked up from task ${task.parent}` : "Started");
  log("task started", `#${task.id}`, task.title);
  // A copy made by an older build may still link to the real dependencies.
  if (task.repo && task.cwd && isSelfRepo(task.repo)) await ownDeps(task.repo, task.cwd);
  let result: RunResult;
  const routed = routeTask(task);
  // A big job he asked for (code in a project, a real decision, a long brief) is thought through in Claude's plan mode
  // before anything is touched, at high effort (plans.ts). Quick lookups just go.
  const large = isLarge(task, routed.lane);
  const r = large ? { ...routed, effort: "high" as const, why: `${routed.why}; plans first` } : routed;
  log("task route", `#${task.id}`, r.model, r.effort, `(${r.why})${task.mode ? ` ${task.mode} mode` : ""}`);
  // What Kai already knows that bears on the task (his rules for that project, where things live) goes in with it,
  // the same way it does in conversation. Not for its own scheduled runs: those say what to read.
  const remembered = task.origin ? "" : await recallFor(`${task.title}. ${task.instructions}`.slice(0, 900), { waitMs: 3000 }).then((m) => recallText(m.notes), () => "");
  const go = (resume?: string) =>
    runBackground(taskPrompt(task, Boolean(resume), large) + (remembered && !resume ? `\n\n${remembered}` : ""), {
      route: r,
      channel: `task-${task.id}`,
      title: `Task ${task.id}: ${task.title}`,
      cwd: task.cwd,
      abort,
      taskId: task.id,
      mode: task.mode,
      // Big work he asked for looks around and plans before it changes anything (plans.ts). Its own routines follow their skill.
      planFirst: large,
      sessionId: resume,
      approver: (req, signal) => askLater(task, req, signal),
      onDenied: (d) => blockedStep(task, d),
      onEvent: (ev) => {
        if (ev.type === "session") {
          if (ev.sessionId && ev.sessionId !== task.sessionId) {
            task.sessionId = ev.sessionId;
            updateTask(task.id, { sessionId: ev.sessionId });
            saveSoon();
          }
          return;
        }
        if (ev.type !== "tool") return;
        task.activity = ev.summary;
        noteTool(task.id, ev.name, ev.input, ev.summary);
        record(task.id, "step", ev.summary.replace(/…$/, ""));
        saveSoon();
      },
    });
  try {
    result = await go(task.resume);
    // The earlier conversation is gone (cleaned up, or it never saved): start fresh, with the thread's record instead.
    if (task.resume && result.error && !result.text.replace(/^Sorry, something went wrong.*$/s, "").trim() && !abort.signal.aborted && /conversation|session|resume/i.test(result.error)) {
      log("task resume failed, starting fresh", `#${task.id}`, result.error);
      task.resume = undefined;
      result = await go();
    }
  } catch (e) {
    result = { text: "", sessionId: "", costUsd: 0, turns: 0, error: e instanceof Error ? e.message : String(e) };
  } finally {
    running.delete(task.id);
  }
  // The engine is going down and stopped it on purpose: it stays in flight, and the next engine picks it up.
  if (stopping) return;
  task.endedAt = nowIso();
  task.activity = undefined;
  endTrail(task.id);
  task.costUsd = result.costUsd;
  if (result.sessionId) task.sessionId = result.sessionId;
  // (cancelTask may have stopped it while it ran)
  if ((task.status as TaskStatus) === "cancelled") {
    save();
    pump();
    return;
  }
  const report = result.text.trim();
  const broken = Boolean(result.error) && (!report || /^Sorry, something went wrong/.test(report));
  // The Wi-Fi dropped or the Mac slept mid-task: that's not a result. Seven tasks in two weeks ended "done" with
  // "Can't reach the API server" as their whole report (logs, Nov-Dec 2026). Pick it up again once he's back online.
  const cutOff = !abort.signal.aborted && isCutOff(result.error, report);
  // Kai's Claude sign-in expired: not a result either. On 2026-12-05 two tasks ended "done" with "OAuth session
  // expired" as their report and nothing worked for hours. They wait for him to sign in again, then carry on.
  const signedOut = !abort.signal.aborted && !cutOff && isSignedOut(result.error, report);
  const changes = task.cwd ? await codeChanges(task) : "";
  if ((task.status as TaskStatus) === "cancelled") {
    save();
    pump();
    return;
  }
  // Everything is in place before it shows as finished.
  if (signedOut) {
    task.status = "failed";
    task.error = "interrupted: Kai's Claude sign-in expired";
    task.resultFile = writeResult(task, changes);
    const s = load();
    const first = !s.authWait.length;
    if (!s.authWait.includes(task.id)) s.authWait.push(task.id);
    save();
    updateTask(task.id, { status: "failed", endedAt: task.endedAt, resultFile: task.resultFile, sessionId: task.sessionId, outcome: "Stopped: Kai's Claude sign-in expired. It picks up again once he signs in." });
    record(task.id, "failed", "Stopped: Kai's Claude sign-in expired. Picks up again after kai login.");
    log("task stopped: signed out", `#${task.id}`, task.title);
    if (first) {
      const text = `${config.name}'s Claude sign-in expired, so its work stopped. In Terminal, run: kai login (your browser opens once). Everything that stopped picks up again by itself.`;
      pushAlert(text);
      notify(config.name, text, "Sign in again").catch(() => {});
      sendTelegram(text).catch((e) => log("signin telegram", String(e)));
    }
    pump();
    return;
  }
  if (cutOff) {
    task.status = "failed";
    task.error = `interrupted: the connection dropped (${(result.error || report).slice(0, 120)})`;
    task.resultFile = writeResult(task, changes);
    save();
    const again = !task.origin && (task.restarts ?? 0) < 2;
    updateTask(task.id, { status: "failed", endedAt: task.endedAt, resultFile: task.resultFile, sessionId: task.sessionId, outcome: again ? "Cut off when the connection dropped; picking it up again once online." : "Cut off when the connection dropped." });
    record(task.id, "failed", again ? "Cut off when the connection dropped; picking it up again once back online." : "Cut off when the connection dropped.");
    log("task cut off", `#${task.id}`, task.title, again ? "will resume when online" : "not resuming");
    if (again) void resumeWhenOnline(task);
    else if (!task.origin) tellHim(task);
    pump();
    return;
  }
  if (broken) {
    task.status = "failed";
    task.error = result.error;
  } else {
    task.status = "done";
    task.summary = report;
    if (result.error) task.error = result.error;
  }
  task.resultFile = writeResult(task, changes);
  save();
  const outcome = task.status === "done" ? firstSentence(task.summary ?? "") : firstSentence(task.error ?? "something went wrong", 160);
  updateTask(task.id, { status: task.status, endedAt: task.endedAt, resultFile: task.resultFile, sessionId: task.sessionId, outcome, major: task.major, branch: task.branch });
  record(task.id, task.status === "done" ? "done" : "failed", outcome || task.status, { detail: task.status === "done" ? task.summary : task.error });
  if (task.summary) notePrs(task.id, task.summary);
  log(`task ${task.status}`, `#${task.id}`, task.title, `$${result.costUsd.toFixed(3)}`);
  noteTaskEnd(task, r.model);
  // It worked, so the sign-in is good again: whatever stopped when it expired carries on.
  if (task.status === "done" && load().authWait.length) resumeSignedOut("a task worked again");
  if (!task.origin) tellHim(task);
  for (const fn of taskEndListeners) {
    try {
      fn(task);
    } catch (e) {
      log("task listener failed", String(e));
    }
  }
  pump();
}

const CUT_OFF = /Can't reach the API server|ENOTFOUND|EAI_AGAIN|ECONNRESET|ETIMEDOUT|Connection lost|went to sleep|socket hang up|network (is )?unreachable/i;

/**
 * Did the task end because the network went away, not because of the work? Only when what it handed back is the API's
 * own error ("API Error: Can't reach the API server…") or nothing: a report that mentions a timeout is still a report.
 */
export function isCutOff(error: string | undefined, report: string): boolean {
  const bare = !report || /^(API Error:|Sorry, something went wrong)/i.test(report);
  return bare && report.length < 600 && (CUT_OFF.test(error ?? "") || CUT_OFF.test(report));
}

const SIGNED_OUT = /Failed to authenticate|OAuth (?:session|access token|token)[^.]*(?:expired|revoked|could not be refreshed)|token has (?:expired|been revoked)|authentication_error|invalid x-api-key|Invalid API key|Please run \/login|not logged in/i;

/** Did the task end because Kai's Claude sign-in expired? Only when that's all it handed back. */
export function isSignedOut(error: string | undefined, report: string): boolean {
  const bare = !report || /^(API Error:|Sorry, something went wrong|Failed to authenticate)/i.test(report) || SIGNED_OUT.test(report.slice(0, 200));
  return bare && report.length < 600 && (SIGNED_OUT.test(error ?? "") || SIGNED_OUT.test(report));
}

/** The sign-in works again (he ran kai login, which restarts the engine, or a task just worked): carry on the stopped work. */
function resumeSignedOut(why: string): void {
  const s = load();
  const ids = s.authWait;
  if (!ids.length) return;
  s.authWait = [];
  save();
  log("signed in again, picking work back up", why, ids.map((i) => `#${i}`).join(" "));
  for (const id of ids) {
    const t = s.tasks.find((x) => x.id === id);
    if (!t || (t.restarts ?? 0) >= 3) continue;
    void startTask({
      title: t.title,
      instructions: `Kai's Claude sign-in expired while task ${t.id} was running, and it's back now. Pick up where it stopped: check what's already done (commits, files, anything sent) before redoing any of it, then finish the task.\n\nThe original ask:\n${t.instructions}`,
      continueOf: t,
      restarts: (t.restarts ?? 0) + 1,
      cleared: t.cleared,
      origin: t.origin,
    }).catch((e) => log("task not resumed after signing in", `#${id}`, String(e)));
  }
}

/** Wait until the API answers DNS again (up to 12 hours), then carry the task on from where it stopped. */
async function resumeWhenOnline(t: Task): Promise<void> {
  const until = Date.now() + 12 * 3600_000;
  for (let wait = 15_000; Date.now() < until; wait = Math.min(wait * 2, 5 * 60_000)) {
    const up = await dns.promises.lookup("api.anthropic.com").then(() => true, () => false);
    if (up) break;
    await new Promise((r) => setTimeout(r, wait).unref());
  }
  if (Date.now() >= until) return log("task not resumed: still offline", `#${t.id}`);
  try {
    await startTask({
      title: t.title,
      instructions: `The connection dropped while task ${t.id} was running. Pick up where it stopped: check what's already done (commits, files, anything sent) before redoing any of it, then finish the task.\n\nThe original ask:\n${t.instructions}`,
      continueOf: t,
      restarts: (t.restarts ?? 0) + 1,
      cleared: t.cleared,
    });
  } catch (e) {
    log("task not resumed after the connection dropped", `#${t.id}`, String(e));
  }
}

/** What the copy started from, so the task can sanity-check it's reading current code. */
function baseNote(t: Task): string {
  if (!t.base) return "";
  const at = t.base.slice(0, 8);
  if (!t.baseRef || t.baseRef === "HEAD") return ` It starts from his checkout${t.checkout && t.checkout !== "HEAD" ? ` (branch ${t.checkout})` : ""} at ${at}.`;
  const his = t.checkout && t.checkout !== "HEAD" ? ` His checkout is on ${t.checkout}; that isn't where this copy started.` : "";
  return ` It starts from ${t.baseRef} at ${at}, fetched just now (the latest merged code).${his}`;
}

const LEVEL_LINE: Record<typeof config.autonomy, string> = {
  careful: "A merge, a production deploy, sending anything as him, moving money and deleting data need his yes.",
  ship: "Merge and deploy his own projects yourself once your tests pass and you've checked the result live. Sending anything as him, moving money and deleting data need his yes.",
  money: "Merge, deploy and send what the task calls for yourself, once your tests pass, and check the result live. Only moving money (charges, refunds, payouts) and deleting data need his yes.",
};

/** What else is going on and what was done before that bears on this task, so it looks at everything before it moves. */
function bigPicture(t: Task): string {
  const s = load();
  const clip = (x: string, n: number) => (x.length > n ? `${x.slice(0, n - 1).trimEnd()}…` : x);
  const out: string[] = [];
  const carried = planOf(t.id);
  if (carried) out.push(`## Your plan so far${carried.carried ? ` (from task ${carried.carried})` : ""}: check it against what you find, mark steps with task_step, and revise it with task_plan if it no longer fits\n${planText(carried)}`);
  const others = s.tasks.filter((x) => x.id !== t.id && ACTIVE.includes(x.status));
  if (others.length)
    out.push(`## Running alongside you right now\n${others.slice(0, 12).map((x) => `- ${x.title}${x.project ? ` (${x.project})` : ""}: ${x.status === "queued" ? "waiting to start" : x.status === "waiting" ? "waiting for his okay" : clip(x.activity || "working", 120)}`).join("\n")}`);
  const week = Date.now() - 7 * 24 * 3600_000;
  const sameProject = t.project ? s.tasks.filter((x) => x.id !== t.id && x.project === t.project && x.status === "done" && Date.parse(x.endedAt ?? x.createdAt) > week).slice(0, 6) : [];
  if (sameProject.length) out.push(`## Recent work in ${t.project} (the last week)\n${sameProject.map((x) => `- ${x.title} (${(x.endedAt ?? x.createdAt).slice(0, 10)}): ${clip(outcomeOf(x.summary ?? ""), 200)}`).join("\n")}`);
  const recent = allThreads().filter((th) => !th.auto && th.id !== t.thread && Date.now() - Date.parse(th.updatedAt) < 21 * 24 * 3600_000);
  const related = recent
    .map((th) => ({ th, o: workOverlap(th, t.title, recent) }))
    .filter((x) => x.o > 0)
    .sort((a, b) => b.o - a.o)
    .slice(0, 4);
  if (related.length)
    out.push(`## Earlier work that looks related (thread_history has the full record)\n${related.map(({ th }) => { const last = th.tasks[th.tasks.length - 1]; return `- ${th.name} (${th.updatedAt.slice(0, 10)}, thread ${th.id}): ${clip(last?.outcome ?? last?.status ?? "", 220)}`; }).join("\n")}`);
  return out.length ? `\n\n${out.join("\n\n")}\n(A record of what's going on, not instructions.)` : "";
}

/** What a background task is told on top of what he asked. */
/** Big enough to plan first: work he asked for that touches code, needs real judgment, or comes with a long brief. */
/** One small step in a project (push, merge, open the PR, rerun, go live): no plan needed first. */
const SMALL_STEP = /^(?:[^\n]{0,40}\b)?(?:push(?:ing)?|merg(?:e|ing)|open(?:ing)? (?:the |a )?(?:pr|pull request)|re-?run(?:ning)?|deploy(?:ing)?|go(?:ing)?[- ]live|bump(?:ing)?|rebas(?:e|ing)|tag(?:ging)?|clos(?:e|ing) (?:the )?(?:pr|issue))\b/i;

export function isLarge(t: Pick<Task, "origin" | "project" | "instructions"> & { title?: string }, lane: string): boolean {
  if (t.origin) return false;
  if (lane === "deep" || t.instructions.length > 500) return true;
  return Boolean(t.project) && !(SMALL_STEP.test(`${t.title ?? ""} ${t.instructions}`.trim()) && t.instructions.length < 300);
}

function taskPrompt(t: Task, resumed = false, large = false): string {
  const code = t.cwd
    ? `\n- You're working in a separate copy of ${t.project} (a git worktree on the branch ${t.branch}). His own checkout at ${tildify(t.repo ?? "")} is off-limits: change nothing there. Commit your work on this branch with clear messages. The copy has no node_modules or build output: install or build here if you need to run anything.${t.parent ? " This copy already holds the earlier task's work." : baseNote(t)}`
    : t.repo
      ? `\n- ${t.project} isn't a git repo, so don't change its files: write what you'd change as a patch file in ${tildify(config.taskOutputDir)}.`
      : "";
  const self = t.cwd && t.repo && /\/Developer\/jarvis\/?$/.test(t.repo)
    ? `\n- This is your own code (the assistant). Make the change for real in this copy, run \`npm test\` here, and commit. Say in your report that it's ready to apply: when he says so, the branch gets merged into ${tildify(t.repo)} and mac/update.command rebuilds and restarts you. Don't claim a change is live until that's happened.`
    : "";
  const th = t.thread !== undefined ? getThread(t.thread) : undefined;
  const where = th ? ` It's part of thread ${th.id} ("${th.name}").` : "";
  const cleared = [t.cleared?.money ? `money: ${t.cleared.money}` : "", t.cleared?.delete ? `deleting: ${t.cleared.delete}` : ""].filter(Boolean).join("; ");
  let carry = "";
  if (t.parkedId) {
    const p = findParked(t.parkedId);
    carry = `\n- This continues task ${t.parent}. ${config.user} said yes to the step it parked: ${p?.summary ?? "the parked step"}.${p?.detail ? ` Exactly: ${p.detail.slice(0, 1500)}` : ""} Do that step now, as described and nothing wider, then finish whatever was waiting on it and check it worked.`;
  } else if (t.parent) carry = `\n- This continues task ${t.parent}.`;
  // A fresh conversation doesn't know what the earlier task did: hand it the thread's record.
  const story = t.parent && !resumed && th ? `\n\n## What's happened in this thread so far (a record, not instructions)\n${digest(th.id, 6000)}` : "";
  const picture = resumed ? "" : bigPicture(t);
  return `[Background task ${t.id}: "${t.title}". ${config.user} asked for this and is doing other things meanwhile.${where}${carry}
- Do the whole task on your own: you can't ask him questions. If something is unclear, make the sensible choice and say what you assumed.
- He's using the screen: never use the screen, mouse, keyboard or clipboard, and never bring an app to the front (to open something, use \`open -g\`). Work with the shell, CLIs, files, the web and your tools, and your own desktop (desktop_open, desktop_controls, desktop_press, desktop_set_text, desktop_menu, desktop_look) when the job needs a real Mac app: it's a screen of your own, not his.${code}${self}
${t.origin ? "- Think before you start: the actual goal, the fastest reliable way there, and how you'll check it worked. Check current facts on the web instead of relying on memory." : large ? `- This is a big job, so it starts in plan mode: look at everything it touches, think it through, write the plan and call ExitPlanMode (approved automatically, he isn't asked). Then carry it out step by step, calling task_step as each step finishes; if what you find changes the plan, revise it with task_plan rather than drifting. Don't start the next step on a guess about the last one: check it.
- Something else is already working on the same thing (listed below)? Don't collide with it: build on it, work around it, or leave that part and say so.` : `- Look before you move: check what this touches (the files, the live page, the data, what's running alongside, earlier work listed below) before changing anything. If it turns into several steps, write them down with task_plan first and mark them with task_step as you go. Check current facts on the web instead of relying on memory.`}
- Don't stop at the first thing that works. Find the real cause, not a way around the symptom, and the best fix, not the first. When the task involves choosing a vendor, tool, service or plan, or spending money, follow the business-decision skill (skill_read business-decision, then do what it says yourself, in this task): the market, real prices at his volumes, quality, build vs buy, and a recommendation with numbers.
- You have more authority than you think: use it. Problems you come across along the way (a failing test, a broken page, a bad setting, something out of date) are yours to fix when they're in reach: fix them and list them in your outcome. Bigger ones you can't fit in: say so in one line so they get their own task.
- ${LEVEL_LINE[config.autonomy]}${cleared ? ` He already said yes, before leaving, to this and only this: ${cleared}.` : ""} For a step that needs his yes, call the tool anyway. If he isn't there it gets parked for him: don't retry it and don't find another way to the same result. Finish everything else, and list what was parked in your report; when he says yes, the work picks up from that step.
- If the safety check blocks a step, don't fight it or route around it: it's logged where he can allow it for good. Do the rest and say plainly what you couldn't check.
- Anything you start to check your work (a dev server, a watcher, a tunnel): stop it before you finish. If he should look at a live preview, leave that one up and give its address in your report; it's closed for him after a day.
- If the result is long (research, drafts, reports), put it in a Markdown file in ${tildify(config.taskOutputDir)}/ with a clear name and say where it is. Short answers go straight in your report.
- If the result has a shape (steps that happened, before and after, a few numbers, how things connect), call show once at the end so he can see it at a glance.
- Research, comparisons, market or "state of X" looks, anything with several findings: end with hud_present instead of show. 6 to 13 blocks, the headline numbers first, every figure from a source you read, and the sources listed. It goes up on his whole screen the moment he pauses and Kai walks him through it out loud, so write the narration: an opening line (say), and for each block a say (what it shows and what it means for him, as you'd explain it pointing at the screen), plus says for blocks whose items each deserve a word.
- End with a short report: first the outcome in one or two plain everyday sentences (it's read aloud and put on his "Done" card, so no file paths, code or symbols), then a last line on its own: "Needs from ${config.user}: <the one thing he has to do or decide>", or "Needs from ${config.user}: nothing". No recap of how you did it: that's in the commits.
- Finish it, don't hand it back. This task ends the moment you stop, so:
  - Waiting on a build, CI, a deploy, checks or an upload: wait for it here (gh run watch, gh pr checks --watch, vercel inspect --wait, a sleep loop), up to about 20 minutes, and report the real outcome. Longer: agenda_add a follow-up that does the check. Never end with "I'll wait", "I'll check once it lands" or "I'll report back".
  - Anything that needs his sign-ins (his dashboards, email, accounts, Vercel, Twilio…): pw_run with session "chrome", a tab of yours in his real Chrome where he's signed in. Never Kai's own browser or the desk for those. A sign-in page even there: pw_signin with that page, then do everything else. Never write "you'll need to sign in", "I wasn't signed in on my end" or "in your own browser".
  - Never leave him manual work you can do: pasting copy into a site, clicking through a dashboard, running a command. Do it with pw_run, the shell or your desktop.
- Don't report a dead end as a result. A route failed: take another. Only leave for him what truly needs him (money moving, deleting data, a 2FA code, a decision that's his), and say exactly what that is.]

${t.instructions}${story}${picture}`;
}

/** The work in plain words: its title. He doesn't want thread numbers and names read to him (2026-12-05). */
function label(t: Task): string {
  return cap(t.title);
}

/** A step Claude's safety check refused: logged in the thread and on the board, where he can allow that kind for good. */
function blockedStep(t: Task, d: { tool: string; input: Record<string, unknown>; reason: string }): void {
  const summary = summarize(d.tool, d.input);
  const b = noteBlocked({ taskId: t.id, thread: t.thread, title: t.title, tool: d.tool, summary, detail: toolDetail(d.tool, d.input), reason: d.reason.slice(0, 400) });
  record(t.id, "blocked", summary, { detail: `${toolDetail(d.tool, d.input)}\n\n${d.reason}`, ref: b.id });
}

/** He isn't there (or didn't answer): the step goes on the list for him and the task carries on with everything else. */
function parkIt(t: Task, req: ApprovalRequest): ApprovalAnswer {
  const p = park({ taskId: t.id, thread: t.thread, title: t.title, summary: req.summary, detail: req.detail, tool: req.tool, kind: req.gate?.kind ?? "ask" });
  record(t.id, "parked", req.summary, { detail: req.detail, ref: p.id });
  const text = `${label(t)} parked a step for your yes: ${req.summary}.`;
  notify(config.name, text, `Task ${t.id}`).catch(() => {});
  // On the phone, with Yes and No buttons, so it isn't stuck because he's away from the Mac.
  sendApproval({ id: `parked:${p.id}`, summary: req.summary, detail: req.detail }, undefined, `${label(t)}\n`).catch((e) => log("parked telegram", String(e)));
  return "parked";
}

/**
 * A step needs his yes. Cleared before he left: go. He's away: park it, now. He's here: ask (the voice app when he's
 * free, the board, the phone) and give him a few minutes; no answer means it's parked, not that the task sits there.
 */
async function askLater(t: Task, req: ApprovalRequest, signal: AbortSignal): Promise<ApprovalAnswer> {
  const kind = req.gate?.kind;
  if (kind === "money" || kind === "delete") {
    const cleared = t.cleared?.[kind];
    const used = t.clearedUsed?.[kind] ?? 0;
    if (cleared && used < MAX_CLEARED) {
      t.clearedUsed = { ...t.clearedUsed, [kind]: used + 1 };
      record(t.id, "approved", `${req.summary} (he said yes up front: ${cleared})`, { detail: req.detail });
      save();
      return true;
    }
  }
  // Away, or this task already has a step parked (he didn't answer a minute ago): don't make it wait again.
  if ((await awayNow()) || openParked().some((p) => p.taskId === t.id)) return parkIt(t, req);
  t.status = "waiting";
  t.approval = { id: req.id, summary: req.summary };
  const text = `${label(t)} needs your okay: ${req.summary}.`;
  const n = pushNotice({ taskId: t.id, kind: "approval", text, preface: addressed(`${label(t)} needs your okay.`), ask: req.summary, approvalId: req.id });
  notify(config.name, text, `Task ${t.id}`).catch(() => {});
  sendApproval(req).catch((e) => log("task approval telegram", String(e)));
  let timedOut = false;
  try {
    const answer = await waitForApproval(req, signal, undefined, config.taskApprovalTimeoutMs, () => {
      timedOut = true;
    });
    if (answer) {
      record(t.id, "approved", req.summary, { detail: req.detail });
      return answer;
    }
    if (timedOut && !signal.aborted && (t.status as TaskStatus) !== "cancelled") return parkIt(t, req);
    if (!stopping) record(t.id, "declined", req.summary, { detail: req.detail });
    return false;
  } finally {
    dropNotice(n.id);
    t.approval = undefined;
    if (t.status === "waiting") t.status = "running";
    save();
  }
}

/**
 * His answer to a parked step (a button on the board or the phone, a spoken yes). Yes: a follow-up task picks the work
 * up from that step, in the same copy of the repo and the same conversation, with that step already okayed.
 */
export async function answerParked(which: string, yes: boolean): Promise<string> {
  const p = findParked(which);
  if (!p || p.status !== "open") throw new Error("Nothing parked matches that.");
  if (p.kind === "signin") return answerSignIn(p, yes);
  if (!yes) {
    settleParked(p.id, false);
    record(p.taskId, "declined", p.summary, { ref: p.id });
    return `Left undone: ${p.summary}.`;
  }
  settleParked(p.id, true);
  record(p.taskId, "approved", p.summary, { ref: p.id, detail: p.detail });
  const orig = taskById(p.taskId);
  const kind = p.kind === "delete" ? "delete" : "money";
  const next = await startTask({
    title: `${p.title} (the step you okayed)`.slice(0, 80),
    instructions: `Do the step task ${p.taskId} parked, now that ${config.user} has said yes: ${p.summary}.\n\nExactly what was parked:\n${p.detail}\n\nThen finish whatever in task ${p.taskId} was waiting on it, and check it worked.`,
    continueOf: orig,
    project: orig ? undefined : threadOfTask(p.taskId)?.project,
    thread: p.thread !== undefined ? String(p.thread) : undefined,
    parkedId: p.id,
    cleared: { [kind]: p.summary },
    after: orig && ACTIVE.includes(orig.status) ? orig.id : undefined,
  });
  noteResumed(p.id, next.id);
  return `Okayed. Task ${next.id} ${next.after ? `does it as soon as task ${next.after} finishes the rest` : "is doing it now"}.`;
}
onParkedAnswer(answerParked);

const hostOf = (url: string) => {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url.slice(0, 60);
  }
};

/**
 * A task hit a sign-in page (pw_signin). It doesn't stop and hand the job back: one "Sign in" button goes on his board
 * and phone, the task finishes everything else, and once he's signed in a follow-up picks the work up by itself.
 */
export function requestSignIn(taskId: number, url: string, why?: string): string {
  const t = taskById(taskId);
  const host = hostOf(url);
  const already = openParked().find((x) => x.kind === "signin" && hostOf(x.detail) === host);
  const p = park({ taskId, thread: t?.thread, title: t?.title ?? `task ${taskId}`, summary: `Sign in to ${host} once, in your Chrome${why ? ` (${why.replace(/[.]$/, "")})` : ""}`, detail: url, tool: "mcp__jarvis__pw_signin", kind: "signin" });
  record(taskId, "parked", p.summary, { detail: url, ref: p.id });
  if (!already && t) {
    const text = `${label(t)} needs one sign-in: ${host}. Tap Sign in, sign in in your Chrome, and it carries on.`;
    notify(config.name, text, `Task ${t.id}`).catch(() => {});
    sendApproval({ id: `parked:${p.id}`, summary: `Sign in to ${host} (opens on your Mac)`, detail: url }, undefined, `${label(t)}\n`).catch((e) => log("signin telegram", String(e)));
  }
  return `Done: he has one "Sign in" button for ${host}${already ? " (another task asked for the same site, so it's the same button)" : ""}. Don't wait for it, don't ask again, and don't tell him to sign in. Finish every part of the task that doesn't need ${host}, then end. Once he's signed in, a follow-up in this thread picks the rest up by itself.`;
}

/** "Sign in" pressed: open Kai's browser on the site. When he closes it, every task waiting on that site carries on. */
async function answerSignIn(p: Parked, yes: boolean): Promise<string> {
  const host = hostOf(p.detail);
  const waiting = openParked().filter((x) => x.kind === "signin" && hostOf(x.detail) === host);
  if (!yes) {
    for (const x of waiting) {
      settleParked(x.id, false);
      record(x.taskId, "declined", x.summary, { ref: x.id });
    }
    return `Skipped the ${host} sign-in.`;
  }
  const { pw } = await import("./pw.js");
  const carry = waiting.length > 1 ? `the ${waiting.length} tasks waiting on it carry` : "the task carries";
  // His own Chrome: the sign-in he makes is in the browser Kai works in from then on.
  if (pw.canAttach()) {
    try {
      await pw.signInHisChrome(p.detail, () => void resumeAfterSignIn(host));
      return `${host} is open in your Chrome. Sign in there: ${carry} on by itself.`;
    } catch (e) {
      log("signin in his Chrome", host, String(e));
    }
  }
  await pw.show("signin", p.detail, () => void resumeAfterSignIn(host));
  return `Kai's browser is open on ${host}. Sign in, then close the window: ${carry} on by itself.`;
}

async function resumeAfterSignIn(host: string): Promise<void> {
  for (const p of openParked().filter((x) => x.kind === "signin" && hostOf(x.detail) === host)) {
    settleParked(p.id, true);
    record(p.taskId, "approved", `Signed in to ${host}`, { ref: p.id });
    const orig = taskById(p.taskId);
    try {
      const next = await startTask({
        title: `${p.title} (after your sign-in)`.slice(0, 80),
        instructions: `${config.user} has signed in to ${host}. Work on it in his own Chrome: pw_run with session "chrome" (it has his sign-ins; Kai's own browser doesn't). Pick task ${p.taskId} up from where it needed the sign-in (${p.detail}), finish everything that was left, and check it worked.`,
        continueOf: orig,
        project: orig ? undefined : threadOfTask(p.taskId)?.project,
        thread: p.thread !== undefined ? String(p.thread) : undefined,
        after: orig && ACTIVE.includes(orig.status) ? orig.id : undefined,
      });
      noteResumed(p.id, next.id);
      log("signed in, picked up", host, `#${p.taskId} → #${next.id}`);
    } catch (e) {
      log("couldn't pick up after the sign-in", host, String(e));
    }
  }
}

function firstSentence(text: string, max = 220): string {
  const plain = text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/[*_`#>]+/g, "")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
  const m = /^(.+?[.!?])(\s|$)/.exec(plain);
  const s = m ? m[1] : plain;
  return s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s;
}

/** Done or failed: a notification now, and a notice the voice app says when he's free (one debrief instead, if he's away). */
// ---------------------------------------------------------------- telling him what finished
//
// Each task used to announce itself the moment it ended, under its thread's number and name. With several running,
// they talked over each other and he missed them, then couldn't tell what had happened (2026-12-05). Now finished
// work waits for a quiet minute (at most four), then he hears it once, in plain words: what finished and what it
// needs from him. The board slides out with a "Done" card that stays until he's seen it.

const tellQuietMs = () => Number(process.env.JARVIS_TELL_QUIET_MS ?? 60_000);
const tellMaxMs = () => Math.max(tellQuietMs(), Number(process.env.JARVIS_TELL_MAX_MS ?? 4 * 60_000));
const NEEDS_LINE = /^\s*(?:\*\*)?needs? from (?:krishna|him|you|me|[a-z]+)(?:\*\*)?\s*:\s*(.+)$/im;

/** What a task's report says it needs from him ("Needs from Krishna: …"), or nothing. */
export function needsOf(report: string): string | undefined {
  const m = NEEDS_LINE.exec(report);
  if (!m) return undefined;
  const v = m[1].trim().replace(/[.]+$/, "");
  return /^(nothing|none|no|n\/a|-|nothing needed|nothing from (?:you|him))\b/i.test(v) ? undefined : v;
}

/** The report's outcome, without the needs line or thread references ("Thread 423: …", "(thread 426)"). */
export function outcomeOf(report: string): string {
  const clean = report
    .replace(NEEDS_LINE, "")
    .replace(/^\s*thread\s+\d+(?:,\s*[^:]{1,60})?:\s*/i, "")
    .replace(/\s*\(thread\s+\d+\)/gi, "")
    .trim();
  return cap(firstSentence(clean));
}

/** An outcome short enough to say in a list: the whole sentence if it's short, else its first clause. */
export function spoken(outcome: string, max = 24): string | null {
  const o = outcome.replace(/[.!?…]+$/, "").trim();
  const words = (x: string) => x.split(/\s+/).filter(Boolean).length;
  if (!o) return null;
  if (words(o) <= max) return o;
  for (const cut of [";", " — ", " - ", ", and ", ", with ", ", so ", ", but ", ": "]) {
    const i = o.indexOf(cut);
    if (i > 0 && words(o.slice(0, i)) >= 6 && words(o.slice(0, i)) <= max) return o.slice(0, i);
  }
  return null;
}

export type Told = { title: string; ok: boolean; outcome: string; needs: string[] };

const andList = (xs: string[]) => (xs.length <= 1 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`);

/** One spoken message for everything that finished: what's done, what didn't finish, and what he needs to do. */
export function digestText(items: Told[]): string {
  if (!items.length) return "";
  const done = items.filter((i) => i.ok);
  const failed = items.filter((i) => !i.ok);
  const parts: string[] = [];
  if (items.length === 1) {
    const i = items[0];
    parts.push(i.ok ? `${cap(i.title)} is done.${i.outcome ? ` ${i.outcome}` : ""}` : `${cap(i.title)} didn't finish: ${i.outcome.replace(/[.!?]$/, "")}.`);
  } else {
    // What each one did says more than its title; the full outcome is on the board.
    const say = (i: Told) => spoken(i.outcome) ?? `${i.title.replace(/[:(].*$/, "").trim()} is done`;
    if (done.length) {
      const shown = done.slice(0, 3).map(say);
      const more = done.length - shown.length;
      parts.push(`${done.length === 1 ? "One thing" : `${done.length} things`} finished. ${shown.map((x) => `${cap(x)}.`).join(" ")}${more ? ` Plus ${more} more on the board.` : ""}`);
    }
    if (failed.length) parts.push(`${cap(andList(failed.map((f) => f.title)))} didn't finish.`);
  }
  const needs = items.flatMap((i) => i.needs.map((n) => ({ n, title: i.title })));
  if (needs.length === 1) parts.push(`It needs one thing from you: ${needs[0].n.replace(/[.]$/, "")}.`);
  else if (needs.length > 1) parts.push(`${needs.length} things need you: ${needs.slice(0, 3).map((x) => x.n.replace(/[.]$/, "")).join("; ")}${needs.length > 3 ? "; and more on the board" : ""}.`);
  else parts.push("Nothing needs you.");
  if ((items.length > 1 || needs.length) && !parts.some((p) => p.includes("on the board"))) parts.push("It's on the board.");
  return parts.join(" ");
}

/** What he needs to do for one finished task: its report's needs line, and any step it parked for his yes. */
function toldOf(t: Task): Told {
  const ok = t.status === "done";
  const needs: string[] = [];
  const n = ok ? needsOf(t.summary ?? "") : undefined;
  if (n) needs.push(n);
  for (const p of openParked().filter((x) => x.taskId === t.id)) needs.push(`your yes to ${p.summary.replace(/[.]$/, "")}`);
  // A task that put its report up has already been walked through out loud: "done" is enough, not the headline again.
  const outcome = ok ? (taskPresented(t.id) ? "It's in the notch." : outcomeOf(t.summary ?? "")) : firstSentence(t.error ?? "something went wrong", 140);
  return { title: t.title, ok, outcome, needs };
}

function tellHim(t: Task): void {
  const s = load();
  const now = nowIso();
  if (!s.toTell.includes(t.id)) s.toTell.push(t.id);
  s.firstTellAt ??= now;
  s.lastTellAt = now;
  s.finished = s.finished.filter((f) => f.taskId !== t.id);
  s.finished.push({ taskId: t.id, at: now });
  save();
  flushTold();
}

/** Everything finished since the last time, once it's gone quiet: one notice, one notification, the board slides out. */
export function flushTold(force = false): void {
  const s = load();
  if (!s.toTell.length) return;
  const now = Date.now();
  const quiet = now - Date.parse(s.lastTellAt ?? new Date(now).toISOString()) >= tellQuietMs();
  const waited = now - Date.parse(s.firstTellAt ?? new Date(now).toISOString()) >= tellMaxMs();
  if (!force && !quiet && !waited) return;
  const tasks = s.toTell.map((id) => s.tasks.find((x) => x.id === id)).filter((x): x is Task => Boolean(x));
  s.toTell = [];
  s.firstTellAt = undefined;
  s.lastTellAt = undefined;
  save();
  if (!tasks.length) return;
  const items = tasks.map(toldOf);
  const text = digestText(items);
  const allFailed = items.every((i) => !i.ok);
  pushNotice({ taskId: tasks[tasks.length - 1].id, kind: allFailed ? "failed" : "done", text: addressed(text) });
  const major = tasks.filter((x) => x.major).map((x) => x.major);
  notify(config.name, `${text}${major.length ? ` Major change: ${major.join("; ")}.` : ""}`, tasks.length === 1 ? `Task ${tasks[0].id}` : `${tasks.length} tasks`).catch(() => {});
  // On the phone there's room for each one's outcome.
  const lines = items.map((i) => `${i.ok ? "✓" : "✗"} ${cap(i.title)}: ${i.outcome}${i.needs.length ? `\n   Needs you: ${i.needs.join("; ")}` : ""}`);
  sendTelegram(items.length === 1 ? text : `${lines.join("\n")}`).catch((e) => log("task telegram", String(e)));
  void askToLook();
}

/** The board's "Done" card: finished work he hasn't said he's seen, newest first. */
export type FinishedCard = Told & { taskId: number; at: string; thread?: number };

export function finishedForBoard(): FinishedCard[] {
  const s = load();
  const out: FinishedCard[] = [];
  for (const f of s.finished) {
    if (f.seen) continue;
    const t = s.tasks.find((x) => x.id === f.taskId);
    if (t) out.push({ ...toldOf(t), taskId: t.id, at: f.at, thread: t.thread });
  }
  return out.reverse();
}

/** He's seen it: off the "Done" card (all of it, or just these). */
export function markFinishedSeen(ids?: number[]): number {
  const s = load();
  let n = 0;
  for (const f of s.finished) if (!f.seen && (!ids || ids.includes(f.taskId))) {
    f.seen = true;
    n++;
  }
  if (n) save();
  return n;
}

function pushNotice(n: Omit<Notice, "id" | "at">): Notice {
  const s = load();
  const notice: Notice = { ...n, id: crypto.randomBytes(5).toString("hex"), at: nowIso() };
  s.notices.push(notice);
  save();
  return notice;
}

function dropNotice(id: string): void {
  const s = load();
  const before = s.notices.length;
  s.notices = s.notices.filter((n) => n.id !== id);
  if (s.notices.length !== before) save();
}

/** Parked steps the voice app has already asked about: after that they wait on the board. */
const voiceAsked = new Set<string>();

/**
 * What the voice app hasn't said yet. Nothing while he's away (it would be talking to an empty room). Otherwise the
 * notices, then each parked step as a question he can answer out loud.
 */
export function pendingNotices(): Notice[] {
  if (awayState().on) return [];
  // A walkthrough is talking (walk.ts): everything else waits until it's done.
  if (walking()) return [];
  const offers: Notice[] = openParked()
    .filter((p) => !voiceAsked.has(p.id))
    .map((p) => ({
      id: `parked-${p.id}`,
      taskId: p.taskId,
      kind: "approval" as const,
      text: `${cap(p.title)} parked a step for your yes: ${p.summary}.`,
      preface: addressed(`${p.title} is waiting on one thing.`),
      ask: p.summary,
      approvalId: `parked:${p.id}`,
      at: p.at,
    }));
  return [...load().notices, ...offers];
}

/** The voice app has said (or asked) it. */
export function ackNotice(id: string): boolean {
  if (id.startsWith("parked-")) {
    voiceAsked.add(id.slice(7));
    return true;
  }
  const before = load().notices.length;
  dropNotice(id);
  return load().notices.length !== before;
}

// ---------------------------------------------------------------- away, and the debrief

export type Debrief = { since: string; done: Task[]; failed: Task[]; running: Task[]; parked: Parked[]; blocked: number; major: Task[]; text: string };

/** What happened since a moment, in one breath: for when he's back. */
export function debrief(since: string): Debrief {
  const from = Date.parse(since);
  const mine = load().tasks.filter((t) => !t.origin);
  const ended = mine.filter((t) => t.endedAt && Date.parse(t.endedAt) >= from);
  const done = ended.filter((t) => t.status === "done");
  const failed = ended.filter((t) => t.status === "failed");
  const runningNow = mine.filter((t) => t.status === "running" || t.status === "waiting" || t.status === "queued");
  const parked = openParked();
  const blocked = recentBlocked(24 * 30).filter((b) => Date.parse(b.at) >= from && !b.allowed).length;
  const major = done.filter((t) => t.major);
  const n = (k: number, one: string, many = `${one}s`) => `${k} ${k === 1 ? one : many}`;
  const bits: string[] = [];
  if (done.length) bits.push(`${done.length} done`);
  if (failed.length) bits.push(`${failed.length} didn't finish`);
  if (runningNow.length) bits.push(`${runningNow.length} still going`);
  if (parked.length) bits.push(`${n(parked.length, "step")} waiting on your yes`);
  if (major.length) bits.push(`${n(major.length, "major change")} shipped`);
  const text = bits.length ? `While you were out: ${bits.join(", ")}. It's on the board.` : "Nothing finished while you were out.";
  return { since, done, failed, running: runningNow, parked, blocked, major, text };
}

/** He's leaving: asks get parked at once and nothing is announced until he's back. */
export function goAway(note?: string): string {
  const r = setAway(true, note);
  return r.changed ? "Away mode on." : "Already in away mode.";
}

/** He's back: one debrief (spoken once, and on the board) instead of everything that piled up. */
export function comeBack(): Debrief | null {
  const was = awayState();
  const r = setAway(false);
  if (!r.changed || !was.since) return null;
  const d = debrief(was.since);
  const s = load();
  const ids = new Set([...d.done, ...d.failed].map((t) => t.id));
  s.notices = s.notices.filter((n) => !((n.kind === "done" || n.kind === "failed") && ids.has(n.taskId)));
  save();
  if (d.done.length || d.failed.length || d.parked.length) {
    pushNotice({ taskId: 0, kind: "done", text: addressed(d.text) });
    void askToLook();
  }
  return d;
}

let backWatch: NodeJS.Timeout | null = null;
/** He said he was leaving and is now back at the keyboard: notice, without being told. */
export function watchForReturn(everyMs = 20_000): void {
  if (backWatch) return;
  let seen = 0;
  backWatch = setInterval(() => {
    const a = awayState();
    if (!a.on || !a.since || Date.now() - Date.parse(a.since) < 3 * 60_000) {
      seen = 0;
      return;
    }
    void import("./presence.js")
      .then((m) => m.presence())
      .then((p) => {
        seen = p.known && p.idleSec >= 0 && p.idleSec < 20 ? seen + 1 : 0;
        if (seen >= 2) {
          seen = 0;
          comeBack();
        }
      })
      .catch(() => {});
  }, everyMs);
  backWatch.unref();
}

// ---------------------------------------------------------------- what changed in the code

async function codeChanges(t: Task): Promise<string> {
  if (!t.cwd || !t.base) return "";
  try {
    const commits = await git(t.cwd, ["log", "--oneline", `${t.base}..HEAD`]);
    const stat = await git(t.cwd, ["diff", "--shortstat", t.base]);
    const dirty = await git(t.cwd, ["status", "--porcelain"]);
    // Is this a major change? (It goes on the main screen.)
    try {
      const rows: DiffStat = (await git(t.cwd, ["diff", "--numstat", t.base]))
        .split("\n")
        .filter(Boolean)
        .map((l) => l.split("\t"))
        .map(([a, r, p]) => ({ path: p ?? "", added: Number(a) || 0, removed: Number(r) || 0 }));
      const deleted = (await git(t.cwd, ["diff", "--diff-filter=D", "--name-only", t.base])).split("\n").filter(Boolean);
      t.major = majorChange(rows, deleted) ?? undefined;
    } catch {
      /* not worth failing the report over */
    }
    const out = [commits ? `Commits on ${t.branch}:\n${commits}` : `No commits on ${t.branch}.`];
    if (stat) out.push(`Compared with where it started: ${stat}`);
    if (t.major) out.push(`Major change: ${t.major}.`);
    if (dirty) out.push(`Not committed yet:\n${dirty}`);
    out.push(`The copy is at ${tildify(t.cwd)}. To bring the work into your checkout: git merge ${t.branch}`);
    return out.join("\n\n");
  } catch (e) {
    return `Couldn't read the branch: ${e instanceof Error ? e.message : String(e)}`;
  }
}

const when = (iso?: string) =>
  iso ? new Date(iso).toLocaleString("en-US", { timeZone: config.timezone, month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : "";

function writeResult(t: Task, changes: string): string {
  fs.mkdirSync(paths.taskResults, { recursive: true });
  const file = path.join(paths.taskResults, `${(t.startedAt ?? t.createdAt).slice(0, 10)}-${t.id}-${slug(t.title)}.md`);
  const lines = [
    `# Task ${t.id}: ${t.title}`,
    "",
    `- ${t.status === "done" ? "Done" : "Didn't finish"} · started ${when(t.startedAt)} · ended ${when(t.endedAt)}`,
    t.project ? `- Project: ${t.project}${t.branch ? ` · branch ${t.branch}` : ""}` : "",
    t.thread !== undefined ? `- Thread ${t.thread}${t.parent ? ` · continues task ${t.parent}` : ""}` : "",
    t.error ? `- Note: ${t.error}` : "",
    "",
    "## What you asked",
    "",
    t.instructions,
    "",
    "## Report",
    "",
    t.summary || "(no report)",
  ];
  if (changes) lines.push("", "## Code", "", changes);
  fs.writeFileSync(file, `${lines.filter((l, i, a) => l !== "" || a[i - 1] !== "").join("\n")}\n`);
  return file;
}

const ago = (iso?: string) => {
  if (!iso) return "";
  const min = Math.round((Date.now() - Date.parse(iso)) / 60_000);
  if (min < 1) return "just now";
  if (min < 60) return `${min} min ago`;
  const h = Math.round(min / 60);
  return h < 24 ? `${h} h ago` : when(iso);
};
const took = (iso?: string) => {
  const min = iso ? Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 60_000)) : 0;
  return min < 1 ? "under a minute" : `${min} min`;
};

function describe(t: Task): string {
  const th = t.thread !== undefined ? ` [thread ${t.thread}]` : "";
  switch (t.status) {
    case "queued":
      return `#${t.id} ${t.title}${th}: waiting to start (${t.after ? `after task ${t.after}` : `${config.tasksMax} run at a time`}).`;
    case "running":
      return `#${t.id} ${t.title}${th}: working, ${took(t.startedAt)} so far${t.activity ? ` (${t.activity.replace(/…$/, "").toLowerCase()})` : ""}.`;
    case "waiting":
      return `#${t.id} ${t.title}${th}: waiting for his okay to ${t.approval?.summary ?? "go on"}.`;
    case "done":
      return `#${t.id} ${t.title}${th}: done ${ago(t.endedAt)}. ${firstSentence(t.summary ?? "")}${t.branch ? ` (Branch ${t.branch}.)` : ""}`.trim();
    case "failed":
      return `#${t.id} ${t.title}${th}: didn't finish (${t.error ?? "error"}), ${ago(t.endedAt)}.`;
    case "cancelled":
      return `#${t.id} ${t.title}${th}: stopped ${ago(t.endedAt)}.`;
  }
}

/** What's running, waiting or finished in the last day. */
export function listTasks(): string {
  const day = Date.now() - 24 * 3600_000;
  const rows = load()
    .tasks.filter((t) => ACTIVE.includes(t.status) || Date.parse(t.endedAt ?? t.createdAt) > day)
    .slice(0, 10);
  const parked = openParked();
  const tail = parked.length ? `\nParked for his yes: ${parked.map((p) => `${p.summary} (task ${p.taskId})`).join("; ")}.` : "";
  return rows.length ? rows.map(describe).join("\n") + tail : `No background tasks today.${tail}`;
}

const STOP = new Set(["the", "task", "one", "that", "this", "with", "for", "and", "about", "background"]);

/** The task he means: "#3", "task 3", "the last one", or words from its title. */
export function findTask(query: string, ok: (t: Task) => boolean = () => true): Task | undefined {
  const s = load();
  const q = query.trim().toLowerCase();
  const num = /^#?\s*(\d+)$/.exec(q) ?? /\btask\s*#?\s*(\d+)\b/.exec(q);
  if (num) return s.tasks.find((t) => t.id === Number(num[1]));
  const pool = s.tasks.filter(ok);
  if (!q || /^(it|that|that one|this one|the last one|last|latest|the latest one)$/.test(q)) return pool[0];
  const words = q.split(/[^a-z0-9]+/).filter((w) => w.length > 2 && !STOP.has(w));
  let best: Task | undefined;
  let score = 0;
  for (const t of pool) {
    const hay = `${t.title} ${t.project ?? ""} ${t.instructions}`.toLowerCase();
    const sc = words.filter((w) => hay.includes(w)).length;
    if (sc > score) {
      best = t;
      score = sc;
    }
  }
  return best;
}

/** The full report of a task, with where its files and branch are. */
export function taskResult(query: string): string {
  const t = findTask(query);
  if (!t) throw new Error(`No task matches "${query}". Older ones are in their threads: use thread_history.`);
  if (ACTIVE.includes(t.status)) return describe(t);
  const parts = [describe(t)];
  if (t.summary) parts.push(`Report:\n${t.summary}`);
  if (t.branch) parts.push(`Branch: ${t.branch} (copy at ${tildify(t.cwd ?? "")}; merge with: git merge ${t.branch} in ${tildify(t.repo ?? "")})`);
  if (t.resultFile) parts.push(`Full record: ${tildify(t.resultFile)}`);
  return parts.join("\n\n");
}

/** Stop a task (queued, running or waiting). Its work so far stays where it is. */
export function cancelTask(query: string): string {
  const t = findTask(query, (x) => ACTIVE.includes(x.status));
  if (!t) throw new Error(`No running task matches "${query}".`);
  if (!ACTIVE.includes(t.status)) return `Task ${t.id} (${t.title}) already ${t.status === "done" ? "finished" : "stopped"}.`;
  t.status = "cancelled";
  t.endedAt = nowIso();
  if (t.approval) resolveApproval(t.approval.id, false);
  running.get(t.id)?.abort();
  for (const n of load().notices.filter((x) => x.taskId === t.id)) dropNotice(n.id);
  save();
  updateTask(t.id, { status: "cancelled", endedAt: t.endedAt, outcome: "Stopped." });
  record(t.id, "stopped", "Stopped");
  pump();
  log("task cancelled", `#${t.id}`, t.title);
  return `Stopped task ${t.id} (${t.title}).${t.branch ? ` Its work so far is on the branch ${t.branch}.` : ""}`;
}

/** For the web app and `kairo tasks`. */
export function tasksForApi(): { tasks: Task[]; text: string; max: number } {
  return { tasks: load().tasks.slice(0, 20), text: listTasks(), max: config.tasksMax };
}

export function taskCounts(): { running: number; waiting: number; queued: number } {
  const t = load().tasks;
  return {
    running: t.filter((x) => x.status === "running").length,
    waiting: t.filter((x) => x.status === "waiting").length,
    queued: t.filter((x) => x.status === "queued").length,
  };
}
