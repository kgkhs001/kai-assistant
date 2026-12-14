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
process.env.JARVIS_PRESENCE = "off"; // his real idle time would park every test approval while he's away
process.env.JARVIS_TASKS_MAX = "1";
process.env.JARVIS_ADDRESS = "sir";
process.env.JARVIS_TASK_APPROVAL_TIMEOUT_MS = "1500";
process.env.JARVIS_TELL_QUIET_MS = "0"; // say each finished task at once here; the batching has its own test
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
const { resolveApproval, pendingApprovals, answerApproval, grantOnce } = await import("../approvals.js");
const { goAway, comeBack, debrief, answerParked, taskById } = await import("../tasks.js");
const { openParked, allParked, awayState, noteBlocked, lookSeq } = await import("../away.js");
const { threadOfTask, threadEvents, digest } = await import("../threads.js");
const { board, threadDetail, allowBlocked } = await import("../board.js");
const { threadTools } = await import("../threadTools.js");
const { addShow } = await import("../shows.js");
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
  assert.ok(done.thread, "it belongs to a thread");
  assert.ok(ackNotice(n!.id));
  assert.ok(!pendingNotices().some((x) => x.id === n!.id), "said once, then gone");
  assert.match(listTasks(), new RegExp(`#${t.id} the cottage pricing research \\[thread \\d+\\]: done`));
});

test("only so many run at once: the rest wait their turn", async () => {
  const a = await startTask({ title: "the first job", instructions: "First thing." });
  const b = await startTask({ title: "the second job", instructions: "Second thing." });
  assert.equal(a.status, "running");
  assert.equal(b.status, "queued");
  assert.match(listTasks(), /the second job \[thread \d+\]: waiting to start/);
  await until("both done", () => task(a.id).status === "done" && task(b.id).status === "done");
  for (const n of pendingNotices()) ackNotice(n.id);
});

