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
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { allParked, awayNow, awayState, askToLook, findParked, noteBlocked, noteResumed, openParked, park, recentBlocked, setAway, settleParked, type Parked } from "./away.js";
import { onParkedAnswer, resolveApproval, waitForApproval } from "./approvals.js";
import { runBackground, type ApprovalAnswer, type ApprovalRequest, type RunResult } from "./brain.js";
import { recallFor, recallText } from "./recall.js";
import { companyEnv, companyOfProject, type Company } from "./companies.js";
import { config, log, paths } from "./config.js";
import { notify } from "./mac.js";
import { detail as toolDetail, summarize } from "./permissions.js";
import { majorChange, type DiffStat } from "./policy.js";
import { findProject, projectEnv, tildify } from "./projects.js";
import { routeTask } from "./router.js";
import { recentShows } from "./shows.js";
import { sendApproval, sendTelegram } from "./telegram.js";
import { backfillThreads, digest, fileTask, getThread, notePrs, record, threadOfTask, updateTask } from "./threads.js";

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

type Store = { next: number; tasks: Task[]; notices: Notice[] };
let store: Store | null = null;
const running = new Map<number, AbortController>();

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
    store = { next: s.next ?? 1, tasks: s.tasks ?? [], notices: s.notices ?? [] };
  } catch {
    store = { next: 1, tasks: [], notices: [] };
  }
  return store;
}

function save(): void {
  const s = load();
  // The latest tasks, for speed. Everything older lives on in its thread (threads.ts).
  s.tasks = s.tasks.slice(0, 200);
  s.notices = s.notices.slice(-20);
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
    const resumable = !t.origin && Boolean(t.sessionId) && (t.restarts ?? 0) < 2 && (!t.cwd || fs.existsSync(t.cwd));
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
    }).catch((e) => log("task not resumed after restart", `#${t.id}`, String(e)));
  }
  if (s.tasks.some((t) => t.status === "queued")) setTimeout(pump, 1500).unref();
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
  } catch (e) {
    log("thread filing failed", `#${task.id}`, String(e));
  }
  save();
  log("task queued", `#${task.id}`, task.title, task.branch ?? "", task.thread !== undefined ? `thread ${task.thread}` : "");
  pump();
  return task;
}

