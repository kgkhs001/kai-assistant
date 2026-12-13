// The checks: plain code on a timer, no model involved, so they cost nothing and can run all day. Each writes a result
// to monitors.json. A check that gets worse alerts him once; a broken one reminds him daily. Things only Kai can fix
// go to selfheal.ts. Everything shows on the dashboard.
//
// While the laptop sleeps nothing runs. It all catches up the moment it wakes. A check the Mac slept through partway
// (a few-second dark wake starts it, then it's back asleep) is thrown away: its timeouts are the sleep, not the source.
// A dark wake usually has no working network at all, so the checks that go online wait until a name resolves:
// otherwise every site reads as down and every source as failed, and the check finishes before the Mac sleeps again.

import { execFile } from "node:child_process";
import dns from "node:dns";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { alert, isQuiet } from "./alerts.js";
import { anomalyChecks } from "./anomalies.js";
import { companies } from "./companies.js";
import { config, log, paths } from "./config.js";
import { controlStatus } from "./control.js";
import { calendarEvents } from "./mac.js";
import { moneyReport, moneyText } from "./money.js";
import { gitInfo, listProjects } from "./projects.js";
import { allTasks } from "./tasks.js";
import { refreshTickets, type Ticket } from "./tickets.js";

const run = promisify(execFile);

export type Level = "ok" | "info" | "warn" | "bad";
export type CheckResult = {
  id: string;
  group: string;
  title: string;
  level: Level;
  summary: string;
  detail?: string;
  /** The one thing only he can do, when that's what it takes. */
  needs?: string;
  /** A fault in Kai itself: if it stays, selfheal.ts gets a task to fix it. */
  repairable?: boolean;
};
export type Check = CheckResult & { at: string; since: string; alertedAt?: string };
type Store = { checks: Record<string, Check>; lastRun: Record<string, number> };

const RANK: Record<Level, number> = { ok: 0, info: 1, warn: 2, bad: 3 };

export function readChecks(): Store {
  try {
    return JSON.parse(fs.readFileSync(paths.monitors, "utf8")) as Store;
  } catch {
    return { checks: {}, lastRun: {} };
  }
}

function writeChecks(s: Store): void {
  fs.writeFileSync(paths.monitors, JSON.stringify(s, null, 2), { mode: 0o600 });
}

export function worst(levels: Level[]): Level {
  return levels.reduce<Level>((a, b) => (RANK[b] > RANK[a] ? b : a), "ok");
}

/** One company's ticket check. */
export function ticketsCheck(key: string, name: string, tickets: Ticket[]): CheckResult {
  const n = (p: string) => tickets.filter((t) => t.priority === p).length;
  const prs = tickets.filter((t) => t.source === "pr").length;
  const sup = tickets.filter((t) => t.source === "support").length;
  const hot = tickets.filter((t) => t.priority === "urgent" || t.priority === "high");
  const level: Level = n("urgent") ? "bad" : n("high") || sup ? "warn" : tickets.length ? "info" : "ok";
  const parts = [hot.length ? hot[0].title : "", sup ? `${sup} support` : "", prs ? `${prs} PR${prs === 1 ? "" : "s"}` : ""].filter(Boolean);
  return { id: `company.${key}.tickets`, group: key, title: `${name} tickets`, level, summary: parts.join(" · ") || "Clear", detail: hot.map((t) => t.title).join("\n") };
}

/** What's going wrong in Kai's own log. A signature strips the parts that change, so repeats count together. */
export function errorSignatures(lines: string[], nowMs = Date.now(), windowMs = 24 * 3600_000): { signature: string; count: number; last: string }[] {
  const counts = new Map<string, { count: number; last: string }>();
  for (const line of lines) {
    const m = /^(\d{4}-\d{2}-\d{2}T[\d:.]+Z) (.*)$/.exec(line);
    if (!m || nowMs - Date.parse(m[1]) > windowMs) continue;
    if (!/^(turn error|http error|mcp server .*: (failed|error)|tickets: sources failed|route failed|telegram (poll|handle) error|task listener failed|sdk: .*error)/i.test(m[2])) continue;
    const signature = m[2]
      .replace(/\b[0-9a-f]{8,}\b/gi, "#")
      .replace(/\d+/g, "#")
      .slice(0, 90);
    const row = counts.get(signature) ?? { count: 0, last: m[2] };
    row.count++;
    row.last = m[2];
    counts.set(signature, row);
  }
  return [...counts.entries()].map(([signature, v]) => ({ signature, ...v })).sort((a, b) => b.count - a.count);
}

