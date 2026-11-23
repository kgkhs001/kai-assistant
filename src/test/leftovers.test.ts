import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

// Dev servers that finished tasks leave running in their copies: which ones count as leftovers, and that stopping
// them stops exactly those. A scratch home; the one real server here is started by this test, in a temp folder.
const home = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-leftovers-test-"));
process.env.JARVIS_HOME = home;
process.env.JARVIS_BRAIN = "mock";
const started: ChildProcess[] = [];
after(() => {
  for (const c of started) c.kill("SIGKILL");
  fs.rmSync(home, { recursive: true, force: true });
});

const HOUR = 3600_000;
const now = Date.parse("2026-11-22T20:00:00Z");
const root = "/Users/him/.jarvis/worktrees";
const proc = (pid: number, cwd: string, hoursUp: number, command = "next-server (v15.5.29)", tty = "??") => ({ pid, tty, startedMs: now - hoursUp * HOUR, command, cwd });

test("a server in a finished task's copy is a leftover once it's a day old and nobody is looking at it", async () => {
  const { judgeLeftovers } = await import("../leftovers.js");
  const procs = [
    // Three levels of one dev server, four days up, nothing connected.
    proc(100, `${root}/kanha-403`, 96, "npm exec next dev -p 3401"),
    proc(101, `${root}/kanha-403`, 96, "node node_modules/.bin/next dev -p 3401"),
    proc(102, `${root}/kanha-403`, 96),
    // A task is still working in this one.
    proc(200, `${root}/kanha-500`, 96),
    // Started three hours ago: it may be the preview a task just left for him.
    proc(300, `${root}/kanha-501`, 3),
    // Two days up, and a browser tab is connected.
    proc(400, `${root}/kanha-415`, 48),
    // Thirteen days up with a tab still connected: nobody is looking at that.
    proc(500, `${root}/kanha-182/marketing`, 312, "next-server (v15.5.29)"),
    // In a task copy but not a server (a watcher), and a shell he opened there himself.
    proc(600, `${root}/kanha-600`, 96, "tsc --watch"),
    proc(700, `${root}/kanha-403`, 96, "-zsh", "ttys004"),
    // His own project folder, and a folder that only looks like the root.
    proc(800, "/Users/him/Developer/companies/kanha/reservation", 384),
    proc(900, `${root}-old/kanha-1`, 384),
  ];
  const socks = [
    { pid: 102, port: 3401, listening: true },
    { pid: 200, port: 3500, listening: true },
    { pid: 300, port: 3501, listening: true },
    { pid: 400, port: 3415, listening: true },
    { pid: 400, port: 3415, listening: false },
    { pid: 500, port: 3100, listening: true },
    { pid: 500, port: 3100, listening: false },
    { pid: 800, port: 3002, listening: true },
    { pid: 900, port: 3999, listening: true },
    { pid: 700, port: 22, listening: false },
  ];
  const v = judgeLeftovers(procs, socks, { root, active: new Set(["kanha-500"]), now });

  assert.deepEqual(v.stop.map((l) => l.copy), ["kanha-182", "kanha-403"], "oldest first");
  const k403 = v.stop.find((l) => l.copy === "kanha-403");
  assert.deepEqual(k403?.pids.sort(), [100, 101, 102], "the whole server, and not his shell in the same folder");
  assert.deepEqual(k403?.ports, [3401]);
  assert.equal(k403?.upHours, 96);
  assert.match(k403?.what ?? "", /next-server/);
  assert.deepEqual(v.stop[0].pids, [500]);

  const why = Object.fromEntries(v.kept.map((k) => [k.copy, k.why]));
  assert.match(why["kanha-500"], /a task is working there/);
  assert.match(why["kanha-501"], /preview/);
  assert.match(why["kanha-415"], /connected/);
  const touched = new Set(v.stop.flatMap((l) => l.pids));
  for (const pid of [200, 300, 400, 600, 700, 800, 900]) assert.ok(!touched.has(pid), `${pid} is left alone`);
});

