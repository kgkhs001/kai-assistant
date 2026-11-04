// Keeping the machine and the repos clean. Task copies of his repos pile up (36 GB in November 2026).
//
// Safe by construction:
//   - Dependencies and build output in a finished task's copy are regenerable, so they go after a few days.
//   - A copy is removed, with its branch, only if it has nothing uncommitted and its work is already in the default
//     branch (or was merged through a PR, or it never had commits of its own). Unmerged work is never touched.

import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { log, paths } from "./config.js";
import { allTasks } from "./tasks.js";

const run = promisify(execFile);
const REGENERABLE = ["node_modules", ".next", "dist", ".turbo", "coverage", "out", ".vercel/output"];

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await run("git", ["-C", cwd, ...args], { timeout: 60_000, maxBuffer: 16 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
  return stdout.trim();
}

async function sizeKb(p: string): Promise<number> {
  try {
    const { stdout } = await run("du", ["-sk", p], { timeout: 120_000 });
    return Number(stdout.split(/\s+/)[0]) || 0;
  } catch {
    return 0;
  }
}

export type CopyVerdict = { dir: string; action: "keep" | "strip" | "remove"; why: string; branch?: string; repo?: string };

async function defaultBranch(cwd: string): Promise<string> {
  const head = await git(cwd, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]).catch(() => "");
  if (head) return head;
  for (const b of ["origin/main", "main", "origin/master", "master"]) {
    if (await git(cwd, ["rev-parse", "--verify", "--quiet", b]).catch(() => "")) return b;
  }
  return "HEAD";
}

/** Merged through a PR whose head is exactly this commit (so nothing was added after the merge). */
async function mergedThroughPr(cwd: string, branch: string): Promise<boolean> {
  try {
    const head = await git(cwd, ["rev-parse", "HEAD"]);
    const { stdout } = await run("gh", ["pr", "list", "--head", branch, "--state", "merged", "--json", "headRefOid", "-q", ".[].headRefOid"], { cwd, timeout: 20_000 });
    return stdout.split("\n").map((x) => x.trim()).includes(head);
  } catch {
    return false;
  }
}

/** What should happen to one task copy. Anything unclear is a keep. */
export async function judgeCopy(dir: string, opts: { active: boolean; ageDays: number; stripAfterDays?: number }): Promise<CopyVerdict> {
  const keep = (why: string): CopyVerdict => ({ dir, action: "keep", why });
  if (opts.active) return keep("task still running");
  let branch = "";
  let dirty = "";
  let main = "";
  try {
    branch = await git(dir, ["rev-parse", "--abbrev-ref", "HEAD"]);
    dirty = await git(dir, ["status", "--porcelain"]);
    main = await defaultBranch(dir);
  } catch {
    return keep("not a readable git copy");
  }
  const repo = await git(dir, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).then((g) => path.dirname(g)).catch(() => undefined);
  const base: CopyVerdict = { dir, action: "keep", why: "", branch, repo };
  const strip = (why: string): CopyVerdict => ({ ...base, action: opts.ageDays >= (opts.stripAfterDays ?? 3) ? "strip" : "keep", why });
  if (dirty) return strip("has uncommitted work");
  const ahead = Number(await git(dir, ["rev-list", "--count", `${main}..HEAD`]).catch(() => "-1"));
  if (ahead === 0) return { ...base, action: "remove", why: `nothing beyond ${main}` };
  if (ahead > 0 && branch !== "HEAD" && (await mergedThroughPr(dir, branch))) return { ...base, action: "remove", why: "merged through a PR" };
  return strip(`${ahead} unmerged commit${ahead === 1 ? "" : "s"}`);
}

export type CleanupResult = { removed: string[]; stripped: string[]; kept: { dir: string; why: string }[]; freedKb: number; dryRun: boolean };

export async function cleanupCopies(opts: { dryRun?: boolean; stripAfterDays?: number } = {}): Promise<CleanupResult> {
  const result: CleanupResult = { removed: [], stripped: [], kept: [], freedKb: 0, dryRun: Boolean(opts.dryRun) };
  let names: string[] = [];
  try {
    names = fs.readdirSync(paths.worktrees);
  } catch {
    return result;
  }
  const tasks = allTasks();
  for (const name of names) {
    const dir = path.join(paths.worktrees, name);
    const stat = fs.statSync(dir, { throwIfNoEntry: false });
    if (!stat?.isDirectory()) continue;
    const task = tasks.find((t) => t.cwd === dir);
    const active = Boolean(task && ["queued", "running", "waiting"].includes(task.status));
    const last = task?.endedAt ? Date.parse(task.endedAt) : stat.mtimeMs;
    const v = await judgeCopy(dir, { active, ageDays: (Date.now() - last) / 86_400_000, stripAfterDays: opts.stripAfterDays });
    if (v.action === "keep") {
      result.kept.push({ dir: name, why: v.why });
      continue;
    }
    if (v.action === "remove") {
      if (!opts.dryRun && v.repo) {
        result.freedKb += await sizeKb(dir);
        await git(v.repo, ["worktree", "remove", "--force", dir]);
        if (v.branch && v.branch !== "HEAD") await git(v.repo, ["branch", "-D", v.branch]).catch(() => "");
      }
      result.removed.push(`${name} (${v.why})`);
      continue;
    }
    // strip
    let any = false;
    for (const sub of REGENERABLE) {
      const target = path.join(dir, sub);
      const st = fs.lstatSync(target, { throwIfNoEntry: false });
      if (!st) continue;
      // Only what git ignores: a repo that commits its build output keeps it.
      const ignored = await git(dir, ["check-ignore", "-q", sub]).then(() => true, () => false);
      if (!ignored) continue;
      any = true;
      if (opts.dryRun) continue;
      if (!st.isSymbolicLink()) result.freedKb += await sizeKb(target);
      fs.rmSync(target, { recursive: !st.isSymbolicLink(), force: true });
    }
    if (any) result.stripped.push(`${name} (${v.why})`);
    else result.kept.push({ dir: name, why: v.why });
  }
  if (!opts.dryRun && (result.removed.length || result.stripped.length)) log("cleanup", `removed ${result.removed.length}, stripped ${result.stripped.length}, freed ${Math.round(result.freedKb / 1024)} MB`);
  return result;
}

export function cleanupText(r: CleanupResult): string {
  const gb = (r.freedKb / 1024 / 1024).toFixed(1);
  const head = r.dryRun
    ? `Would remove ${r.removed.length} copies and strip ${r.stripped.length}; ${r.kept.length} stay.`
    : `Removed ${r.removed.length} copies, stripped ${r.stripped.length}, freed ${gb} GB; ${r.kept.length} stay.`;
  return [head, ...r.removed.map((x) => `remove: ${x}`), ...r.stripped.map((x) => `strip: ${x}`), ...r.kept.map((x) => `keep: ${x.dir} (${x.why})`)].join("\n");
}
