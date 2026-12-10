// Freeing memory from work that's over. On an 8 GB Mac, what finished (or crashed) tasks leave behind adds up fast:
// headless Chrome windows nobody is driving any more, Claude agent processes whose task died, test watchers and dev
// servers still running in a task's copy of a repo, MCP servers and Playwright drivers whose parent is gone.
//
// It runs every ten minutes by itself, and on demand ("Kai, free up memory", the menu, `kai free`). A process is only
// stopped when it is clearly Kai's AND clearly dead weight:
//   - a headless Chrome with one of Kai's profiles (~/.jarvis) that no live browser session holds, or whose parent is gone;
//   - anything without a terminal in a task copy (~/.jarvis/worktrees/<copy>) where no task is queued, running or
//     waiting: after ten minutes if it isn't a server, after two hours (thirty minutes when memory is tight) if it is
//     and nothing is connected to it, and after a day regardless;
//   - an orphan (its parent died, so the system adopted it) that runs Kai's code or works in Kai's folders.
// Never touched: the engine, the voice app and Kai's own scheduled jobs, an install or update in progress, the sign-in
// window he signs in through (it isn't headless), anything with a terminal (his own shells and the editors' terminals),
// and anything outside Kai's folders: his own apps, his own Chrome, his own projects' servers.

import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { log, paths } from "./config.js";
import { eachFile, sockets, stop, upMs, type Sock } from "./leftovers.js";

const run = promisify(execFile);
const MIN = 60_000;

export type RProc = { pid: number; ppid: number; rssKb: number; startedMs: number; tty: string; command: string; cwd?: string };
export type ReapKind = "browser" | "agent" | "task-copy" | "server" | "orphan";
export type Target = { pid: number; pids: number[]; kind: ReapKind; what: string; rssKb: number; ageMin: number };
export type ReapCtx = {
  enginePid: number;
  /** Real paths: Kai's data folder, its code, and where task copies live. */
  home: string;
  repo: string;
  worktrees: string;
  /** Task copies (folder names under worktrees) with a task queued, running or waiting. */
  activeCopies: Set<string>;
  /** Browser profile folders a live session holds right now. */
  liveProfiles: Set<string>;
  socks: Sock[];
  now: number;
  /** How long a server in a finished task's copy is left up when nothing is connected (default 2 h). */
  serverGraceMs?: number;
};

/** Never stopped, whatever else is true. */
const KEEP = /dist\/index\.js|kai-core|Kai\.app\/|JarvisVoice|jarvis-calendar|self-update\.sh|install\.sh|update\.command|check\.sh|typecheck\.command|Install Kai|\bollama\b|launchd/;

const under = (p: string | undefined, dir: string) => Boolean(p) && (p === dir || p!.startsWith(dir.endsWith(path.sep) ? dir : dir + path.sep));
const noTty = (t: string) => !t || t === "??" || t === "?";
const profileOf = (cmd: string) => /--user-data-dir=(?:"([^"]+)"|(\S+))/.exec(cmd)?.slice(1).find(Boolean);

function label(p: RProc): string {
  const c = p.command;
  if (/--user-data-dir=/.test(c)) return `headless Chrome (${path.basename(profileOf(c) ?? "")})`;
  if (/claude-agent-sdk|claude-code|\/claude(\s|$)/.test(c)) return "Claude agent process";
  if (/next(-server| dev)|vite|webpack|astro dev|remix dev/.test(c)) return "dev server";
  if (/vitest|jest|playwright test|node --test|tsc.*--watch|esbuild/.test(c)) return "test or build watcher";
  if (/mcp/.test(c)) return "MCP server";
  const bin = c.split(/\s+/)[0] ?? c;
  return path.basename(bin).slice(0, 40);
}

/** Every process under pid (pid included), from a ppid map. */
export function subtree(pid: number, byParent: Map<number, number[]>): number[] {
  const out: number[] = [];
  const stack = [pid];
  const seen = new Set<number>();
  while (stack.length) {
    const p = stack.pop()!;
    if (seen.has(p)) continue;
    seen.add(p);
    out.push(p);
    for (const c of byParent.get(p) ?? []) stack.push(c);
  }
  return out;
}

