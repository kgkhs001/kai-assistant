// Background tasks: "go do this" while he keeps working.
//
// Each task is its own Claude process, running alongside the conversation (he can keep talking to Kairo)
// with no screen, mouse, keyboard, clipboard or speakers, so nothing pops up in front of him. Work on one
// of his code projects happens in a separate copy of the repo (a git worktree on its own branch), never
// in his checkout. When a task finishes, fails or needs his okay, he gets a notification, and the voice
// app tells him (or asks him) when he isn't in the middle of something.

import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { resolveApproval, waitForApproval } from "./approvals.js";
import { runBackground, type ApprovalAnswer, type ApprovalRequest, type RunResult } from "./brain.js";
import { companyEnv, companyOfProject, type Company } from "./companies.js";
import { config, log, paths } from "./config.js";
import { notify } from "./mac.js";
import { findProject, projectEnv, tildify } from "./projects.js";
import { routeTask } from "./router.js";
import { sendApproval, sendTelegram } from "./telegram.js";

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
const nowIso = () => new Date().toISOString();
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const addressed = (s: string) => (config.address ? `${cap(config.address)}, ${s.replace(/^(The|A|An)\b/, (w) => w.toLowerCase())}` : cap(s));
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
  s.tasks = s.tasks.slice(0, 80);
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

/** At engine start: anything that was in flight when it stopped is gone now. */
export function initTasks(): void {
  store = null;
  const s = load();
  let changed = false;
  for (const t of s.tasks) {
    if (!ACTIVE.includes(t.status)) continue;
    t.status = "failed";
    t.error = "interrupted when the engine restarted";
    t.endedAt ??= nowIso();
    t.approval = undefined;
    t.activity = undefined;
    changed = true;
  }
  const before = s.notices.length;
  s.notices = s.notices.filter((n) => n.kind !== "approval");
  if (changed || before !== s.notices.length) save();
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

/** Start a task (or queue it, if config.tasksMax are already running). Returns at once. */
export async function startTask(input: { title?: string; instructions: string; project?: string; origin?: "auto"; repair?: string }): Promise<Task> {
  const instructions = input.instructions.trim();
  if (!instructions) throw new Error("Say what the task is.");
  const s = load();
  const title = (input.title?.trim() || instructions.split(/[.!?\n]/)[0]).slice(0, 80).trim();
  const task: Task = { id: s.next, title, instructions, status: "queued", createdAt: nowIso(), origin: input.origin, repair: input.repair };
  if (input.project) {
    const p = findProject(input.project);
    if (!p?.path) throw new Error(`No project matches "${input.project}".`);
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
      if (isSelfRepo(p.path) && fs.existsSync(path.join(p.path, "node_modules"))) fs.symlinkSync(path.join(p.path, "node_modules"), path.join(task.cwd, "node_modules"));
    }
  }
  s.next++;
  s.tasks.unshift(task);
  save();
  log("task queued", `#${task.id}`, task.title, task.branch ?? "");
  pump();
  return task;
}

