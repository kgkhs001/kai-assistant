import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

process.env.JARVIS_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-evals-test-"));
process.env.JARVIS_BRAIN = "claude";
for (const k of ["JARVIS_ROUTING", "JARVIS_MODEL", "JARVIS_MODEL_QUICK", "JARVIS_MODEL_DEEP"]) delete process.env[k];
const { runOffline, judgeReply, resultsText } = await import("../evals.js");

test("the replay set's routing and guard cases all pass (a self-repair that breaks one can't apply)", () => {
  const r = runOffline();
  assert.ok(r.length >= 15);
  assert.deepEqual(r.filter((x) => !x.ok), [], resultsText(r));
});

test("a reply is judged on length and on ending with an offer", () => {
  assert.equal(judgeReply({ ask: "x", maxWords: 10 }, "Two running: the TruckDay deploy and the Kanha audit.").ok, true);
  assert.equal(judgeReply({ ask: "x", maxWords: 10 }, "Two running: the TruckDay deploy and the Kanha audit, and a third one that is long.").ok, false);
  assert.equal(judgeReply({ ask: "x", maxWords: 40 }, "Deployed. Want me to check the logs?").ok, false);
});
