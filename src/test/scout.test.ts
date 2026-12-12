import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-scout-test-"));
process.env.JARVIS_HOME = home;
const { findSkill } = await import("../skills.js");
const { hasConnected } = await import("../scheduler.js");
const { _setMailSeams } = await import("../mail.js");

test("the inbox scout waits for a connected mailbox, so it doesn't spend usage on nothing", async () => {
  assert.equal(findSkill("scout-inbox")?.requires, "mail");
  assert.equal(findSkill("scout-code")?.requires, undefined);
  _setMailSeams({ secrets: { get: async () => null, set: async () => {}, delete: async () => {} } as never });
  assert.equal(await hasConnected("mail"), false);
  fs.writeFileSync(path.join(home, "apps.json"), JSON.stringify({ gmail: { enabled: true } }));
  assert.equal(await hasConnected("mail"), true, "the Gmail app counts");
  assert.equal(await hasConnected("anything else"), true);
});
