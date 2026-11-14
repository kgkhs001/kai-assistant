import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

// A scratch home and ~/Developer, the mock brain (no API), and one task at a time.
const home = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-tasks-test-"));
const dev = path.join(home, "Developer");
process.env.JARVIS_HOME = home;
process.env.JARVIS_PROJECT_ROOTS = dev;
process.env.JARVIS_BRAIN = "mock";
process.env.JARVIS_TASKS_MAX = "1";
process.env.JARVIS_ADDRESS = "sir";
process.env.TZ = "America/New_York";
fs.writeFileSync(path.join(home, "gitconfig"), "");
process.env.GIT_CONFIG_GLOBAL = path.join(home, "gitconfig");
process.env.GIT_CONFIG_NOSYSTEM = "1";

const kanhaDir = path.join(dev, "companies/kanha/reservation");
fs.mkdirSync(kanhaDir, { recursive: true });
execFileSync("git", ["init", "-q", "-b", "main", kanhaDir]);
fs.writeFileSync(path.join(kanhaDir, "README.md"), "# kanha\n");
execFileSync("git", ["-C", kanhaDir, "-c", "user.email=k@example.com", "-c", "user.name=K", "add", "."]);
execFileSync("git", ["-C", kanhaDir, "-c", "user.email=k@example.com", "-c", "user.name=K", "commit", "-q", "-m", "first"]);

const { ensureHome, paths } = await import("../config.js");
ensureHome();
const { ensurePersonalFiles, PROJECTS_TEMPLATE } = await import("../personal.js");
ensurePersonalFiles();
const curated = JSON.parse(JSON.stringify(PROJECTS_TEMPLATE)) as typeof PROJECTS_TEMPLATE;
for (const p of Object.values(curated.projects) as { path?: string }[]) if (p.path) p.path = p.path.replace("~/Developer", dev);
fs.writeFileSync(paths.projects, JSON.stringify(curated));

const { startTask, listTasks, findTask, cancelTask, taskResult, pendingNotices, ackNotice, initTasks, taskCounts, taskBase } = await import("../tasks.js");
const { resolveApproval, pendingApprovals } = await import("../approvals.js");
const { stealsFocus, grabsScreen, BACKGROUND_OFF, ALWAYS_ALLOW, activity } = await import("../permissions.js");
const { jarvisTools } = await import("../tools.js");

const until = async (what: string, ok: () => boolean, ms = 8000) => {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
};
const task = (id: number) => findTask(String(id))!;

