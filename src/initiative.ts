// Initiative: what Kai does without being asked. Everything else in here answers him; this looks at what's coming
// and moves first. It is plain code on the heartbeat (no model, so it costs nothing to run all day), and it's held to
// a budget so it never becomes the thing he has to manage:
//
//   - The agenda: follow-ups Kai is holding. "Check the deploy again in twenty minutes", "bring this up Thursday
//     morning", a timer. When one comes due it's said out loud, or it starts the work as a background task.
//   - A meeting about to start, a step that's been waiting on his yes for hours, an assignment due inside a day: said
//     once, at a sensible moment, never twice.
//   - He's back at the keyboard after a break: the engine is started quietly so the first thing he says gets a fast
//     answer.
//
// What keeps it tolerable (PROFILE.md: after 11:30 pm only what's urgent; never nag): a daily cap on unprompted
// speech, a gap between nudges, quiet hours, nothing said into an empty room (away mode sends it to his phone), and a
// ledger so nothing is ever said twice. Things he scheduled himself are exempt: his timer rings at 2 am if he set it.

import crypto from "node:crypto";
import fs from "node:fs";
import { tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { isQuiet } from "./alerts.js";
import { awayState, openParked, type Parked } from "./away.js";
import { canvas, type Assignment } from "./canvas.js";
import { config, log, paths } from "./config.js";
import { calendarEvents, type CalEvent } from "./mac.js";
import { presence, type Presence } from "./presence.js";

export type AgendaItem = {
  id: string;
  what: string;
  due: string;
  /** remind: say it. task: do it (a background task with these instructions). */
  act: "remind" | "task";
  instructions?: string;
  createdAt: string;
  from: "him" | "kai";
  firedAt?: string;
  doneAt?: string;
};

export type Ledger = {
  /** Everything said or done on its own, by key, with when: nothing happens twice. */
  done: Record<string, string>;
  day: string;
  spokenToday: number;
  lastSpokeAt?: string;
  lastIdleSec?: number;
};

export type Signals = {
  now: Date;
  /** Quiet hours, or past 11:30 at night. */
  quiet: boolean;
  away: boolean;
  presence: Pick<Presence, "known" | "idleSec" | "active" | "inCall"> | null;
  events: CalEvent[];
  parked: Parked[];
  assignments: Assignment[];
  agenda: AgendaItem[];
  engineWarm: boolean;
};

export type Move = {
  key: string;
  kind: "say" | "task" | "warm";
  text: string;
  /** He asked for this himself (a timer, a reminder at a time): it isn't held back by the budget or the hour. */
  asked?: boolean;
  instructions?: string;
  agendaId?: string;
};

export const LIMITS = { perDay: 8, gapMinutes: 12, parkedAfterMinutes: 120, meetingLead: [3, 11] as [number, number] };

// ---------------------------------------------------------------- files

const readJson = <T>(file: string, fallback: T): T => {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as T;
  } catch {
    return fallback;
  }
};
const writeJson = (file: string, value: unknown) => {
  fs.mkdirSync(paths.home, { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2), { mode: 0o600 });
};

export function agenda(file = paths.agenda): AgendaItem[] {
  return readJson<AgendaItem[]>(file, []);
}

export function addAgenda(input: { what: string; due: Date; act?: "remind" | "task"; instructions?: string; from?: "him" | "kai" }, file = paths.agenda): AgendaItem {
  const item: AgendaItem = {
    id: crypto.randomBytes(3).toString("hex"),
    what: input.what.replace(/\s+/g, " ").trim().slice(0, 240),
    due: input.due.toISOString(),
    act: input.act ?? "remind",
    ...(input.instructions ? { instructions: input.instructions.slice(0, 6000) } : {}),
    createdAt: new Date().toISOString(),
    from: input.from ?? "kai",
  };
  // Finished items are kept a week (so "did you remind me?" has an answer), then dropped.
  const keep = agenda(file).filter((a) => !a.doneAt || Date.now() - Date.parse(a.doneAt) < 7 * 86_400_000);
  writeJson(file, [...keep, item]);
  return item;
}

export function closeAgenda(id: string, file = paths.agenda): AgendaItem | undefined {
  const all = agenda(file);
  const q = id.trim().toLowerCase();
  const open = all.filter((a) => !a.doneAt);
  const hit = all.find((a) => a.id === q) ?? (open.filter((a) => a.what.toLowerCase().includes(q)).length === 1 ? open.find((a) => a.what.toLowerCase().includes(q)) : undefined);
  if (!hit || hit.doneAt) return hit;
  hit.doneAt = new Date().toISOString();
  writeJson(file, all);
  return hit;
}