/** What to stop, and why. Pure: the processes, sockets and what's live are handed in. */
export function judgeReap(procs: RProc[], ctx: ReapCtx): Target[] {
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  const byParent = new Map<number, number[]>();
  for (const p of procs) byParent.set(p.ppid, [...(byParent.get(p.ppid) ?? []), p.pid]);
  const engineTree = new Set<number>();
  // The engine and whatever is above it are never candidates (Kai's own sessions are judged one by one below).
  for (let p: number | undefined = ctx.enginePid, i = 0; p && i < 50; p = byPid.get(p)?.ppid, i++) engineTree.add(p);
  const listening = new Set(ctx.socks.filter((s) => s.listening).map((s) => s.pid));
  const serverGrace = ctx.serverGraceMs ?? 120 * MIN;
  const picked: Target[] = [];

  for (const p of procs) {
    if (engineTree.has(p.pid) || p.pid <= 1) continue;
    if (KEEP.test(p.command)) continue;
    if (!noTty(p.tty)) continue;
    const age = ctx.now - p.startedMs;
    const orphan = p.ppid === 1 || !byPid.has(p.ppid);
    const add = (kind: ReapKind) => {
      const pids = subtree(p.pid, byParent).filter((x) => !engineTree.has(x));
      const rssKb = pids.reduce((n, x) => n + (byPid.get(x)?.rssKb ?? 0), 0);
      picked.push({ pid: p.pid, pids, kind, what: label(p), rssKb, ageMin: Math.round(age / MIN) });
    };

    // A browser of Kai's: the main process only (its helpers carry --type= and go with it).
    const profile = profileOf(p.command);
    if (profile && !/--type=/.test(p.command)) {
      if (!under(profile, ctx.home)) continue; // his own Chrome, or someone else's
      if (!/--headless/.test(p.command)) continue; // a window on his screen (the sign-in window): his to close
      if (age < 3 * MIN) continue; // still starting up
      if (orphan || !ctx.liveProfiles.has(profile)) add("browser");
      continue;
    }
    if (/--type=/.test(p.command)) continue; // a browser helper: judged with its browser

    // Work in a task's copy of a repo.
    if (under(p.cwd, ctx.worktrees)) {
      const copy = p.cwd!.slice(ctx.worktrees.length + 1).split(path.sep)[0];
      if (!copy || ctx.activeCopies.has(copy)) continue;
      // Only the top of each tree: its children go with it.
      const parent = byPid.get(p.ppid);
      if (parent && under(parent.cwd, ctx.worktrees) && noTty(parent.tty) && !engineTree.has(parent.pid)) continue;
      const server = subtree(p.pid, byParent).some((x) => listening.has(x));
      if (server) {
        const watched = ctx.socks.some((s) => !s.listening && subtree(p.pid, byParent).includes(s.pid));
        if (age > 24 * 60 * MIN || (age > serverGrace && !watched)) add("server");
      } else if (age > 10 * MIN) add("task-copy");
      continue;
    }

    // An orphan running Kai's code or working in Kai's folders.
    // (Working in Kai's code folder alone isn't enough: that could be something he started there himself.)
    if (orphan && age > 3 * MIN && (p.command.includes(ctx.home) || p.command.includes(ctx.repo) || under(p.cwd, ctx.home))) {
      add(/claude-agent-sdk|claude-code|\/claude(\s|$)/.test(p.command) ? "agent" : "orphan");
    }
  }
  // A target inside another target's tree is already covered.
  const covered = new Set<number>();
  for (const t of picked) for (const x of t.pids) if (x !== t.pid) covered.add(x);
  return picked.filter((t) => !covered.has(t.pid)).sort((a, b) => b.rssKb - a.rssKb);
}

// ---------------------------------------------------------------- on the Mac

async function listProcs(now: number): Promise<RProc[]> {
  const [ps, cwds] = await Promise.all([
    run("/bin/ps", ["-axo", "pid=,ppid=,rss=,etime=,tty=,command="], { maxBuffer: 32 << 20 }).then((r) => r.stdout, () => ""),
    run("/usr/sbin/lsof", ["-a", "-d", "cwd", "-Fpn"], { maxBuffer: 32 << 20 }).then((r) => r.stdout, (e: { stdout?: string }) => e.stdout ?? ""),
  ]);
  const cwd = new Map<number, string>();
  eachFile(cwds, (pid, f) => {
    if (f.n?.[0]) cwd.set(pid, f.n[0]);
  });
  const out: RProc[] = [];
  for (const line of ps.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(.*)$/.exec(line);
    if (!m) continue;
    const pid = Number(m[1]);
    out.push({ pid, ppid: Number(m[2]), rssKb: Number(m[3]), startedMs: now - upMs(m[4]), tty: m[5], command: m[6], cwd: cwd.get(pid) });
  }
  return out;
}