test("a background task runs on its own, then leaves a report and something to say", async () => {
  const t = await startTask({ title: "the cottage pricing research", instructions: "Look up what cottages near Conway charge on fall weekends." });
  assert.equal(t.status, "running", "a free slot: it starts at once");
  await until("done", () => task(t.id).status === "done");
  const done = task(t.id);
  assert.match(done.summary ?? "", /Mock brain here/);
  assert.ok(done.resultFile && fs.existsSync(done.resultFile), "the full record is written");
  assert.match(fs.readFileSync(done.resultFile!, "utf8"), /## What you asked[\s\S]*cottages near Conway/);
  const n = pendingNotices().find((x) => x.taskId === t.id);
  assert.equal(n?.kind, "done");
  assert.match(n!.text, /^Sir, the cottage pricing research is done\. Mock brain here/);
  assert.ok(ackNotice(n!.id));
  assert.ok(!pendingNotices().some((x) => x.id === n!.id), "said once, then gone");
  assert.match(listTasks(), new RegExp(`#${t.id} the cottage pricing research: done`));
});

test("only so many run at once: the rest wait their turn", async () => {
  const a = await startTask({ title: "the first job", instructions: "First thing." });
  const b = await startTask({ title: "the second job", instructions: "Second thing." });
  assert.equal(a.status, "running");
  assert.equal(b.status, "queued");
  assert.match(listTasks(), /the second job: waiting to start/);
  await until("both done", () => task(a.id).status === "done" && task(b.id).status === "done");
  for (const n of pendingNotices()) ackNotice(n.id);
});

test("a step that needs his okay waits for him (without stopping anything else) and goes on when he says yes", async () => {
  const t = await startTask({ title: "the cleanup", instructions: "Run the cleanup script (needs approve)." });
  await until("waiting", () => task(t.id).status === "waiting");
  const n = pendingNotices().find((x) => x.taskId === t.id && x.kind === "approval");
  assert.ok(n?.approvalId, "the voice app gets something to ask");
  assert.equal(n!.preface, "Sir, the cleanup needs your okay.");
  assert.equal(n!.ask, "say hello in Terminal");
  assert.ok(pendingApprovals().some((r) => r.id === n!.approvalId), "answerable from the web app too");
  assert.equal(taskCounts().waiting, 1);
  assert.match(listTasks(), /the cleanup: waiting for his okay to say hello in Terminal/);
  assert.ok(resolveApproval(n!.approvalId!, true));
  await until("done", () => task(t.id).status === "done");
  assert.match(task(t.id).summary ?? "", /You approved it/);
  assert.ok(!pendingNotices().some((x) => x.kind === "approval"), "the question is withdrawn once answered");
  for (const x of pendingNotices()) ackNotice(x.id);
});

test("stopping a task while it waits for him", async () => {
  const t = await startTask({ title: "the risky one", instructions: "Do the thing that needs approve." });
  await until("waiting", () => task(t.id).status === "waiting");
  assert.match(cancelTask("risky"), new RegExp(`Stopped task ${t.id} \\(the risky one\\)`));
  assert.equal(task(t.id).status, "cancelled");
  assert.equal(pendingApprovals().length, 0, "its question is withdrawn");
  assert.ok(!pendingNotices().some((x) => x.taskId === t.id), "nothing left to say about it");
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(task(t.id).status, "cancelled", "stays stopped");
});

test("code work happens in its own copy of the repo, on its own branch", async () => {
  const t = await startTask({ title: "the promos bug fix", instructions: "Fix /promos returning invalid input.", project: "Connor" });
  assert.equal(t.project, "Kanha");
  assert.match(t.branch ?? "", /^kairo\/promos-bug-fix-\d+$/);
  assert.ok(t.cwd && fs.existsSync(path.join(t.cwd, "README.md")), "a full copy to work in");
  assert.ok(!t.cwd!.startsWith(kanhaDir), "not his checkout");
  const branches = execFileSync("git", ["-C", kanhaDir, "branch", "--list", "kairo/*"]).toString();
  assert.match(branches, /kairo\/promos-bug-fix/);
  assert.equal(execFileSync("git", ["-C", kanhaDir, "rev-parse", "--abbrev-ref", "HEAD"]).toString().trim(), "main", "his checkout stays on main");
  // (The mock brain asks for an okay whenever its instructions mention running something.)
  await until("an answer or a question", () => ["done", "waiting"].includes(task(t.id).status));
  if (task(t.id).status === "waiting") resolveApproval(task(t.id).approval!.id, true);
  await until("done", () => task(t.id).status === "done");
  const record = fs.readFileSync(task(t.id).resultFile!, "utf8");
  assert.match(record, /No commits on kairo\/promos-bug-fix/);
  assert.match(record, /git merge kairo\/promos-bug-fix/);
  assert.match(taskResult("promos"), /Branch: kairo\/promos-bug-fix/);
  await assert.rejects(() => startTask({ instructions: "x", project: "nonexistent-zzz" }), /No project matches/);
  for (const x of pendingNotices()) ackNotice(x.id);
});

test("finding the task he means", () => {
  assert.equal(findTask("#1")?.id, 1);
  assert.equal(findTask("task 1")?.id, 1);
  assert.equal(findTask("cottage")?.title, "the cottage pricing research");
  assert.equal(findTask("the last one")?.title, "the promos bug fix");
  assert.throws(() => taskResult("zzzz"), /No task matches/);
});

test("a task that was running when the engine stopped is marked interrupted", () => {
  const raw = JSON.parse(fs.readFileSync(paths.tasks, "utf8"));
  raw.tasks.unshift({ id: 99, title: "the lost one", instructions: "x", status: "running", createdAt: new Date().toISOString() });
  raw.notices.push({ id: "q", taskId: 99, kind: "approval", text: "x", approvalId: "gone", at: new Date().toISOString() });
  fs.writeFileSync(paths.tasks, JSON.stringify(raw));
  initTasks();
  assert.equal(findTask("99")?.status, "failed");
  assert.match(findTask("99")?.error ?? "", /interrupted/);
  assert.ok(!pendingNotices().some((n) => n.id === "q"), "stale questions are dropped");
});

test("background tasks never take the screen, keyboard or front window", () => {
  for (const n of ["click", "type_text", "press_keys", "screenshot", "open", "clipboard_write", "say", "project_open", "code_task", "background_task"]) {
    assert.ok(BACKGROUND_OFF.includes(`mcp__jarvis__${n}`), n);
  }
  assert.ok(stealsFocus("open -a Safari https://example.com"));
  assert.ok(stealsFocus("cd ~/x && open ."));
  assert.ok(!stealsFocus("open -g https://example.com"));
  assert.ok(!stealsFocus("open -ga Preview report.pdf"));
  assert.ok(stealsFocus(`osascript -e 'tell application "Mail" to activate'`));
  assert.ok(!stealsFocus(`osascript -e 'tell application "Mail" to get subject of messages of inbox'`));
  assert.ok(!stealsFocus("npm test && git commit -m 'open the door'"));
  assert.ok(grabsScreen('tell application "System Events" to keystroke "v" using command down'));
  assert.ok(!grabsScreen('tell application "Music" to get name of current track'));
});

test("the tools are there and need no approval to start or check a task", () => {
  const names = jarvisTools().map((t) => t.name);
  for (const n of ["background_task", "tasks_list", "tasks_result", "tasks_cancel"]) {
    assert.ok(names.includes(n), n);
    assert.ok(ALWAYS_ALLOW.includes(`mcp__jarvis__${n}`), n);
  }
  assert.equal(activity("mcp__jarvis__background_task", {}), "Starting it in the background…");
});

test("an old branch with the same name is left alone", async () => {
  const next = (JSON.parse(fs.readFileSync(paths.tasks, "utf8")) as { next: number }).next;
  execFileSync("git", ["-C", kanhaDir, "branch", `kairo/menu-update-${next}`]);
  const t = await startTask({ title: "the menu update", instructions: "Update the menu.", project: "kanha" });
  assert.equal(t.id, next);
  assert.match(t.branch ?? "", new RegExp(`^kairo/menu-update-${next}-[0-9a-f]{4}$`), "a fresh name instead");
  assert.ok(t.cwd && fs.existsSync(path.join(t.cwd, "README.md")));
  await until("an answer or a question", () => ["done", "waiting"].includes(task(t.id).status));
  if (task(t.id).status === "waiting") resolveApproval(task(t.id).approval!.id, true);
  await until("done", () => task(t.id).status === "done");
  for (const x of pendingNotices()) ackNotice(x.id);
});

test("a code task starts from the latest main on the company's remote, not his stale local branch", async () => {
  const k = (...a: string[]) => execFileSync("git", ["-C", kanhaDir, "-c", "user.email=k@example.com", "-c", "user.name=K", ...a]).toString().trim();
  // No remote: his HEAD is all there is.
  assert.deepEqual(await taskBase(kanhaDir), { sha: k("rev-parse", "HEAD"), ref: "HEAD" });
  // A fork (origin) and the company's repo (ggcweb), where twenty PRs got merged since he branched off.
  const fork = path.join(home, "remotes/kgkhs001/reservation.git");
  const upstream = path.join(home, "remotes/ggcweb/Kanha.git");
  for (const r of [fork, upstream]) execFileSync("git", ["init", "-q", "--bare", "-b", "main", r]);
  k("remote", "add", "origin", fork);
  k("remote", "add", "ggcweb", upstream);
  k("push", "-q", "origin", "main");
  fs.writeFileSync(path.join(kanhaDir, "README.md"), "# kanha\nmerged on GitHub\n");
  k("commit", "-q", "-am", "merged PRs");
  k("push", "-q", "ggcweb", "main");
  const latest = k("rev-parse", "HEAD");
  k("checkout", "-q", "-b", "channex-auto-onboarding", "HEAD~1");
  fs.writeFileSync(path.join(kanhaDir, "local.txt"), "his work in progress\n");
  k("add", ".");
  k("commit", "-q", "-m", "wip");
  k("update-ref", "-d", "refs/remotes/ggcweb/main"); // (his checkout hasn't fetched it yet)

  const t = await startTask({ title: "the channex audit", instructions: "Audit the Channex sync.", project: "kanha" });
  assert.equal(t.base, latest, "cut from the remote's main, fetched fresh");
  assert.equal(t.baseRef, "ggcweb/main", "the company's repo, not his fork");
  assert.equal(t.checkout, "channex-auto-onboarding");
  assert.match(fs.readFileSync(path.join(t.cwd!, "README.md"), "utf8"), /merged on GitHub/);
  assert.ok(!fs.existsSync(path.join(t.cwd!, "local.txt")), "none of his local branch");
  assert.equal(k("rev-parse", "--abbrev-ref", "HEAD"), "channex-auto-onboarding", "his checkout untouched");
  await until("an answer or a question", () => ["done", "waiting"].includes(task(t.id).status));
  if (task(t.id).status === "waiting") resolveApproval(task(t.id).approval!.id, true);
  await until("done", () => task(t.id).status === "done");
  for (const x of pendingNotices()) ackNotice(x.id);
});
