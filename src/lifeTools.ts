// Kairo's tools for Krishna's own world: his projects, his work list, the job hunt, training, learning,
// files, and the daily brief. Part of the "jarvis" MCP server (tool names mcp__jarvis__<name>).

import { tool } from "@anthropic-ai/claude-agent-sdk";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { gate } from "./policy.js";
import { isMac, machineWord } from "./platform.js";
import { config } from "./config.js";
import { fitness, SESSIONS } from "./fitness.js";
import { JOB_STATUSES, jobs } from "./jobs.js";
import { codeTask, deployProject, listProjects, openProject, refreshScan, runScript, serverLogs, statusReport, stopServer, tildify } from "./projects.js";
import { briefToday } from "./routines.js";
import { study, subjectOf } from "./study.js";
import { cancelTask, listTasks, startTask, taskResult } from "./tasks.js";
import { worklist } from "./worklist.js";

const run = promisify(execFile);

type Result = { content: { type: "text"; text: string }[]; isError?: boolean };
const ok = (t: string): Result => ({ content: [{ type: "text", text: t }] });
const guard = async (fn: () => Promise<string> | string): Promise<Result> => {
  try {
    return ok(await fn());
  } catch (e) {
    return { content: [{ type: "text", text: `Error: ${e instanceof Error ? e.message : String(e)}` }], isError: true };
  }
};

const KINDS: Record<string, string[]> = {
  pdf: [".pdf"],
  document: [".pdf", ".docx", ".doc", ".pages", ".md", ".txt", ".rtf", ".odt"],
  spreadsheet: [".xlsx", ".xls", ".csv", ".numbers"],
  presentation: [".pptx", ".ppt", ".key"],
  image: [".png", ".jpg", ".jpeg", ".heic", ".gif", ".webp"],
};
const NOISE = /[\\/](Library|AppData|node_modules|\.git|\.Trash|\.next|dist|build|archive|\.cache)[\\/]/;

/**
 * Without Spotlight (Windows, Linux): walk his folders for names that contain every word of the query. Bounded in time
 * and size, newest first after sorting, so it answers in a few seconds even on a big disk.
 */
export function walkFind(root: string, query: string, o: { maxMs?: number; maxHits?: number; maxDepth?: number } = {}): string[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const until = Date.now() + (o.maxMs ?? 8000);
  const hits: string[] = [];
  const stack: [string, number][] = [[root, 0]];
  while (stack.length && Date.now() < until && hits.length < (o.maxHits ?? 200)) {
    const [dir, depth] = stack.pop() as [string, number];
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (e.name.startsWith(".") || e.isSymbolicLink()) continue;
      const full = path.join(dir, e.name);
      if (NOISE.test(full + path.sep)) continue;
      const name = e.name.toLowerCase();
      if (words.every((w) => name.includes(w))) hits.push(full);
      if (e.isDirectory() && depth < (o.maxDepth ?? 8)) stack.push([full, depth + 1]);
    }
  }
  return hits;
}

/** Spotlight: names first, then contents. */
export async function findFiles(query: string, kind = "any", folder?: string, limit = 12): Promise<string> {
  const home = os.homedir();
  const where = folder ? folder.replace(/^~(?=$|[\\/])/, home) : home;
  const exts = KINDS[kind];
  const search = async (args: string[]) => {
    if (!isMac) return args[0] === "-name" ? walkFind(where, query) : []; // no Spotlight: names only
    try {
      const { stdout } = await run("mdfind", ["-onlyin", where, ...args], { timeout: 20_000, maxBuffer: 8 * 1024 * 1024 });
      return stdout.split("\n").filter(Boolean);
    } catch {
      return [];
    }
  };
  let hits = await search(["-name", query]);
  if (hits.length < 3) hits = [...hits, ...(await search([query]))];
  const seen = new Set<string>();
  const wanted = (p: string) => {
    if (kind === "folder") return Boolean(fs.statSync(p, { throwIfNoEntry: false })?.isDirectory());
    return !exts || exts.includes(path.extname(p).toLowerCase());
  };
  const rows = hits
    .filter((p) => !NOISE.test(p + "/") && !seen.has(p) && Boolean(seen.add(p)))
    .filter(wanted)
    .map((p) => ({ p, m: fs.statSync(p, { throwIfNoEntry: false })?.mtimeMs ?? 0 }))
    .sort((a, b) => b.m - a.m)
    .slice(0, limit);
  if (!rows.length) return `Nothing on this ${machineWord()} matches "${query}".`;
  return rows.map(({ p, m }) => `${tildify(p)}  (${m ? new Date(m).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" }) : "?"})`).join("\n");
}