/** Start queued tasks while there's room. */
function pump(): void {
  const s = load();
  const busy = s.tasks.filter((t) => t.status === "running" || t.status === "waiting");
  let free = config.tasksMax - busy.length;
  // What he asked for goes first. Kai's own work takes one slot at a time, and only with nothing of his waiting.
  const queued = [...s.tasks].reverse().filter((t) => t.status === "queued");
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

/** Say something to him the next time he isn't busy (the voice app), the same way tasks do. */
/** Something the live conversation said that no request was waiting for (a background job it started finishing): said when he's free. */
export function pushFollowUp(text: string): void {
  pushNotice({ taskId: 0, kind: "done", text });
}

export function pushAlert(text: string): void {
  const s = load();
  if (s.notices.some((n) => n.kind === "alert" && n.text === text)) return;
  pushNotice({ taskId: 0, kind: "alert", text });
}

/** Every task, newest first (the dashboard). */
export function allTasks(): Task[] {
  return load().tasks;
}

async function execute(task: Task): Promise<void> {
  const abort = new AbortController();
  running.set(task.id, abort);
  task.status = "running";
  task.startedAt = nowIso();
  save();
  log("task started", `#${task.id}`, task.title);
  let result: RunResult;
  const r = routeTask(task);
  log("task route", `#${task.id}`, r.model, r.effort, `(${r.why})`);
  try {
    result = await runBackground(taskPrompt(task), {
      route: r,
      channel: `task-${task.id}`,
      title: `Task ${task.id}: ${task.title}`,
      cwd: task.cwd,
      abort,
      approver: (req, signal) => askLater(task, req, signal),
      onEvent: (ev) => {
        if (ev.type !== "tool") return;
        task.activity = ev.summary;
        saveSoon();
      },
    });
  } catch (e) {
    result = { text: "", sessionId: "", costUsd: 0, turns: 0, error: e instanceof Error ? e.message : String(e) };
  } finally {
    running.delete(task.id);
  }
  task.endedAt = nowIso();
  task.activity = undefined;
  task.costUsd = result.costUsd;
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

/** What a background task is told on top of what he asked. */
/** What the copy started from, so the task can sanity-check it's reading current code. */
function baseNote(t: Task): string {
  if (!t.base) return "";
  const at = t.base.slice(0, 8);
  if (!t.baseRef || t.baseRef === "HEAD") return ` It starts from his checkout${t.checkout && t.checkout !== "HEAD" ? ` (branch ${t.checkout})` : ""} at ${at}.`;
  const his = t.checkout && t.checkout !== "HEAD" ? ` His checkout is on ${t.checkout}; that isn't where this copy started.` : "";
  return ` It starts from ${t.baseRef} at ${at}, fetched just now (the latest merged code).${his}`;
}

function taskPrompt(t: Task): string {
  const code = t.cwd
    ? `\n- You're working in a separate copy of ${t.project} (a git worktree on the branch ${t.branch}). His own checkout at ${tildify(t.repo ?? "")} is off-limits: change nothing there. Commit your work on this branch with clear messages. The copy has no node_modules or build output: install or build here if you need to run anything.${baseNote(t)}`
    : t.repo
      ? `\n- ${t.project} isn't a git repo, so don't change its files: write what you'd change as a patch file in ${tildify(config.taskOutputDir)}.`
      : "";
  const self = t.cwd && t.repo && /\/Developer\/jarvis\/?$/.test(t.repo)
    ? `\n- This is your own code (the assistant). Make the change for real in this copy, run \`npm test\` here, and commit. Say in your report that it's ready to apply: when he says so, the branch gets merged into ${tildify(t.repo)} and mac/update.command rebuilds and restarts you. Don't claim a change is live until that's happened.`
    : "";
  return `[Background task ${t.id}: "${t.title}". ${config.user} asked for this and is working on other things meanwhile.
- Do the whole task on your own: you can't ask him questions. If something is unclear, make the sensible choice and say what you assumed.
- He's using the screen: never use the screen, mouse, keyboard or clipboard, and never bring an app to the front (to open something, use \`open -g\`). Work with the shell, CLIs, files, the web and your tools.${code}${self}
- Think before you start: work out the actual goal, the fastest reliable way to get there, and how you'll check it worked. Then do it. Check current facts on the web instead of relying on memory.
- If the result is long (research, drafts, reports), put it in a Markdown file in ${tildify(config.taskOutputDir)}/ with a clear name and say where it is. Short answers go straight in your report.
- If a step needs his okay, call the tool anyway: he'll be asked when he's free. If he says no or doesn't answer, skip that step and say so.
- End with a report of two sentences at most. The first is read aloud to him, so make it the outcome in plain everyday words (no file paths, code or symbols). The second is what he has to decide, if anything. No recap of how you did it: that's in the commits.
- Don't report a dead end as a result. A route failed: take another. Only leave for him what truly needs him, and say exactly what that is.]

${t.instructions}`;
}

/** The task needs his okay: tell him (now, quietly; the voice app asks when he's free) and wait. */
async function askLater(t: Task, req: ApprovalRequest, signal: AbortSignal): Promise<ApprovalAnswer> {
  t.status = "waiting";
  t.approval = { id: req.id, summary: req.summary };
  const text = `${cap(t.title)} needs your okay: ${req.summary}.`;
  const n = pushNotice({ taskId: t.id, kind: "approval", text, preface: addressed(`${t.title} needs your okay.`), ask: req.summary, approvalId: req.id });
  notify(config.name, text, `Task ${t.id}`).catch(() => {});
  // On the phone too, with Yes and No buttons, so a task isn't stuck because he's away from the Mac.
  sendApproval(req).catch((e) => log("task approval telegram", String(e)));
  try {
    return await waitForApproval(req, signal, undefined, config.taskApprovalTimeoutMs);
  } finally {
    dropNotice(n.id);
    t.approval = undefined;
    if (t.status === "waiting") t.status = "running";
    save();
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

/** Done or failed: a notification now, and a notice the voice app says when he's free. */
function tellHim(t: Task): void {
  const first = firstSentence(t.summary ?? "");
  const text =
    t.status === "done"
      ? `${cap(t.title)} is done.${first ? ` ${first}` : ""}`
      : `${cap(t.title)} didn't finish: ${firstSentence(t.error ?? "something went wrong", 140).replace(/[.!?]$/, "")}.`;
  pushNotice({ taskId: t.id, kind: t.status === "done" ? "done" : "failed", text: addressed(text) });
  notify(config.name, text, `Task ${t.id}`).catch(() => {});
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

/** What the voice app hasn't said yet. */
export function pendingNotices(): Notice[] {
  return [...load().notices];
}

/** The voice app has said (or asked) it. */
export function ackNotice(id: string): boolean {
  const before = load().notices.length;
  dropNotice(id);
  return load().notices.length !== before;
}

async function codeChanges(t: Task): Promise<string> {
  if (!t.cwd || !t.base) return "";
  try {
    const commits = await git(t.cwd, ["log", "--oneline", `${t.base}..HEAD`]);
    const stat = await git(t.cwd, ["diff", "--shortstat", t.base]);
    const dirty = await git(t.cwd, ["status", "--porcelain"]);
    const out = [commits ? `Commits on ${t.branch}:\n${commits}` : `No commits on ${t.branch}.`];
    if (stat) out.push(`Compared with where it started: ${stat}`);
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
  switch (t.status) {
    case "queued":
      return `#${t.id} ${t.title}: waiting to start (${config.tasksMax} run at a time).`;
    case "running":
      return `#${t.id} ${t.title}: working, ${took(t.startedAt)} so far${t.activity ? ` (${t.activity.replace(/…$/, "").toLowerCase()})` : ""}.`;
    case "waiting":
      return `#${t.id} ${t.title}: waiting for his okay to ${t.approval?.summary ?? "go on"}.`;
    case "done":
      return `#${t.id} ${t.title}: done ${ago(t.endedAt)}. ${firstSentence(t.summary ?? "")}${t.branch ? ` (Branch ${t.branch}.)` : ""}`.trim();
    case "failed":
      return `#${t.id} ${t.title}: didn't finish (${t.error ?? "error"}), ${ago(t.endedAt)}.`;
    case "cancelled":
      return `#${t.id} ${t.title}: stopped ${ago(t.endedAt)}.`;
  }
}

/** What's running, waiting or finished in the last day. */
export function listTasks(): string {
  const day = Date.now() - 24 * 3600_000;
  const rows = load()
    .tasks.filter((t) => ACTIVE.includes(t.status) || Date.parse(t.endedAt ?? t.createdAt) > day)
    .slice(0, 10);
  return rows.length ? rows.map(describe).join("\n") : "No background tasks today.";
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
  if (!t) throw new Error(`No task matches "${query}".`);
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
