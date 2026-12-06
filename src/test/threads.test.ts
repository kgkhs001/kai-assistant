import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-threads-test-"));
process.env.JARVIS_HOME = home;
process.env.TZ = "America/New_York";

const { ensureHome, paths } = await import("../config.js");
ensureHome();
const th = await import("../threads.js");
const { addShow, tidySpec, latestShow, showsForThread } = await import("../shows.js");

const at = (min: number) => new Date(Date.parse("2026-11-16T15:00:00Z") + min * 60_000).toISOString();

test("task numbers and pull requests are told apart", () => {
  assert.deepEqual(th.mentionedTasks("built in task #340 (PR 369 on ggcweb/Kanha), like Rick's (task 336)"), [340, 336]);
  assert.deepEqual(th.mentionedTasks("merge PR #369 and close issue #12, then see #344"), [], "a bare #344 is a pull request in his work");
  assert.deepEqual(th.mentionedTasks("Rick Doucette (task #336/#339), the reconciliation (tasks #340, #344 and #345)"), [336, 339, 340, 344, 345]);
  assert.deepEqual(th.mentionedTasks("Follow-up to #348. Fix gap #1, then gap #2."), [348]);
  assert.deepEqual(th.mentionedTasks('Open PRs:\n- #372 "ops route"\n- #371 "surcharge" (task #342)\n- #234 "voice"'), [342]);
  assert.deepEqual(th.mentionedTasks("branch kairo/full-ota-booking-reconciliation-340"), [340]);
  assert.deepEqual(th.mentionedTasks("https://github.com/ggcweb/Kanha/pull/369#issuecomment-1"), []);
  assert.deepEqual(th.mentionedPrs("PR 369, pull request #370 and github.com/ggcweb/Kanha/pull/371"), [369, 370, 371]);
});

test("a first ask starts a thread; a follow-up that names it joins it; unrelated asks get their own", () => {
  const a = th.fileTask({ id: 336, title: "the stuck Expedia booking case", instructions: "Find out why the Expedia booking never landed.", createdAt: at(0), project: "Kanha" });
  assert.equal(a.name, "Stuck Expedia booking case");
  const b = th.fileTask({ id: 340, title: "the full OTA booking reconciliation", instructions: "Build a check that finds any other missing bookings like the one in task #336. Open a PR.", createdAt: at(40), project: "Kanha" });
  assert.equal(b.id, a.id, "it names task 336, so it's the same line of work");
  const c = th.fileTask({ id: 341, title: "the ACH authorization research", instructions: "Is a paper ACH form needed for Kanha?", createdAt: at(41), project: "Kanha" });
  assert.notEqual(c.id, a.id);
  const d = th.fileTask({ id: 342, title: "the credit card surcharge feature", instructions: "Add a card surcharge.", createdAt: at(42), project: "Kanha" });
  assert.notEqual(d.id, c.id);
  // 340, 341 and 342 were asked within three minutes of each other: remembered as one batch.
  const batches = [b, c, d].map((t) => t.tasks.find((x) => [340, 341, 342].includes(x.id))?.batch);
  assert.equal(new Set(batches).size, 1);
  assert.match(th.relatedText(th.getThread(c.id)!), /asked together with/);
});

test("work on the same pull request lands in the same thread, and a named thread wins", () => {
  th.updateTask(340, { status: "done", endedAt: at(60), outcome: "The reconciliation check is in PR 369." });
  th.notePrs(340, "The reconciliation check is in PR 369 (github.com/ggcweb/Kanha/pull/369).");
  const e = th.fileTask({ id: 344, title: "running the OTA reconciliation", instructions: "Merge PR 369 and run it against production.", createdAt: at(70), project: "Kanha" });
  assert.equal(e.id, th.threadOfTask(336)!.id);
  assert.deepEqual(e.tasks.map((t) => t.id), [336, 340, 344]);
  const f = th.fileTask({ id: 345, title: "the surcharge copy tweak", instructions: "Change the wording.", createdAt: at(71), project: "Kanha", thread: "credit card surcharge" });
  assert.equal(f.id, th.threadOfTask(342)!.id);
  const g = th.fileTask({ id: 346, title: "the refund you okayed", instructions: "Do the parked refund.", createdAt: at(72), parent: 341 });
  assert.equal(g.id, th.threadOfTask(341)!.id, "a continuation stays with its parent");
});

