// Reflexes: the things that don't need thinking. "What time is it", "volume down", "pause", "set a timer for ten
// minutes", "what's running": each of these used to be a full trip to the model (a few seconds, and a slice of his
// plan) to do something a line of code does at once. A reflex answers in milliseconds, on this Mac, with nothing sent
// anywhere.
//
// The rule that keeps this safe: a reflex only fires when the WHOLE request is one of these, and nothing else. "Pause
// the music" is a reflex; "pause the music and text Sam I'm late" is not, and goes to the model as before. When in any
// doubt it doesn't match. Everything here is reversible and local.
//
// The model isn't in the room for these, so the next real request carries a one-line note of what was handled
// (brain.ts), and the conversation still makes sense.

import { execFile } from "node:child_process";
import fs from "node:fs";
import { config } from "./config.js";

export type ReflexReply = { text: string; did: string };
type Deps = {
  script: (source: string) => Promise<string>;
  shell: (cmd: string, args: string[]) => Promise<string>;
  running: () => { title: string; status: string; thread?: number }[];
  addTimer: (what: string, due: Date) => void;
  now: () => Date;
  installed: (app: string) => boolean;
  /** Start a protocol (a skill) as work he asked for; its task number back. */
  startSkill?: (name: string) => Promise<number>;
};
type Reflex = { name: string; re: RegExp; run: (m: RegExpExecArray, d: Deps) => Promise<ReflexReply> | ReflexReply };

// What may wrap a request without changing it: a greeting or filler in front, a please or his name for it behind.
const LEAD = String.raw`(?:(?:hey|ok(?:ay)?|so|um+|uh+|yo|please|can you|could you|would you|will you|go ahead and|just)[\s,]+)*`;
const TAIL = String.raw`(?:[\s,]+(?:please|for me|now|real quick|thanks|thank you))*[\s.!?]*`;
const whole = (body: string) => new RegExp(`^${LEAD}(?:${body})${TAIL}$`, "i");

const pickOne = <T>(xs: T[]): T => xs[Math.floor(Math.random() * xs.length)];
const sir = () => (config.address && Math.random() < 0.25 ? `, ${config.address}` : "");
const numberWord: Record<string, number> = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, fifteen: 15, twenty: 20, thirty: 30, "forty-five": 45, forty: 40, fifty: 50, sixty: 60, ninety: 90, half: 0.5 };
const toNumber = (s: string) => (s.toLowerCase() in numberWord ? numberWord[s.toLowerCase()] : Number(s));

/** Which music app to talk to: the one that's playing or open, never one that isn't installed (that pops a dialog). */
const player = (d: Deps) => (d.installed("Spotify") ? `if application "Spotify" is running then
  tell application "Spotify" to %S
else if application "Music" is running then
  tell application "Music" to %M
end if` : `if application "Music" is running then
  tell application "Music" to %M
end if`);
const media = (d: Deps, spotify: string, music: string) => d.script(player(d).replace("%S", spotify).replace(/%M/g, music));

