// Training and food, by voice: "Kairo, log chest and triceps", "log 40 grams of protein", "I weigh 183".
// A log in ~/.jarvis/fitness.jsonl, and a daily picture: protein so far against his target, the next
// session in his split, and the weight trend toward his goal.

import fs from "node:fs";
import { config, paths } from "./config.js";

export const SESSIONS = ["back+biceps", "chest+triceps", "core", "rest"] as const;
export type Session = (typeof SESSIONS)[number];
export type FitnessKind = "workout" | "protein" | "weight" | "meal" | "note";

export type FitnessEntry = {
  at: string;
  /** YYYY-MM-DD, his time zone */
  date: string;
  kind: FitnessKind;
  /** grams of protein (protein, meal), pounds (weight), minutes (workout) */
  value?: number;
  text?: string;
  session?: Session;
};

const num = (k: string, d: number) => {
  const n = Number(process.env[k]);
  return Number.isFinite(n) && n > 0 ? n : d;
};

/** His targets (ME.md): 130–150 g protein a day; ~167 lb by the end of December 2026. Override in jarvis.env. */
export const targets = {
  proteinLow: num("JARVIS_PROTEIN_MIN", 130),
  proteinHigh: num("JARVIS_PROTEIN_MAX", 150),
  goalWeight: num("JARVIS_GOAL_WEIGHT", 167),
  goalDate: process.env.JARVIS_GOAL_DATE?.trim() || "2026-12-31",
  sessionsPerWeek: num("JARVIS_SESSIONS_PER_WEEK", 6),
};

export const today = (d = new Date()) => d.toLocaleDateString("en-CA", { timeZone: config.timezone });
const daysBetween = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / 86_400_000);
const minusDays = (date: string, n: number) => new Date(Date.parse(date) - n * 86_400_000).toISOString().slice(0, 10);

/** "Chest and tris", "pull day", "abs" → the session in his split. */
export function sessionFrom(text: string): Session | undefined {
  const t = text.toLowerCase();
  if (/\brest\b|day off/.test(t)) return "rest";
  const back = /back|bicep|\bbis?\b|pull|row|lat|curl|deadlift/.test(t);
  const chest = /chest|tricep|\btris?\b|push|bench|press|dip|fly/.test(t);
  if (back && !chest) return "back+biceps";
  if (chest && !back) return "chest+triceps";
  if (/core|abs?\b|plank|crunch|oblique/.test(t)) return "core";
  return undefined;
}

function loadAll(): FitnessEntry[] {
  try {
    return fs
      .readFileSync(paths.fitness, "utf8")
      .split("\n")
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l) as FitnessEntry);
  } catch {
    return [];
  }
}

