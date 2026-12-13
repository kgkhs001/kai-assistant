// The heartbeat. Once a minute: run the checks that are due, start scheduled skills, apply a ready self-repair if he's
// away. Started by `jarvis serve`, so it lives and dies with the engine (launchd keeps that up). Waking from sleep
// is just the next tick, and everything overdue goes then.

import fs from "node:fs";
import { autofixTick } from "./autofix.js";
import { config, log, paths } from "./config.js";
import { tidyIfDue, tidyText } from "./housekeeping.js";
import { initiativeTick } from "./initiative.js";
import { buildDigest } from "./learn.js";
import { presence } from "./presence.js";
import { readChecks, runMonitors } from "./monitors.js";
import { applyReadyRepairs, startSelfHeal } from "./selfheal.js";
import { isDue, parseSchedule, skills, type Skill } from "./skills.js";
import { currentMode } from "./modes.js";
import { allTasks, onTaskEnd, startTask, type Task } from "./tasks.js";

const TICK_MS = 60_000;

type SkillState = Record<string, number>;

function readState(): SkillState {
  try {
    return JSON.parse(fs.readFileSync(paths.skillsState, "utf8")) as SkillState;
  } catch {
    return {};
  }
}

/** A skill with only_if runs only while a check starting with that name isn't ok. */
export function conditionMet(skill: Pick<Skill, "only_if">, checks: Record<string, { level: string }>): boolean {
  if (!skill.only_if) return true;
  const hits = Object.entries(checks).filter(([id]) => id.startsWith(skill.only_if as string));
  return hits.some(([, c]) => c.level === "warn" || c.level === "bad");
}

/** Start one skill as a background task. */
/** origin null: he hears about it like work he asked for. (Not undefined: a default parameter swallows that, and
 * "tell: yes" skills ran quietly anyway, 2026-12-05.) */
export async function runSkill(s: Skill, origin: "auto" | null = "auto"): Promise<number> {
  let instructions = s.body;
  if (s.name === "learn") {
    const d = buildDigest();
    instructions = `${s.body}\n\nToday's digest: ${d.file} (${d.exchanges} replies, ${d.refusals} refusals, ${d.corrections} corrections, ${d.longReplies} long replies). Write your note to ${paths.learned}/${new Date().toISOString().slice(0, 10)}.md.`;
    fs.mkdirSync(paths.learned, { recursive: true });
  }
  const task = await startTask({ title: `the ${s.name.replace(/-/g, " ")} run`, instructions, project: s.project, mode: s.mode, origin: origin ?? undefined });
  log("skill started", s.name, `#${task.id}`);
  return task.id;
}

/** Is what a skill needs connected? "mail": one of his mailboxes, or the Gmail app. */
export async function hasConnected(what: string): Promise<boolean> {
  // "market-open": the market scout only spends usage from 8:00 premarket to the close, on trading days.
  if (what === "market-open") return import("./market.js").then((m) => m.marketAwake(), () => false);
  if (what !== "mail") return true;
  const { MAIL_ACCOUNTS, isConnected } = await import("./mail.js");
  for (const a of MAIL_ACCOUNTS) if (await isConnected(a).catch(() => false)) return true;
  const { appList } = await import("./apps.js");
  return appList().some((a) => a.ready && /gmail|outlook|mail/.test(a.name));
}

async function runDueSkills(now = new Date()): Promise<void> {
  const state = readState();
  const checks = readChecks().checks;
  let changed = false;
  for (const s of skills()) {
    const schedule = s.schedule ? parseSchedule(s.schedule) : null;
    if (!schedule || !isDue(schedule, state[s.name], now)) continue;
    // A mode's scout runs only while he's in that mode. Not marked as run, so switching to the mode later the same
    // day still gets today's run.
    if (s.mode && s.mode !== currentMode().key) continue;
    state[s.name] = now.getTime();
    changed = true;
    if (!conditionMet(s, checks)) continue;
    if (s.requires && !(await hasConnected(s.requires))) continue;
    await runSkill(s, s.tell ? null : "auto").catch((e) => log("skill failed to start", s.name, String(e)));
  }
  if (changed) fs.writeFileSync(paths.skillsState, JSON.stringify(state, null, 2), { mode: 0o600 });
}