test("a step that needs his okay waits for him (without stopping anything else) and goes on when he says yes", async () => {
  const t = await startTask({ title: "the cleanup", instructions: "Run the cleanup script (needs approve)." });
  await until("waiting", () => task(t.id).status === "waiting");
  const n = pendingNotices().find((x) => x.taskId === t.id && x.kind === "approval");
  assert.ok(n?.approvalId, "the voice app gets something to ask");
  assert.match(n!.preface ?? "", /^Sir, the cleanup needs your okay\.$/);
  assert.equal(n!.ask, "say hello in Terminal");
  assert.ok(pendingApprovals().some((r) => r.id === n!.approvalId), "answerable from the web app too");
  assert.equal(taskCounts().waiting, 1);
  assert.match(listTasks(), /the cleanup \[thread \d+\]: waiting for his okay to say hello in Terminal/);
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

// ---------------------------------------------------------------- threads, parking, away mode

const tool = (name: string, ctx = {}) => threadTools(ctx).find((t) => t.name === name) as unknown as { handler: (a: Record<string, unknown>, extra?: unknown) => Promise<{ content: { text: string }[]; isError?: boolean }> };
const call = async (name: string, args: Record<string, unknown>, ctx = {}) => {
  const r = await tool(name, ctx).handler(args, {});
  return { text: r.content.map((c) => c.text).join("\n"), isError: Boolean(r.isError) };
};

test("every task lands in a thread, and a follow-up joins the thread it names", async () => {
  const a = await startTask({ title: "the stuck Expedia booking case", instructions: "Find out why the booking never landed." });
  await until("done", () => task(a.id).status === "done");
  const b = await startTask({ title: "the full OTA reconciliation", instructions: `Check every other booking for the problem found in task ${a.id}.` });
  await until("done", () => task(b.id).status === "done");
  assert.equal(task(b.id).thread, task(a.id).thread, "same line of work");
  const th = threadOfTask(a.id)!;
  assert.deepEqual(th.tasks.map((t) => t.id), [a.id, b.id]);
  assert.equal(th.tasks[1].status, "done");
  assert.match(th.tasks[1].outcome ?? "", /Mock brain here/);
  assert.ok(th.tasks[0].sessionId, "the session is kept, so the work can be picked up later");
  const kinds = threadEvents(th.id).filter((e) => e.task === a.id).map((e) => e.kind);
  assert.deepEqual(kinds, ["asked", "started", "done"]);
  // Said in plain words: what the work is, no thread numbers (he asked for that, 2026-12-05).
  const n = pendingNotices().find((x) => x.taskId === b.id);
  assert.match(n!.text, /^Sir, the full OTA reconciliation is done\./);
  assert.match(digest(th.id), /He asked: Find out why the booking never landed/);
  for (const x of pendingNotices()) ackNotice(x.id);
});

test("he's at the Mac but doesn't answer: the step is parked after a short wait, and the task finishes", async () => {
  const t = await startTask({ title: "the Expedia guest refund", instructions: "Issue the refund to the guest and update the booking." });
  await until("waiting", () => task(t.id).status === "waiting");
  assert.equal(openParked().length, 0, "asked first, because he's here");
  await until("done", () => task(t.id).status === "done", 6000);
  const p = openParked().find((x) => x.taskId === t.id);
  assert.ok(p, "nobody answered: parked, not left hanging");
  assert.equal(p!.kind, "money");
  assert.equal(p!.summary, "move money: Stripe refund create, live");
  assert.match(task(t.id).summary ?? "", /parked for you/);
  assert.equal(pendingApprovals().length, 0);
  assert.ok(threadEvents(task(t.id).thread!).some((e) => e.kind === "parked" && e.ref === p!.id));
  // The voice app gets it as a question he can answer out loud, once.
  const offer = pendingNotices().find((n) => n.approvalId === `parked:${p!.id}`);
  assert.equal(offer?.kind, "approval");
  assert.equal(offer?.ask, "move money: Stripe refund create, live");
  assert.ok(ackNotice(offer!.id));
  assert.ok(!pendingNotices().some((n) => n.approvalId === `parked:${p!.id}`), "asked once by voice; after that it waits on the board");
  for (const x of pendingNotices()) ackNotice(x.id);
});

test("his yes to a parked step picks the work up from there, in the same thread, without asking again", async () => {
  const p = openParked()[0];
  const orig = taskById(p.taskId)!;
  assert.ok(await answerApproval(`parked:${p.id}`, true), "the same buttons answer live questions and parked steps");
  const settled = allParked().find((x) => x.id === p.id)!;
  assert.equal(settled.status, "approved");
  const next = taskById(settled.resumedBy!)!;
  assert.equal(next.parent, orig.id);
  assert.equal(next.thread, orig.thread);
  assert.equal(next.resume, orig.sessionId, "the same conversation");
  assert.deepEqual(next.cleared, { money: "move money: Stripe refund create, live" });
  await until("done", () => task(next.id).status === "done");
  assert.match(task(next.id).summary ?? "", /You approved it/, "that step was already okayed: it ran without stopping");
  assert.equal(openParked().length, 0);
  const events = threadEvents(orig.thread!);
  assert.ok(events.some((e) => e.kind === "approved" && e.ref === p.id));
  assert.ok(events.some((e) => e.kind === "approved" && e.task === next.id && /he said yes up front/.test(e.text)));
  assert.match(digest(orig.thread!), new RegExp(`Task ${next.id}: .*continues task ${orig.id}`));
  for (const x of pendingNotices()) ackNotice(x.id);
});

test("a yes given before he leaves covers that step; a no to a parked step leaves it undone", async () => {
  const t = await startTask({ title: "the deposit refund", instructions: "Send the refund for the cancelled stay.", cleared: { money: "refund $149 to the cancelled guest" } });
  await until("done", () => task(t.id).status === "done");
  assert.match(task(t.id).summary ?? "", /You approved it/);
  assert.equal(openParked().length, 0, "never stopped, never parked");
  assert.ok(threadEvents(task(t.id).thread!).some((e) => e.kind === "approved" && /refund \$149 to the cancelled guest/.test(e.text)));
  for (const x of pendingNotices()) ackNotice(x.id);
});

test("away mode: nothing waits, nothing is announced, and he gets one debrief when he's back", async () => {
  assert.equal(goAway("back in an hour"), "Away mode on.");
  assert.ok(awayState().on);
  const look = lookSeq();
  const a = await startTask({ title: "the cottage photo captions", instructions: "Write captions for the new cottage photos." });
  const b = await startTask({ title: "the late checkout refund", instructions: "Process the refund for the late checkout complaint." });
  await until("both done", () => task(a.id).status === "done" && task(b.id).status === "done");
  assert.notEqual(task(b.id).status, "waiting");
  const p = openParked().find((x) => x.taskId === b.id);
  assert.ok(p, "parked at once: no wait when he isn't there");
  assert.deepEqual(pendingNotices(), [], "nothing is said into an empty room");
  const d = comeBack()!;
  assert.equal(d.text, "While you were out: 2 done, 1 step waiting on your yes. It's on the board.");
  assert.ok(!awayState().on);
  const said = pendingNotices();
  assert.equal(said.filter((n) => n.kind === "done").length, 1, "one debrief, not one announcement per task");
  assert.match(said.find((n) => n.kind === "done")!.text, /^Sir, while you were out: 2 done/);
  assert.ok(said.some((n) => n.approvalId === `parked:${p!.id}`), "and the parked step is put to him");
  await until("the board is asked to slide out", () => lookSeq() > look);
  assert.equal(comeBack(), null, "only once");
  // A no leaves it undone and says so in the thread.
  assert.match(await answerParked(p!.id, false), /^Left undone: move money/);
  assert.ok(threadEvents(task(b.id).thread!).some((e) => e.kind === "declined"));
  assert.equal(debrief(new Date(Date.now() - 3600_000).toISOString()).parked.length, 0);
  for (const x of pendingNotices()) ackNotice(x.id);
});

test("the tools: thread history after the fact, pictures kept with their thread, a yes only he can give", async () => {
  const first = findTask("stuck Expedia")!;
  const hist = await call("thread_history", { thread: "the expedia booking" });
  assert.match(hist.text, new RegExp(`Thread ${first.thread} "Stuck Expedia booking case": 2 tasks`));
  assert.match((await call("threads_list", {})).text, /Thread \d+ "Stuck Expedia booking case"/);
  assert.ok((await call("thread_history", { thread: "zzzz qqqq" })).isError);
  // A background task's picture goes to its own thread and doesn't slide the board out.
  const look = lookSeq();
  const drawn = await call("show", { title: "What the reconciliation found", kind: "steps", items: [{ label: "Checked 214 bookings", state: "done" }, { label: "1 missing", state: "ask" }] }, { taskId: first.id, background: true });
  assert.match(drawn.text, new RegExp(`kept with thread ${first.thread}`));
  assert.equal(lookSeq(), look);
  assert.ok(threadEvents(first.thread!).some((e) => e.kind === "show"));
  assert.ok((await call("show", { title: "x", kind: "flow" })).isError, "a flow needs boxes");
  // From the conversation it goes up on his screen and he's walked through it (2026-12-05: "show me and walk me through it").
  const said = await call("show", { title: "Before and after", kind: "compare", columns: [{ title: "Before", items: ["$134"] }, { title: "After", items: ["$149"] }], say: "Here's what changed.", says: ["Before, it was 134.", "Now it's 149."] });
  assert.match(said.text, /up on his screen/);
  const { hudNow } = await import("../hud.js");
  const { walkState, stopWalk } = await import("../walk.js");
  const up = await hudNow();
  assert.ok(up.open, "on the big screen");
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(walkState().id, up.open, "and being walked through");
  assert.equal(walkState().total, 3, "the opening line, then one line per column");
  stopWalk();
  void look;
  // parked_answer: the model can't supply the yes itself.
  const t = await startTask({ title: "the damage refund", instructions: "Send the refund for the damaged cabin claim." });
  goAway();
  await until("done", () => task(t.id).status === "done", 6000).catch(() => {});
  comeBack();
  await until("parked", () => openParked().some((x) => x.taskId === t.id), 6000);
  const p = openParked().find((x) => x.taskId === t.id)!;
  assert.match((await call("parked_list", {})).text, /move money: Stripe refund create, live/);
  const refused = await call("parked_answer", { which: "damage refund", yes: true });
  assert.ok(refused.isError && /has to confirm that one himself/.test(refused.text));
  grantOnce(`parked:${p.id}`); // what the engine records when he says yes to the app's own question
  assert.match((await call("parked_answer", { which: "damage refund", yes: true })).text, /^Okayed\. Task \d+/);
  assert.ok((await call("parked_answer", { which: "damage refund", yes: true })).isError, "one yes, one use");
  await until("the follow-up is done", () => !allTasksActive());
  for (const x of pendingNotices()) ackNotice(x.id);
});

function allTasksActive(): boolean {
  const c = taskCounts();
  return c.running + c.waiting + c.queued > 0;
}

test("the board: threads side by side, one strip of what needs him, what the safety check blocked, major changes", async () => {
  const t = await startTask({ title: "the tape chart refund button", instructions: "Add the button. Then issue the test refund." });
  await until("waiting", () => task(t.id).status === "waiting");
  const b = board();
  const card = b.threads.find((x) => x.id === task(t.id).thread)!;
  assert.equal(card.state, "needs", "a thread that's asking him something flashes, even while it works");
  assert.deepEqual(card.live.map((l) => [l.activity, l.asking]), [["Waiting for your okay", true]]);
  assert.ok(b.needs.some((n) => n.kind === "approval" && n.thread === card.id && n.text === "Move money: Stripe refund create, live"));
  assert.equal(b.threads[0].id, card.id, "what's live comes first");
  assert.equal(b.level, "money");
  assert.match(b.levelWords, /only asks before money moves/);
  assert.equal(b.mood, "attention");
  resolveApproval(task(t.id).approval!.id, false);
  await until("done", () => task(t.id).status === "done");
  // A step the safety check refused shows up with a rule he can allow in one click.
  const blocked = noteBlocked({ taskId: t.id, thread: task(t.id).thread, title: t.title, tool: "Bash", summary: "pull Kanha's production env", detail: "vercel env pull --environment=production .env.prod", reason: "[Credential Materialization]" });
  let after = board();
  const row = after.blocked.find((x) => x.id === blocked.id)!;
  assert.match(row.suggest, /^Pull Kanha's production env \(commands like `vercel env pull --environment=production \.env\.prod`\) is allowed on Krishna's own systems: he approved it on /);
  assert.equal(after.threads.find((x) => x.id === task(t.id).thread)!.blocked, 1);
  const rule = allowBlocked(blocked.id);
  after = board();
  assert.ok(!after.blocked.some((x) => x.id === blocked.id), "allowed: off the list");
  assert.ok(after.rules.includes(rule));
  // The thread in full.
  addShow({ title: "Refund button flow", spec: { kind: "steps", items: [{ label: "Button added", state: "done" }] }, thread: task(t.id).thread });
  const d = threadDetail(task(t.id).thread!)!;
  assert.ok(d.events.some((e) => e.kind === "asked" && /issue the test refund/.test(e.detail ?? "")));
  assert.ok(d.events.some((e) => e.kind === "declined"));
  assert.equal(d.flow.nodes[0].id, `t${t.id}`);
  assert.equal(d.shows.length, 1);
  assert.equal(threadDetail(99999), null);
  assert.equal(board().screen?.title, "Refund button flow", "the newest picture is on the screen");
  for (const x of pendingNotices()) ackNotice(x.id);
});

test("an engine restart doesn't lose work in flight: a task with a session is picked up again, queued ones just start", async () => {
  const raw = JSON.parse(fs.readFileSync(paths.tasks, "utf8"));
  const now = new Date().toISOString();
  raw.tasks.unshift({ id: 7001, title: "the half-done import", instructions: "Import the bookings.", status: "running", createdAt: now, startedAt: now, sessionId: "mock-abc123" });
  raw.tasks.unshift({ id: 7002, title: "the not-yet-started one", instructions: "Summarize the week.", status: "queued", createdAt: now });
  raw.next = 7003;
  fs.writeFileSync(paths.tasks, JSON.stringify(raw));
  initTasks();
  assert.equal(findTask("7001")?.status, "failed");
  await until("picked up again", () => Boolean(findTask("half-done import", (x) => x.parent === 7001)));
  const again = findTask("half-done import", (x) => x.parent === 7001)!;
  assert.equal(again.resume, "mock-abc123");
  assert.equal(again.restarts, 1);
  assert.match(again.instructions, /The engine restarted while task 7001 was running/);
  await until("both finish", () => task(again.id).status === "done" && task(7002).status === "done", 12_000);
  for (const x of pendingNotices()) ackNotice(x.id);
});

test("Kai's own work cut off by a restart is picked up too, still its own (a scout run, a self-repair)", async () => {
  const raw = JSON.parse(fs.readFileSync(paths.tasks, "utf8"));
  const now = new Date().toISOString();
  raw.tasks.unshift({ id: 7101, title: "the nightly check run", instructions: "Check the builds.", status: "running", createdAt: now, startedAt: now, sessionId: "mock-scout1", origin: "auto", repair: "r-abc" });
  raw.next = 7102;
  fs.writeFileSync(paths.tasks, JSON.stringify(raw));
  initTasks();
  await until("scout picked up again", () => Boolean(findTask("nightly check run", (x) => x.parent === 7101)));
  const again = findTask("nightly check run", (x) => x.parent === 7101)!;
  assert.equal(again.origin, "auto", "still Kai's own: it yields to his work and isn't announced");
  assert.equal(again.repair, "r-abc", "a self-repair's result is still tested and applied");
  assert.equal(again.resume, "mock-scout1");
  await until("scout finishes", () => task(again.id).status === "done", 12_000);
  for (const x of pendingNotices()) ackNotice(x.id);
});

test("when the engine stops, running tasks stop with it and stay in flight for the next engine to pick up", async () => {
  const { stopForRestart } = await import("../tasks.js");
  process.env.JARVIS_MOCK_SLOW_MS = "4000";
  try {
    const t = await startTask({ title: "the long import", instructions: "Import every booking." });
    await until("running", () => task(t.id).status === "running" && Boolean(task(t.id).sessionId));
    const stopped = await stopForRestart(3000);
    assert.equal(stopped, 1);
    const onDisk = JSON.parse(fs.readFileSync(paths.tasks, "utf8")).tasks.find((x: { id: number }) => x.id === t.id);
    assert.equal(onDisk.status, "running", "not failed or cancelled: the next engine carries it on");
    assert.ok(onDisk.paused, "marked as stopped on purpose, not a crash");
    // A clean stop isn't a crash loop: even after a few restarts in a row it's picked up again.
    onDisk.restarts = 3;
    const raw = JSON.parse(fs.readFileSync(paths.tasks, "utf8"));
    raw.tasks = raw.tasks.map((x: { id: number }) => (x.id === t.id ? onDisk : x));
    fs.writeFileSync(paths.tasks, JSON.stringify(raw));
    process.env.JARVIS_MOCK_SLOW_MS = "";
    initTasks();
    await until("picked up by the next engine", () => Boolean(findTask("long import", (x) => x.parent === t.id)));
    const again = findTask("long import", (x) => x.parent === t.id)!;
    assert.equal(again.restarts, 4);
    await until("it finishes", () => task(again.id).status === "done", 12_000);
  } finally {
    process.env.JARVIS_MOCK_SLOW_MS = "";
  }
  for (const x of pendingNotices()) ackNotice(x.id);
});

test("a task the network cut off isn't a result: it's picked up again once online", async () => {
  const { isCutOff } = await import("../tasks.js");
  assert.ok(isCutOff(undefined, "API Error: Can't reach the API server — check your internet or DNS (ENOTFOUND)"));
  assert.ok(isCutOff("Connection lost while your computer was asleep", ""));
  assert.ok(!isCutOff(undefined, "Merged PR 443. I couldn't pull Vercel's logs (ETIMEDOUT) but the live site shows the new wording."), "a real report that mentions a timeout");
  assert.ok(!isCutOff("Failed to authenticate: OAuth session expired", "API Error: Failed to authenticate"), "a sign-in problem won't fix itself by waiting");
});

test("finished work is told once, in plain words: what's done and what it needs from him", async () => {
  const { digestText, needsOf, outcomeOf } = await import("../tasks.js");
  const report = "The Telnyx number answers calls now and the old Retell leg is gone.\nNeeds from Krishna: approve the $12 number port fee.";
  assert.equal(needsOf(report), "approve the $12 number port fee");
  assert.equal(outcomeOf(report), "The Telnyx number answers calls now and the old Retell leg is gone.");
  assert.equal(needsOf("Done.\nNeeds from Krishna: nothing."), undefined);
  const one = digestText([{ title: "the Telnyx switchover", ok: true, outcome: "The number answers calls now.", needs: [] }]);
  assert.equal(one, "The Telnyx switchover is done. The number answers calls now. Nothing needs you.");
  const many = digestText([
    { title: "the Telnyx switchover", ok: true, outcome: "The number answers calls now.", needs: ["approve the port fee"] },
    { title: "the Merrill titles", ok: true, outcome: "Merrill's room pages have the new titles.", needs: [] },
    { title: "the CI heap fix", ok: false, outcome: "CI still fails", needs: [] },
  ]);
  assert.match(many, /^2 things finished\. The number answers calls now\. Merrill's room pages have the new titles\./);
  assert.match(many, /The CI heap fix didn't finish\./);
  assert.match(many, /It needs one thing from you: approve the port fee\./);
  assert.doesNotMatch(many, /thread/i);
});

test("outcomes are said without thread numbers, and long ones by their first clause", async () => {
  const { outcomeOf, spoken } = await import("../tasks.js");
  assert.equal(outcomeOf("Thread 428: all seven PRs that were red now pass every check."), "All seven PRs that were red now pass every check.");
  assert.equal(outcomeOf("Thread 427, Merrill: the old pages redirect (thread 426) now."), "The old pages redirect now.");
  assert.equal(spoken("New pages and better titles are live on all four lodging sites, and WMC guests now get a review request the day after they leave and also something else entirely"), "New pages and better titles are live on all four lodging sites");
});

test("an expired Claude sign-in isn't a result: it's told once and waits for kai login", async () => {
  const { isSignedOut } = await import("../tasks.js");
  assert.ok(isSignedOut("The model returned an error: Failed to authenticate: OAuth session expired and could not be refreshed", "Failed to authenticate: OAuth session expired and could not be refreshed"));
  assert.ok(isSignedOut("API Error: 401 OAuth access token has expired.", ""));
  assert.ok(!isSignedOut(undefined, "Merged PR 12. The Stripe webhook had an expired signing secret, so I rotated it."), "a report that mentions something expired");
  assert.ok(!isSignedOut(undefined, "API Error: Can't reach the API server (ENOTFOUND)"), "that's the network, not the sign-in");
});
