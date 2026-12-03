// Dev servers that background tasks leave running.
//
// A task starts a server in its own copy of a project to check its work, finishes, and nothing ever stops the server.
// On Nov 22, 2026 there were nine of them, up to 32 days old, and three were holding 8.7 GB of an 8 GB Mac's memory.
//
// Tidy-up now stops them. A server is a leftover when all of this is true:
//   - it runs inside a task copy (~/.jarvis/worktrees/<name>) and wasn't started from a terminal of his;
//   - no task is queued, running or waiting in that copy;
//   - it has been up for at least a day (a preview a task left for him to look at gets that long);
//   - nothing is connected to it, or it's been up three days (a tab forgotten for that long isn't being looked at).
// Everything the server started with (npm, the watcher) goes with it. Asked politely first, then made to.
// Nothing outside the task copies is ever touched: a server in his own project folder is his.

import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { log, paths } from "./config.js";

const run = promisify(execFile);
const LSOF = fs.existsSync("/usr/sbin/lsof") ? "/usr/sbin/lsof" : "lsof";
const HOUR = 3600_000;

export type Proc = { pid: number; tty: string; startedMs: number; command: string; cwd: string };
/** A TCP socket a process holds: one it listens on, or a connection (`port` is this process's end). */
export type Sock = { pid: number; port: number; listening: boolean };
export type Leftover = { copy: string; pids: number[]; ports: number[]; upHours: number; what: string };
export type Verdict = { stop: Leftover[]; kept: { copy: string; why: string }[] };

/** Which task copies have a server that should be stopped. Pure: the lists of processes and sockets are handed in. */
export function judgeLeftovers(procs: Proc[], socks: Sock[], o: { root: string; active: Set<string>; now: number; graceHours?: number; abandonedHours?: number }): Verdict {
  const grace = (o.graceHours ?? 24) * HOUR;
  const abandoned = (o.abandonedHours ?? 72) * HOUR;
  const root = o.root.endsWith(path.sep) ? o.root : o.root + path.sep;
  const byCopy = new Map<string, Proc[]>();
  for (const p of procs) {
    if (!p.cwd.startsWith(root)) continue;
    // Something he started himself in that folder (a shell, an editor's terminal) has a terminal; a task's doesn't.
    if (p.tty && p.tty !== "??" && p.tty !== "?") continue;
    const copy = p.cwd.slice(root.length).split(path.sep)[0];
    if (!copy) continue;
    byCopy.set(copy, [...(byCopy.get(copy) ?? []), p]);
  }
  const out: Verdict = { stop: [], kept: [] };
  for (const [copy, group] of byCopy) {
    const pids = new Set(group.map((p) => p.pid));
    const ports = [...new Set(socks.filter((s) => s.listening && pids.has(s.pid)).map((s) => s.port))].sort((a, b) => a - b);
    if (!ports.length) continue; // not a server: not this file's business
    if (o.active.has(copy)) {
      out.kept.push({ copy, why: "a task is working there" });
      continue;
    }
    const age = o.now - Math.max(...group.map((p) => p.startedMs));
    if (age < grace) {
      out.kept.push({ copy, why: `up ${Math.max(1, Math.round(age / HOUR))} h: it may be a preview he hasn't looked at yet` });
      continue;
    }
    const connected = socks.filter((s) => !s.listening && pids.has(s.pid) && ports.includes(s.port)).length;
    if (connected && age < abandoned) {
      out.kept.push({ copy, why: "something is connected to it" });
      continue;
    }
    const server = group.find((p) => socks.some((s) => s.listening && s.pid === p.pid)) ?? group[0];
    out.stop.push({ copy, pids: [...pids], ports, upHours: Math.round(age / HOUR), what: server.command.slice(0, 80) });
  }
  out.stop.sort((a, b) => b.upHours - a.upHours);
  return out;
}

/** "03-23:46:44", "01:22:03" or "07:15" (how long a process has been up, the way ps prints it) in milliseconds. */
export function upMs(etime: string): number {
  const m = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(etime.trim());
  if (!m) return 0;
  return ((Number(m[1] ?? 0) * 24 + Number(m[2] ?? 0)) * 60 + Number(m[3])) * 60_000 + Number(m[4]) * 1000;
}

/** lsof's -F output: one "p<pid>" line per process, then a group of lines per open file. */
function eachFile(out: string, onFile: (pid: number, fields: Record<string, string[]>) => void): void {
  let pid = 0;
  let fields: Record<string, string[]> | null = null;
  const flush = () => {
    if (pid && fields) onFile(pid, fields);
    fields = null;
  };
  for (const line of out.split("\n")) {
    if (!line) continue;
    const key = line[0];
    if (key === "p") {
      flush();
      pid = Number(line.slice(1));
    } else if (key === "f") {
      flush();
      fields = {};
    } else if (fields) (fields[key] ??= []).push(line.slice(1));
  }
  flush();
}