/** The voice app's telemetry (VoiceEvents.swift documents the names) for the last day. */
/** When the voice app was last built. Not when it last started, so a crash loop can't wipe its own faults. */
function voiceBuiltAt(): number {
  try {
    return fs.statSync(path.join(os.homedir(), "Applications", `${config.name}.app`, "Contents", "MacOS", config.name)).mtimeMs;
  } catch {
    return 0;
  }
}

/** Faults only count from `builtMs` on: what an older build did says nothing about this one, and a live fix shouldn't look broken. */
export function voiceStats(lines: string[], nowMs = Date.now(), builtMs = 0): { events: number; wakes: number; abandoned: number; faults: number; detail: string[] } {
  const day = nowMs - 24 * 3600_000;
  const rows = lines.flatMap((l) => {
    try {
      return [JSON.parse(l) as { ts?: string; type?: string; benign?: boolean; message?: string; reason?: string; stage?: string; state?: string; streak?: number }];
    } catch {
      return [];
    }
  }).filter((e) => Date.parse(e.ts ?? "") > day);
  // A listener that failed while the old copy let go of the port, then came up, healed itself: only the last word counts.
  const lastReady = rows.map((e) => e.type === "hands_listener" && e.state === "ready").lastIndexOf(true);
  // A stall's new session that stalled again (streak 2) didn't help, so the first one was the sound too, not the recognizer.
  const stalls = rows.flatMap((e, i) => (e.type === "watchdog" && e.reason === "watchdog_stalled" ? [i] : []));
  const noHelp = new Set(stalls.filter((i, k) => k + 1 < stalls.length && (rows[stalls[k + 1]].streak ?? 0) > 1));
  const faults = rows.filter((e, i) => Date.parse(e.ts ?? "") > builtMs && (((e.type === "recognizer_error" || e.type === "watchdog") && !e.benign && !noHelp.has(i)) || e.type === "engine_error" || e.type === "recognizer_unavailable" || e.type === "backend_fallback" || (e.type === "hands_listener" && e.state === "failed" && i > lastReady)));
  const echo = rows.filter((e) => e.type === "echo_cancel_state" && e.state === "failed");
  return {
    events: rows.length,
    wakes: rows.filter((e) => e.type === "wake_accepted").length,
    abandoned: rows.filter((e) => e.type === "wake_abandoned").length,
    faults: faults.length,
    detail: [...new Set([...faults, ...echo].map((e) => `${e.type}: ${e.message ?? e.reason ?? e.stage ?? e.state ?? ""}`))].slice(0, 12),
  };
}

/** Only what happened since the engine last started: a fix that's now live shouldn't keep looking broken. */
export function sinceRestart(lines: string[]): string[] {
  for (let i = lines.length - 1; i >= 0; i--) if (lines[i].includes("scheduler running")) return lines.slice(i);
  return lines;
}

/** One message for everything that's new, instead of a notification per check. */
export function alertText(checks: { title: string; summary: string }[]): string {
  if (checks.length === 1) return `${checks[0].title}: ${checks[0].summary}`;
  return `${checks.length} things need a look. ${checks.map((c) => `${c.title}: ${c.summary}`).join(" · ")}`;
}

function tail(file: string, bytes = 256 * 1024): string[] {
  try {
    const size = fs.statSync(file).size;
    const fd = fs.openSync(file, "r");
    const buf = Buffer.alloc(Math.min(size, bytes));
    fs.readSync(fd, buf, 0, buf.length, size - buf.length);
    fs.closeSync(fd);
    return buf.toString("utf8").split("\n");
  } catch {
    return [];
  }
}

