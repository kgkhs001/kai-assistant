import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

// A scratch home, the Claude brain signed in with the subscription, and an API key lying around in the environment.
const home = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-speed-test-"));
process.env.JARVIS_HOME = home;
process.env.JARVIS_BRAIN = "claude";
process.env.JARVIS_AUTH = "subscription";
process.env.ANTHROPIC_API_KEY = "sk-ant-not-a-real-key";
delete process.env.JARVIS_VOICE_EFFORT;

const { config } = await import("../config.js");
const { engineEnv, splitSentences } = await import("../brain.js");
const { speechText } = await import("../tts.js");

test("spoken requests think at medium effort by default (quick ones go to the fast model anyway)", () => {
  assert.equal(config.voiceEffort, "medium");
  assert.equal(config.effort, "medium");
});

test("on the subscription, API keys are kept away from the engine (they would win over the plan's sign-in)", () => {
  assert.equal(config.auth, "subscription");
  const env = engineEnv({ DISABLE_ERROR_REPORTING: "1" });
  assert.equal(env.ANTHROPIC_API_KEY, undefined);
  assert.equal(env.ANTHROPIC_AUTH_TOKEN, undefined);
  assert.equal(env.DISABLE_ERROR_REPORTING, "1");
});

test("replies are split into sentences exactly like the voice app does", () => {
  assert.deepEqual(splitSentences("Done, sir. It's on your calendar for 3. And"), { sentences: ["Done, sir.", "It's on your calendar for 3."], rest: "And" });
  assert.deepEqual(splitSentences('He said "hi." Then left!\nNext'), { sentences: ['He said "hi.', "Then left!"], rest: "Next" });
  assert.deepEqual(splitSentences("No ending yet"), { sentences: [], rest: "No ending yet" });
  assert.deepEqual(splitSentences("Version 2.5 is out. Ok"), { sentences: ["Version 2.5 is out."], rest: "Ok" });
});

test("speech clean-up matches the voice app (no paths, links, markdown)", () => {
  assert.equal(speechText("Saved to /Users/krishna/Desktop/report.pdf, **sir**."), "Saved to report.pdf, sir.");
  assert.equal(speechText("See https://example.com/x for more."), "See a link for more.");
  assert.equal(speechText("Run `ls` now"), "Run ls now");
});