test("how long a process has been up is read the way ps prints it", async () => {
  const { upMs } = await import("../leftovers.js");
  assert.equal(upMs("07:15"), 7 * 60_000 + 15_000);
  assert.equal(upMs("01:22:03"), HOUR + 22 * 60_000 + 3000);
  assert.equal(upMs("03-23:46:44"), 3 * 24 * HOUR + 23 * HOUR + 46 * 60_000 + 44_000);
  assert.equal(upMs("  32-01:20:22 "), 32 * 24 * HOUR + HOUR + 20 * 60_000 + 22_000);
  assert.equal(upMs("garbage"), 0);
});

test("the report line says what was stopped, and nothing when there was nothing", async () => {
  const { leftoversLine } = await import("../leftovers.js");
  assert.equal(leftoversLine({ stopped: [], kept: [{ copy: "a", why: "x" }], dryRun: false }), "");
  const l = { copy: "kanha-403", pids: [1, 2], ports: [3401], upHours: 96, what: "next-server" };
  assert.equal(leftoversLine({ stopped: [l], kept: [], dryRun: false }), "1 dev server that finished tasks left running stopped: kanha-403 (port 3401, up 4 days)");
  assert.match(leftoversLine({ stopped: [l, { ...l, copy: "b", upHours: 30 }], kept: [], dryRun: true }), /^2 dev servers that finished tasks left running would be stopped: .*b \(port 3401, up 30 h\)$/);
});

test("a real leftover server is found and stopped; one in a copy a task is using is not", { skip: process.platform !== "darwin" }, async () => {
  const { stopLeftovers } = await import("../leftovers.js");
  const copies = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-copies-")));
  after(() => fs.rmSync(copies, { recursive: true, force: true }));
  assert.deepEqual((await stopLeftovers({ root: path.join(copies, "missing") })).stopped, []);

  const serve = (name: string): Promise<{ child: ChildProcess; port: number }> =>
    new Promise((done, fail) => {
      const dir = path.join(copies, name);
      fs.mkdirSync(dir);
      // Started the way a task's server ends up: its own session, no terminal.
      const child = spawn(process.execPath, ["-e", "const s=require('http').createServer((q,r)=>r.end('ok'));s.listen(0,'127.0.0.1',()=>console.log(s.address().port))"], { cwd: dir, detached: true, stdio: ["ignore", "pipe", "ignore"] });
      started.push(child);
      child.stdout?.once("data", (d: Buffer) => done({ child, port: Number(String(d).trim()) }));
      child.once("error", fail);
    });
  const gone = (c: ChildProcess) => c.exitCode !== null || c.signalCode !== null;
  const left = await serve("task-1");
  const busy = await serve("task-2");

  // Both are seconds old: left alone by default.
  const young = await stopLeftovers({ root: copies, active: new Set() });
  assert.deepEqual(young.stopped, []);
  assert.equal(young.kept.length, 2);

  const dry = await stopLeftovers({ root: copies, active: new Set(["task-2"]), graceHours: 0, dryRun: true });
  assert.deepEqual(dry.stopped.map((l) => l.copy), ["task-1"]);
  assert.deepEqual(dry.stopped[0].ports, [left.port]);
  assert.ok(!gone(left.child), "a dry run stops nothing");

  const real = await stopLeftovers({ root: copies, active: new Set(["task-2"]), graceHours: 0 });
  assert.deepEqual(real.stopped.map((l) => l.copy), ["task-1"]);
  await new Promise((r) => setTimeout(r, 300));
  assert.ok(gone(left.child), "the leftover is gone");
  assert.ok(!gone(busy.child), "the one a task is using is still up");
  assert.equal(await fetch(`http://127.0.0.1:${busy.port}/`).then((r) => r.text()), "ok");
  assert.deepEqual((await stopLeftovers({ root: copies, active: new Set(["task-2"]), graceHours: 0 })).stopped, [], "nothing left to stop");
});
