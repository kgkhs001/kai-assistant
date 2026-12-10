import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

// The native core (core/, Rust) and the engine's side of it. The plain rules run anywhere. The tests against the
// real binary run when it has been built (core/target/release/kai-core, or KAI_CORE_TEST_BIN) and are skipped otherwise.
const home = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-core-test-"));
const here = path.dirname(fileURLToPath(import.meta.url));
const built = [process.env.KAI_CORE_TEST_BIN, path.join(here, "..", "..", "core", "target", "release", "kai-core")].find((p) => p && fs.existsSync(p));
process.env.JARVIS_HOME = home;
process.env.JARVIS_BRAIN = "mock";
process.env.JARVIS_PRESENCE = "off";
process.env.JARVIS_TASKS_MAX = "4";
process.env.JARVIS_ADDRESS = "sir";
process.env.JARVIS_TELL_QUIET_MS = "0";
process.env.JARVIS_MOCK_SLOW_MS = "4000"; // a mock task takes this long, so what runs alongside what can be seen
process.env.TZ = "America/New_York";
if (built) process.env.JARVIS_CORE_BIN = built;
// Drills: the level comes down a moment after it's let go, and tasks start two seconds apart.
process.env.KAI_CORE_HOLD_MS = "300";
process.env.KAI_CORE_RAMP_MS = "2000";
after(() => fs.rmSync(home, { recursive: true, force: true }));

// A stand-in for Ollama: says which models are loaded, and takes note of what it's asked to embed.
const fake = { loaded: [] as string[], embeds: [] as Record<string, unknown>[] };
const ollama = http.createServer((req, res) => {
  let body = "";
  req.on("data", (d) => (body += d));
  req.on("end", () => {
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/api/ps") return res.end(JSON.stringify({ models: fake.loaded.map((name) => ({ name, model: name })) }));
    if (req.url === "/api/embed") {
      fake.embeds.push(JSON.parse(body) as Record<string, unknown>);
      return res.end(JSON.stringify({ embeddings: [[0.1, 0.2]] }));
    }
    res.statusCode = 404;
    res.end("{}");
  });
});
await new Promise<void>((r) => ollama.listen(0, "127.0.0.1", () => r()));
process.env.OLLAMA_HOST = `http://127.0.0.1:${(ollama.address() as AddressInfo).port}`;
process.env.JARVIS_EMBED_MODEL = "qwen3-embedding:0.6b";
after(() => ollama.close());

const { ensureHome } = await import("../config.js");
ensureHome();
const { room, coreText, startCore, stopCore, coreAdmit, coreNow, coreDrill, coreSnapshot, coreStatus, coreTasks } = await import("../core.js");

const until = async (what: string, ok: () => boolean, ms = 8000) => {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
};

test("without the core it's the old rule; with it, never past the cap and one start at a time", () => {
  // No core: up to the engine's limit, all at once.
  assert.deepEqual(room({ max: 4, busy: 0, admit: null, sinceStartMs: 0 }), { free: 4, auto: true, waitMs: 0 });
  assert.deepEqual(room({ max: 4, busy: 3, admit: null, sinceStartMs: 0 }), { free: 1, auto: true, waitMs: 0 });
  assert.equal(room({ max: 4, busy: 5, admit: null, sinceStartMs: 0 }).free, 0);
  const normal = { cap: 4, auto: true, rampMs: 10_000 };
  // Nothing running: one starts now, whatever the pause.
  assert.deepEqual(room({ max: 4, busy: 0, admit: normal, sinceStartMs: 0 }), { free: 1, auto: true, waitMs: 0 });
  // One just started: the next waits out the pause, and the answer says how long.
  assert.deepEqual(room({ max: 4, busy: 1, admit: normal, sinceStartMs: 4_000 }), { free: 0, auto: true, waitMs: 6_000 });
  assert.deepEqual(room({ max: 4, busy: 1, admit: normal, sinceStartMs: 10_000 }), { free: 1, auto: true, waitMs: 0 });
  // Tight: two at once, and Kai's own chores wait. At the cap nothing starts, and no clock is running.
  const tight = { cap: 2, auto: false, rampMs: 20_000 };
  assert.deepEqual(room({ max: 4, busy: 2, admit: tight, sinceStartMs: 60_000 }), { free: 0, auto: false, waitMs: 0 });
  assert.deepEqual(room({ max: 4, busy: 1, admit: tight, sinceStartMs: 60_000 }), { free: 1, auto: false, waitMs: 0 });
  // Out of memory with three already running: nothing more, but nothing is stopped either.
  assert.equal(room({ max: 4, busy: 3, admit: { cap: 1, auto: false, rampMs: 30_000 }, sinceStartMs: 90_000 }).free, 0);
  // The engine's own limit still holds when the core would allow more, and something he asked for always gets a slot.
  assert.equal(room({ max: 1, busy: 1, admit: normal, sinceStartMs: 90_000 }).free, 0);
  assert.equal(room({ max: 4, busy: 0, admit: { cap: 0, auto: false, rampMs: 0 }, sinceStartMs: 0 }).free, 1);
});

