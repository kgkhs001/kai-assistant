// The heartbeat. Once a minute: run the checks that are due, start scheduled skills, apply a ready self-repair if he's
// away. Started by `jarvis serve`, so it lives and dies with the engine (launchd keeps that up). Waking from sleep
// is just the next tick, and everything overdue goes then.

import fs from "node:fs";
import { config, log, paths } from "./config.js";
import { tidyIfDue, tidyText } from "./housekeeping.js";
import { initiativeTick } from "./initiative.js";
import { buildDigest } from "./learn.js";
import { presence } from "./presence.js";
import { readChecks, runMonitors } from "./monitors.js";
import { applyReadyRepairs, startSelfHeal } from "./selfheal.js";
import { isDue, parseSchedule, skills, type Skill } from "./skills.js";
import { startTask } from "./tasks.js";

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
export async function runSkill(s: Skill, origin: "auto" | undefined = "auto"): Promise<number> {
  let instructions = s.body;
  if (s.name === "learn") {
    const d = buildDigest();
    instructions = `${s.body}\n\nToday's digest: ${d.file} (${d.exchanges} replies, ${d.refusals} refusals, ${d.corrections} corrections, ${d.longReplies} long replies). Write your note to ${paths.learned}/${new Date().toISOString().slice(0, 10)}.md.`;
    fs.mkdirSync(paths.learned, { recursive: true });
  }
  const task = await startTask({ title: `the ${s.name.replace(/-/g, " ")} run`, instructions, project: s.project, origin });
  log("skill started", s.name, `#${task.id}`);
  return task.id;
}

async function runDueSkills(now = new Date()): Promise<void> {
  const state = readState();
  const checks = readChecks().checks;
  let changed = false;
  for (const s of skills()) {
    const schedule = s.schedule ? parseSchedule(s.schedule) : null;
    if (!schedule || !isDue(schedule, state[s.name], now)) continue;
    state[s.name] = now.getTime();
    changed = true;
    if (!conditionMet(s, checks)) continue;
    await runSkill(s).catch((e) => log("skill failed to start", s.name, String(e)));
  }
  if (changed) fs.writeFileSync(paths.skillsState, JSON.stringify(state, null, 2), { mode: 0o600 });
}

let timer: NodeJS.Timeout | null = null;

export function startScheduler(): void {
  if (timer) return;
  startSelfHeal();
  const tick = async () => {
    try {
      await runMonitors();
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