const isoDay = (d = new Date()) => d.toLocaleDateString("en-CA", { timeZone: config.timezone });
const localMinutes = (d = new Date()) => {
  const [h, m] = d.toLocaleTimeString("en-GB", { timeZone: config.timezone, hour: "2-digit", minute: "2-digit" }).split(":").map(Number);
  return (h % 24) * 60 + m;
};

/** Routines that should have written their file by now and haven't. Asleep at 7:00, the brief starts on the next wake
 *  (often a few-second dark wake) and finishes slice by slice, hours later on the clock. So one only counts as missed
 *  once the Mac has been awake a while and its job isn't still running. */
export function missedRoutines(o: { minutes: number; has: (name: string) => boolean; day: string; awakeMin: number; running: { brief: boolean; wrapUp: boolean } }): string[] {
  const missing: string[] = [];
  if (o.awakeMin < 20) return missing;
  if (o.minutes > 9 * 60 && !o.running.brief && !o.has(`${o.day}.md`)) missing.push("morning brief");
  if (o.minutes > 22 * 60 + 30 && !o.running.wrapUp && !o.has(`${o.day}-evening.md`)) missing.push("wrap-up");
  return missing;
}

/** Minutes since the Mac last woke (dark wakes included). Not a Mac: as good as forever. */
async function awakeMinutes(): Promise<number> {
  if (process.platform !== "darwin") return Infinity;
  const out = await run("sysctl", ["-n", "kern.waketime"], { timeout: 3000 }).then((r) => r.stdout, () => "");
  const sec = Number(/sec = (\d+)/.exec(out)?.[1]);
  return sec ? (Date.now() - sec * 1000) / 60_000 : Infinity;
}

/** Whether a launchd job of ours is running right now. */
async function jobRunning(label: string): Promise<boolean> {
  if (process.platform !== "darwin") return false;
  const out = await run("launchctl", ["print", `gui/${process.getuid?.()}/${label}`], { timeout: 5000 }).then((r) => r.stdout, () => "");
  return /^\tstate = running$/m.test(out);
}

/** net: it reaches the internet, so it only runs when the network is up. */
type Monitor = { id: string; everyMin: number; net?: boolean; run: () => Promise<CheckResult[]> };