test("the picture reads in plain lines", () => {
  const text = coreText(
    {
      at: 0,
      level: "warn",
      why: "macOS reports memory pressure (91% in use, swap 8.5 GB)",
      mem: { totalMb: 8192, usedMb: 7434, usedPct: 91, availableMb: 700, swapUsedMb: 8704, swapTotalMb: 10240, swapGrowthMbMin: 0 },
      cpu: 43,
      active: true,
      admit: { cap: 2, auto: false, rampMs: 20_000 },
      background: true,
      tasks: [{ id: 41, rssMb: 812, cpu: 135, procs: 7 }],
      strays: [{ task: 38, rssMb: 1300, procs: 2, name: "next-server", ageSec: 3000 }],
      kaiRssMb: 3400,
      kaiProcs: 23,
      top: [{ pid: 9, name: "next-server", rssMb: 1200, task: 38 }, { pid: 5, name: "python3.12", rssMb: 890 }],
    },
    { max: 4, titles: new Map([[41, "the booking engine fix"]]) },
  );
  assert.match(text, /Memory: 7\.3 GB of 8\.0 GB in use \(91%\), swap 8\.5 GB\. Tight: macOS reports memory pressure/);
  assert.match(text, /up to 2 at once right now \(4 when there's room\); Kai's own chores are waiting/);
  assert.match(text, /Task 41 \(the booking engine fix\): 812 MB, 7 processes, 135% of a core/);
  assert.match(text, /Left behind by task 38: 1\.3 GB in 2 processes \(next-server, 50 min old\)/);
  assert.match(text, /running behind your work/);
  assert.match(text, /Biggest: next-server \(task 38\) 1\.2 GB, python3\.12 890 MB\./);
});

test("the embedding model is let go only when it's loaded and has been idle", async () => {
  const { embed, unloadEmbed } = await import("../ollama.js");
  // Not loaded: nothing to do, and nothing is sent that would load it.
  assert.equal(await unloadEmbed(0), false);
  assert.equal(fake.embeds.length, 0);
  // Loaded and idle: one request that tells Ollama to drop it straight after (keep_alive 0).
  fake.loaded = ["qwen3-embedding:0.6b"];
  assert.equal(await unloadEmbed(0), true);
  assert.equal(fake.embeds.length, 1);
  assert.equal(fake.embeds[0].model, "qwen3-embedding:0.6b");
  assert.equal(fake.embeds[0].keep_alive, 0);
  // Just used for an ask: left alone, whatever memory says.
  await embed(["what's next"]);
  assert.equal(fake.embeds.length, 2);
  assert.notEqual(fake.embeds[1].keep_alive, 0);
  assert.equal(await unloadEmbed(30_000), false);
  assert.equal(fake.embeds.length, 2);
  // Another model being loaded isn't ours to drop.
  fake.loaded = ["qwen3.5:2b-q4_K_M"];
  assert.equal(await unloadEmbed(0), false);
});

test("with no binary nothing is governed and nothing breaks", { skip: Boolean(built) && "the core is built here" }, () => {
  assert.equal(startCore(), false);
  assert.equal(coreAdmit(), null);
  assert.equal(coreStatus().running, false);
  stopCore();
});

test("the real core: it reports, counts a task's processes to it, and holds work back when memory is out", { skip: !built && "the core isn't built here (cargo build --release in core/)" }, async () => {
  assert.equal(startCore(), true);
  try {
    await until("the core's first word", () => coreAdmit() !== null);
    const first = coreNow()!;
    assert.ok(first.mem.totalMb > 0 && first.mem.usedPct > 0 && first.mem.usedPct <= 100, JSON.stringify(first.mem));
    assert.ok(first.admit.cap >= 1 && first.admit.cap <= 4);

    // A stand-in for a task's Claude process: started by the engine (this process) with the task's number, with a child.
    const child = spawn("/bin/sh", ["-c", "sleep 20 & sleep 20"], { env: { ...process.env, KAI_TASK: "7" }, stdio: "ignore" });
    try {
      await new Promise((r) => setTimeout(r, 300));
      coreTasks([7]);
      await until("task 7's processes to be counted", () => Boolean(coreNow()?.tasks.some((t) => t.id === 7 && t.procs >= 2)));
      const snap = await coreSnapshot();
      assert.ok(snap?.top?.some((p) => p.task === 7), JSON.stringify(snap?.top));
      assert.ok((snap?.kaiProcs ?? 0) >= 3, "the engine, the core and the task's processes are all Kai's");

      // A drill: out of memory. One thing at a time, and Kai's own chores wait.
      coreDrill({ forceLevel: "critical" });
      await until("the cap to drop", () => coreAdmit()?.cap === 1 && coreAdmit()?.auto === false);
      assert.equal(coreNow()?.level, "critical");
      assert.equal(coreStatus().level, "critical");

      // The task ends but its processes linger: they're known as what it left behind.
      coreTasks([]);
      await until("the leftovers to be seen", () => Boolean(coreNow()?.strays.some((s) => s.task === 7)));

      // The drill ends: back to room for everything (the level comes down a moment after, not at once).
      coreDrill({ forceLevel: "auto" });
      await until("the level to come back down", () => coreNow()?.level === "normal" || coreNow()?.level === "warn", 6000);
    } finally {
      child.kill();
    }
  } finally {
    stopCore();
  }
});

test("the real core and the task runner: tasks start one at a time with a pause, and only one runs while memory is out", { skip: !built && "the core isn't built here (cargo build --release in core/)" }, async () => {
  const { startTask, taskById } = await import("../tasks.js");
  assert.equal(startCore(), true);
  try {
    await until("the core's first word", () => coreAdmit() !== null);
    coreDrill({ forceLevel: "normal", active: false });
    await until("room", () => coreAdmit()?.cap === 4);
    const status = (id: number) => taskById(id)?.status;

    // Three asks at once with room for four: the first starts now, the second only after the pause.
    const a = await startTask({ title: "first ask", instructions: "Look something up." });
    const b = await startTask({ title: "second ask", instructions: "Look something else up." });
    const c = await startTask({ title: "third ask", instructions: "And one more." });
    assert.equal(status(a.id), "running");
    assert.equal(status(b.id), "queued", "the second waits for the pause between starts");
    // Out of memory before the second starts: nothing more starts while the first runs.
    coreDrill({ forceLevel: "critical" });
    await until("the cap to drop", () => coreAdmit()?.cap === 1);
    await new Promise((r) => setTimeout(r, 2300)); // past the pause between starts
    assert.equal(status(b.id), "queued", "held back by the cap, not the pause");
    assert.equal(status(c.id), "queued");
    // The first finishes: exactly one takes its place.
    await until("the first to finish", () => status(a.id) === "done", 12000);
    await until("the next to start", () => status(b.id) === "running" || status(c.id) === "running");
    assert.equal([b, c].filter((t) => status(t.id) === "running").length, 1, "one at a time while memory is out");
    // Memory eases: the last one starts without waiting for the other to end (after the pause).
    coreDrill({ forceLevel: "normal" });
    await until("both to be under way or done", () => [b, c].every((t) => status(t.id) !== "queued"), 9000);
    await until("everything to finish", () => [a, b, c].every((t) => status(t.id) === "done"), 15000);
  } finally {
    stopCore();
  }
});
