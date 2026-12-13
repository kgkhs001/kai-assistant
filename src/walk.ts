// Walking him through a picture. A report or a picture used to go up silently ("it's on the board") and he had to
// work out what he was looking at; he wants it put in front of him and explained, the way a person points at the
// screen and talks it through (2026-12-05). So when something goes up on the big screen, Kai narrates it section by
// section: the section being talked about comes up front, the item being described lights up, and the words run
// along the bottom as captions. The page (ui/hud.html) follows GET /api/hud/walk; arrows step, space pauses, Esc
// closes. Talking to Kai pauses it.
//
// The voice is the same Kokoro voice the voice app uses (tts.ts), played on this Mac. It waits until Kai has finished
// saying its own reply, and other announcements wait until the walkthrough is over.

import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { log } from "./config.js";
import { getHud, type Hud } from "./hud.js";
import { synthesize, ttsEnabled } from "./tts.js";

export type WalkStep = { block: number; item?: number; text: string };
export type WalkState = { id: string | null; seq: number; step: WalkStep | null; index: number; total: number; paused: boolean; done: boolean; endedAt: number | null };

const walkOn = () => !/^(off|false|0|no)$/i.test(process.env.JARVIS_HUD_WALK ?? "on");
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms).unref?.());

/** The narration for a report: an opening line, then each section (and its items, when they have lines of their own). Pure. */
export function walkSteps(h: Pick<Hud, "title" | "note" | "blocks"> & { say?: string }): WalkStep[] {
  const steps: WalkStep[] = [];
  const open = h.say?.trim() || `${h.title}.${h.note ? ` ${h.note}` : ""}`;
  steps.push({ block: -1, text: open });
  h.blocks.forEach((b, i) => {
    const says = (b.says ?? []).map((s) => s.trim());
    const lead = b.say?.trim();
    if (says.some(Boolean)) {
      if (lead) steps.push({ block: i, text: lead });
      says.forEach((t, j) => t && steps.push({ block: i, item: j, text: t }));
    } else {
      steps.push({ block: i, text: lead || [b.title, b.note].filter(Boolean).join(". ") });
    }
  });
  return steps.filter((s) => s.text);
}

// ---------------------------------------------------------------- state

type Walk = { id: string; steps: WalkStep[]; i: number; paused: boolean; done: boolean; jumped: boolean; gen: number; endedAt: number | null };
let walk: Walk | null = null;
let gen = 0;
let seq = 0;
let player: ChildProcess | null = null;
let speakingUntil = 0;
/** Sentences the voice app has asked for that are still being made (POST /api/speak in flight). */
let making = 0;

/** Is a walkthrough talking right now? (Other announcements wait.) */
export function walking(): boolean {
  return Boolean(walk && !walk.done && !walk.paused);
}

export function walkState(): WalkState {
  const w = walk;
  return { id: w?.id ?? null, seq, step: w && !w.done ? w.steps[w.i] ?? null : null, index: w?.i ?? 0, total: w?.steps.length ?? 0, paused: Boolean(w?.paused), done: w ? w.done : true, endedAt: w?.endedAt ?? null };
}

/**
 * The voice app is about to say a sentence (POST /api/speak came in; the audio is being made). Its voice comes first:
 * a walkthrough line that's playing stops and is said again once Kai is quiet. Dec 12: the walkthrough started its
 * first line while the reply was still being made (it only guessed how long the reply would take, from its words),
 * and the two voices talked over each other.
 */
export function speechStarted(text = ""): void {
  making++;
  if (text) heard(text);
  if (player && walk && !walk.done) {
    walk.jumped = true; // run() says the same line again
    stopPlayer();
  }
}

/** The sentence's audio is made and goes to the speakers now, after whatever is already playing. */
export function speechReady(ms: number): void {
  making = Math.max(0, making - 1);
  if (ms > 0) speakingUntil = Math.max(speakingUntil, Date.now()) + ms + 400;
}

