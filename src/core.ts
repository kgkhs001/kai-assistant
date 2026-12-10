// The native core (core/, Rust): a small program the engine keeps beside it that watches the Mac and keeps Kai from
// using it up. On an 8 GB Mac that was the trouble: four background tasks started at once however full memory was,
// and the voice and embedding models sat in memory long after they were last used.
//
// The core reads memory pressure and every process straight from the system (nothing is spawned to look), knows which
// processes belong to which task (each task's Claude process is started with KAI_TASK=<number>, and everything it
// starts inherits that), and says:
//   - how many background tasks may run right now, and whether Kai's own chores should wait (tasks.ts asks before
//     starting anything);
//   - when memory is tight, so the engine gives back what it's holding but not using (the voice worker once it's been
//     quiet a while; when memory has run out, the embedding model and what finished tasks left behind too);
//   - and, by itself, it moves task processes behind his work (background priority) while he's at the Mac and the
//     processor is saturated or memory has run out, and puts them back when it eases or he steps away.
//
// Without the binary (not built yet, JARVIS_CORE=off, or it keeps failing) nothing here does anything and Kai runs
// exactly as it did before: tasksMax at once, timers for everything else.

import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import readline from "node:readline";
import { config, log, paths } from "./config.js";

// The engine is nobody's task, whatever shell it was started from: nothing it starts inherits a task number by accident.
delete process.env.KAI_TASK;

export type CoreLevel = "normal" | "warn" | "critical";
export type CoreAdmit = { cap: number; auto: boolean; rampMs: number };
export type CoreTick = {
  at: number;
  level: CoreLevel;
  why: string;
  mem: { totalMb: number; usedMb: number; usedPct: number; availableMb: number; swapUsedMb: number; swapTotalMb: number; swapGrowthMbMin: number };
  cpu: number;
  active: boolean;
  idleSec?: number;
  admit: CoreAdmit;
  background: boolean;
  tasks: { id: number; rssMb: number; cpu: number; procs: number }[];
  strays: { task: number; rssMb: number; procs: number; name: string; ageSec: number }[];
  kaiRssMb: number;
  kaiProcs: number;
  top?: { pid: number; name: string; rssMb: number; task?: number }[];
};

// ---------------------------------------------------------------- how much may start (plain, tested)

/**
 * How many more background tasks may start right now. With no word from the core (`admit` null) it's the old rule:
 * up to `max` at once. With it: never more than the core's cap, and one at a time, with a pause between starts so
 * the next reading can show what the last one costs. `waitMs` > 0: held back only by that pause; look again then.
 */
export function room(o: { max: number; busy: number; admit: CoreAdmit | null; sinceStartMs: number }): { free: number; auto: boolean; waitMs: number } {
  if (!o.admit) return { free: Math.max(0, o.max - o.busy), auto: true, waitMs: 0 };
  const cap = Math.max(1, Math.min(o.max, o.admit.cap));
  if (o.busy >= cap) return { free: 0, auto: o.admit.auto, waitMs: 0 };
  if (o.busy > 0 && o.sinceStartMs < o.admit.rampMs) return { free: 0, auto: o.admit.auto, waitMs: o.admit.rampMs - o.sinceStartMs };
  return { free: 1, auto: o.admit.auto, waitMs: 0 };
}