const real = (p: string) => {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
};

export type ReapResult = { dryRun: boolean; stopped: Target[]; failed: Target[]; freedMb: number; at?: string };

let last: ReapResult | null = null;
let running = false;

/** Find what's dead weight and stop it (dry run: only say what). */
export async function reap(o: { dryRun?: boolean; tight?: boolean } = {}): Promise<ReapResult> {
  if (running) return { dryRun: Boolean(o.dryRun), stopped: [], failed: [], freedMb: 0 };
  running = true;
  try {
    const now = Date.now();
    const worktrees = real(paths.worktrees);
    const { allTasks } = await import("./tasks.js");
    const activeCopies = new Set(
      allTasks()
        .filter((t) => t.cwd && ["queued", "running", "waiting"].includes(t.status))
        .map((t) => path.relative(worktrees, real(t.cwd as string)).split(path.sep)[0]),
    );
    const { pw } = await import("./pw.js");
    const liveProfiles = new Set(pw.list().filter((s) => !s.attached).map((s) => real(pw.profileDir(s.name))));
    // The desk's browser is the engine's own child while it runs; an orphaned one is still caught by its parent.
    liveProfiles.add(real(path.join(paths.desk, "profile")));
    const [procs, socks] = await Promise.all([listProcs(now), sockets()]);
    const repo = real(path.resolve(path.dirname(new URL(import.meta.url).pathname), ".."));
    const targets = judgeReap(procs, { enginePid: process.pid, home: real(paths.home), repo, worktrees, activeCopies, liveProfiles, socks, now, serverGraceMs: o.tight ? 30 * MIN : 120 * MIN });
    const result: ReapResult = { dryRun: Boolean(o.dryRun), stopped: [], failed: [], freedMb: 0 };
    for (const t of targets) {
      if (o.dryRun) {
        result.stopped.push(t);
        continue;
      }
      // Children first is what a person would do; stop() asks politely, waits, then insists.
      const gone = await stop([...t.pids].reverse());
      (gone.includes(t.pid) ? result.stopped : result.failed).push(t);
    }
    result.freedMb = Math.round(result.stopped.reduce((n, t) => n + t.rssKb, 0) / 1024);
    result.at = new Date().toISOString();
    if (!o.dryRun && result.stopped.length) log("freed memory", `${result.freedMb} MB`, result.stopped.map((t) => `${t.what} (pid ${t.pid}, ${Math.round(t.rssKb / 1024)} MB, ${t.ageMin} min)`).join("; "));
    if (!o.dryRun && result.stopped.length) last = result;
    return result;
  } finally {
    running = false;
  }
}

export function lastReap(): ReapResult | null {
  return last;
}

/** One or two plain lines about a run. */
export function reapText(r: ReapResult): string {
  if (!r.stopped.length && !r.failed.length) return "Nothing dead is holding memory. Everything running is in use.";
  const gb = (mb: number) => (mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${mb} MB`);
  const kinds = new Map<string, { n: number; kb: number }>();
  for (const t of r.stopped) {
    const k = kinds.get(t.what) ?? { n: 0, kb: 0 };
    kinds.set(t.what, { n: k.n + 1, kb: k.kb + t.rssKb });
  }
  const list = [...kinds.entries()].sort((a, b) => b[1].kb - a[1].kb).map(([w, k]) => `${k.n > 1 ? `${k.n} × ` : ""}${w} (${gb(Math.round(k.kb / 1024))})`).join(", ");
  return `${r.dryRun ? "Would free" : "Freed"} ${gb(r.freedMb)}: ${list}.${r.failed.length ? ` ${r.failed.length} wouldn't stop.` : ""}`;
}

/** Every ten minutes, quietly. When memory is tight, servers left in finished tasks' copies get less grace. */
export function startReaper(everyMs = 10 * MIN): void {
  if (process.env.JARVIS_REAPER === "off" || process.platform !== "darwin") return;
  const tick = async () => {
    try {
      const { sysStats } = await import("./vitals.js");
      const tight = (await sysStats().catch(() => ({ mem: 0 }))).mem > 85;
      await reap({ tight });
    } catch (e) {
      log("reaper", (e as Error).message);
    }
  };
  setTimeout(() => void tick(), 2 * MIN).unref();
  setInterval(() => void tick(), everyMs).unref();
}