export const MONITORS: Monitor[] = [
  {
    id: "tickets",
    everyMin: 10,
    net: true,
    run: async () => {
      const cache = await refreshTickets();
      const out = companies().map((c) => ticketsCheck(c.key, c.name, cache.tickets.filter((t) => t.company === c.key)));
      // Its own check, so answering tickets only runs when there are tickets to answer.
      for (const c of companies().filter((x) => x.supabase?.supportTables)) {
        const open = cache.tickets.filter((t) => t.company === c.key && t.source === "support").length;
        out.push({ id: `company.${c.key}.support`, group: c.key, title: `${c.name} support`, level: open ? "warn" : "ok", summary: open ? `${open} open` : "None open" });
      }
      out.push({ id: "system.sources", group: "system", title: "Ticket sources", level: cache.errors.length ? "warn" : "ok", summary: cache.errors[0] ?? "All answering", detail: cache.errors.join("\n"), repairable: cache.errors.length > 0 });
      return out;
    },
  },
  {
    id: "money",
    everyMin: 30,
    net: true,
    run: async () => {
      const r = await moneyReport();
      const level = worst(r.findings.map((f) => (f.level === "ok" ? "ok" : f.level)));
      const top = r.findings.find((f) => f.level === level)?.text;
      return [{ id: "money.status", group: "money", title: "Money", level: level === "ok" && !r.lines.length ? "info" : level, summary: top ?? r.lines[0] ?? "Nothing connected yet", detail: moneyText(r) }];
    },
  },
  {
    // Off normal rather than broken: bookings, processors, traffic and ticket volume against their own baseline.
    id: "anomalies",
    everyMin: 60,
    net: true,
    run: () => anomalyChecks(),
  },
  {
    id: "hands",
    everyMin: 5,
    run: async () => {
      const h = (await controlStatus()) as { running?: boolean; accessibility?: boolean; screenRecording?: boolean };
      if (!h.running) return [{ id: "system.hands", group: "system", title: "Voice app", level: "bad", summary: "Not running" }];
      const off = [!h.accessibility && "Accessibility", !h.screenRecording && "Screen Recording"].filter(Boolean);
      return [{ id: "system.hands", group: "system", title: "Voice app", level: off.length ? "warn" : "ok", summary: off.length ? `${off.join(" and ")} off` : "Running", needs: off.length ? `Turn on ${off.join(" and ")} for ${config.name} in Privacy & Security` : undefined }];
    },
  },
  {
    id: "calendar",
    everyMin: 60,
    run: async () => {
      if (!config.calendar) return [];
      try {
        const ev = await calendarEvents(1);
        return [{ id: "system.calendar", group: "system", title: "Calendar", level: "ok", summary: `${ev.length} event${ev.length === 1 ? "" : "s"} today` }];
      } catch (e) {
        // Only point him at Privacy settings when it really is a permission refusal.
        const denied = /not granted|denied|-1743|not authori[sz]ed/i.test(String(e));
        return [{ id: "system.calendar", group: "system", title: "Calendar", level: "warn", summary: "Can't read it", detail: String(e), needs: denied ? `Privacy & Security → Calendars: turn on ${config.name}` : undefined }];
      }
    },
  },
  {
    id: "disk",
    everyMin: 180,
    run: async () => {
      const { stdout } = await run("df", ["-k", paths.home], { timeout: 10_000 });
      const free = Number(stdout.trim().split("\n").pop()?.split(/\s+/)[3] ?? 0) / 1024 / 1024;
      const du = await run("du", ["-sk", paths.worktrees], { timeout: 180_000 }).then((r) => Number(r.stdout.split(/\s+/)[0]) / 1024 / 1024, () => 0);
      const level: Level = free < 15 ? "bad" : free < 40 || du > 15 ? "warn" : "ok";
      return [{ id: "system.disk", group: "system", title: "Disk", level, summary: `${free.toFixed(0)} GB free, task copies ${du.toFixed(0)} GB` }];
    },
  },
  {
    id: "tasks",
    everyMin: 5,
    run: async () => {
      const day = Date.now() - 24 * 3600_000;
      const tasks = allTasks();
      const failed = tasks.filter((t) => t.status === "failed" && Date.parse(t.endedAt ?? t.createdAt) > day && !/interrupted/.test(t.error ?? ""));
      const stuck = tasks.filter((t) => t.status === "running" && t.startedAt && Date.now() - Date.parse(t.startedAt) > 3 * 3600_000);
      const level: Level = failed.length ? "warn" : stuck.length ? "warn" : "ok";
      return [
        {
          id: "system.tasks",
          group: "system",
          title: "Background tasks",
          level,
          summary: failed.length ? `${failed.length} failed today: ${failed[0].title}` : stuck.length ? `${stuck[0].title} has run for over 3 hours` : "Healthy",
          detail: failed.map((t) => `#${t.id} ${t.title}: ${t.error}`).join("\n"),
          repairable: failed.length >= 2,
        },
      ];
    },
  },
  {
    id: "routines",
    everyMin: 30,
    run: async () => {
      const [awake, briefRunning, wrapUpRunning] = await Promise.all([awakeMinutes(), jobRunning("com.krishna.jarvis-brief"), jobRunning("com.krishna.jarvis-evening")]);
      const missing = missedRoutines({
        minutes: localMinutes(),
        has: (name) => fs.existsSync(path.join(paths.briefs, name)),
        day: isoDay(),
        awakeMin: awake,
        running: { brief: briefRunning, wrapUp: wrapUpRunning },
      });
      return [{ id: "system.routines", group: "system", title: "Routines", level: missing.length ? "warn" : "ok", summary: missing.length ? `Didn't run: ${missing.join(", ")}` : "On schedule", repairable: missing.length > 0 }];
    },
  },
  {
    id: "errors",
    everyMin: 15,
    run: async () => {
      const sigs = errorSignatures(sinceRestart(tail(path.join(paths.logs, "jarvis.log")))).filter((s) => s.count >= 3);
      return [{ id: "system.errors", group: "system", title: "Errors", level: sigs.length ? "warn" : "ok", summary: sigs.length ? `${sigs[0].count}× ${sigs[0].last.slice(0, 70)}` : "Quiet", detail: sigs.map((s) => `${s.count}× ${s.last}`).join("\n"), repairable: sigs.length > 0 }];
    },
  },
  {
    id: "voice",
    everyMin: 15,
    run: async () => {
      const v = voiceStats(tail(path.join(paths.logs, "voice-events.jsonl"), 1024 * 1024), Date.now(), voiceBuiltAt());
      if (!v.events) return [{ id: "system.voice", group: "system", title: "Voice", level: "info", summary: "No voice events today" }];
      const level: Level = v.faults >= 10 ? "warn" : "ok";
      return [{ id: "system.voice", group: "system", title: "Voice", level, summary: `${v.wakes} wake${v.wakes === 1 ? "" : "s"}, ${v.abandoned} false today, ${v.faults} faults on this build`, detail: v.detail.join("\n"), repairable: v.faults >= 10 }];
    },
  },
  {
    id: "connections",
    everyMin: 360,
    run: async () => [
      // His mail: the inbox scout drafts his replies once one mailbox is connected.
      await import("./scheduler.js").then((m) => m.hasConnected("mail")).then(
        (on) => ({ id: "connect.mail", group: "connect", title: "Email", level: (on ? "ok" : "info") as Level, summary: on ? "Connected" : "Not connected", needs: on ? undefined : "kai mail connect kanha (the Kanha inbox), or kai connect gmail. Then Kai drafts your replies." }),
        () => ({ id: "connect.mail", group: "connect", title: "Email", level: "info" as Level, summary: "Couldn't check" }),
      ),
      { id: "connect.phone", group: "connect", title: "Phone", level: config.telegram.token && config.telegram.chatId ? "ok" : "info", summary: config.telegram.token && config.telegram.chatId ? "Telegram on" : "Not connected", needs: config.telegram.token ? undefined : `Message @BotFather, /newbot, then: ${config.name.toLowerCase()} phone <token>` },
      { id: "connect.stripe", group: "connect", title: "Stripe live data", level: config.stripeReadKey ? "ok" : "info", summary: config.stripeReadKey ? "Connected" : "Not connected", needs: config.stripeReadKey ? undefined : "Stripe → Developers → API keys → Create restricted key, read-only. Put it in jarvis.env as STRIPE_READ_KEY" },
      { id: "connect.canvas", group: "connect", title: "Canvas", level: config.canvas.token ? "ok" : "info", summary: config.canvas.token ? "Connected" : "Not connected", needs: config.canvas.token ? undefined : "Canvas → Account → Settings → New Access Token. Put it in jarvis.env as CANVAS_TOKEN" },
    ],
  },
  {
    id: "code",
    everyMin: 180,
    run: async () => {
      const piles: string[] = [];
      for (const c of companies()) {
        for (const key of c.projects) {
          const p = listProjects().find((x) => x.key === key);
          if (!p?.path) continue;
          const g = await gitInfo(p.path).catch(() => null);
          if (g && g.changed >= 15) piles.push(`${p.name}: ${g.changed} uncommitted`);
        }
      }
      return [{ id: "code.local", group: "code", title: "Uncommitted work", level: piles.length ? "info" : "ok", summary: piles[0] ?? "Clean", detail: piles.join("\n") }];
    },
  },
  {
    id: "self",
    everyMin: 360,
    run: async () => {
      const repo = listProjects().find((p) => /\/Developer\/jarvis\/?$/.test(p.path ?? ""))?.path;
      if (!repo) return [];
      const remote = await run("git", ["-C", repo, "remote"], { timeout: 5000 }).then((r) => r.stdout.trim(), () => "");
      return [{ id: "system.backup", group: "system", title: "Kai's own code", level: remote ? "ok" : "warn", summary: remote ? "Backed up" : "No backup: this repo exists only on this Mac", needs: remote ? undefined : "Private GitHub repo for Kai's code: say the word" }];
    },
  },
];

