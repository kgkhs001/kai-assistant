import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-protocols-test-"));
process.env.JARVIS_HOME = home;
process.env.JARVIS_BRAIN = "claude";
const { matchProtocol, saveSkill, skills, sayPhrase, findSkill } = await import("../skills.js");
const { reflex } = await import("../reflex.js");
const { protocolNote } = await import("../brain.js");

const started: string[] = [];
const deps = { script: async () => "", shell: async () => "", running: () => [], addTimer: () => {}, now: () => new Date(), installed: () => false, startSkill: async (n: string) => (started.push(n), 42) };

test("saying a protocol's trigger, and only the trigger, starts it at once", async () => {
  for (const said of ["SEO check now", "Kai, SEO check", "do an SEO check", "run the seo check please", "check seo"]) {
    const hit = matchProtocol(said);
    assert.equal(hit?.skill.name, "scout-seo", said);
    assert.equal(hit?.whole, true, said);
  }
  const r = await reflex("SEO check now", deps);
  assert.equal(r?.text, "Running the SEO check.");
  assert.deepEqual(started, ["scout-seo"]);
  assert.equal((await reflex("market check", deps))?.text, "Running the market check.");
  assert.equal(await reflex("let's do bugs", deps), null, "a protocol followed in the conversation goes to the model");
  assert.equal(await reflex("what's the weather", deps), null);
});

test("a protocol named inside a longer request: the conversation is told which one", () => {
  const hit = matchProtocol("do the seo check and then look at Merrill's titles");
  assert.equal(hit?.skill.name, "scout-seo");
  assert.equal(hit?.whole, false);
  assert.match(protocolNote("do the seo check and then look at Merrill's titles"), /scout-seo protocol \("seo check"\): start it with skill_run/);
  assert.equal(protocolNote("what's for dinner"), "");
  assert.match(protocolNote("let's do bugs"), /skill_read it and follow it here/);
});

test("Kai saves its own protocols with their triggers; a trigger can't start two things", () => {
  const s = saveSkill({ name: "merrill-rate-check", description: "Merrill Farm Inn's rates against the comps for the next two weekends.", when: "", body: "1. Open the OTA pages…", say: ["Merrill rate check", "check Merrill's rates"] });
  assert.deepEqual(s.say, ["merrill rate check", "check merrills rates"]);
  assert.equal(matchProtocol("Merrill rate check now")?.skill.name, "merrill-rate-check");
  assert.throws(() => saveSkill({ name: "other", description: "x", when: "", body: "y", say: ["seo check"] }), /already starts the scout-seo protocol/);
  assert.ok(findSkill("merrill-rate-check"));
});

test("older protocols without triggers still get recognized by the phrases in their 'when'", () => {
  fs.mkdirSync(path.join(home, "skills"), { recursive: true });
  fs.writeFileSync(path.join(home, "skills", "protocol-test.md"), `---\nname: protocol-test\ndescription: Full audit of Kanha.\nwhen: Krishna says "execute protocol test", "protocol test", "run protocol test"\n---\n1. Audit.\n`);
  const hit = matchProtocol("protocol test");
  assert.equal(hit?.skill.name, "protocol-test");
  assert.equal(hit?.explicit, false, "named, so the model is told; not started blind");
  assert.ok(skills().some((s) => s.name === "protocol-test"));
  assert.equal(sayPhrase("seo check"), "SEO check");
});
