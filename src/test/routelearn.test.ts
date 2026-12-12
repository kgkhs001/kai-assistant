import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-routelearn-test-"));
process.env.JARVIS_HOME = home;

const { taskKind, noteTaskEnd, noteFollowUp, readLines, learnedDeep, threadNeedsDeep, scores, routesText, MIN_SAMPLES } = await import("../routelearn.js");

const DAY = 86_400_000;
const now = Date.parse("2026-12-11T12:00:00Z");
const line = (task: number, model: string, outcome: "done" | "failed" | "redone", kind = "kanha:fix", thread?: number, daysAgo = 1) => ({
  at: new Date(now - daysAgo * DAY).toISOString(), task, thread, kind, model, outcome,
});

test("a task's kind is its project and its verb", () => {
  assert.equal(taskKind({ title: "pushing the CORS fix and opening the PR", instructions: "", project: "Kanha" }), "kanha:ship");
  assert.equal(taskKind({ title: "fixing PR 34", instructions: "display on the wrong page", project: "kanha" }), "kanha:fix");
  assert.equal(taskKind({ title: "review of Andrew's journal PR", instructions: "", project: "raser" }), "raser:review");
  assert.equal(taskKind({ title: "the guided tenant onboarding wizard", instructions: "", project: "kanha" }), "kanha:build");
  assert.equal(taskKind({ title: "pricing research", instructions: "" }), "none:other");
});

test("Sonnet goes on routing a kind until it has enough tries, then moves to Opus only if its work keeps being redone", () => {
  const few = [line(1, "sonnet", "redone"), line(2, "sonnet", "redone")];
  assert.equal(learnedDeep("kanha:fix", few, now), false, "two tries is too few to judge");
  const bad = Array.from({ length: MIN_SAMPLES }, (_, i) => line(i + 1, "sonnet", i < 2 ? "redone" : "done"));
  assert.equal(learnedDeep("kanha:fix", bad, now), true, "2 of 5 redone");
  const ok = Array.from({ length: 10 }, (_, i) => line(i + 1, "sonnet", i < 2 ? "failed" : "done"));
  assert.equal(learnedDeep("kanha:fix", ok, now), false, "2 of 10 is fine");
  const opusNoBetter = [...bad, ...Array.from({ length: 5 }, (_, i) => line(100 + i, "opus", i < 3 ? "redone" : "done"))];
  assert.equal(learnedDeep("kanha:fix", opusNoBetter, now), false, "Opus does no better: stay on Sonnet");
  const old = bad.map((l) => ({ ...l, at: new Date(now - 90 * DAY).toISOString() }));
  assert.equal(learnedDeep("kanha:fix", old, now), false, "records older than 60 days don't count");
});

test("a task's last word counts: a redo overrides its done", () => {
  const s = scores([line(1, "sonnet", "done"), line(1, "sonnet", "redone")], now);
  assert.deepEqual(s.get("kanha:fix")?.get("sonnet"), { tries: 1, bad: 1 });
});

test("a follow-up that says it didn't work marks the thread's last task redone, and the next try goes deep", () => {
  noteTaskEnd({ id: 41, thread: 9, title: "the Family Cabin rate rule fix", instructions: "fix the rate", project: "kanha", status: "done" }, "sonnet");
  noteTaskEnd({ id: 42, thread: 9, title: "a cut-off task", instructions: "x", project: "kanha", status: "failed", error: "interrupted: the connection dropped" }, "sonnet");
  assert.equal(readLines().length, 1, "interruptions aren't scored");
  assert.equal(noteFollowUp(9, "thanks, looks good"), undefined);
  assert.equal(noteFollowUp(9, "it's still wrong on Booking.com")?.task, 41);
  assert.equal(threadNeedsDeep(9), true);
  assert.equal(threadNeedsDeep(10), false);
  assert.equal(noteFollowUp(9, "still broken"), undefined, "only the last done task, once");
  assert.match(routesText(), /kanha:fix\s+sonnet\s+1\s+1 \(100%\)/);
});