const gb = (mb: number) => (mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${Math.round(mb)} MB`);

/** The picture in plain lines, for `kai core`. `titles`: what each running task is, by number. */
export function coreText(t: CoreTick, o: { max?: number; titles?: Map<number, string> } = {}): string {
  const out: string[] = [];
  const state = t.level === "normal" ? "There's room." : t.level === "warn" ? `Tight: ${t.why}.` : `Out of memory: ${t.why}.`;
  out.push(`Memory: ${gb(t.mem.usedMb)} of ${gb(t.mem.totalMb)} in use (${t.mem.usedPct}%), swap ${gb(t.mem.swapUsedMb)}${t.mem.swapGrowthMbMin > 50 ? `, growing ${gb(t.mem.swapGrowthMbMin)} a minute` : ""}. ${state}`);
  const max = o.max ?? t.admit.cap;
  const cap = Math.min(max, t.admit.cap);
  out.push(`Background tasks: up to ${cap} at once right now${cap < max ? ` (${max} when there's room)` : ""}${t.admit.auto ? "" : "; Kai's own chores are waiting for a better moment"}.`);
  out.push(`Kai is holding ${gb(t.kaiRssMb)} in ${t.kaiProcs} processes.`);
  for (const k of t.tasks) {
    const title = o.titles?.get(k.id);
    out.push(`  Task ${k.id}${title ? ` (${title})` : ""}: ${gb(k.rssMb)}, ${k.procs} process${k.procs === 1 ? "" : "es"}${k.cpu >= 20 ? `, ${Math.round(k.cpu)}% of a core` : ""}`);
  }
  for (const s of t.strays) out.push(`  Left behind by task ${s.task}: ${gb(s.rssMb)} in ${s.procs} process${s.procs === 1 ? "" : "es"} (${s.name}, ${Math.max(1, Math.round(s.ageSec / 60))} min old)`);
  if (t.background) out.push("Task processes are running behind your work (background priority) until the Mac has room or you step away.");
  if (t.top?.length) out.push(`Biggest: ${t.top.slice(0, 6).map((p) => `${p.name}${p.task !== undefined ? ` (task ${p.task})` : ""} ${gb(p.rssMb)}`).join(", ")}.`);
  return out.join("\n");
}

// ---------------------------------------------------------------- the running core

/** A reading older than this isn't acted on (the core has stopped answering): back to the old rules. */
const STALE_MS = 45_000;

let proc: ChildProcessWithoutNullStreams | null = null;
let version = "";
let latest: CoreTick | null = null;
let latestAt = 0;
let wanted = false;
let fails = 0;
let gaveUp = false;
let restartTimer: NodeJS.Timeout | null = null;
let liveTasks: number[] = [];
let sentTasks = "";
const waiting = new Map<string, (t: CoreTick | null) => void>();
const listeners: (() => void)[] = [];

/** Where the binary is, if it's been built. */
export function coreBinary(): string | null {
  return config.core.enabled && fs.existsSync(config.core.bin) ? config.core.bin : null;
}

/** Called when what may run changes (the cap, whether chores may start, the level): the place to start what was waiting. */
export function onCoreChange(fn: () => void): void {
  listeners.push(fn);
}

/** What the core says may run, or null when there's no core or it has gone quiet. */
export function coreAdmit(now = Date.now()): CoreAdmit | null {
  return latest && now - latestAt < STALE_MS ? latest.admit : null;
}

/** The latest reading (null: no core, or it has gone quiet). */
export function coreNow(now = Date.now()): CoreTick | null {
  return latest && now - latestAt < STALE_MS ? latest : null;
}

function send(obj: unknown): void {
  if (!proc || proc.stdin.destroyed) return;
  try {
    proc.stdin.write(JSON.stringify(obj) + "\n");
  } catch {
    /* it has gone: the exit handler restarts it */
  }
}

/** The tasks running or waiting right now, so their processes are counted to them (and anything else with a task's number is known to be left over). */
export function coreTasks(ids: number[]): void {
  liveTasks = [...ids].sort((a, b) => a - b);
  const key = liveTasks.join(",");
  if (!proc || key === sentTasks) return;
  sentTasks = key;
  send({ op: "state", tasks: liveTasks.map((id) => ({ id })) });
}

/** For tests and drills: make the core take the engine's word for whether he's at the Mac, or hold a level. */
export function coreDrill(o: { active?: boolean | "auto"; forceLevel?: CoreLevel | "auto"; qos?: "auto" | "off" | "always" }): void {
  send({ op: "state", ...o });
}

function handle(line: string): void {
  let msg: Record<string, unknown>;
  try {
    msg = JSON.parse(line) as Record<string, unknown>;
  } catch {
    return;
  }
  if (typeof msg.re === "string") {
    const done = waiting.get(msg.re);
    waiting.delete(msg.re);
    done?.((msg.snapshot as CoreTick | undefined) ?? null);
    return;
  }
  switch (msg.ev) {
    case "ready":
      version = String(msg.version ?? "");
      fails = 0;
      log("core: ready", `v${version}`, `pid ${String(msg.pid ?? "")}`);
      sentTasks = liveTasks.join(",");
      send({ op: "state", enginePid: process.pid, tasksMax: config.tasksMax, tasks: liveTasks.map((id) => ({ id })) });
      return;
    case "tick": {
      const t = msg as unknown as CoreTick;
      if (!t.admit || !t.mem) return;
      const before = latest;
      const wasFresh = Boolean(coreAdmit());
      latest = t;
      latestAt = Date.now();
      if (!wasFresh || !before || before.admit.cap !== t.admit.cap || before.admit.auto !== t.admit.auto || before.level !== t.level) for (const fn of listeners) safely(fn);
      if (t.level !== "normal") void shed(t);
      return;
    }
    case "pressure":
      log("core: memory", `${String(msg.from)} → ${String(msg.to)}`, String(msg.why ?? ""));
      return;
    case "qos":
      log("core:", msg.background ? `task processes moved behind his work (${String(msg.procs ?? 0)})` : "task processes have their priority back", `(${String(msg.why ?? "")})`);
      return;
    case "note":
      log("core:", String(msg.text ?? ""));
      return;
  }
}

function safely(fn: () => void): void {
  try {
    fn();
  } catch (e) {
    log("core listener", e instanceof Error ? e.message : String(e));
  }
}

function launch(): void {
  const bin = coreBinary();
  if (!bin || proc || !wanted) return;
  let p: ChildProcessWithoutNullStreams;
  try {
    p = spawn(bin, ["serve"], { stdio: ["pipe", "pipe", "pipe"], cwd: paths.home, env: process.env });
  } catch (e) {
    log("core: couldn't start", e instanceof Error ? e.message : String(e));
    return;
  }
  proc = p;
  const startedAt = Date.now();
  p.stdin.on("error", () => {});
  p.stderr.on("data", (d: Buffer) => {
    const s = d.toString().trim();
    if (s) log("core stderr:", s.slice(0, 400));
  });
  readline.createInterface({ input: p.stdout }).on("line", handle);
  p.on("error", (e) => log("core: failed", e.message));
  p.on("exit", (code, signal) => {
    // An older one going away after its replacement has started changes nothing.
    if (proc !== p && proc !== null) return;
    proc = null;
    latest = null;
    sentTasks = "";
    for (const [id, done] of waiting) {
      waiting.delete(id);
      done(null);
    }
    if (!wanted) return;
    // Up for a good while before it went: that's a crash, not a broken build. Otherwise count it.
    fails = Date.now() - startedAt > 60_000 ? 1 : fails + 1;
    if (fails > 5) {
      gaveUp = true;
      log("core: keeps exiting, so Kai is running without it (the old rules apply). kai doctor, or rebuild with mac/update.command.");
      for (const fn of listeners) safely(fn);
      return;
    }
    const wait = [2_000, 5_000, 15_000, 60_000, 120_000][Math.min(fails - 1, 4)];
    log("core: exited", `(code ${code ?? "-"}, signal ${signal ?? "-"})`, `restarting in ${wait / 1000}s`);
    // What was held back by its last word isn't held back by silence.
    for (const fn of listeners) safely(fn);
    restartTimer = setTimeout(launch, wait);
    restartTimer.unref();
  });
}

/** Start the core beside the engine (if it's been built). Safe to call again. */
export function startCore(): boolean {
  wanted = true;
  gaveUp = false;
  if (!coreBinary()) {
    if (config.core.enabled) log("core: not built (mac/install.sh builds it when Rust is installed), so the old rules apply");
    return false;
  }
  launch();
  return Boolean(proc);
}

/** Stop it (tests, shutdown). It also stops by itself when the engine exits. */
export function stopCore(): void {
  wanted = false;
  if (restartTimer) clearTimeout(restartTimer);
  restartTimer = null;
  const p = proc;
  proc = null;
  latest = null;
  if (!p) return;
  try {
    p.stdin.end(JSON.stringify({ op: "bye" }) + "\n");
  } catch {
    /* already gone */
  }
  setTimeout(() => p.kill(), 1500).unref();
}

process.once("exit", () => proc?.kill());

/** The picture right now, with Kai's biggest processes. Null if there's no core or it didn't answer in time. */
export function coreSnapshot(timeoutMs = 2500): Promise<CoreTick | null> {
  if (!proc) return Promise.resolve(null);
  const id = Math.random().toString(36).slice(2, 10);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      waiting.delete(id);
      resolve(null);
    }, timeoutMs);
    timer.unref();
    waiting.set(id, (t) => {
      clearTimeout(timer);
      resolve(t);
    });
    send({ op: "snapshot", id });
  });
}

/** One look without the engine (the engine isn't running, or the caller is the CLI): the binary's own report. */
export function coreOnce(): string | null {
  const bin = coreBinary();
  if (!bin) return null;
  const r = spawnSync(bin, ["once"], { encoding: "utf8", timeout: 5000 });
  return r.status === 0 ? r.stdout.trim() : null;
}

/** For /api/status: is it there, and what does it say. */
export function coreStatus(): Record<string, unknown> {
  if (!config.core.enabled) return { running: false, why: "turned off (JARVIS_CORE=off)" };
  if (!coreBinary()) return { running: false, why: "not built" };
  if (gaveUp) return { running: false, why: "keeps exiting" };
  const t = coreNow();
  if (!proc || !t) return { running: Boolean(proc), why: proc ? "starting" : "restarting" };
  return {
    running: true,
    version,
    level: t.level,
    why: t.why,
    memPct: t.mem.usedPct,
    swapMb: t.mem.swapUsedMb,
    cap: t.admit.cap,
    auto: t.admit.auto,
    background: t.background,
    kaiMb: t.kaiRssMb,
    tasks: t.tasks,
    strays: t.strays,
  };
}

// ---------------------------------------------------------------- giving memory back

let lastShedAt = 0;
let lastReapAt = 0;
let shedding = false;

/**
 * Memory is tight: give back what Kai is holding but not using. At most once a minute.
 *
 * Speed comes first, so how much is let go depends on how bad it is:
 *   - tight (most of the day on an 8 GB Mac): only the voice model, and only once it has been quiet for five minutes
 *     (it otherwise sits on about 900 MB for half an hour after the last thing Kai said). Nothing that would slow
 *     the next answer: the embedding model stays loaded for recall.
 *   - out of memory: the voice model after 45 seconds of quiet, the embedding model (about 1 GB) after 30, and what
 *     finished tasks left behind, now. Both models load again by themselves the next time they're needed.
 */
async function shed(t: CoreTick): Promise<void> {
  const now = Date.now();
  if (shedding || now - lastShedAt < 60_000) return;
  shedding = true;
  lastShedAt = now;
  const out = t.level === "critical";
  try {
    const freed: string[] = [];
    const { shedTts } = await import("./tts.js");
    if (shedTts(out ? 45_000 : 5 * 60_000)) freed.push("the voice model");
    if (out) {
      const { unloadEmbed } = await import("./ollama.js");
      if (await unloadEmbed()) freed.push("the embedding model");
    }
    if ((out ? now - lastReapAt > 2 * 60_000 : now - lastReapAt > 10 * 60_000) && process.env.JARVIS_REAPER !== "off" && process.platform === "darwin") {
      lastReapAt = now;
      const { reap } = await import("./reaper.js");
      const r = await reap({ tight: true });
      if (r.stopped.length) freed.push(`${r.freedMb} MB of finished tasks' leftovers`);
    }
    if (freed.length) log("core: memory is", out ? "out," : "tight,", "gave back", freed.join(", "), `(${t.why})`);
  } catch (e) {
    log("core: shed failed", e instanceof Error ? e.message : String(e));
  } finally {
    shedding = false;
  }
}
