import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

process.env.JARVIS_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-overlay-test-"));
const { batteryFromPmset, cpuPercent, memFromVmStat, overlayState, setOverlay, sysStats } = await import("../overlay.js");

test("the HUD's vitals: battery from pmset, memory the way Activity Monitor counts it, processor share", () => {
  assert.deepEqual(batteryFromPmset("Now drawing from 'Battery Power'\n -InternalBattery-0 (id=1)\t87%; discharging; 5:12 remaining present: true"), { pct: 87, charging: false });
  assert.equal(batteryFromPmset("Now drawing from 'AC Power'\n -InternalBattery-0 (id=1)\t100%; charged; 0:00 remaining")?.charging, true);
  assert.equal(batteryFromPmset("Now drawing from 'AC Power'"), null);
  const vm = "Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free: 10000.\nPages active: 200000.\nPages inactive: 150000.\nPages purgeable: 5000.\nPages wired down: 80000.\nPages occupied by compressor: 40000.\n";
  assert.equal(memFromVmStat(vm, 8e9), (200000 - 5000 + 80000 + 40000) * 16384);
  assert.equal(memFromVmStat("nonsense", 8e9), null);
  assert.equal(cpuPercent(null, { idle: 1, total: 2 }), 0);
  assert.equal(cpuPercent({ idle: 100, total: 200 }, { idle: 125, total: 300 }), 75);
});

test("pinning the HUD is kept and counted, and the vitals read without throwing", async () => {
  assert.equal(overlayState().pinned, false);
  const a = setOverlay(true);
  assert.equal(a.pinned, true);
  assert.equal(setOverlay(false).seq, a.seq + 1);
  const s = await sysStats();
  assert.ok(s.memTotalGb > 0 && s.cpu >= 0 && s.cpu <= 100);
});