const when = (iso: string) => new Date(iso).toLocaleString("en-US", { timeZone: config.timezone, weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

export function agendaText(file = paths.agenda): string {
  const open = agenda(file).filter((a) => !a.doneAt).sort((a, b) => a.due.localeCompare(b.due));
  if (!open.length) return "Nothing on the agenda.";
  return open.map((a) => `[${a.id}] ${when(a.due)}: ${a.what}${a.act === "task" ? " (starts the work itself)" : ""}${a.from === "him" ? " (he asked)" : ""}`).join("\n");
}

const emptyLedger = (): Ledger => ({ done: {}, day: "", spokenToday: 0 });
export const readLedger = (file = paths.initiative): Ledger => ({ ...emptyLedger(), ...readJson<Partial<Ledger>>(file, {}) });

// ---------------------------------------------------------------- deciding (pure: the same signals give the same moves)

const localDay = (d: Date) => d.toLocaleDateString("en-CA", { timeZone: config.timezone });
const localMinutes = (d: Date) => {
  const p = new Intl.DateTimeFormat("en-GB", { timeZone: config.timezone, hour: "2-digit", minute: "2-digit", hour12: false }).formatToParts(d);
  const get = (t: string) => Number(p.find((x) => x.type === t)?.value ?? 0);
  return (get("hour") % 24) * 60 + get("minute");
};
const clock = (d: Date) => d.toLocaleTimeString("en-US", { timeZone: config.timezone, hour: "numeric", minute: "2-digit" }).replace(":00", "").toLowerCase();
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** After 11:30 at night it holds everything that isn't urgent for the morning (PROFILE.md), whatever the quiet hours are set to. */
export function lateNight(now: Date): boolean {
  const m = localMinutes(now);
  return m >= 23 * 60 + 30 || m < 6 * 60;
}

/** Every move the signals call for that hasn't been made, most pressing first. The budget is applied by pick(). */
export function candidates(s: Signals, ledger: Ledger): Move[] {
  const out: Move[] = [];
  const t = s.now.getTime();
  const fresh = (key: string) => !ledger.done[key];

  // What it's holding: due follow-ups and timers.
  for (const a of s.agenda) {
    if (a.doneAt || a.firedAt || Date.parse(a.due) > t) continue;
    const key = `agenda:${a.id}`;
    if (!fresh(key)) continue;
    if (a.act === "task") out.push({ key, kind: "task", text: a.what, instructions: a.instructions ?? a.what, agendaId: a.id, asked: true });
    else out.push({ key, kind: "say", text: a.what, agendaId: a.id, asked: true });
  }

  // A meeting about to start.
  for (const e of s.events) {
    if (e.allDay || !e.title?.trim()) continue;
    const mins = (Date.parse(e.start) - t) / 60_000;
    if (!(mins > LIMITS.meetingLead[0] && mins <= LIMITS.meetingLead[1])) continue;
    const key = `meeting:${e.title}:${e.start}`;
    if (fresh(key)) out.push({ key, kind: "say", text: `${cap(e.title.trim())} in ${Math.round(mins)} minutes.` });
  }

  // A step that has waited hours for his yes, while he's right there.
  if (s.presence?.active && !s.presence.inCall && !s.away) {
    for (const p of s.parked) {
      if (t - Date.parse(p.at) < LIMITS.parkedAfterMinutes * 60_000) continue;
      const key = `parked:${p.id}:${localDay(s.now)}`;
      if (fresh(key)) out.push({ key, kind: "say", text: `${p.thread != null ? `Thread ${p.thread}` : cap(p.title)} is still waiting on your yes: ${p.summary.replace(/\.$/, "")}.` });
    }
  }

  // Schoolwork due inside a day, and again inside three hours.
  for (const a of s.assignments) {
    if (a.submitted || !a.dueAt) continue;
    const hours = (Date.parse(a.dueAt) - t) / 3600_000;
    if (hours <= 0 || hours > 24) continue;
    const due = new Date(a.dueAt);
    const day = localDay(due) === localDay(s.now) ? "today" : "tomorrow";
    const base = `due:${a.course}:${a.name}:${a.dueAt}`;
    if (hours <= 3 && fresh(`${base}:3h`)) out.push({ key: `${base}:3h`, kind: "say", text: `${cap(a.name)} for ${a.course} is due at ${clock(due)}, under three hours from now.` });
    else if (hours > 3 && fresh(`${base}:24h`)) out.push({ key: `${base}:24h`, kind: "say", text: `${cap(a.name)} for ${a.course} is due ${day} at ${clock(due)}.` });
  }

  // He just sat back down: have the engine ready before he speaks.
  if (s.presence?.known && !s.engineWarm && !s.away && (ledger.lastIdleSec ?? 0) >= 600 && s.presence.idleSec < 90 && !lateNight(s.now)) {
    const key = `warm:${Math.floor(t / (30 * 60_000))}`;
    if (fresh(key)) out.push({ key, kind: "warm", text: "engine warmed for his return" });
  }
  return out;
}

/** Apply the budget: what he asked for always goes; of the rest, one at a time, spaced out, capped per day, and not at night. */
export function pick(moves: Move[], s: Pick<Signals, "now" | "quiet">, ledger: Ledger): Move[] {
  const chosen = moves.filter((m) => m.asked || m.kind !== "say");
  const spokenToday = ledger.day === localDay(s.now) ? ledger.spokenToday : 0;
  const sinceLast = ledger.lastSpokeAt ? (s.now.getTime() - Date.parse(ledger.lastSpokeAt)) / 60_000 : Infinity;
  const unprompted = moves.filter((m) => !m.asked && m.kind === "say");
  if (unprompted.length && !s.quiet && !lateNight(s.now) && spokenToday < LIMITS.perDay && sinceLast >= LIMITS.gapMinutes) chosen.push(unprompted[0]);
  return chosen;
}

/** The ledger after these moves were made. Old entries fall off after two weeks. */
export function record(ledger: Ledger, made: Move[], s: Pick<Signals, "now" | "presence">): Ledger {
  const today = localDay(s.now);
  const stamp = s.now.toISOString();
  const cutoff = s.now.getTime() - 14 * 86_400_000;
  const done = Object.fromEntries(Object.entries(ledger.done).filter(([, at]) => Date.parse(at) > cutoff));
  for (const m of made) done[m.key] = stamp;
  const spoke = made.filter((m) => m.kind === "say" && !m.asked).length;
  return {
    done,
    day: today,
    spokenToday: (ledger.day === today ? ledger.spokenToday : 0) + spoke,
    lastSpokeAt: spoke ? stamp : ledger.lastSpokeAt,
    lastIdleSec: s.presence?.known ? s.presence.idleSec : ledger.lastIdleSec,
  };
}

// ---------------------------------------------------------------- the heartbeat

/** The day's events are read now and then, not every minute: the check each minute runs on the copy. */
let calendarCache: { at: number; events: CalEvent[]; every: number } | null = null;
let canvasCache: { at: number; rows: Assignment[] } | null = null;

async function gather(now: Date): Promise<Signals> {
  const t = now.getTime();
  if (!calendarCache || t - calendarCache.at > calendarCache.every) {
    const started = Date.now();
    const events = await calendarEvents(1).catch(() => calendarCache?.events ?? []);
    // Usually a quick helper. When it has to go through the Calendar app instead it can take many seconds: then ask rarely.
    calendarCache = { at: t, events, every: (Date.now() - started > 4000 ? 120 : 20) * 60_000 };
  }
  if (canvas.enabled && (!canvasCache || t - canvasCache.at > 45 * 60_000)) {
    canvasCache = { at: t, rows: await canvas.upcoming(2).catch(() => canvasCache?.rows ?? []) };
  }
  const { isBusy, engineLoaded } = await import("./brain.js");
  return {
    now,
    quiet: isQuiet(now),
    away: awayState().on,
    presence: await presence().catch(() => null),
    events: calendarCache.events,
    parked: openParked(),
    assignments: canvasCache?.rows ?? [],
    agenda: agenda(),

    engineWarm: isBusy() || engineLoaded(),
  };
}

/** Make one move. Speech goes to the voice app when he's here and to his phone when he's away. */
async function make(m: Move, s: Signals): Promise<void> {
  if (m.kind === "warm") {
    const { warmUp } = await import("./brain.js");
    warmUp({ channel: "voice" });
    return;
  }
  if (m.kind === "task") {
    const { startTask } = await import("./tasks.js");
    const task = await startTask({ title: `the follow-up: ${m.text.slice(0, 50)}`, instructions: `${config.name} put this on its own agenda earlier and it has come due. Do it now, then report in a line or two.\n\n${m.instructions ?? m.text}`, origin: "auto" });
    log("initiative", "started", `#${task.id}`, m.text.slice(0, 80));
    return;
  }
  if (s.away) {
    const { sendTelegram } = await import("./telegram.js");
    await sendTelegram(m.text).catch(() => undefined);
  } else {
    const { pushAlert } = await import("./tasks.js");
    pushAlert(m.text);
  }
  log("initiative", m.asked ? "reminded" : "said", m.text.slice(0, 120));
}

export const initiativeOn = () => !/^(off|false|0|no)$/i.test(process.env.JARVIS_INITIATIVE ?? "on");

let ticking = false;
/** Called by the scheduler once a minute. */
export async function initiativeTick(now = new Date()): Promise<Move[]> {
  if (!initiativeOn() || ticking) return [];
  ticking = true;
  try {
    const s = await gather(now);
    const ledger = readLedger();
    const moves = pick(candidates(s, ledger), s, ledger);
    for (const m of moves) {
      await make(m, s).catch((e) => log("initiative", "failed", m.key, String(e)));
      if (m.agendaId) {
        const all = agenda();
        const a = all.find((x) => x.id === m.agendaId);
        if (a) {
          a.firedAt = now.toISOString();
          a.doneAt = now.toISOString();
          writeJson(paths.agenda, all);
        }
      }
    }
    const next = record(ledger, moves, s);
    if (moves.length || next.lastIdleSec !== ledger.lastIdleSec || next.day !== ledger.day) writeJson(paths.initiative, next);
    return moves;
  } finally {
    ticking = false;
  }
}

/** For `kai initiative`: what it's holding, and what it has done on its own lately. */
export function initiativeText(): string {
  const ledger = readLedger();
  const recent = Object.entries(ledger.done)
    .filter(([k]) => !k.startsWith("warm:"))
    .sort((a, b) => b[1].localeCompare(a[1]))
    .slice(0, 12)
    .map(([k, at]) => `- ${when(at)}: ${k.split(":")[0]} (${k.split(":").slice(1).join(":").slice(0, 70)})`);
  return [`Agenda:\n${agendaText()}`, `On its own, lately (${ledger.day === localDay(new Date()) ? ledger.spokenToday : 0} of ${LIMITS.perDay} unprompted today):\n${recent.join("\n") || "- nothing yet"}`, initiativeOn() ? "" : "Initiative is off (JARVIS_INITIATIVE=off)."].filter(Boolean).join("\n\n");
}

// ---------------------------------------------------------------- tools

type Result = { content: { type: "text"; text: string }[]; isError?: boolean };
const text = (t: string, isError = false): Result => ({ content: [{ type: "text", text: t }], ...(isError ? { isError: true } : {}) });

export function initiativeTools() {
  return [
    tool(
      "agenda_add",
      `Put a follow-up on your own agenda: it comes back by itself at that time. Use it whenever something should happen later without ${config.user} asking again: "check the deploy went green in 20 minutes", "look at this again tomorrow morning", "remind me at 4", a timer, or your own promise to follow up. do "remind" says it to him then; do "task" starts the work then as a background task (write instructions the way you would for background_task). For his own to-dos with no time attached, use reminders_add or worklist_update instead.`,
      {
        what: z.string().min(3).max(240).describe("Said to him when it's due, or the task's name: short and plain"),
        when: z.string().optional().describe("ISO date-time, local or with an offset (2026-11-22T09:00). Or use in_minutes"),
        in_minutes: z.number().min(0.1).max(60 * 24 * 60).optional(),
        do: z.enum(["remind", "task"]).optional().describe("Default remind"),
        instructions: z.string().max(6000).optional().describe('For do "task": the whole job, written out'),
        he_asked: z.boolean().optional().describe("True when he asked for it at that time (it then rings even at night)"),
      },
      async ({ what, when: at, in_minutes, do: act, instructions, he_asked }) => {
        const due = in_minutes !== undefined ? new Date(Date.now() + in_minutes * 60_000) : at ? new Date(at) : null;
        if (!due || Number.isNaN(due.getTime())) return text("Give when (an ISO date-time) or in_minutes.", true);
        if (act === "task" && !instructions?.trim()) return text('do "task" needs instructions: the whole job, written out.', true);
        const item = addAgenda({ what, due, act, instructions, from: he_asked ? "him" : "kai" });
        return text(`On the agenda for ${when(item.due)} (id ${item.id}).`);
      },
    ),
    tool("agenda_list", "What you're holding to follow up on, soonest first.", {}, async () => text(agendaText())),
    tool(
      "agenda_done",
      "Take a follow-up off your agenda: it's handled, or he said to drop it.",
      { id: z.string().min(1).describe("Its id, or words from it") },
      async ({ id }) => {
        const hit = closeAgenda(id);
        return hit ? text(`Off the agenda: ${hit.what}`) : text(`Nothing on the agenda matches "${id}".`, true);
      },
    ),
  ];
}
