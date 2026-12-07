import assert from "node:assert/strict";
import { test } from "node:test";
import { appNotRunning, withAppRunning } from "../mac.js";

const notRunning = new Error("200:713: execution error: Calendar got an error: Application isn’t running. (-600)");

test("appNotRunning spots AppleScript's -600, and nothing else", () => {
  assert.equal(appNotRunning(notRunning), true);
  assert.equal(appNotRunning(new Error("Application isn't running.")), true);
  assert.equal(appNotRunning(new Error("Not authorized to send Apple events to Calendar. (-1743)")), false);
  assert.equal(appNotRunning(new Error("Calendar access not granted.")), false);
});

test("a read that finds Calendar closed launches it in the background and tries once more", async () => {
  const launched: string[] = [];
  let calls = 0;
  const out = await withAppRunning(
    "Calendar",
    async () => {
      calls++;
      if (calls === 1) throw notRunning;
      return "Work\t2026-12-06T09:00:00\t2026-12-06T10:00:00\tStandup\t\n";
    },
    async (app) => {
      launched.push(app);
    },
  );
  assert.equal(calls, 2);
  assert.deepEqual(launched, ["Calendar"]);
  assert.match(out, /Standup/);
});

test("other errors are not retried, and a second -600 still surfaces", async () => {
  const launched: string[] = [];
  const launch = async (a: string) => { launched.push(a); };
  const denied = new Error("Not authorized to send Apple events to Calendar. (-1743)");
  await assert.rejects(withAppRunning<string>("Calendar", async () => { throw denied; }, launch), denied);
  assert.equal(launched.length, 0);
  let calls = 0;
  await assert.rejects(withAppRunning<string>("Calendar", async () => { calls++; throw notRunning; }, launch), /-600/);
  assert.equal(calls, 2);
  assert.deepEqual(launched, ["Calendar"]);
});