/** When the Mac last went to sleep. If this changes while a check runs, the check slept through and proves nothing. */
async function lastSleep(): Promise<string> {
  return process.platform === "darwin" ? run("sysctl", ["-n", "kern.sleeptime"], { timeout: 3000 }).then((r) => r.stdout.trim(), () => "") : "";
}

/** Whether the network is up: a dark wake (and a dead Wi-Fi) can't even resolve a name. */
async function networkUp(): Promise<boolean> {
  const lookup = dns.promises.lookup("api.github.com").then(() => true, () => false);
  const timeout = new Promise<boolean>((r) => setTimeout(() => r(false), 5000).unref());
  return Promise.race([lookup, timeout]);
}

let running = false;
const listeners: ((changed: Check[], all: Check[]) => void | Promise<void>)[] = [];
/** Called after each run with what got worse, so a fix can start. */
export function onChecks(fn: (changed: Check[], all: Check[]) => void | Promise<void>): void {
  listeners.push(fn);
}

/** Run whatever's due (or everything). One at a time, and a failure is a result rather than a crash. */
export async function runMonitors(opts: { force?: boolean; only?: string; sleptAt?: () => Promise<string>; online?: () => Promise<boolean> } = {}): Promise<Check[]> {
  const sleptAt = opts.sleptAt ?? lastSleep;
  const online = opts.online ?? networkUp;
  if (running) return Object.values(readChecks().checks);
  running = true;
  const worse: Check[] = [];
  try {
    const store = readChecks();
    const nowIso = new Date().toISOString();
    let up: boolean | undefined;
    for (const m of MONITORS) {
      if (opts.only && m.id !== opts.only) continue;
      const last = store.lastRun[m.id] ?? 0;
      if (!opts.force && Date.now() - last < m.everyMin * 60_000) continue;
      if (m.net && !(up ??= await online())) {
        // Not stamped as run: it goes the moment the network is back, instead of calling every site down.
        log("monitor waiting for the network", m.id);
        continue;
      }
      let results: CheckResult[];
      const sleepBefore = await sleptAt();
      try {
        results = await m.run();
      } catch (e) {
        const msg = e instanceof Error ? e.message.split("\n")[0].slice(0, 180) : String(e);
        log("monitor failed", m.id, msg);
        results = [{ id: `system.monitor.${m.id}`, group: "system", title: `The ${m.id} check`, level: "warn", summary: `Failed: ${msg}`, repairable: true }];
      }
      const sleepAfter = await sleptAt();
      if (sleepBefore !== sleepAfter) {
        // Not stamped as run, so it runs again on the next tick once the Mac is properly awake.
        log("monitor slept through, result dropped", m.id);
        continue;
      }
      store.lastRun[m.id] = Date.now();
      for (const r of results) {
        const before = store.checks[r.id];
        const changed = !before || before.level !== r.level;
        const check: Check = { ...r, at: nowIso, since: changed ? nowIso : before.since, alertedAt: before?.alertedAt };
        store.checks[r.id] = check;
        const gotWorse = !before ? RANK[r.level] >= RANK.warn : RANK[r.level] > RANK[before.level];
        const stale = r.level === "bad" && before?.alertedAt && Date.now() - Date.parse(before.alertedAt) > 24 * 3600_000;
        if (gotWorse || stale) {
          worse.push(check);
          check.alertedAt = undefined;
        }
        // A check that's back to normal drops its alert stamp, so a relapse gets told again.
        if (RANK[r.level] < RANK.warn) check.alertedAt = undefined;
      }
      writeChecks(store);
    }
    const all = Object.values(store.checks);
    // Whatever hasn't been told yet goes out together. In quiet hours only what's actually broken, and the rest waits for morning.
    const quiet = isQuiet();
    const due = all.filter((c) => (c.level === "bad" || (c.level === "warn" && !quiet)) && !c.alertedAt && c.group !== "connect");
    if (due.length && config.alerts) {
      await alert(due.some((c) => c.level === "bad") ? "bad" : "warn", alertText(due)).catch(() => {});
      for (const c of due) c.alertedAt = nowIso;
      writeChecks(store);
    }
    for (const fn of listeners) await Promise.resolve(fn(worse, all)).catch((e) => log("monitor listener failed", String(e)));
    return all;
  } finally {
    running = false;
  }
}