/** Start queued tasks while there's room. */
function pump(): void {
  const s = load();
  const busy = s.tasks.filter((t) => t.status === "running" || t.status === "waiting");
  let free = config.tasksMax - busy.length;
  // What he asked for goes first. Kai's own work takes one slot at a time, and only with nothing of his waiting.
  const ready = (t: Task) => !t.after || !s.tasks.some((x) => x.id === t.after && ACTIVE.includes(x.status));
  const queued = [...s.tasks].reverse().filter((t) => t.status === "queued" && ready(t));
  for (const t of queued.filter((x) => !x.origin)) {
    if (free <= 0) return;
    free--;
    void execute(t);
  }
  const autoBusy = busy.filter((t) => t.origin).length;
  const nextAuto = queued.find((x) => x.origin);
  if (free > 0 && autoBusy === 0 && nextAuto) void execute(nextAuto);
}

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
  const r = routeTask(task);
  log("task route", `#${task.id}`, r.model, r.effort, `(${r.why})`);
  // What Kai already knows that bears on the task (his rules for that project, where things live) goes in with it,
  // the same way it does in conversation. Not for its own scheduled runs: those say what to read.
  const remembered = task.origin ? "" : await recallFor(`${task.title}. ${task.instructions}`.slice(0, 900), { waitMs: 3000 }).then((m) => recallText(m.notes), () => "");
  const go = (resume?: string) =>
    runBackground(taskPrompt(task, Boolean(resume)) + (remembered && !resume ? `\n\n${remembered}` : ""), {
      route: r,
      channel: `task-${task.id}`,
      title: `Task ${task.id}: ${task.title}`,
      cwd: task.cwd,
      abort,
      taskId: task.id,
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
  const changes = task.cwd ? await codeChanges(task) : "";
  if ((task.status as TaskStatus) === "cancelled") {
    save();
    pump();
    return;
  }
  // Everything is in place before it shows as finished.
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

/** What a background task is told on top of what he asked. */
function taskPrompt(t: Task, resumed = false): string {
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
  return `[Background task ${t.id}: "${t.title}". ${config.user} asked for this and is doing other things meanwhile.${where}${carry}
- Do the whole task on your own: you can't ask him questions. If something is unclear, make the sensible choice and say what you assumed.
- He's using the screen: never use the screen, mouse, keyboard or clipboard, and never bring an app to the front (to open something, use \`open -g\`). Work with the shell, CLIs, files, the web and your tools, and your own desktop (desktop_open, desktop_controls, desktop_press, desktop_set_text, desktop_menu, desktop_look) when the job needs a real Mac app: it's a screen of your own, not his.${code}${self}
- Think before you start: work out the actual goal, the fastest reliable way to get there, and how you'll check it worked. Then do it. Check current facts on the web instead of relying on memory.
- ${LEVEL_LINE[config.autonomy]}${cleared ? ` He already said yes, before leaving, to this and only this: ${cleared}.` : ""} For a step that needs his yes, call the tool anyway. If he isn't there it gets parked for him: don't retry it and don't find another way to the same result. Finish everything else, and list what was parked in your report; when he says yes, the work picks up from that step.
- If the safety check blocks a step, don't fight it or route around it: it's logged where he can allow it for good. Do the rest and say plainly what you couldn't check.
- Anything you start to check your work (a dev server, a watcher, a tunnel): stop it before you finish. If he should look at a live preview, leave that one up and give its address in your report; it's closed for him after a day.
- If the result is long (research, drafts, reports), put it in a Markdown file in ${tildify(config.taskOutputDir)}/ with a clear name and say where it is. Short answers go straight in your report.
- If the result has a shape (steps that happened, before and after, a few numbers, how things connect), call show once at the end so he can see it at a glance.
- Research, comparisons, market or "state of X" looks, anything with several findings: end with hud_present instead of show. 6 to 13 blocks, the headline numbers first, every figure from a source you read, and the sources listed. It goes up on his whole screen the moment he pauses.
- End with a report of two sentences at most. The first is read aloud to him, so make it the outcome in plain everyday words (no file paths, code or symbols). The second is what he has to decide, if anything. No recap of how you did it: that's in the commits.
- Finish it, don't hand it back. This task ends the moment you stop, so:
  - Waiting on a build, CI, a deploy, checks or an upload: wait for it here (gh run watch, gh pr checks --watch, vercel inspect --wait, a sleep loop), up to about 20 minutes, and report the real outcome. Longer: agenda_add a follow-up that does the check. Never end with "I'll wait", "I'll check once it lands" or "I'll report back".
  - A sign-in page (Playwright says so, or you see a login form): pw_signin with that page, then do everything else. Never write "you'll need to sign in", "I wasn't signed in on my end" or "in your own browser". All your Playwright sessions share one set of sign-ins: use "main", not a new name per site.
  - Never leave him manual work you can do: pasting copy into a site, clicking through a dashboard, running a command. Do it with pw_run, the shell or your desktop.
- Don't report a dead end as a result. A route failed: take another. Only leave for him what truly needs him (money moving, deleting data, a 2FA code, a decision that's his), and say exactly what that is.]

${t.instructions}${story}`;
}

/** "Thread 12: the stuck Expedia booking case", or for a later step "Thread 12, Stuck Expedia booking case: the reconciliation run". */
function label(t: Task): string {
  const th = t.thread !== undefined ? getThread(t.thread) : undefined;
  if (!th) return cap(t.title);
  return th.tasks[0]?.id === t.id || th.tasks.length <= 1 ? `Thread ${th.id}: ${t.title}` : `Thread ${th.id}, ${th.name}: ${t.title}`;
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
    record(t.id, "declined", req.summary, { detail: req.detail });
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
  const p = park({ taskId, thread: t?.thread, title: t?.title ?? `task ${taskId}`, summary: `Sign in to ${host} once, in Kai's browser${why ? ` (${why.replace(/[.]$/, "")})` : ""}`, detail: url, tool: "mcp__jarvis__pw_signin", kind: "signin" });
  record(taskId, "parked", p.summary, { detail: url, ref: p.id });
  if (!already && t) {
    const text = `${label(t)} needs one sign-in: ${host}. Tap Sign in, sign in, close the window, and it carries on.`;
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
  await pw.show("signin", p.detail, () => void resumeAfterSignIn(host));
  return `Kai's browser is open on ${host}. Sign in, then close the window: ${waiting.length > 1 ? `the ${waiting.length} tasks waiting on it carry` : "the task carries"} on by itself.`;
}

async function resumeAfterSignIn(host: string): Promise<void> {
  for (const p of openParked().filter((x) => x.kind === "signin" && hostOf(x.detail) === host)) {
    settleParked(p.id, true);
    record(p.taskId, "approved", `Signed in to ${host}`, { ref: p.id });
    const orig = taskById(p.taskId);
    try {
      const next = await startTask({
        title: `${p.title} (after your sign-in)`.slice(0, 80),
        instructions: `${config.user} has signed in to ${host} in Kai's browser, so every Playwright session has that sign-in now (use session "main" or any name not starting "solo-"). Pick task ${p.taskId} up from where it needed the sign-in (${p.detail}), finish everything that was left, and check it worked.`,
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
function tellHim(t: Task): void {
  const first = firstSentence(t.summary ?? "");
  const text =
    t.status === "done"
      ? `${label(t)} is done.${first ? ` ${first}` : ""}`
      : `${label(t)} didn't finish: ${firstSentence(t.error ?? "something went wrong", 140).replace(/[.!?]$/, "")}.`;
  pushNotice({ taskId: t.id, kind: t.status === "done" ? "done" : "failed", text: addressed(text) });
  notify(config.name, `${text}${t.major ? ` Major change: ${t.major}.` : ""}`, `Task ${t.id}`).catch(() => {});
  sendTelegram(text).catch((e) => log("task telegram", String(e)));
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
  const offers: Notice[] = openParked()
    .filter((p) => !voiceAsked.has(p.id))
    .map((p) => ({
      id: `parked-${p.id}`,
      taskId: p.taskId,
      kind: "approval" as const,
      text: `${cap(p.title)} parked a step for your yes: ${p.summary}.`,
      preface: addressed(`${p.thread !== undefined ? `Thread ${p.thread}: ` : ""}${p.title} is waiting on one thing.`),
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
