// Jarvis's voice: Kokoro-82M running locally through a Python worker (mac/tts_worker.py).
// The worker is started on the first request and stopped after a few idle minutes to give the RAM back.

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { config, log, paths } from "./config.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const WORKER = path.join(here, "..", "mac", "tts_worker.py");
export const ttsDir = path.join(paths.home, "tts");
const PYTHON = path.join(ttsDir, "venv", "bin", "python");
const MODEL = path.join(ttsDir, "kokoro-v1.0.onnx");
const VOICES = path.join(ttsDir, "voices-v1.0.bin");

/** Kokoro's voices, best first (grades from the model card). */
export const VOICE_LIST: { id: string; label: string }[] = [
  { id: "am_michael", label: "American male, warm and conversational — the default voice" },
  { id: "af_heart", label: "American female — the most natural-sounding Kokoro voice" },
  { id: "am_puck", label: "American male, bright and quick" },
  { id: "am_fenrir", label: "American male, deeper" },
  { id: "bm_george", label: "British male (the old butler voice)" },
  { id: "bm_fable", label: "British male, younger" },
  { id: "af_bella", label: "American female" },
  { id: "bf_emma", label: "British female" },
];

type Pending = { resolve: (p: string) => void; reject: (e: Error) => void; timer: NodeJS.Timeout };

let proc: ChildProcessWithoutNullStreams | null = null;
let ready: Promise<void> | null = null;
let idleTimer: NodeJS.Timeout | null = null;
/** When the worker was last started or asked for a sentence. */
let lastUsedAt = 0;
const pending = new Map<string, Pending>();

export function ttsInstalled(): boolean {
  return fs.existsSync(PYTHON) && fs.existsSync(MODEL) && fs.existsSync(VOICES) && fs.existsSync(WORKER);
}

export function ttsEnabled(): boolean {
  return config.tts.engine === "kokoro" && ttsInstalled();
}

function stop(reason: string): void {
  if (!proc) return;
  log("tts: stopping worker", reason);
  proc.kill();
  proc = null;
  ready = null;
  for (const [id, p] of pending) {
    clearTimeout(p.timer);
    p.reject(new Error("voice worker stopped"));
    pending.delete(id);
  }
}

/**
 * Memory is tight (core.ts): give the voice model's memory back now, unless it's in the middle of something or was
 * used in the last little while (a reply may be on its way). It loads again by itself for the next sentence.
 */
export function shedTts(minIdleMs = 45_000): boolean {
  if (!proc || pending.size > 0 || Date.now() - lastUsedAt < minIdleMs) return false;
  stop("memory is tight");
  return true;
}

function touch(): void {
  lastUsedAt = Date.now();
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = setTimeout(() => stop("idle"), config.tts.idleMs);
}

function start(): Promise<void> {
  if (ready) return ready;
  ready = new Promise<void>((resolve, reject) => {
    const p = spawn(PYTHON, [WORKER], {
      env: { ...process.env, JARVIS_HOME: paths.home, PYTHONUNBUFFERED: "1", OMP_NUM_THREADS: "4" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    proc = p;
    lastUsedAt = Date.now();
    const startedAt = Date.now();
    const startTimer = setTimeout(() => reject(new Error("voice worker took too long to start")), 60_000);
    p.stderr.on("data", (d: Buffer) => {
      const s = d.toString().trim();
      if (s && !/warn/i.test(s)) log("tts stderr:", s.slice(0, 500));
    });
    p.on("exit", (code) => {
      if (proc === p) {
        proc = null;
        ready = null;
      }
      clearTimeout(startTimer);
      reject(new Error(`voice worker exited (${code})`));
      for (const [id, q] of pending) {
        clearTimeout(q.timer);
        q.reject(new Error("voice worker exited"));
        pending.delete(id);
      }
    });
    const rl = readline.createInterface({ input: p.stdout });
    rl.on("line", (line) => {
      let msg: { ready?: boolean; error?: string; id?: string; ok?: boolean; path?: string; ms?: number; seconds?: number };
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      if (msg.ready !== undefined) {
        clearTimeout(startTimer);
        if (msg.ready) {
          log("tts: worker ready", `load=${Date.now() - startedAt}ms`);
          resolve();
        } else {
          reject(new Error(msg.error ?? "voice worker failed to load"));
        }
        return;
      }
      const q = msg.id ? pending.get(msg.id) : undefined;
      if (!q || !msg.id) return;
      clearTimeout(q.timer);
      pending.delete(msg.id);
      if (msg.ok && msg.path) q.resolve(msg.path);
      else q.reject(new Error(msg.error ?? "speech failed"));
    });
  });
  ready.catch(() => {
    ready = null;
  });
  return ready;
}

/** Turn text into a WAV file's bytes. */
export async function synthesize(text: string, voice = config.tts.voice, speed = config.tts.speed): Promise<Buffer> {
  if (!ttsInstalled()) throw new Error("The Jarvis voice isn't installed. Re-run mac/install.sh.");
  await start();
  touch();
  const id = crypto.randomBytes(5).toString("hex");
  const file = await new Promise<string>((resolve, reject) => {
    // A sentence takes a second or two. Far longer means the worker has hung, and every sentence after this one would
    // wait out the same clock (five in a row on 2026-11-30): restart it, so the next one gets a fresh worker.
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error("speech timed out"));
      stop("hung on a sentence");
    }, Math.min(60_000, 15_000 + text.length * 40));
    pending.set(id, { resolve, reject, timer });
    proc!.stdin.write(JSON.stringify({ id, text, voice, speed }) + "\n");
  });
  try {
    return fs.readFileSync(file);
  } finally {
    fs.rm(file, { force: true }, () => {});
  }
}