export function lifeTools() {
  const deploy = tool(
    "project_deploy",
    "Deploy one of Krishna's projects to production with its configured deploy command (e.g. the Merrill Farm Inn site: build + rsync to SiteGround). Runs in a Terminal window and waits for it to finish. Check it's live afterwards.",
    { project: z.string().min(1) },
    async ({ project }) => guard(() => deployProject(project)),
  );
  // Only at the level where a deploy waits for his yes.
  if (gate("mcp__jarvis__project_deploy", {})) (deploy as { _meta?: Record<string, unknown> })._meta = { "anthropic/requiresUserInteraction": true };

  return [
    // ---- projects ----
    tool(
      "projects_list",
      "Krishna's code projects (his companies' apps, client sites, school, personal) with where they live and what they are.",
      { rescan: z.boolean().optional().describe("Scan ~/Developer again for new repos") },
      async ({ rescan }) =>
        guard(async () => {
          const cache = await refreshScan(Boolean(rescan));
          const ps = listProjects(cache);
          return ps.length
            ? ps.map((p) => `${p.name}${p.key !== p.name.toLowerCase() ? ` [${p.key}]` : ""}: ${p.path ? tildify(p.path) : "(path unknown)"}${p.description ? " — " + p.description : ""}${p.prod ? " · " + p.prod : ""}`).join("\n")
            : "No projects found in ~/Developer.";
        }),
    ),
    tool(
      "project_status",
      "Git status across all of Krishna's projects (what he committed today, uncommitted or unpushed work), or the details of one project (branch, changes, scripts, dev server, live URL).",
      {
        project: z.string().optional(),
        since: z.string().optional().describe('git --since value, default "midnight"; e.g. "7 days ago"'),
        fetch: z.boolean().optional().describe("Fetch from GitHub first and count commits on every branch (his cloud Claude Code sessions push there)"),
      },
      async ({ project, since, fetch }) => guard(() => statusReport(project || undefined, since || "midnight", Boolean(fetch))),
    ),
    tool(
      "project_open",
      "Open a project: in his editor (default), a Terminal window there, the browser (local dev server or live site), or all of them.",
      { project: z.string().min(1), what: z.enum(["editor", "terminal", "browser", "all"]).optional() },
      async ({ project, what }) => guard(() => openProject(project, what ?? "editor")),
    ),
    tool(
      "project_run",
      "Run a project's npm script: dev/start servers run in the background (and open the browser); tests, lint, typecheck and build run and report back. Deploys, migrations, seeds and pushes are not run this way.",
      { project: z.string().min(1), script: z.string().min(1), open_browser: z.boolean().optional() },
      async ({ project, script, open_browser }) => guard(() => runScript(project, script, open_browser ?? true)),
    ),
    tool("project_stop", "Stop a project's dev server that Kairo started.", { project: z.string().min(1) }, async ({ project }) => guard(() => stopServer(project))),
    tool(
      "project_logs",
      "The latest output of a project's dev server or deploy (to see why something failed).",
      { project: z.string().min(1), lines: z.number().int().min(5).max(200).optional() },
      async ({ project, lines }) => guard(() => serverLogs(project, lines ?? 40)),
    ),
    deploy,
    tool(
      "code_task",
      "Hand a coding job to Claude Code inside one of Krishna's projects: opens a Terminal window running Claude Code there with the task, so he can watch and steer. Use for real code changes (bugs, features, refactors). Write a complete task: goal, context, constraints, how to verify. plan: true makes it plan before editing.",
      { project: z.string().min(1), task: z.string().min(10).max(20_000), plan: z.boolean().optional() },
      async ({ project, task, plan }) => guard(() => codeTask(project, task, Boolean(plan))),
    ),
    tool(
      "find_files",
      "Search the whole Mac with Spotlight for documents and files by name or content (resumes, contracts, PRDs, invoices, manifests). kind narrows the type.",
      {
        query: z.string().min(1),
        kind: z.enum(["any", "document", "pdf", "spreadsheet", "presentation", "image", "folder"]).optional(),
        folder: z.string().optional().describe("Limit to a folder, e.g. ~/Documents"),
      },
      async ({ query, kind, folder }) => guard(() => findFiles(query, kind ?? "any", folder)),
    ),

    // ---- work list ----
    tool(
      "worklist",
      "Krishna's open work by project (WORK.md): job search, Kanha, TruckDay, stores, websites, Kairo. Optionally one project.",
      { project: z.string().optional() },
      async ({ project }) => guard(() => worklist.report(project || undefined)),
    ),
    tool(
      "worklist_update",
      "Update WORK.md: add a new item under a project, mark one done when he says it's finished, reopen it, or remove it. Items are matched by their words.",
      { action: z.enum(["add", "done", "reopen", "remove"]), item: z.string().min(2), project: z.string().optional() },
      async ({ action, item, project }) =>
        guard(() => {
          if (action === "add") {
            if (!project) throw new Error("Which project should it go under?");
            return worklist.add(project, item);
          }
          return worklist.change(action, item, project || undefined);
        }),
    ),

    // ---- job hunt ----
    tool(
      "jobs_add",
      "Add a role to Krishna's job tracker: one he found or applied to. Duplicates (same link, or same company and title) are caught. status applied sets a follow-up a week out.",
      {
        company: z.string().min(1),
        role: z.string().min(1),
        url: z.string().optional(),
        status: z.enum(JOB_STATUSES).optional(),
        location: z.string().optional(),
        salary: z.string().optional(),
        source: z.string().optional(),
        notes: z.string().optional(),
      },
      async (a) =>
        guard(() => {
          const { job, duplicate } = jobs.add(a);
          return duplicate ? `Already tracked: ${job.company} — ${job.role} (${job.status}) [${job.id}].` : `Added ${job.company} — ${job.role} (${job.status}) [${job.id}]${job.followUp ? `, follow up ${job.followUp}` : ""}.`;
        }),
    ),
    tool(
      "jobs_update",
      "Update a tracked role: new status (applied, interviewing, offer, rejected, skipped), a note, or a follow-up date (YYYY-MM-DD). Find it by id, or by company (and role).",
      {
        id: z.string().optional(),
        company: z.string().optional(),
        role: z.string().optional(),
        status: z.enum(JOB_STATUSES).optional(),
        notes: z.string().optional(),
        follow_up: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      },
      async ({ id, company, role, status, notes, follow_up }) =>
        guard(() => {
          const j = jobs.update({ id, company, role }, { status, notes, followUp: follow_up });
          return `${j.company} — ${j.role}: ${j.status}${j.followUp ? `, follow up ${j.followUp}` : ""}.`;
        }),
    ),
    tool(
      "jobs_list",
      "Krishna's job pipeline: counts by status, follow-ups due, and the roles (optionally one status).",
      { status: z.enum(JOB_STATUSES).optional(), limit: z.number().int().min(1).max(50).optional() },
      async ({ status, limit }) => guard(() => jobs.summary(status, limit ?? 15)),
    ),

    // ---- training and food ----
    tool(
      "fitness_log",
      "Log training or food: kind workout (session: back+biceps, chest+triceps, core or rest; text for details), protein (value = grams), meal (text; value = grams of protein if known), weight (value = pounds), or note.",
      {
        kind: z.enum(["workout", "protein", "meal", "weight", "note"]),
        value: z.number().min(0).max(2000).optional(),
        text: z.string().max(500).optional(),
        session: z.enum(SESSIONS).optional(),
        date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("Defaults to today"),
      },
      async (e) =>
        guard(() => {
          const entry = fitness.log(e);
          const what =
            entry.kind === "workout"
              ? `${entry.session ?? "workout"}${entry.text ? ` (${entry.text})` : ""}`
              : entry.kind === "weight"
                ? `${entry.value} lb`
                : entry.kind === "protein"
                  ? `${entry.value} g protein`
                  : entry.text ?? entry.kind;
          return `Logged ${what}.\n${fitness.todayReport(entry.date)}`;
        }),
    ),
    tool(
      "fitness_today",
      "Today's training and food: protein so far vs his 130–150 g target, today's session in his split (or what he did), weight trend toward 167 lb by December. week: true gives the last 7 days.",
      { week: z.boolean().optional() },
      async ({ week }) => guard(() => (week ? fitness.weekReport() : fitness.todayReport())),
    ),

    // ---- learning ----
    tool(
      "study_next",
      "What to practice now in Marathi or system design (spaced repetition: due reviews first, then new cards). Returns cards with the answer side, so quiz him before revealing it.",
      { subject: z.string().min(3), count: z.number().int().min(1).max(10).optional() },
      async ({ subject, count }) =>
        guard(() => {
          const s = subjectOf(subject);
          const cards = study.next(s, count ?? 3);
          if (!cards.length) return `Nothing due in ${s} right now. ${study.progress(s)}`;
          return `${study.progress(s)}\n` + cards.map((c) => `[${c.id}] ${c.front}\n    → ${c.back}${c.seen ? ` (box ${c.box})` : " (new)"}`).join("\n");
        }),
    ),
    tool(
      "study_log",
      "Record how he did on a card (good / again), or add a new card he just learned (add: true with front and back).",
      {
        subject: z.string().min(3),
        card: z.string().min(1).describe("Card id or its words (the front, for add)"),
        result: z.enum(["good", "again"]).optional(),
        add: z.boolean().optional(),
        back: z.string().optional().describe("For add: the meaning or the answer"),
      },
      async ({ subject, card, result, add, back }) =>
        guard(() => {
          const s = subjectOf(subject);
          if (add) {
            const c = study.add(s, card, back ?? "");
            return `Added to ${s}: ${c.front}`;
          }
          const c = study.log(s, card, result ?? "good");
          return `${c.front}: ${c.last === "good" ? `next review ${c.due}` : "back tomorrow"}.`;
        }),
    ),

    // ---- briefs ----
    tool("brief_today", "This morning's brief (and tonight's wrap-up or this week's review, if written).", {}, async () => guard(() => briefToday())),

    // ---- background tasks ----
    tool(
      "background_task",
      `Start a task that runs in the background while he keeps working: research, drafts and reports, going through files, email or his projects, code changes, anything that takes more than a minute. It works on its own and can't ask him questions, so give it complete instructions. It can't use the screen, mouse or keyboard. For work on one of his code projects, set project: it works in a separate copy on its own branch, never in his checkout. Returns at once; he's told when it's done. It never sits waiting for him: a step that needs his yes is parked and the rest gets finished. Tasks run side by side (up to ${config.tasksMax} at once): for several independent asks, call this once per ask in the same turn, even while other tasks are running. Every task lands in a thread (a number and name he can refer to); a follow-up to earlier work goes in that work's thread.`,
      {
        title: z.string().min(1).describe("A short spoken name in plain words, starting with 'the' (no paths or symbols), that he'll recognize when he hears it: 'the cottage pricing research', 'the promos bug fix'"),
        instructions: z.string().min(1).describe("Everything it needs: the goal, where to look, what to make and where, and what done looks like. For a follow-up, name the earlier task (\"task 340\") so the two are linked"),
        project: z.string().optional().describe("For code work: one of his projects, by name or the way he says it"),
        thread: z.string().optional().describe("For a follow-up: the thread it continues (its number, or words from its name). Leave out for new work"),
        cleared_money: z.string().max(300).optional().describe("Only if he said yes to it in this conversation: the exact money step he okayed (\"refund $149 to the Expedia guest on booking X\"), so the task doesn't stop for it"),
        cleared_delete: z.string().max(300).optional().describe("Only if he said yes to it in this conversation: exactly what he okayed deleting"),
      },
      async ({ title, instructions, project, thread, cleared_money, cleared_delete }) =>
        guard(async () => {
          const t = await startTask({ title, instructions, project, thread, cleared: { money: cleared_money || undefined, delete: cleared_delete || undefined } });
          const when = t.status === "queued" ? ` ${config.tasksMax} are already running, so it starts on its own the moment one finishes; tell him that plainly.` : "";
          return `Started task ${t.id} (${t.title}) in thread ${t.thread ?? "?"}${t.branch ? `, on the branch ${t.branch}` : ""}.${when} Tell him in one short sentence that you're on it, with the thread number; he'll hear when it's done.`;
        }),
    ),
    tool("tasks_list", "His background tasks: what's running and what it's doing, what's waiting for his okay, and what finished today.", {}, async () =>
      guard(() => listTasks()),
    ),
    tool(
      "tasks_result",
      "A background task's full report (by number, or words from its title), with where its files and branch are.",
      { task: z.string().min(1).describe("Its number, or words from its title; 'the last one' for the latest") },
      async ({ task }) => guard(() => taskResult(task)),
    ),
    tool(
      "tasks_cancel",
      "Stop a background task that's running or waiting (by number or words from its title).",
      { task: z.string().min(1) },
      async ({ task }) => guard(() => cancelTask(task)),
    ),
  ];
}
