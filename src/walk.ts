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
export type WalkState = { id: string | null; seq: number; step: WalkStep | null; index: number; total: number; paused: boolean; done: boolean };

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

type Walk = { id: string; steps: WalkStep[]; i: number; paused: boolean; done: boolean; jumped: boolean; gen: number };
let walk: Walk | null = null;
let gen = 0;
let seq = 0;
let player: ChildProcess | null = null;
let speakingUntil = 0;

/** Is a walkthrough talking right now? (Other announcements wait.) */
export function walking(): boolean {
  return Boolean(walk && !walk.done && !walk.paused);
}

export function walkState(): WalkState {
  const w = walk;
  return { id: w?.id ?? null, seq, step: w && !w.done ? w.steps[w.i] ?? null : null, index: w?.i ?? 0, total: w?.steps.length ?? 0, paused: Boolean(w?.paused), done: w ? w.done : true };
}

/** The voice app asked for a sentence to say (POST /api/speak): Kai is talking until about then. */
export function noteSpoken(text: string): void {
  const words = text.split(/\s+/).filter(Boolean).length;
  speakingUntil = Math.max(speakingUntil, Date.now() + 1200 + (words / 2.6) * 1000);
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

/** Wait until Kai has finished its own reply (and isn't mid-turn), so the walkthrough doesn't talk over it. */
async function quiet(g: number): Promise<void> {
  const until = Date.now() + 25_000;
  await sleep(1600); // the big screen comes up and lays itself out
  while (Date.now() < until && gen === g) {
    const busy = await import("./brain.js").then((m) => m.isBusy(), () => false);
    if (!busy && Date.now() >= speakingUntil) return;
    await sleep(300);
  }
}

async function run(g: number): Promise<void> {
  await quiet(g);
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
    seq++;
    log("walk: done", walk.id);
  }
}

// ---------------------------------------------------------------- start, stop, steer

/** Walk him through the report that just went up on the big screen. */
export function startWalk(id: string): boolean {
  if (!walkOn()) return false;
  const h = getHud(id);
  if (!h) return false;
  const steps = walkSteps(h);
  if (!steps.length) return false;
  stopPlayer();
  gen++;
  walk = { id, steps, i: 0, paused: false, done: false, jumped: false, gen };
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
