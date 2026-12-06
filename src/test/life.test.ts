import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

// A scratch home and a scratch ~/Developer with a few repos.
const home = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-life-test-"));
const dev = path.join(home, "Developer");
process.env.JARVIS_HOME = home;
process.env.JARVIS_PROJECT_ROOTS = dev;
process.env.TZ = "America/New_York";
delete process.env.JARVIS_ROUTINES;
delete process.env.JARVIS_TASKS_MAX;
// Don't let this machine's git identity (or commit signing) leak into the scratch repos.
fs.writeFileSync(path.join(home, "gitconfig"), "");
process.env.GIT_CONFIG_GLOBAL = path.join(home, "gitconfig");
process.env.GIT_CONFIG_NOSYSTEM = "1";

const git = (dir: string, ...args: string[]) =>
  execFileSync("git", ["-C", dir, "-c", "user.email=k@example.com", "-c", "user.name=K", ...args], { stdio: "pipe" }).toString();
function repo(rel: string, pkg?: Record<string, unknown>): string {
  const dir = path.join(dev, rel);
  fs.mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main", dir]);
  if (pkg) fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify(pkg));
  fs.writeFileSync(path.join(dir, "README.md"), "# x\n");
  git(dir, "add", ".");
  git(dir, "commit", "-q", "-m", "first commit");
  return dir;
}
const kanhaDir = repo("companies/kanha/reservation", {
  name: "superbook",
  scripts: { dev: "next dev", test: "node -e \"console.log('12 passed')\"", lint: "node -e \"console.error('x.ts: unused var'); process.exit(1)\"", "db:migrate": "prisma migrate dev", "test:integration": "vitest", deploy: "x" },
});
repo("companies/ggcweb/merrill-website", { name: "app", scripts: { dev: "next dev", deploy: "next build && rsync" } });
repo("companies/gopala-labs/ag-order-receiving", { name: "truckday", scripts: { dev: "next dev" } });
repo("personal/side-thing");
repo("archive/old-clone"); // his rule: archive/ is dead copies, not projects
fs.mkdirSync(path.join(dev, "companies/kanha/reservation/node_modules/pkg/.git"), { recursive: true }); // must not be scanned

const { ensureHome, paths } = await import("../config.js");
ensureHome();
const { ensurePersonalFiles, personalPrompt, vocabulary, PROJECTS_TEMPLATE } = await import("../personal.js");
// Point the curated projects at the scratch folder.
const curated = JSON.parse(JSON.stringify(PROJECTS_TEMPLATE)) as typeof PROJECTS_TEMPLATE;
for (const p of Object.values(curated.projects) as { path?: string }[]) if (p.path) p.path = p.path.replace("~/Developer", dev);
ensurePersonalFiles();
fs.writeFileSync(paths.projects, JSON.stringify(curated));

const { findProject, listProjects, refreshScan, runScript, statusReport } = await import("../projects.js");
const { worklist, parse } = await import("../worklist.js");
const { jobs } = await import("../jobs.js");
const { fitness, sessionFrom } = await import("../fitness.js");
const { study } = await import("../study.js");
const { jarvisTools } = await import("../tools.js");
const { ALWAYS_ALLOW, ALWAYS_ASK, levelAllowed, summarize, activity } = await import("../permissions.js");
const { routinePrompt } = await import("../routines.js");

test("first run writes ME.md, WORK.md and projects.json, and the prompt carries his world", () => {
  for (const f of [paths.me, paths.work, paths.projects]) assert.ok(fs.existsSync(f), f);
  const p = personalPrompt();
  assert.match(p, /Kanha/);
  assert.match(p, /Files live in ~\/Documents/);
  assert.match(p, /code_task/);
  assert.ok(!/birth|marriage/i.test(p), "nothing sensitive about other people");
  assert.ok(vocabulary().includes("Kanha") && vocabulary().includes("TruckDay"));
});

test("separate asks become separate background tasks that run side by side", async () => {
  const { config } = await import("../config.js");
  assert.equal(config.tasksMax, 4, "four at once by default, not two in a line");
  const p = personalPrompt();
  assert.match(p, /one background_task per ask, all in the same turn/);
  assert.match(p, /never fold a new ask into a running task or hold it until one finishes/);
  const bg = jarvisTools().find((t) => (t as { name: string }).name === "background_task") as { description: string };
  assert.match(bg.description, /side by side \(up to 4 at once\)/);
  assert.match(bg.description, /call this once per ask in the same turn/);
});

