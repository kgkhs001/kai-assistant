// Skills: written procedures Kai follows, and how it grows without a code change. A skill is a Markdown file
// with a little frontmatter. Seeds ship in the repo's skills/ folder; anything Kai or Krishna writes goes to
// ~/.jarvis/skills, where the same name overrides the seed. The index goes in the system prompt, and the full
// procedure is read when one applies, so the prompt stays small however many there are.
//
// A skill with a `schedule` runs by itself as a background task. `only_if` names a check (or the start of one):
// the skill runs only when that check isn't "ok", so a quiet day costs nothing.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { config, paths } from "./config.js";
import { currentMode } from "./modes.js";

const here = path.dirname(fileURLToPath(import.meta.url));
export const SEED_DIR = path.join(here, "..", "skills");

export type Skill = {
  name: string;
  description: string;
  /** What he'd say, or what has to be true, for this to apply. */
  when: string;
  schedule?: string;
  only_if?: string;
  /** Runs only once this is connected ("mail": a mailbox or the Gmail app), so a scout doesn't spend usage on nothing. */
  requires?: string;
  /** Run in this project's copy of the code. */
  project?: string;
  /** A mode's scout (modes.ts): it runs on its schedule only while he's in that mode, and works by its playbook. */
  mode?: string;
  /** What he says to start it ("seo check"): said on its own, it starts at once, no model needed (protocols). */
  say?: string[];
  /** Follow it in the conversation he's having instead of as a background task. */
  inline?: boolean;
  /** Scheduled runs are told to him like work he asked for (a review he wants to hear), not run quietly. */
  tell?: boolean;
  body: string;
  learned: boolean;
  file: string;
};

const NAME = /^[a-z0-9][a-z0-9-]{1,48}$/;