/** Everything running as him, with where it runs. Empty if the system tools don't answer. */
async function processes(now: number): Promise<Proc[]> {
  // Windows has neither ps nor lsof, and no cheap way to see another process's working folder: nothing is stopped there.
  if (process.platform === "win32") return [];
  const [ps, cwds] = await Promise.all([
    run("ps", ["-axo", "pid=,tty=,etime=,command="], { maxBuffer: 16 << 20 }).then((r) => r.stdout, () => ""),
    // lsof exits 1 when some process can't be read; what it did print is still good.
    run(LSOF, ["-a", "-d", "cwd", "-Fpn"], { maxBuffer: 16 << 20 }).then((r) => r.stdout, (e: { stdout?: string }) => e.stdout ?? ""),
  ]);
  const cwd = new Map<number, string>();
  eachFile(cwds, (pid, f) => {
    if (f.n?.[0]) cwd.set(pid, f.n[0]);
  });
  const out: Proc[] = [];
  for (const line of ps.split("\n")) {
    const m = /^\s*(\d+)\s+(\S+)\s+(\S+)\s+(.*)$/.exec(line);
    if (!m) continue;
    const pid = Number(m[1]);
    const dir = cwd.get(pid);
    if (dir) out.push({ pid, tty: m[2], startedMs: now - upMs(m[3]), command: m[4], cwd: dir });
  }
  return out;
}

async function sockets(): Promise<Sock[]> {
  if (process.platform === "win32") return [];
  const raw = await run(LSOF, ["-nP", "-iTCP", "-FpnT"], { maxBuffer: 16 << 20 }).then((r) => r.stdout, (e: { stdout?: string }) => e.stdout ?? "");
  const out: Sock[] = [];
  eachFile(raw, (pid, f) => {
    const name = f.n?.[0] ?? "";
    const state = (f.T ?? []).find((t) => t.startsWith("ST="))?.slice(3);
    // "*:3000" or "127.0.0.1:3000" when listening; "127.0.0.1:3000->127.0.0.1:51234" for a connection (ours first).
    const port = Number(/:(\d+)(?:->|$)/.exec(name)?.[1]);
    if (!port) return;
    if (state === "LISTEN") out.push({ pid, port, listening: true });
    else if (state === "ESTABLISHED") out.push({ pid, port, listening: false });
  });
  return out;
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Ask every process to stop, give them five seconds, then make the ones still there stop. Returns the pids that are gone. */
async function stop(pids: number[]): Promise<number[]> {
  for (const pid of pids) {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      /* already gone */
    }
  }
  for (let i = 0; i < 20 && pids.some(alive); i++) await new Promise((r) => setTimeout(r, 250));
  for (const pid of pids.filter(alive)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* gone meanwhile */
    }
  }
  await new Promise((r) => setTimeout(r, 200));
  return pids.filter((pid) => !alive(pid));
}

export type LeftoverResult = { stopped: Leftover[]; kept: { copy: string; why: string }[]; dryRun: boolean };

/** Find the dev servers finished tasks left running in their copies, and stop them (or, dry run, say which). */
export async function stopLeftovers(o: { dryRun?: boolean; active?: Set<string>; root?: string; now?: number; graceHours?: number } = {}): Promise<LeftoverResult> {
  let root = o.root ?? paths.worktrees;
  try {
    root = fs.realpathSync(root); // the system reports real paths, and a folder can be reached through a link
  } catch {
    /* doesn't exist: handled just below */
  }
  const result: LeftoverResult = { stopped: [], kept: [], dryRun: Boolean(o.dryRun) };
  let copies: string[] = [];
  try {
    copies = fs.readdirSync(root);
  } catch {
    return result; // no task copies: nothing to look for
  }
  if (!copies.length) return result;
  const now = o.now ?? Date.now();
  let active = o.active;
  if (!active) {
    const { allTasks } = await import("./tasks.js");
    active = new Set(
      allTasks()
        .filter((t) => t.cwd && ["queued", "running", "waiting"].includes(t.status))
        .map((t) => path.relative(root, t.cwd as string).split(path.sep)[0]),
    );
  }
  const [procs, socks] = await Promise.all([processes(now), sockets()]);
  const verdict = judgeLeftovers(procs, socks, { root, active, now, graceHours: o.graceHours });
  result.kept = verdict.kept;
  for (const l of verdict.stop) {
    if (o.dryRun) {
      result.stopped.push(l);
      continue;
    }
    const gone = await stop(l.pids);
    if (gone.length === l.pids.length) result.stopped.push(l);
    else result.kept.push({ copy: l.copy, why: "it wouldn't stop" });
  }
  if (!o.dryRun && result.stopped.length) log("leftover servers stopped", result.stopped.map((l) => `${l.copy} (port ${l.ports.join(", ")}, up ${l.upHours} h)`).join("; "));
  return result;
}

const days = (h: number) => (h >= 48 ? `${Math.round(h / 24)} days` : `${h} h`);

/** One line for the tidy-up report. Empty when there was nothing to stop. */
export function leftoversLine(r: LeftoverResult): string {
  if (!r.stopped.length) return "";
  const n = r.stopped.length;
  return `${n} dev server${n === 1 ? "" : "s"} that finished tasks left running ${r.dryRun ? "would be stopped" : "stopped"}: ${r.stopped.map((l) => `${l.copy} (port ${l.ports.join(", ")}, up ${days(l.upHours)})`).join(", ")}`;
}
