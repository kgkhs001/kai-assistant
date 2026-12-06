import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-walk-test-"));
process.env.JARVIS_HOME = home;
process.env.JARVIS_BRAIN = "mock";
process.env.JARVIS_PRESENCE = "off";

const { walkSteps, startWalk, steerWalk, stopWalk, walkState, walking } = await import("../walk.js");
const { addHud, presentHud, closeHud } = await import("../hud.js");

test("the narration: an opening line, then each section, with item lines lighting up their items", () => {
  const steps = walkSteps({
    title: "Channel managers for Kanha",
    note: "Two are cheaper than Channex",
    say: "Here's how the channel managers stack up for us.",
    blocks: [
      { title: "Monthly cost", body: { kind: "numbers", items: [] }, say: "First, what each costs at our size.", says: ["Channex is the dearest.", "", "Rentals United is half."] },
      { title: "Pick", note: "Rentals United", body: { kind: "text", text: "x" } },
    ] as never,
  });
  assert.deepEqual(steps, [
    { block: -1, text: "Here's how the channel managers stack up for us." },
    { block: 0, text: "First, what each costs at our size." },
    { block: 0, item: 0, text: "Channex is the dearest." },
    { block: 0, item: 2, text: "Rentals United is half." },
    { block: 1, text: "Pick. Rentals United" },
  ]);
});

test("it walks through, steps back and forth, pauses, and stops when the screen closes", { timeout: 30_000 }, async () => {
  const h = addHud({ title: "Test", say: "One.", blocks: [{ title: "A", body: { kind: "text", text: "a" }, say: "Two." }, { title: "B", body: { kind: "text", text: "b" }, say: "Three." }] });
  assert.equal(await presentHud(h.id, { now: true }), "shown");
  await new Promise((r) => setTimeout(r, 300));
  let w = walkState();
  assert.equal(w.id, h.id);
  assert.equal(w.total, 3);
  assert.ok(walking(), "talking: other announcements wait");
  w = steerWalk("next");
  assert.equal(w.index, 1);
  assert.equal(w.step?.block, 0);
  w = steerWalk("back");
  assert.equal(w.index, 0);
  w = steerWalk("pause");
  assert.ok(w.paused && !walking());
  w = steerWalk("resume");
  assert.ok(!w.paused);
  assert.ok(closeHud());
  await new Promise((r) => setTimeout(r, 100));
  assert.ok(walkState().done, "closing the screen stops the talking");
  assert.ok(startWalk(h.id));
  assert.ok(stopWalk());
  assert.ok(walkState().done);
});
