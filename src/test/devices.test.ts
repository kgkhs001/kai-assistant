import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

// Point the app at a scratch home before anything reads config.
const home = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-devices-test-"));
process.env.JARVIS_HOME = home;
process.env.HA_TOKEN = "secret-token";
delete process.env.JARVIS_NAME;
delete process.env.JARVIS_WAKE_WORDS;

const { config, paths, wakeWords } = await import("../config.js");
const { deviceForTool, deviceServers, devices, devicesPrompt, needsConfirmation, safeDeviceTools } = await import("../devices.js");
const { activity, summarize } = await import("../permissions.js");

fs.writeFileSync(
  paths.devices,
  JSON.stringify({
    devices: {
      arm: { description: "Desk arm", command: "node", args: ["${JARVIS_ROOT}/dist/devices/sim-arm.js"], physical: true, safeTools: ["status"] },
      home: { description: "Home Assistant", url: "http://ha.local:8123/api/mcp", headers: { Authorization: "Bearer ${HA_TOKEN}" }, physical: true, trusted: true },
      notes: { description: "A read-only notes server", command: "/usr/local/bin/notes-mcp" },
      off: { command: "x", enabled: false },
      "Bad Name": { command: "x" },
    },
  }),
);

test("devices load from devices.json, skipping disabled and badly named ones", () => {
  assert.deepEqual(devices().map((d) => d.name), ["arm", "home", "notes"]);
});

test("each device becomes an MCP server the engine can start", () => {
  const s = deviceServers() as Record<string, { type?: string; command?: string; args?: string[]; url?: string; headers?: Record<string, string> }>;
  assert.deepEqual(Object.keys(s), ["dev_arm", "dev_home", "dev_notes"]);
  assert.equal(s.dev_arm.command, process.execPath);
  assert.match(s.dev_arm.args?.[0] ?? "", /\/dist\/devices\/sim-arm\.js$/);
  assert.ok(!(s.dev_arm.args?.[0] ?? "").includes("${"));
  assert.equal(s.dev_home.type, "http");
  assert.equal(s.dev_home.headers?.Authorization, "Bearer secret-token");
});

test("physical devices ask first unless trusted, safe-listed, or pre-approved", () => {
  assert.equal(needsConfirmation("mcp__dev_arm__move_to", []), true);
  assert.equal(needsConfirmation("mcp__dev_arm__status", []), false);
  assert.equal(needsConfirmation("mcp__dev_arm__move_to", ["mcp__dev_arm__move_to"]), false);
  assert.equal(needsConfirmation("mcp__dev_home__HassTurnOn", []), false);
  assert.equal(needsConfirmation("mcp__dev_notes__read", []), false);
  assert.equal(needsConfirmation("mcp__jarvis__click", []), false);
  assert.deepEqual(safeDeviceTools().sort(), ["mcp__dev_arm__status", "mcp__dev_home", "mcp__dev_notes"]);
  assert.deepEqual(deviceForTool("mcp__dev_arm__move_joints")?.tool, "move_joints");
  assert.equal(deviceForTool("mcp__dev_nope__x"), null);
});

test("the system prompt lists devices with the safety rule", () => {
  const p = devicesPrompt();
  assert.match(p, /arm: Desk arm/);
  assert.match(p, /physical/);
});

test("device actions read naturally when spoken", () => {
  assert.equal(summarize("mcp__dev_arm__move_to", { pose: "wave" }), "move to wave on the arm");
  assert.equal(summarize("mcp__dev_arm__move_joints", { base: 30, shoulder: -10 }), "move joints base 30, shoulder -10 on the arm");
  assert.equal(activity("mcp__dev_arm__gripper", { action: "open" }), "Using the arm…");
});

test("the default name is Kai, addressed as sir, with forgiving wake words", () => {
  assert.equal(config.name, "Kai");
  assert.equal(config.address, "sir");
  assert.ok(wakeWords().includes("kai") && wakeWords().includes("kye"));
  assert.ok(wakeWords().includes("kairo") && wakeWords().includes("cairo")); // the old name still wakes it
  assert.ok(wakeWords("Kairo").includes("kyro"));
  assert.deepEqual(wakeWords("Vesper"), ["vesper", "vespa"]);
  assert.deepEqual(wakeWords("Zed"), ["zed"]);
});