export const REFLEXES: Reflex[] = [
  {
    name: "time",
    re: whole(String.raw`what(?:'s| is)? (?:the )?time(?: is it)?(?: right now)?|what time is it(?: right now)?|do you have the time|time check`),
    run: (_m, d) => {
      const t = d.now().toLocaleTimeString("en-US", { timeZone: config.timezone, hour: "numeric", minute: "2-digit" });
      return { text: `${t}.`, did: `told him the time (${t})` };
    },
  },
  {
    name: "date",
    re: whole(String.raw`what(?:'s| is)? (?:the |today'?s )?date(?: today)?|what day is it(?: today)?|what(?:'s| is) today(?:'s date)?`),
    run: (_m, d) => {
      const t = d.now().toLocaleDateString("en-US", { timeZone: config.timezone, weekday: "long", month: "long", day: "numeric" });
      return { text: `${t}.`, did: `told him the date (${t})` };
    },
  },
  {
    name: "volume-set",
    re: whole(String.raw`(?:set |turn |put )?(?:the )?volume (?:to |at )?(\d{1,3})(?: ?%| percent)?`),
    run: async (m, d) => {
      const v = Math.max(0, Math.min(100, Number(m[1])));
      await d.script(`set volume output volume ${v}`);
      return { text: `Volume ${v}.`, did: `set the volume to ${v}` };
    },
  },
  {
    name: "volume-step",
    // "Up" or "down" on its own could mean anything; these all name the volume or the loudness.
    re: whole(String.raw`(?:turn |put )?(?:the )?volume (up|down)(?: a (?:bit|little))?|turn (?:it|the volume|that) (up|down)(?: a (?:bit|little))?|(?:make it |a (?:bit|little) )?(louder|quieter|softer)`),
    run: async (m, d) => {
      const word = (m[1] ?? m[2] ?? m[3] ?? "").toLowerCase();
      const up = word === "up" || word === "louder";
      const now = Number(await d.script("output volume of (get volume settings)")) || 0;
      const v = Math.max(0, Math.min(100, now + (up ? 12 : -12)));
      await d.script(`set volume output volume ${v}`);
      return { text: up ? "Up." : "Down.", did: `turned the volume ${up ? "up" : "down"} to ${v}` };
    },
  },
  {
    name: "mute",
    re: whole(String.raw`(un)?mute(?: (?:the )?(?:sound|volume|audio|mac|computer|speakers?))?`),
    run: async (m, d) => {
      const off = Boolean(m[1]);
      await d.script(`set volume output muted ${off ? "false" : "true"}`);
      return { text: off ? "Unmuted." : "Muted.", did: off ? "unmuted the sound" : "muted the sound" };
    },
  },
  {
    name: "pause",
    re: whole(String.raw`pause(?: (?:the |my )?(?:music|song|track|audio|spotify|playback|it))?|stop (?:the |my )(?:music|song|playback)`),
    run: async (_m, d) => {
      await media(d, "pause", "pause");
      return { text: "Paused.", did: "paused the music" };
    },
  },
  {
    name: "play",
    // Not a bare "resume" or "continue": those are as likely to mean the work as the music.
    re: whole(String.raw`play(?: (?:the |my )?(?:music|song|track|audio|spotify|playback|it))?|unpause(?: (?:the |my )?(?:music|song|it))?|(?:resume|continue) (?:the |my )?(?:music|song|track|playback)`),
    run: async (_m, d) => {
      await media(d, "play", "play");
      return { text: "Playing.", did: "resumed the music" };
    },
  },
  {
    name: "next",
    re: whole(String.raw`(?:play (?:the )?)?next (?:song|track)|skip(?: (?:the |this )?(?:song|track))?|next one`),
    run: async (_m, d) => {
      await media(d, "next track", "next track");
      return { text: "Next.", did: "skipped to the next track" };
    },
  },
  {
    name: "previous",
    re: whole(String.raw`(?:play (?:the )?)?(?:previous|last) (?:song|track)|go back (?:a|one) (?:song|track)`),
    run: async (_m, d) => {
      await media(d, "previous track", "previous track");
      return { text: "Back one.", did: "went back a track" };
    },
  },
  {
    name: "dark-mode",
    re: whole(String.raw`(?:turn |switch |set )?(?:the )?dark mode (on|off)|turn (on|off) (?:the )?dark mode|(?:switch to|go to|go|use) (dark|light)(?: mode)?|(toggle|switch) (?:the )?(?:dark|light) mode`),
    run: async (m, d) => {
      const onOff = (m[1] ?? m[2])?.toLowerCase();
      const dark = m[4] ? null : onOff ? onOff === "on" : m[3].toLowerCase() === "dark";
      await d.script(`tell application "System Events" to tell appearance preferences to set dark mode to ${dark === null ? "not dark mode" : String(dark)}`);
      return { text: dark === null ? "Switched." : dark ? "Dark." : "Light.", did: dark === null ? "toggled dark mode" : `switched to ${dark ? "dark" : "light"} mode` };
    },
  },
  {
    name: "lock",
    re: whole(String.raw`lock (?:the |my )?(?:screen|mac|computer|laptop)|(?:sleep|turn off) (?:the |my )?(?:screen|display)`),
    run: async (_m, d) => {
      await d.shell("/usr/bin/pmset", ["displaysleepnow"]);
      return { text: "Done.", did: "put the display to sleep" };
    },
  },
  {
    name: "timer",
    re: whole(String.raw`(?:set |start |give me )?(?:a |an |the )?(?:timer|alarm|countdown) (?:for |of )?(\d+(?:\.\d+)?|a|an|one|two|three|four|five|six|seven|eight|nine|ten|fifteen|twenty|thirty|forty|forty-five|fifty|sixty|ninety|half)(?: an?)? ?(seconds?|secs?|minutes?|mins?|hours?|hrs?)|(?:set |start )?(?:a |an )?(\d+|one|two|three|four|five|ten|fifteen|twenty|thirty|forty-five|sixty|ninety)[ -](second|minute|hour) (?:timer|alarm|countdown)|remind me in (\d+|a|an|one|two|three|four|five|ten|fifteen|twenty|thirty|forty-five|sixty|ninety|half)(?: an?)? ?(seconds?|secs?|minutes?|mins?|hours?|hrs?)`),
    run: (m, d) => {
      const n = toNumber(m[1] ?? m[3] ?? m[5]);
      const unit = (m[2] ?? m[4] ?? m[6]).toLowerCase();
      if (!Number.isFinite(n) || n <= 0) throw new Error("no duration");
      const word = unit.startsWith("s") ? "second" : unit.startsWith("m") ? "minute" : "hour";
      const label = n === 0.5 ? `half ${word === "hour" ? "an hour" : `a ${word}`}` : `${n} ${word}${n === 1 ? "" : "s"}`;
      d.addTimer(`Timer's up: ${label}.`, new Date(d.now().getTime() + n * (word === "second" ? 1000 : word === "minute" ? 60_000 : 3600_000)));
      return { text: `Timer set: ${label}.`, did: `started a timer for ${label}` };
    },
  },
  {
    name: "running",
    re: whole(String.raw`what(?:'s| is| are you) (?:running|working on)(?: right now)?|(?:is )?anything running(?: right now)?|what are you (?:doing|up to)(?: right now)?`),
    run: (_m, d) => {
      const live = d.running().filter((t) => t.status === "running" || t.status === "waiting" || t.status === "queued");
      if (!live.length) return { text: pickOne(["Nothing running.", "Nothing right now.", "All quiet."]), did: "said nothing is running" };
      const name = (t: { title: string; thread?: number }) => `${t.thread != null ? `thread ${t.thread}, ` : ""}${t.title.replace(/^the /, "")}`;
      const waiting = live.filter((t) => t.status === "waiting");
      const going = live.filter((t) => t.status !== "waiting");
      const parts: string[] = [];
      if (going.length) parts.push(`${going.length === 1 ? "One running" : `${going.length} running`}: ${going.slice(0, 3).map(name).join("; ")}${going.length > 3 ? `, and ${going.length - 3} more` : ""}.`);
      if (waiting.length) parts.push(`${waiting.length === 1 ? "One is" : `${waiting.length} are`} waiting on you: ${waiting.slice(0, 2).map(name).join("; ")}.`);
      return { text: parts.join(" "), did: "listed what's running" };
    },
  },
  {
    name: "thanks",
    re: /^(?:(?:ok(?:ay)?|cool|nice|great|perfect|awesome|sweet)[\s,.!]*)?(?:thanks|thank you|thanks a lot|thank you so much|appreciate it|cheers)(?:[\s,]+(?:kai|kairo|man|bud|buddy))?[\s.!]*$/i,
    run: () => ({ text: pickOne([`Anytime${sir()}.`, "Sure.", "Of course.", "Yep."]), did: "acknowledged his thanks" }),
  },
  {
    name: "never-mind",
    re: /^(?:never ?mind|forget it|nothing|no that'?s (?:it|all)|that'?s (?:it|all)|all good|i'?m good)[\s.!]*$/i,
    run: () => ({ text: pickOne(["Okay.", "No problem.", "Got it."]), did: "stood down when he said never mind" }),
  },
  {
    // "SEO mode", "switch to trading mode", "go into build mode", "back to normal": at once, no model (modes.ts).
    // A name that isn't a mode throws, and the request goes to the model as usual.
    name: "mode",
    re: whole(String.raw`(?:(?:let'?s |let us )?(?:switch|change|go|get|flip|put (?:it|yourself)|turn on)\s+)?(?:back\s+)?(?:to|into|in)?\s*(?:the\s+)?([a-z][a-z &-]{1,24}?)\s+mode|(?:go |switch )?back to normal`),
    run: async (m) => {
      const { setMode } = await import("./modes.js");
      const r = setMode(m[1] ?? "normal");
      return { text: r.changed ? `${r.mode.title} mode.` : `Already in ${r.mode.title} mode.`, did: `switched to ${r.mode.title} mode` };
    },
  },
];

function cap(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/** What he said, without the notes the engine puts in front ("[Voice. …]", a timestamp) or his name for it. */
export function spokenWords(prompt: string, name = config.name): string {
  let s = prompt.replace(/^(?:\s*\[[^\]]*\])+/, "").trim();
  const n = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  s = s.replace(new RegExp(`^(?:hey |ok(?:ay)? |yo )?${n}[\\s,.!:]+`, "i"), "").replace(new RegExp(`[\\s,]+${n}[\\s.!?]*$`, "i"), "");
  return s.trim();
}

/** The reflex this request is, if it is exactly one. Long requests never are. */
export function matchReflex(prompt: string): { reflex: Reflex; m: RegExpExecArray } | null {
  const said = spokenWords(prompt);
  if (!said || said.length > 70 || said.split(/\s+/).length > 11) return null;
  for (const reflex of REFLEXES) {
    const m = reflex.re.exec(said);
    if (m) return { reflex, m };
  }
  return null;
}

const sh = (cmd: string, args: string[]) =>
  new Promise<string>((resolve, reject) => execFile(cmd, args, { timeout: 8000 }, (err, stdout) => (err ? reject(err) : resolve(String(stdout).trim()))));

async function liveDeps(): Promise<Deps> {
  const [{ applescript }, { allTasks }, { addAgenda }] = await Promise.all([import("./control.js"), import("./tasks.js"), import("./initiative.js")]);
  return {
    script: (source) => applescript(source, "applescript", 8),
    shell: sh,
    running: () => allTasks().filter((t) => !t.origin).map((t) => ({ title: t.title, status: t.status, thread: t.thread })),
    addTimer: (what, due) => void addAgenda({ what, due, act: "remind", from: "him" }),
    now: () => new Date(),
    installed: (app) => fs.existsSync(`/Applications/${app}.app`),
    startSkill: async (name) => {
      const [{ findSkill }, { runSkill }] = await Promise.all([import("./skills.js"), import("./scheduler.js")]);
      const sk = findSkill(name);
      if (!sk) throw new Error(`no protocol ${name}`);
      return runSkill(sk, null);
    },
  };
}

export const reflexesOn = () => !/^(off|false|0|no)$/i.test(process.env.JARVIS_REFLEXES ?? "on");

/**
 * Handle the request on the spot if it's a reflex. null means "not one" (or it failed): the model takes it as before,
 * so a reflex can only ever make things faster, never drop a request.
 */
export async function reflex(prompt: string, deps?: Deps): Promise<(ReflexReply & { name: string }) | null> {
  if (!reflexesOn()) return null;
  const hit = matchReflex(prompt);
  if (!hit) return protocol(prompt, deps);
  try {
    const r = await hit.reflex.run(hit.m, deps ?? (await liveDeps()));
    return { ...r, name: hit.reflex.name };
  } catch {
    return null;
  }
}

/**
 * One of his protocols, by its trigger ("SEO check now", "run the market check"): started at once as work he asked
 * for, and told to him when it's done. Only when the whole request is the trigger; a longer request that names one
 * goes to the model with a note saying which protocol (brain.ts). Protocols meant to be followed in the
 * conversation (inline) always go to the model.
 */
async function protocol(prompt: string, deps?: Deps): Promise<(ReflexReply & { name: string }) | null> {
  const said = spokenWords(prompt);
  if (!said || said.length > 80) return null;
  try {
    const { matchProtocol, sayPhrase } = await import("./skills.js");
    const hit = matchProtocol(said);
    if (!hit?.whole || !hit.explicit || hit.skill.inline) return null;
    const start = (deps ?? (await liveDeps())).startSkill;
    if (!start) return null;
    const id = await start(hit.skill.name);
    const name = sayPhrase(hit.phrase);
    return { text: `Running the ${name}.`, did: `started the ${hit.skill.name} protocol ("${name}"), task ${id}`, name: "protocol" };
  } catch {
    return null;
  }
}
