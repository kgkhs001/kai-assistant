import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-router-test-"));
process.env.JARVIS_HOME = home;
process.env.JARVIS_BRAIN = "claude";
for (const k of ["JARVIS_ROUTING", "JARVIS_MODEL", "JARVIS_MODEL_QUICK", "JARVIS_MODEL_DEEP", "JARVIS_VOICE_EFFORT", "JARVIS_EFFORT"]) delete process.env[k];

const { route, routeTask } = await import("../router.js");

test("quick lookups and one-step Mac actions run at low effort on the fast model", () => {
  for (const p of ["what time is it", "open Spotify", "pause the music", "turn on dark mode", "add a reminder to call the plumber Friday at 9", "what's on my calendar today", "thanks"]) {
    const r = route(p, { voice: true });
    assert.equal(r.lane, "quick", p);
    assert.equal(r.model, "sonnet", p);
    assert.equal(r.effort, "low", p);
  }
});

test("code, debugging, plans and real decisions go to Opus with high effort", () => {
  for (const p of [
    "the promos bug in Kanha returns invalid input, can you fix it",
    "write a migration that adds a promos table",
    "should I go with Stripe or Adyen for Kanha payments",
    "compare Channex and Cloudbeds for OTA sync",
    "think hard about whether to hire two regional managers",
  ]) {
    const r = route(p);
    assert.equal(r.lane, "deep", p);
    assert.equal(r.model, "opus", p);
    assert.equal(r.effort, "high", p);
  }
});

test("a lookup or a one-step command that only mentions engineering stays out of the deep lane", () => {
  // The words are deep-lane words; the job is a lookup or one step.
  for (const p of [
    "did the migration run last night",
    "is the build failing on main right now",
    "how many webhooks failed today",
    "what's the plan for today",
    "what's on the roadmap this week",
    "show me the pull request for the billing fix",
    "can you restart the deploy pipeline",
    "when does the Stripe Connect payout land",
    "who signed the contract with Brightside",
  ]) {
    const r = route(p, { voice: true });
    assert.notEqual(r.lane, "deep", p);
    assert.equal(r.model, "sonnet", p);
  }
  assert.equal(route("open the pull request").lane, "quick");
  assert.equal(route("did the migration run last night").why, "a lookup, not a decision");
  // Asked like a lookup, but it wants judgment or an explanation: still deep.
  for (const p of [
    "is this schema right for multi-tenant billing",
    "is it safe to run the migration now",
    "what's the best pricing model for the cottages",
    "which is better for the webhooks, a queue or a cron job",
    "how does the billing webhook work",
    "what's wrong with the build",
    "what are my options for the pricing tiers",
    "why is the deploy pipeline failing",
    "what's the root cause of the double charges",
    "help me decide whether to renew the lease",
    // Long enough that it isn't a lookup, whatever it starts with.
    "did the migration run last night, and if it didn't, work out what went wrong and write the fix for it",
  ]) {
    assert.equal(route(p).lane, "deep", p);
  }
});

test("everything else is Sonnet, thinking at medium", () => {
  const r = route("draft a reply to the guest asking for a late checkout, we charge 25 dollars", { voice: true });
  assert.equal(r.lane, "standard");
  assert.equal(r.model, "sonnet");
  assert.equal(r.effort, "medium");
});

test("markers the voice app adds don't change the lane", () => {
  assert.equal(route("[He wasn't finished; this replaces his last message] open Spotify and play my liked songs").lane, "quick");
  assert.equal(route("[Cut in while you were talking] actually fix the promos bug first").lane, "deep");
});

test("background code tasks always get Opus; research gets Sonnet", () => {
  assert.equal(routeTask({ instructions: "add a column", project: "kanha" }).model, "opus");
  assert.equal(routeTask({ instructions: "find what cottages near Conway charge on fall weekends" }).model, "sonnet");
});