export function parseSkill(raw: string, file: string, learned: boolean): Skill | null {
  const m = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(raw);
  if (!m) return null;
  const meta: Record<string, string> = {};
  for (const line of m[1].split("\n")) {
    const kv = /^([a-z_]+):\s*(.*)$/.exec(line.trim());
    if (kv) meta[kv[1]] = kv[2].trim().replace(/^(['"])(.*)\1$/, "$2");
  }
  if (!meta.name || !meta.description) return null;
  return {
    name: meta.name,
    description: meta.description,
    when: meta.when ?? "",
    schedule: meta.schedule || undefined,
    only_if: meta.only_if || undefined,
    requires: meta.requires || undefined,
    project: meta.project || undefined,
    mode: meta.mode || undefined,
    say: meta.say ? [...new Set(meta.say.split(/[,;|]/).map(phrase).filter((x) => x.length >= 3))] : undefined,
    inline: /^(yes|true|on)$/i.test(meta.inline ?? "") || undefined,
    tell: /^(yes|true|on)$/i.test(meta.tell ?? "") || undefined,
    body: m[2].trim(),
    learned,
    file,
  };
}

function readDir(dir: string, learned: boolean): Skill[] {
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir).filter((f) => f.endsWith(".md"));
  } catch {
    return [];
  }
  const out: Skill[] = [];
  for (const f of names) {
    const file = path.join(dir, f);
    try {
      const s = parseSkill(fs.readFileSync(file, "utf8"), file, learned);
      if (s) out.push(s);
    } catch {
      /* unreadable */
    }
  }
  return out;
}

export function skills(): Skill[] {
  const byName = new Map<string, Skill>();
  for (const s of readDir(SEED_DIR, false)) byName.set(s.name, s);
  for (const s of readDir(paths.skills, true)) byName.set(s.name, s);
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export function findSkill(name: string): Skill | undefined {
  const q = name.trim().toLowerCase().replace(/\s+/g, "-");
  const all = skills();
  return all.find((s) => s.name === q) ?? all.find((s) => s.name.includes(q));
}

/** Write a skill to ~/.jarvis/skills. Same name as an existing one replaces it for good, seeds included. */
export function saveSkill(input: { name: string; description: string; when: string; schedule?: string; only_if?: string; project?: string; body: string; say?: string[]; mode?: string; inline?: boolean }): Skill {
  const name = input.name.trim().toLowerCase().replace(/\s+/g, "-");
  const say = [...new Set((input.say ?? []).map(phrase).filter((x) => x.length >= 3))];
  for (const p of say) {
    const other = skills().find((x) => x.name !== name && x.say?.includes(p));
    if (other) throw new Error(`"${p}" already starts the ${other.name} protocol. Pick other words, or change that one.`);
  }
  if (!NAME.test(name)) throw new Error("A skill name is 2-49 lowercase letters, digits or hyphens.");
  if (!input.description.trim() || !input.body.trim()) throw new Error("A skill needs a description and a body.");
  if (input.schedule && !parseSchedule(input.schedule)) throw new Error(`Can't read the schedule "${input.schedule}". Use "daily 08:30", "weekdays 08:30", "sun 14:00" or "every 6h".`);
  const clean = (s: string) => s.replace(/\r?\n/g, " ").trim();
  const lines = ["---", `name: ${name}`, `description: ${clean(input.description)}`, `when: ${clean(input.when)}`];
  if (input.schedule) lines.push(`schedule: ${clean(input.schedule)}`);
  if (input.only_if) lines.push(`only_if: ${clean(input.only_if)}`);
  if (input.project) lines.push(`project: ${clean(input.project)}`);
  if (say.length) lines.push(`say: ${say.join(", ")}`);
  if (input.mode) lines.push(`mode: ${clean(input.mode)}`);
  if (input.inline) lines.push("inline: yes");
  lines.push("---", "", input.body.trim(), "");
  fs.mkdirSync(paths.skills, { recursive: true });
  const file = path.join(paths.skills, `${name}.md`);
  fs.writeFileSync(file, lines.join("\n"), { mode: 0o600 });
  const saved = parseSkill(fs.readFileSync(file, "utf8"), file, true);
  if (!saved) throw new Error("Couldn't read that skill back.");
  return saved;
}

export function skillsPrompt(mode = currentMode().key): string {
  // A mode's scouts are only listed while he's in that mode (they only run then).
  const all = skills().filter((s) => !s.mode || s.mode === mode);
  if (!all.length) return "";
  return `## Your skills (protocols)
When one fits, skill_read it and follow it instead of improvising. skill_run starts it as a background task.
${all.map((s) => `- ${s.name}: ${s.description}${s.say?.length ? ` Say: "${s.say.slice(0, 2).join('", "')}".` : s.when ? ` Use when: ${s.when}.` : ""}${s.schedule ? ` (runs ${s.schedule})` : ""}`).join("\n")}
These are your protocols. Said on its own, a "Say" phrase starts its protocol at once. He says "when I say X, do Y" or "make that a protocol", or you did the same multi-step thing twice: skill_save it with the say phrases he'll use. Anything repeating gets a schedule.`;
}

// ---------------------------------------------------------------- schedules

export type Schedule = { kind: "every"; hours: number } | { kind: "at"; days: number[]; hour: number; minute: number };

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

/** "daily 08:30", "weekdays 08:30", "sun 14:00", "mon,thu 09:00", "every 6h". */
export function parseSchedule(s: string): Schedule | null {
  const t = s.trim().toLowerCase();
  const ev = /^every\s+(\d+(?:\.\d+)?)\s*h(?:ours?)?$/.exec(t);
  if (ev && Number(ev[1]) > 0) return { kind: "every", hours: Number(ev[1]) };
  const at = /^([a-z,]+)\s+(\d{1,2}):(\d{2})$/.exec(t);
  if (!at) return null;
  const hour = Number(at[2]);
  const minute = Number(at[3]);
  if (hour > 23 || minute > 59) return null;
  let days: number[];
  if (at[1] === "daily") days = [0, 1, 2, 3, 4, 5, 6];
  else if (at[1] === "weekdays") days = [1, 2, 3, 4, 5];
  else {
    days = at[1].split(",").map((d) => DAYS.indexOf(d.slice(0, 3)));
    if (days.some((d) => d < 0)) return null;
  }
  return { kind: "at", days, hour, minute };
}

function localParts(d: Date): { day: number; minutes: number; date: string } {
  const f = new Intl.DateTimeFormat("en-CA", { timeZone: config.timezone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", weekday: "short", hour12: false });
  const p = Object.fromEntries(f.formatToParts(d).map((x) => [x.type, x.value]));
  return { day: DAYS.indexOf(String(p.weekday).toLowerCase().slice(0, 3)), minutes: (Number(p.hour) % 24) * 60 + Number(p.minute), date: `${p.year}-${p.month}-${p.day}` };
}

/**
 * Is it due? Fires once per scheduled day, at or after its time, so a run missed while the laptop was asleep happens
 * when it wakes (that same day; a missed day isn't made up).
 */
export function isDue(schedule: Schedule, lastRun: number | undefined, now = new Date()): boolean {
  if (schedule.kind === "every") return !lastRun || now.getTime() - lastRun >= schedule.hours * 3600_000;
  const n = localParts(now);
  if (!schedule.days.includes(n.day) || n.minutes < schedule.hour * 60 + schedule.minute) return false;
  return !lastRun || localParts(new Date(lastRun)).date !== n.date;
}

// ---------------------------------------------------------------- protocols: what he says to start one

/** A trigger phrase as it's compared: lowercase words, no punctuation ("SEO check!" → "seo check"). */
export function phrase(s: string): string {
  return s.toLowerCase().replace(/[’']/g, "").replace(/[^a-z0-9&]+/g, " ").trim();
}

// What may wrap a trigger without changing it: a greeting, a please, "run the …", "do a … now".
const LEAD = /^(?:(?:hey|ok|okay|so|um+|uh+|yo|please|alright|kai|kairo|jarvis|and|can you|could you|would you|will you|go ahead and|just|lets|let us|i want you to|i need you to|time for|time to|start|run|do|kick off|give me|go)\s+)+/;
const ARTICLE = /^(?:(?:a|an|the|my|me|our|us|some)\s+)/;
const TAIL = /(?:\s+(?:now|right now|please|real quick|quickly|for me|again|today|thanks|thank you|kai|ok|okay))+$/;

/** The ways what he said could be just a trigger: as said, without the lead-in, without the tail, without both. */
function forms(said: string): string[] {
  const p = phrase(said);
  const noLead = p.replace(LEAD, "").replace(ARTICLE, "");
  const out = new Set([p, noLead, p.replace(TAIL, ""), noLead.replace(TAIL, ""), noLead.replace(TAIL, "").replace(ARTICLE, "")]);
  return [...out].filter(Boolean);
}

/**
 * What starts a protocol. Its say phrases (explicit: said on their own, they start it at once), else the quoted
 * phrases in its "when" (the skills Kai wrote before protocols had triggers: "protocol test", "run the picks"),
 * which only tell the conversation which protocol he means.
 */
export function triggersOf(s: Skill): { phrase: string; explicit: boolean }[] {
  if (s.say?.length) return s.say.map((p) => ({ phrase: p, explicit: true }));
  return [...s.when.matchAll(/["“]([^"”]{3,60})["”]/g)].map((m) => phrase(m[1])).filter((p) => p.includes(" ")).map((p) => ({ phrase: p, explicit: false }));
}

export type ProtocolHit = { skill: Skill; phrase: string; whole: boolean; explicit: boolean };

/**
 * The protocol he named. whole: the request is the trigger and nothing else ("SEO check now"), so it can start at
 * once. Otherwise a trigger of two or more words inside a longer request ("do the SEO check and then look at
 * Merrill's titles"): the conversation is told which protocol he means.
 */
export function matchProtocol(said: string, list = skills()): ProtocolHit | null {
  const fs_ = forms(said);
  const full = phrase(said);
  let inside: ProtocolHit | null = null;
  let loose: ProtocolHit | null = null;
  for (const s of list) {
    for (const { phrase: p, explicit } of triggersOf(s)) {
      if (fs_.includes(p)) {
        if (explicit) return { skill: s, phrase: p, whole: true, explicit };
        loose ??= { skill: s, phrase: p, whole: true, explicit };
      } else if (!inside && p.includes(" ") && new RegExp(`(?:^| )${p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?: |$)`).test(full)) inside = { skill: s, phrase: p, whole: false, explicit };
    }
  }
  return loose ?? inside;
}

/** "seo check" → "SEO check", for saying it back. */
export function sayPhrase(p: string): string {
  return p.replace(/\b(seo|ci|pr|prs|gsc|gbp|ota|cpu|ui|api|kpi|pnl|p&l)\b/g, (w) => w.toUpperCase());
}