test("code walkthroughs: explain only the file he points at, and check which file is open first", async () => {
  const p = personalPrompt();
  assert.match(p, /Code walkthroughs/);
  assert.match(p, /Explain only the file or lines he just named or pointed at, and only when he asks/);
  assert.match(p, /never narrate, tour or pre-explain other files/);
  assert.match(p, /call frontmost_app and read the file named in the editor's window title/);
  assert.match(p, /never go by which file came up earlier in the conversation/);
  const fa = jarvisTools().find((t) => (t as { name: string }).name === "frontmost_app") as { description: string };
  assert.match(fa.description, /window title names the open file/);
});

test("projects: the scan finds repos (not node_modules), and spoken names resolve, including mishearings", async () => {
  const cache = await refreshScan(true);
  assert.ok(cache.repos.some((r) => r.path === kanhaDir));
  assert.ok(!cache.repos.some((r) => r.path.includes("node_modules")));
  assert.ok(!cache.repos.some((r) => r.path.includes("/archive/")), "archive/ is skipped");
  const all = listProjects(cache);
  assert.ok(all.some((p) => p.discovered && p.name === "side-thing"));
  assert.equal(findProject("Connor")?.key, "kanha");
  assert.equal(findProject("the Merrill site")?.key, "merrill");
  assert.equal(findProject("truck day")?.key, "truckday");
  assert.equal(findProject("superbook")?.key, "kanha");
  assert.equal(findProject("zzz"), null);
});

test("projects: status reports today's commits and uncommitted work", async () => {
  fs.writeFileSync(path.join(kanhaDir, "new.ts"), "x");
  const all = await statusReport();
  assert.match(all, /Kanha: 1 commit \(first commit\), 1 uncommitted/);
  const one = await statusReport("kanha");
  assert.match(one, /git: main, 1 uncommitted change/);
  assert.match(one, /scripts: dev, test, lint/);
  // Work pushed to another branch (like a cloud Claude Code session) counts when fetching.
  git(kanhaDir, "checkout", "-q", "-b", "claude/promos-fix");
  fs.writeFileSync(path.join(kanhaDir, "promos.ts"), "fix");
  git(kanhaDir, "add", "promos.ts");
  execFileSync("git", ["-C", kanhaDir, "-c", "user.email=claude@example.com", "-c", "user.name=Claude", "commit", "-q", "-m", "Fix promos validation"]);
  git(kanhaDir, "checkout", "-q", "main");
  assert.ok(!/Fix promos validation/.test(await statusReport("kanha")), "his own commits only, by default");
  assert.match(await statusReport("kanha", "midnight", true), /today: .*Fix promos validation/);
});

test("projects: tests and lint run and report; deploys, migrations and integration tests don't run on their own", async () => {
  assert.match(await runScript("kanha", "test"), /test passed[\s\S]*12 passed/);
  assert.match(await runScript("kanha", "lint"), /lint failed \(exit 1\)[\s\S]*unused var/);
  await assert.rejects(() => runScript("kanha", "db:migrate"), /don't run "db:migrate" on my own/);
  await assert.rejects(() => runScript("kanha", "deploy"), /project_deploy/);
  await assert.rejects(() => runScript("kanha", "test:integration"), /on my own/);
  await assert.rejects(() => runScript("kanha", "nope"), /has no "nope" script/);
});

test("work list: read by project, mark done by his words, add, reopen", () => {
  assert.match(worklist.report("kanha"), /\/promos/);
  assert.match(worklist.report("connor"), /\/promos/);
  assert.match(worklist.change("done", "the promos bug", "kanha"), /Marked done \(Kanha\): Bug: \/promos/);
  assert.ok(parse().find((i) => i.text.startsWith("Bug: /promos"))?.done);
  assert.match(worklist.report("kanha"), /Done this week: Bug: \/promos/);
  assert.match(worklist.add("kanha", "Add Sentry to the booking engine"), /Added to Kanha/);
  assert.match(worklist.add("Laser cutting", "Order plywood"), /Added to Laser cutting/);
  assert.match(worklist.report("laser"), /Order plywood/);
  assert.match(worklist.change("reopen", "promos"), /Reopened/);
  assert.throws(() => worklist.change("done", "stripe"), /Which one\?/);
  assert.throws(() => worklist.change("done", "unicorn rodeo"), /Nothing in WORK.md matches/);
});

test("job tracker: add, catch duplicates, apply sets a follow-up, pipeline summary", () => {
  const a = jobs.add({ company: "Stripe", role: "Software Engineer, Payments", url: "https://stripe.com/jobs/1?src=x" });
  assert.equal(a.duplicate, false);
  assert.equal(jobs.add({ company: "stripe", role: "Software Engineer, Payments" }).duplicate, true);
  assert.equal(jobs.add({ company: "Other", role: "X", url: "https://stripe.com/jobs/1" }).duplicate, true);
  const j = jobs.update({ company: "Stripe" }, { status: "applied", notes: "referral from LinkedIn" });
  assert.equal(j.status, "applied");
  assert.ok(j.followUp && j.appliedAt);
  assert.equal(jobs.due(jobs.load(), "2099-01-01").length, 1);
  assert.match(jobs.summary(), /Pipeline: 1 applied/);
  assert.throws(() => jobs.update({ company: "Nowhere" }, { status: "applied" }), /No job/);
});

test("fitness: protein adds up, the split rotates lift → core → other lift, weight trend toward the goal", () => {
  assert.equal(sessionFrom("chest and tris"), "chest+triceps");
  assert.equal(sessionFrom("pull day: rows and curls"), "back+biceps");
  assert.equal(sessionFrom("abs"), "core");
  fitness.log({ kind: "workout", text: "back and biceps", date: "2026-10-01" });
  assert.equal(fitness.nextSession(fitness.load(), "2026-10-02").session, "core");
  fitness.log({ kind: "workout", session: "core", date: "2026-10-02" });
  assert.equal(fitness.nextSession(fitness.load(), "2026-10-03").session, "chest+triceps");
  fitness.log({ kind: "protein", value: 40, date: "2026-10-03" });
  fitness.log({ kind: "meal", text: "chicken bowl", value: 45, date: "2026-10-03" });
  assert.equal(fitness.proteinOn("2026-10-03"), 85);
  fitness.log({ kind: "weight", value: 185, date: "2026-09-20" });
  fitness.log({ kind: "weight", value: 183, date: "2026-10-03" });
  const r = fitness.todayReport("2026-10-03");
  assert.match(r, /Protein today: 85 g of 130–150 g \(45 g to go\)/);
  assert.match(r, /Today's session: chest\+triceps/);
  assert.match(r, /183 lb on 2026-10-03/);
  assert.match(r, /lb\/week to reach 167/);
});

test("study: new cards first, then spaced reviews; ids stay stable", () => {
  const first = study.next("marathi", 3, "2026-10-01");
  assert.equal(first.length, 3);
  assert.equal(study.next("marathi", 3, "2026-10-01")[0].id, first[0].id);
  const c = study.log("marathi", first[0].id, "good", "2026-10-01");
  assert.equal(c.box, 1);
  assert.equal(c.due, "2026-10-02");
  assert.equal(study.next("marathi", 5, "2026-10-01").length, 2, "three new cards a day");
  assert.equal(study.next("marathi", 5, "2026-10-02")[0].id, first[0].id, "yesterday's card comes back first");
  const again = study.log("marathi", "jevan", "again", "2026-10-02");
  assert.equal(again.due, "2026-10-03");
  assert.throws(() => study.log("marathi", "quantum physics", "good"), /No marathi card/);
});

test("tools: every new tool is listed; routine ones run freely; a deploy asks only at the careful level", () => {
  const names = jarvisTools().map((t) => (t as { name: string }).name);
  for (const n of ["projects_list", "project_status", "project_open", "project_run", "project_stop", "project_logs", "project_deploy", "code_task", "find_files", "worklist", "worklist_update", "jobs_add", "jobs_update", "jobs_list", "fitness_log", "fitness_today", "study_next", "study_log", "brief_today"]) {
    assert.ok(names.includes(n), n);
    if (n === "project_deploy") assert.ok(!ALWAYS_ASK.includes(`mcp__jarvis__${n}`) && !ALWAYS_ALLOW.includes(`mcp__jarvis__${n}`) && levelAllowed("money").includes(`mcp__jarvis__${n}`) && !levelAllowed("careful").includes(`mcp__jarvis__${n}`));
    else assert.ok(ALWAYS_ALLOW.includes(`mcp__jarvis__${n}`), n);
  }
  const deploy = jarvisTools().find((t) => (t as { name: string }).name === "project_deploy") as { _meta?: Record<string, unknown> };
  assert.equal(deploy._meta?.["anthropic/requiresUserInteraction"], undefined);
  assert.equal(summarize("mcp__jarvis__project_deploy", { project: "merrill" }), "deploy merrill to production");
  assert.equal(activity("mcp__jarvis__code_task", { project: "kanha", task: "x" }), "Handing it to Claude Code in kanha…");
});

test("routines: no job scouting (he isn't looking); the weekday brief carries the business decisions; all three ask for plain text", () => {
  const wed = routinePrompt("morning", new Date("2026-10-07T12:00:00Z"));
  const sat = routinePrompt("morning", new Date("2026-10-10T12:00:00Z"));
  assert.ok(!/jobs_add/.test(wed) && !/jobs_add/.test(sat));
  assert.match(wed, /spend review/);
  for (const r of ["morning", "evening", "weekly"] as const) assert.match(routinePrompt(r), /Don't mention tools, sources/);
});