test("threads that talk about each other are linked, both ways", () => {
  const h = th.fileTask({ id: 347, title: "the OTA virtual card charging research", instructions: "How do OTA virtual cards get charged? See what task 342 did with surcharges, and PR 369.", createdAt: at(400), project: "Kanha" });
  const surcharge = th.threadOfTask(342)!;
  assert.equal(h.id, surcharge.id, "still warm and it names task 342: same thread");
  const far = th.fileTask({ id: 400, title: "the surcharge follow-up next week", instructions: "Revisit task 342.", createdAt: at(60 * 24 * 5), project: "Kanha" });
  assert.notEqual(far.id, surcharge.id, "five days later it's its own thread");
  assert.ok(far.links.some((l) => l.thread === surcharge.id), "but linked");
  assert.ok(th.getThread(surcharge.id)!.links.some((l) => l.thread === far.id));
});

test("the history is kept: every step, what was blocked or parked, the result, and questions since", () => {
  th.updateTask(336, { status: "done", startedAt: at(0), endedAt: at(21), outcome: "The booking never imported because Channex sent it without a room mapping." });
  th.record(336, "started", "Started");
  th.record(336, "step", "Reading the Channex logs");
  th.record(336, "step", "Reading the Channex logs");
  th.record(336, "blocked", "pull the production Channex key", { detail: "vercel env pull --environment=production", ref: "b1" });
  th.record(336, "parked", "move money: Stripe refund create, live", { ref: "p1" });
  th.record(336, "done", "The booking never imported because Channex sent it without a room mapping.", { detail: "Full report. Run: curl -H 'authorization: Bearer b7508004e321563323a54c0f573fb151227db3e91be7a98ff54e6d470f85ffe3' https://x" });
  const id = th.threadOfTask(336)!.id;
  th.recordOnThread(id, "question", "Did the guest get charged twice?");
  th.recordOnThread(id, "answer", "No. One charge, on Nov 14.");
  const events = th.threadEvents(id);
  assert.equal(events.filter((e) => e.kind === "step" && e.task === 336).length, 1, "a repeated step is logged once");
  assert.ok(events.some((e) => e.kind === "asked" && e.task === 336 && /never landed/.test(e.detail ?? "")), "what he asked, word for word");
  const d = th.digest(id);
  assert.match(d, /Thread \d+ "Stuck Expedia booking case" \(Kanha\): 3 tasks/);
  assert.match(d, /Task 336: the stuck Expedia booking case\. done/);
  assert.match(d, /He asked: Find out why the Expedia booking never landed/);
  assert.match(d, /Blocked by the safety check: pull the production Channex key/);
  assert.match(d, /Parked for his yes: move money/);
  assert.match(d, /Q \(.+\): Did the guest get charged twice\?/);
  assert.match(d, /A \(.+\): No\. One charge/);
  assert.match(d, /Pull requests: #369/);
  assert.ok(!/b7508004e321563323a54c0f573fb151/.test(d), "a token in a report never reaches the model or a screen");
  assert.match(d, /Bearer \[hidden\]/);
});

test("secrets are masked, ordinary words aren't", () => {
  assert.equal(th.redact("key sk_live_51Hxyz0123456789abcdef and rk_test_abcdefgh12345678"), "key [hidden] and [hidden]");
  assert.match(th.redact("Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc123def456"), /\[hidden\]/);
  assert.equal(th.redact("the token src/components/rates/rates-manager.tsx was renamed"), "the token src/components/rates/rates-manager.tsx was renamed");
  assert.equal(th.redact("password reset emails go out through Resend"), "password reset emails go out through Resend");
});

test("finding the thread he means, by number, task, or what he calls it", () => {
  const id = th.threadOfTask(336)!.id;
  assert.equal(th.findThread(`thread ${id}`)?.id, id);
  assert.equal(th.findThread(`#${id}`)?.id, id);
  assert.equal(th.findThread("task 340")?.id, id);
  assert.equal(th.findThread("the expedia booking thing")?.id, id);
  assert.equal(th.findThread("ach form")?.id, th.threadOfTask(341)!.id);
  assert.equal(th.findThread("zzzz qqqq"), undefined);
  assert.equal(th.renameThread(id, "Missing Expedia booking")?.name, "Missing Expedia booking");
  th.updateTask(344, { status: "done", endedAt: at(80), outcome: "No other bookings are missing." });
  assert.match(th.threadsText({ days: 30 }), /Thread \d+ "Missing Expedia booking" \(Kanha\): done, 3 tasks \(#336, #340, #344\)/);
});

test("what happened, as a picture: each task in order, with what was blocked or parked hanging off it", () => {
  const id = th.threadOfTask(336)!.id;
  const flow = th.threadFlow(id);
  assert.deepEqual(flow.nodes.filter((n) => /^t\d+$/.test(n.id)).map((n) => n.id), ["t336", "t340", "t344"]);
  assert.ok(flow.edges.some((e) => e[0] === "t336" && e[1] === "t340"));
  assert.ok(flow.nodes.some((n) => n.state === "blocked" && /Channex key/.test(n.sub ?? "")));
  assert.ok(flow.nodes.some((n) => n.state === "ask" && /move money/.test(n.sub ?? "")));
  assert.equal(th.threadState(th.getThread(id)!, (taskId) => taskId === 336), "needs", "an open parked step makes the thread need him");
});

test("the past is read back in: old task records become threads with the same chains", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-backfill-"));
  process.env.JARVIS_HOME = dir;
  // (A fresh home needs a fresh module state: the paths are fixed at import, so write where this run's paths point.)
  th.resetThreads();
  for (const f of [paths.threads]) fs.rmSync(f, { force: true });
  fs.rmSync(paths.threadLogs, { recursive: true, force: true });
  fs.mkdirSync(paths.taskResults, { recursive: true });
  const md = (id: number, title: string, asked: string, report: string, extra = "") =>
    fs.writeFileSync(path.join(paths.taskResults, `2026-11-15-${id}-x.md`), `# Task ${id}: ${title}\n\n- Done · started Nov 15, 10:0${id % 10} AM · ended Nov 15, 10:1${id % 10} AM\n- Project: Kanha · branch kairo/x-${id}\n${extra}\n## What you asked\n\n${asked}\n\n## Report\n\n${report}\n`);
  md(268, "confirm Family Cabin Booking.com price after deploy", "Check the Family Cabin price on Booking.com.", "Still $134. It's in PR 326.");
  md(272, "re-check Family Cabin channel mapping", "Follow up on task 268: re-check the mapping.", "Found a stale mapping.");
  md(277, "why guests aren't getting any emails from Kanha", "Find out why no emails go out.", "Resend domain wasn't verified.");
  const n = th.backfillThreads([{ id: 280, title: "verify confirmation emails are actually triggered", instructions: "After task 277, verify emails trigger.", status: "done", createdAt: "2026-11-15T15:30:00.000Z", endedAt: "2026-11-15T15:40:00.000Z", summary: "Fixed in PR 331." }]);
  assert.equal(n, 4);
  assert.equal(th.threadOfTask(272)!.id, th.threadOfTask(268)!.id);
  assert.equal(th.threadOfTask(280)!.id, th.threadOfTask(277)!.id);
  assert.notEqual(th.threadOfTask(277)!.id, th.threadOfTask(268)!.id);
  const t = th.threadOfTask(268)!;
  assert.deepEqual(t.prs, [326]);
  assert.equal(t.tasks[0].status, "done");
  assert.match(t.tasks[0].outcome ?? "", /Still \$134/);
  assert.match(th.digest(t.id), /Result: Still \$134\. It's in PR 326\./);
  assert.equal(th.backfillThreads([]), 0, "only ever once");
  const parsed = th.parseResultFile(path.join(paths.taskResults, "2026-11-15-268-x.md"))!;
  assert.equal(parsed.id, 268);
  assert.equal(parsed.project, "Kanha");
  assert.equal(parsed.branch, "kairo/x-268");
  assert.equal(new Date(parsed.createdAt).getUTCHours(), 15, "10 AM Eastern");
});

test("pictures: trimmed to fit a screen, kept with their thread, secrets masked", () => {
  const id = th.threadOfTask(268)!.id;
  const s = addShow({
    title: "What happened with the Family Cabin price",
    note: "Booking.com applies its own 10% cut",
    thread: id,
    spec: { kind: "flow", nodes: [{ id: "a", label: "Kanha sends $149", state: "done" }, { id: "b", label: "Booking.com shows $134", sub: "token sk_live_51Hxyz0123456789abcdef", state: "failed" }, { id: "c", label: "x" }], edges: [["a", "b", "-10%"], ["a", "zzz"], ["b", "b"]] },
  });
  assert.equal(s.thread, id);
  assert.equal(s.spec.kind, "flow");
  if (s.spec.kind === "flow") {
    assert.equal(s.spec.edges.length, 1, "arrows to boxes that don't exist are dropped");
    assert.ok(!/sk_live/.test(JSON.stringify(s.spec)));
  }
  assert.equal(latestShow()?.id, s.id);
  assert.equal(showsForThread(id).length, 1);
  const table = tidySpec({ kind: "table", columns: ["Room", "Kanha", "Booking.com"], rows: [["Family Cabin", "$149"]] });
  assert.deepEqual(table.kind === "table" ? table.rows[0] : [], ["Family Cabin", "$149", ""], "short rows are padded");
});

test("a brief that draws on several threads, or mentions a task in passing, is its own thread, linked", () => {
  const base = 600;
  const mk = (id: number, title: string, instructions: string, min: number) => th.fileTask({ id, title, instructions, createdAt: at(base + min), project: "Kanha" });
  const gate = mk(533, "the OTA check-in gate fix", "Check-in could be completed without the signed policy. Fix the gate.", 0);
  const resend = mk(534, "the registration link resend feature", `${"Staff need a way to resend the registration link to a guest before check-in. ".repeat(4)}This ties directly into the check-in gate fix in task #533.`, 5);
  // It points at the gate fix, but it's a different feature: its own thread, linked (mixed threads confused him, 2026-12-05).
  assert.notEqual(resend.id, gate.id, "another feature that mentions the gate fix isn't the gate fix");
  assert.ok(resend.links.some((l) => l.thread === gate.id));
  const stuck = mk(536, "the stuck Expedia booking", "An Expedia booking never reached Kanha.", 10);
  mk(539, "the Rick booking fix", "Continuing task #536. Place the booking through the admin route.", 20);
  const asi = mk(548, "checking ASI-imported reservations get charged", "Are imported OTA reservations charged on check-in day?", 30);
  mk(549, "fixing the mistagged ASI bookings", "Follow-up to task #548. Seven were mistagged.", 40);
  // A checklist written from the day's incidents: three threads, none of them most of it.
  const filler = "Write a durable onboarding checklist for bringing a new tenant onto Kanha, from everything learned today. ".repeat(6);
  const checklist = mk(550, "the tenant onboarding checklist", `${filler}\n1. Rick Doucette (task #536/#539).\n2. ASI import mistagging (task #548/#549).\n3. Check-in gate bug (task #533).\n4. Registration resend (task #534).`, 50);
  assert.ok(![gate.id, stuck.id, asi.id, resend.id].includes(checklist.id), "its own thread");
  assert.equal(checklist.name, "Tenant onboarding checklist");
  assert.deepEqual(checklist.links.map((l) => l.thread).sort(), [gate.id, stuck.id, asi.id, resend.id].sort(), "linked to every thread it draws on");
  // One mention, deep in a long brief: background, not what the task is about.
  const wizard = mk(551, "the guided tenant onboarding wizard", `${"A new hotel owner should be walked through setup one question at a time instead of being dropped into settings. ".repeat(7)}Steps include the policy signature (tied to the gate fixed in task #533 today).`, 60);
  assert.ok(![gate.id, checklist.id].includes(wizard.id));
  assert.ok(wizard.links.some((l) => l.thread === gate.id));
  // Leaning on two of a thread's tasks counts wherever they're mentioned.
  const sync = mk(552, "the Channex sync for the two bookings", `${"Two Expedia reservations still have no card on file and need to be matched to what Channex holds. ".repeat(7)}They were placed by hand in task #539 after the fix in task #536.`, 70);
  assert.equal(sync.id, stuck.id);
  // A sweep of open pull requests names no task and belongs to no one thread.
  th.notePrs(539, "PR 372");
  th.notePrs(549, "PR 374");
  const sweep = mk(553, "merging today's open Kanha PRs", 'Go through the open PRs one by one:\n- #372 "ops route" (PR 372)\n- #374 "ASI fix" (PR 374)\n- #375 "wizard" (PR 375)\n- #234 "voice" (skip)', 80);
  assert.ok(![stuck.id, asi.id, gate.id].includes(sweep.id));
  assert.equal(sweep.tasks.length, 1);
});

test("a password written out in a brief never reaches the board", () => {
  assert.equal(th.redact("The new database password is: Abc123XyZq9LmN0p Context: this finishes"), "The new database password is: [hidden] Context: this finishes");
  assert.equal(th.redact("DB_PASSWORD=Sup3rS3cretValue1 next"), "DB_PASSWORD=[hidden] next");
  assert.equal(th.redact("the password reset flow and the token refresh"), "the password reset flow and the token refresh");
});

test("a store built by older filing rules is refiled from the task records, but only while nothing points at it", () => {
  const old = [
    { id: 701, title: "the pricing page", instructions: "Build the pricing page.", status: "done", createdAt: at(2000), endedAt: at(2010), summary: "Built." },
    { id: 702, title: "the pricing page copy", instructions: "Follow-up to task #701. Tighten the copy.", status: "done", createdAt: at(2020), endedAt: at(2030), summary: "Tightened." },
  ];
  const stamp = (rules: number | undefined, rename?: string) => {
    th.resetThreads();
    fs.rmSync(paths.threadLogs, { recursive: true, force: true });
    const one = { id: 1, name: rename ?? "Pricing page", createdAt: at(2000), updatedAt: at(2000), project: undefined, tasks: [{ id: 701, title: "the pricing page", status: "done", createdAt: at(2000) }], prs: [], links: [] };
    const two = { id: 2, name: "Pricing page copy", createdAt: at(2020), updatedAt: at(2020), tasks: [{ id: 702, title: "the pricing page copy", status: "done", createdAt: at(2020) }], prs: [], links: [] };
    fs.writeFileSync(paths.threads, JSON.stringify({ next: 3, threads: [two, one], byTask: { "701": 1, "702": 2 }, ...(rules ? { rules } : {}) }));
  };
  stamp(undefined);
  assert.ok(th.backfillThreads(old as never, { untouched: true }) >= 2, "refiled");
  assert.equal(th.threadOfTask(702)!.id, th.threadOfTask(701)!.id, "the follow-up now sits with what it follows");
  assert.equal(th.backfillThreads(old as never, { untouched: true }), 0, "once");
  stamp(undefined);
  assert.equal(th.backfillThreads(old as never, { untouched: false }), 0, "something is filed against a thread: left alone");
  assert.notEqual(th.threadOfTask(702)!.id, th.threadOfTask(701)!.id);
  stamp(undefined, "Pricing");
  assert.equal(th.backfillThreads(old as never, { untouched: true }), 0, "he renamed a thread: left alone");
  assert.equal(th.getThread(1)!.name, "Pricing");
});


test("a named thread only takes a task that's the same work; anything else gets its own thread, linked", () => {
  const voice = th.fileTask({ id: 900, title: "the voice concierge hold and settings build", instructions: "Build hold music and settings.", createdAt: at(9000), project: "Kanha" });
  const same = th.fileTask({ id: 901, title: "finishing the voice concierge hold settings", instructions: "Finish it.", createdAt: at(9001), project: "Kanha", thread: String(voice.id) });
  assert.equal(same.id, voice.id, "more of the same work stays in its thread");
  const other = th.fileTask({ id: 902, title: "the terms-of-use liability disclaimer", instructions: "Write a disclaimer.", createdAt: at(9002), project: "Kanha", thread: String(voice.id) });
  assert.notEqual(other.id, voice.id, "something else that came up there gets a thread of its own");
  assert.ok(other.links.some((l) => l.thread === voice.id), "and is linked to the one it came up in");
  const cont = th.fileTask({ id: 903, title: "the refund you okayed", instructions: "Do it.", createdAt: at(9003), parent: 900, thread: String(voice.id) });
  assert.equal(cont.id, voice.id, "a continuation stays, whatever its title");
  assert.deepEqual(th.topicWords("the Merrill room page retitles"), ["merrill", "room", "retitle"]);
});