// What Kai said out loud lately (its replies), so the walkthrough doesn't say it again. Dec 12, still repeating: the
// reply said "Here's the disclosure, holding it until you say go", then the walkthrough said the same line.
const STOPWORDS = new Set("that this with from have your what just about there they them then than into here it's i'm you're we're i'll you'll your yours ours their it's been will would could should also only like said says going were what's".split(" "));
let lately: { at: number; words: string[] }[] = [];
const contentWords = (t: string) => (t.toLowerCase().match(/[a-z0-9']{4,}/g) ?? []).filter((w) => !STOPWORDS.has(w));

function heard(text: string, now = Date.now()): void {
  lately = [...lately.filter((x) => now - x.at < 90_000), { at: now, words: contentWords(text) }];
}

/** How much of this line Kai has just said in its reply (0 to 1, by its content words). */
export function alreadySaid(line: string, now = Date.now()): number {
  const mine = [...new Set(contentWords(line))];
  if (!mine.length) return 0;
  const said = new Set(lately.filter((x) => now - x.at < 90_000).flatMap((x) => x.words));
  return mine.filter((w) => said.has(w)).length / mine.length;
}

/** Older callers: a sentence is said, its length guessed from its words. */
export function noteSpoken(text: string): void {
  heard(text);
  const words = text.split(/\s+/).filter(Boolean).length;
  speakingUntil = Math.max(speakingUntil, Date.now() + 1200 + (words / 2.6) * 1000);
}

/** Kai's own voice (the voice app) is talking, or about to. */
export function voiceBusy(now = Date.now()): boolean {
  return making > 0 || now < speakingUntil;
}

/** How long a WAV file plays, in ms (0 when it isn't one). */
export function wavMs(wav: Buffer): number {
  if (wav.length < 44 || wav.toString("ascii", 0, 4) !== "RIFF" || wav.toString("ascii", 8, 12) !== "WAVE") return 0;
  let rate = 0;
  let block = 0;
  let at = 12;
  while (at + 8 <= wav.length) {
    const id = wav.toString("ascii", at, at + 4);
    const size = wav.readUInt32LE(at + 4);
    if (id === "fmt ") {
      rate = wav.readUInt32LE(at + 12);
      block = wav.readUInt16LE(at + 20);
    } else if (id === "data") {
      const bytes = Math.min(size, wav.length - at - 8);
      return rate && block ? Math.round((bytes / block / rate) * 1000) : 0;
    }
    at += 8 + size + (size % 2);
  }
  return 0;
}

function stopPlayer(): void {
  if (player) {
    try {
      player.kill();
    } catch {
      /* gone */
    }
    player = null;
  }
}

// ---------------------------------------------------------------- the voice

const audioCache = new Map<string, Promise<string | null>>();

/** A WAV file of the line in Kai's voice, or null when the voice isn't installed (macOS say is used then). */
function audioFile(text: string): Promise<string | null> {
  const hit = audioCache.get(text);
  if (hit) return hit;
  const p = (async () => {
    if (!ttsEnabled()) return null;
    try {
      const wav = await synthesize(text);
      const f = path.join(os.tmpdir(), `kai-walk-${process.pid}-${audioCache.size}-${Date.now()}.wav`);
      fs.writeFileSync(f, wav);
      return f;
    } catch (e) {
      log("walk: voice failed", String(e));
      return null;
    }
  })();
  audioCache.set(text, p);
  if (audioCache.size > 40) audioCache.delete(audioCache.keys().next().value as string);
  return p;
}

/** Say one line out loud; resolves when it's finished or was cut off. */
async function sayLine(text: string): Promise<void> {
  const file = await audioFile(text);
  const cmd = process.platform === "darwin" ? (file ? ["afplay", file] : ["say", text]) : null;
  if (!cmd) return sleep(Math.max(1500, (text.split(/\s+/).length / 2.6) * 1000));
  await new Promise<void>((resolve) => {
    try {
      const p = spawn(cmd[0], cmd.slice(1), { stdio: "ignore" });
      player = p;
      p.on("exit", () => {
        if (player === p) player = null;
        resolve();
      });
      p.on("error", () => resolve());
    } catch {
      resolve();
    }
  });
}

/**
 * Wait until Kai has finished its own reply and has been quiet for a moment, so the walkthrough doesn't talk over
 * it. First: the turn must be over too (the reply's last sentence is asked for right after it ends). Later lines:
 * only the voice.
 */
async function quiet(g: number, first: boolean): Promise<void> {
  const until = Date.now() + (first ? 25_000 : 30_000);
  if (first) await sleep(1200); // the notch comes down and lays itself out
  let calmSince = 0;
  while (Date.now() < until && gen === g) {
    const busy = first ? await import("./brain.js").then((m) => m.isBusy(), () => false) : false;
    if (busy || voiceBusy()) calmSince = 0;
    else if (!calmSince) calmSince = Date.now();
    else if (Date.now() - calmSince >= (first ? 1200 : 300)) return;
    await sleep(200);
  }
}

async function run(g: number): Promise<void> {
  await quiet(g, true);
  while (walk && walk.gen === g && walk.i < walk.steps.length) {
    if (walk.paused) {
      await sleep(250);
      continue;
    }
    const step = walk.steps[walk.i];
    seq++;
    // The next line is made while this one plays, so there's no gap between sections.
    const next = walk.steps[walk.i + 1];
    if (next) void audioFile(next.text);
    walk.jumped = false;
    if (voiceBusy()) await quiet(g, false);
    if (!walk || walk.gen !== g) return;
    if (alreadySaid(step.text) >= 0.6) {
      // He just heard this in the reply: light it up for a moment without saying it again.
      await sleep(900);
      if (!walk || walk.gen !== g) return;
      if (!walk.jumped && !walk.paused) walk.i++;
      continue;
    }
    await sayLine(step.text);
    if (!walk || walk.gen !== g) return;
    if (walk.jumped) {
      walk.jumped = false;
      continue;
    }
    if (walk.paused) continue;
    walk.i++;
    await sleep(step.item !== undefined ? 250 : 450);
  }
  if (walk && walk.gen === g) {
    walk.done = true;
    walk.endedAt = Date.now();
    seq++;
    log("walk: done", walk.id);
  }
}

// ---------------------------------------------------------------- start, stop, steer

/** Walk him through the report that just went up on the big screen. */
/**
 * Is there anything to walk through? A research report (several blocks), or a picture with parts to point at (steps,
 * a flow, a comparison, a table, figures) and at least three lines. A card that's one sentence, a status, a quote, or
 * a screenshot comes up silently: the reply already said it (Dec 12: every reply put up a card like "Drafted, not
 * posted yet" and then read it out a second time).
 */
export function worthWalking(h: Pick<Hud, "blocks"> & { say?: string; title?: string; note?: string }): boolean {
  if (h.blocks.length >= 2) return true;
  const kind = (h.blocks[0]?.body as { kind?: string } | undefined)?.kind ?? "";
  if (!["steps", "timeline", "flow", "compare", "table", "numbers", "bars"].includes(kind)) return false;
  return walkSteps(h as Pick<Hud, "title" | "note" | "blocks"> & { say?: string }).length >= 3;
}

export function startWalk(id: string): boolean {
  if (!walkOn()) return false;
  const h = getHud(id);
  if (!h) return false;
  if (!worthWalking(h)) {
    log("walk: skipped", id, "nothing to walk through");
    return false;
  }
  const steps = walkSteps(h);
  if (!steps.length) return false;
  stopPlayer();
  gen++;
  walk = { id, steps, i: 0, paused: false, done: false, jumped: false, gen, endedAt: null };
  seq++;
  log("walk: start", id, `${steps.length} lines`);
  void run(gen).catch((e) => log("walk failed", String(e)));
  return true;
}

export function stopWalk(): boolean {
  if (!walk || walk.done) return false;
  gen++;
  stopPlayer();
  walk.done = true;
  walk.endedAt = Date.now();
  seq++;
  return true;
}

export type WalkAction = "next" | "back" | "again" | "pause" | "resume" | "toggle" | "stop" | "restart";

/** Arrows on the page, "go on", "back up", "say that again", "hold on", "stop". */
export function steerWalk(action: WalkAction): WalkState {
  const w = walk;
  if (!w) return walkState();
  if (action === "stop") {
    stopWalk();
    return walkState();
  }
  if (action === "restart" || (w.done && (action === "again" || action === "resume" || action === "toggle"))) {
    startWalk(w.id);
    return walkState();
  }
  if (w.done) return walkState();
  if (action === "toggle") action = w.paused ? "resume" : "pause";
  if (action === "pause") {
    w.paused = true;
    stopPlayer();
  } else if (action === "resume") {
    w.paused = false;
  } else {
    if (action === "next") w.i = Math.min(w.steps.length - 1, w.i + 1);
    if (action === "back") w.i = Math.max(0, w.i - 1);
    w.jumped = true;
    w.paused = false;
    stopPlayer();
  }
  seq++;
  return walkState();
}

/** He started talking to Kai: hold the walkthrough where it is. */
export function pauseWalkForHim(): void {
  if (walking()) steerWalk("pause");
}