// ---------------------------------------------------------------- speaking sooner
//
// While a spoken reply is still being written, its first sentences are handed to speculate(), which starts
// making their audio right away. When the voice app then asks for that sentence (/api/speak), it's ready
// or nearly so. Sentences that turn out to be narration before a tool call are simply never asked for.

type Speculation = { at: number; audio: Promise<Buffer> };
const speculative = new Map<string, Speculation>();
const SPECULATION_TTL_MS = 120_000;
const SPECULATION_MAX = 16;

/** The same clean-up the voice app does before speaking (no paths, IDs, code, links or markdown). */
export function speechText(s: string, limit = 900): string {
  let t = s;
  t = t.replace(/(?:~|\/(?:Users|Volumes|Applications|Library|System|private|tmp|var|opt|usr|etc|home))(?:\/[^\s/"'`,;:()<>|]+)*\/(\w[^\s/"'`,;:()<>|]*)\/?/g, "$1");
  t = t.replace(/\b[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b/g, "");
  t = t.replace(/\b(?=[0-9a-f]*[0-9])(?=[0-9a-f]*[a-f])[0-9a-f]{12,}\b/g, "");
  t = t.replace(/```[\s\S]*?```/g, " ");
  t = t.replace(/`([^`\n]{1,40})`/g, "$1");
  t = t.replace(/`[^`]*`/g, "");
  t = t.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
  t = t.replace(/https?:\/\/\S+/g, "a link");
  t = t.replace(/[*_`#>|]/g, "");
  t = t.replace(/^\s*[-•]\s*/, "");
  t = t.replace(/\n\s*[-•]\s*/g, ". ");
  t = t.replace(/\s+/g, " ");
  return t.slice(0, limit).trim();
}

function speculationKey(text: string, voice: string, speed: number): string {
  return `${voice}|${speed}|${text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "")}`;
}

function prune(): void {
  const now = Date.now();
  for (const [k, v] of speculative) if (now - v.at > SPECULATION_TTL_MS) speculative.delete(k);
  while (speculative.size > SPECULATION_MAX) speculative.delete(speculative.keys().next().value as string);
}

/** Start making a sentence's audio now, before anyone asks for it. */
export function speculate(sentence: string): void {
  if (!ttsEnabled()) return;
  const text = speechText(sentence);
  if (!/[\p{L}\p{N}]/u.test(text)) return;
  const key = speculationKey(text, config.tts.voice, config.tts.speed);
  prune();
  if (speculative.has(key)) return;
  const audio = synthesize(text);
  audio.catch(() => speculative.delete(key));
  speculative.set(key, { at: Date.now(), audio });
}

/** Audio for a sentence: the speculated copy if there is one, otherwise made now. */
export async function speech(text: string, voice = config.tts.voice, speed = config.tts.speed): Promise<Buffer> {
  prune();
  const hit = speculative.get(speculationKey(speechText(text), voice, speed));
  if (hit) {
    try {
      return await hit.audio;
    } catch {
      /* make it again below */
    }
  }
  return synthesize(text, voice, speed);
}

/** Warm the worker up so the first reply isn't slow. */
export function prewarmTts(): void {
  if (!ttsEnabled()) return;
  start()
    .then(() => touch())
    .catch((e) => log("tts prewarm failed", e instanceof Error ? e.message : String(e)));
}