// ---------------------------------------------------------------- the sweep's fixes
//
// The company sweep runs read-only, so it used to stop at describing a fix: on Dec 3 and again on Dec 4 it found
// Kanha's CI dying of a 2 GB heap, said exactly what to change, and nothing changed. Now it ends its report with
// "FIX <project>: <title> :: <what to do>" lines, and each becomes a code task of its own: its own branch, the usual
// tests and rules, and he hears about it like any task he asked for.

export type SweepFix = { project: string; title: string; instructions: string };

/** The FIX lines in a sweep's report, at most two. */
export function sweepFixes(report: string): SweepFix[] {
  const out: SweepFix[] = [];
  for (const line of report.split("\n")) {
    const m = /^\s*(?:[-*]\s*)?FIX\s+([a-z0-9][a-z0-9-]{0,40})\s*:\s*(.{3,120}?)\s*::\s*(.{10,})$/i.exec(line);
    if (!m) continue;
    const title = m[2].trim().replace(/^the\s+/i, "");
    out.push({ project: m[1].toLowerCase(), title: `the ${title}`, instructions: m[3].trim() });
    if (out.length === 2) break;
  }
  return out;
}

const sameFix = (a: string, b: string) => a.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim() === b.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

function startSweepFixes(t: Task): void {
  // The morning sweep and the scouts (scout-inbox, scout-code, scout-growth) end their reports with FIX lines.
  if (t.status !== "done" || !t.summary || !/^the (?:company sweep|scout (?:inbox|code|growth|build|seo|ops)) run$/.test(t.title)) return;
  const fixes = sweepFixes(t.summary);
  if (!fixes.length) return;
  const recent = allTasks().filter((x) => Date.now() - Date.parse(x.createdAt) < 3 * 24 * 3600_000);
  for (const f of fixes) {
    // Already being fixed, or tried in the last three days: leave it (a second try the same way won't do better).
    if (recent.some((x) => sameFix(x.title, f.title))) continue;
    void startTask({
      title: f.title,
      project: f.project,
      instructions: `${t.title.includes("scout") ? "Kai's scouting" : "The morning company sweep"} (task ${t.id}) found this and the fix is clear:\n${f.instructions}\n\nMake the fix on this branch, run the project's checks, open a PR, and once CI is green merge it the way his level allows. Check it worked (the failing job passes now). If the cause turns out to be different from what the sweep thought, fix the real cause and say so.`,
    })
      .then((n) => log("sweep fix started", f.project, f.title, `#${n.id}`))
      .catch((e) => log("sweep fix not started", f.project, f.title, String(e)));
  }
}

let timer: NodeJS.Timeout | null = null;

export function startScheduler(): void {
  if (timer) return;
  startSelfHeal();
  onTaskEnd(startSweepFixes);
  const tick = async () => {
    try {
      await runMonitors();
      // Broken things the checks just found: fixed without being asked (autofix.ts).
      await autofixTick().catch((e) => log("autofix tick failed", e instanceof Error ? e.message : String(e)));
      await runDueSkills();
      await applyReadyRepairs();
    } catch (e) {
      log("scheduler tick failed", e instanceof Error ? e.message : String(e));
    }
    // What it does without being asked: due follow-ups, a heads-up worth giving (initiative.ts).
    await initiativeTick().catch((e) => log("initiative tick failed", e instanceof Error ? e.message : String(e)));
    // Memory's upkeep: the local model up, every note findable by meaning, and a conversation that's gone quiet gone
    // over for things worth keeping (mind.ts).
    try {
      const [{ mindTick }, { isBusy, quietAsk }] = await Promise.all([import("./mind.js"), import("./brain.js")]);
      await mindTick({ busy: isBusy(), ask: quietAsk });
    } catch (e) {
      log("memory upkeep failed", e instanceof Error ? e.message : String(e));
    }
    // Clearing out after itself, once a day, when he isn't in the middle of something (housekeeping.ts).
    try {
      const p = await presence().catch(() => null);
      const report = await tidyIfDue(!p?.known || p.idleSec > 600);
      if (report) log("tidy-up done", tidyText(report).split("\n")[0]);
    } catch (e) {
      log("tidy-up failed", e instanceof Error ? e.message : String(e));
    }
  };
  // Give the engine a moment to settle first.
  setTimeout(() => void tick(), 15_000).unref();
  timer = setInterval(() => void tick(), TICK_MS);
  timer.unref();
  log(`${config.name} scheduler running`);
}