export const fitness = {
  load: loadAll,

  log(e: { kind: FitnessKind; value?: number; text?: string; session?: Session; date?: string }): FitnessEntry {
    const entry: FitnessEntry = { at: new Date().toISOString(), date: e.date || today(), kind: e.kind };
    if (e.value !== undefined && Number.isFinite(e.value)) entry.value = e.value;
    if (e.text) entry.text = e.text.trim().slice(0, 500);
    if (e.kind === "workout") entry.session = e.session ?? (e.text ? sessionFrom(e.text) : undefined);
    fs.appendFileSync(paths.fitness, JSON.stringify(entry) + "\n", { mode: 0o600 });
    return entry;
  },

  proteinOn(date: string, all: FitnessEntry[] = loadAll()): number {
    return all.filter((e) => e.date === date && (e.kind === "protein" || e.kind === "meal") && e.value).reduce((s, e) => s + (e.value ?? 0), 0);
  },

  /** The next session in his split: a lift, then core, then the other lift; rest after a full week. */
  nextSession(all: FitnessEntry[] = loadAll(), date = today()): { session: Session; why: string } {
    const workouts = all.filter((e) => e.kind === "workout" && e.session && e.date < date).sort((a, b) => a.at.localeCompare(b.at));
    const trained = new Set(workouts.filter((e) => e.session !== "rest" && e.date >= minusDays(date, 7)).map((e) => e.date));
    if (trained.size >= targets.sessionsPerWeek) return { session: "rest", why: `${trained.size} sessions in the last 7 days` };
    const last = workouts[workouts.length - 1];
    const lastLift = [...workouts].reverse().find((e) => e.session === "back+biceps" || e.session === "chest+triceps");
    const other: Session = lastLift?.session === "back+biceps" ? "chest+triceps" : "back+biceps";
    if (!last) return { session: "back+biceps", why: "nothing logged yet" };
    if (last.session === "back+biceps" || last.session === "chest+triceps") return { session: "core", why: `last was ${last.session} on ${last.date}` };
    return { session: other, why: lastLift ? `last lift was ${lastLift.session} on ${lastLift.date}` : "starting the rotation" };
  },

  weightTrend(all: FitnessEntry[] = loadAll(), date = today()): string {
    const ws = all.filter((e) => e.kind === "weight" && e.value).sort((a, b) => a.date.localeCompare(b.date));
    if (!ws.length) return `No weight logged yet (goal ${targets.goalWeight} lb by ${targets.goalDate}).`;
    const latest = ws[ws.length - 1];
    const week = ws.filter((e) => e.date > minusDays(date, 7));
    const avg = week.length ? week.reduce((s, e) => s + (e.value ?? 0), 0) / week.length : latest.value!;
    const daysLeft = Math.max(1, daysBetween(date, targets.goalDate));
    const toGo = avg - targets.goalWeight;
    const needed = (toGo / daysLeft) * 7;
    const month = ws.filter((e) => e.date >= minusDays(date, 28));
    let pace = "";
    if (month.length >= 2) {
      const span = Math.max(1, daysBetween(month[0].date, latest.date));
      const perWeek = ((month[0].value! - latest.value!) / span) * 7;
      pace = ` Recent pace: ${perWeek >= 0 ? "-" : "+"}${Math.abs(perWeek).toFixed(1)} lb/week.`;
    }
    return toGo <= 0
      ? `${latest.value} lb on ${latest.date}: at or under the ${targets.goalWeight} lb goal.`
      : `${latest.value} lb on ${latest.date} (7-day avg ${avg.toFixed(1)}). ${toGo.toFixed(1)} lb to go: about ${needed.toFixed(1)} lb/week to reach ${targets.goalWeight} by ${targets.goalDate}.${pace}`;
  },

  /** Today in one paragraph. */
  todayReport(date = today()): string {
    const all: FitnessEntry[] = loadAll();
    const protein = fitness.proteinOn(date, all);
    const done = all.filter((e) => e.date === date && e.kind === "workout");
    const next = fitness.nextSession(all, date);
    const meals = all.filter((e) => e.date === date && e.kind === "meal").map((e) => e.text).filter(Boolean);
    const lines = [
      `Protein today: ${protein} g of ${targets.proteinLow}–${targets.proteinHigh} g${protein < targets.proteinLow ? ` (${targets.proteinLow - protein} g to go)` : ""}.`,
      done.length
        ? `Trained today: ${done.map((e) => e.session ?? e.text ?? "workout").join(", ")}.`
        : `Today's session: ${next.session}${next.session === "rest" ? "" : ` (${next.why})`}.`,
      meals.length ? `Meals logged: ${meals.join("; ")}.` : "",
      fitness.weightTrend(all, date),
    ];
    return lines.filter(Boolean).join("\n");
  },

  /** The last 7 days, for the weekly review. */
  weekReport(date = today()): string {
    const all: FitnessEntry[] = loadAll();
    const since = minusDays(date, 6);
    const days = Array.from({ length: 7 }, (_, i) => minusDays(date, 6 - i));
    const sessions = all.filter((e) => e.kind === "workout" && e.date >= since && e.session !== "rest");
    const protein = days.map((d) => fitness.proteinOn(d, all)).filter((p) => p > 0);
    const avg = protein.length ? Math.round(protein.reduce((a, b) => a + b, 0) / protein.length) : 0;
    return `Last 7 days: ${sessions.length} sessions (${sessions.map((e) => e.session ?? "workout").join(", ") || "none logged"}); protein logged on ${protein.length} days, averaging ${avg} g. ${fitness.weightTrend(all, date)}`;
  },
};
