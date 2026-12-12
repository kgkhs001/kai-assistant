// Which model does which kind of job well, learned from how his tasks actually went.
//
// Every background task leaves one line in ~/.jarvis/routes.jsonl when it ends: its kind ("kanha:fix", "truckday:ship"),
// the model it ran on, and how it went. A later ask in the same thread that says it didn't work ("still broken",
// "that's wrong", "walk it back") marks the earlier task as redone. Kai reads the lines back when it routes the next
// task of the same kind: a kind where Sonnet's work keeps getting redone goes to Opus, and a redone task's follow-up
// goes to Opus straight away.
//
// The idea is Stanford's OpenJarvis learned router (query class -> model, from traces, once a class has five or more):
// the same shape, on Kai's own task records, with "did he have to ask again" as the score instead of a feedback button.

import fs from "node:fs";
import path from "node:path";
import { log, paths } from "./config.js";

export type Outcome = "done" | "failed" | "redone";
export type RouteLine = { at: string; task: number; thread?: number; kind: string; model: string; outcome: Outcome; costUsd?: number; minutes?: number };

const FILE = () => path.join(paths.home, "routes.jsonl");
const DAY = 86_400_000;

/** Enough tries of one kind on one model before its record counts. */
export const MIN_SAMPLES = 5;
/** Sonnet's work on a kind gets redone or fails this often: that kind goes to Opus. */
export const BAD_RATE = 0.3;

const SHIP = /\b(?:push(?:ing)?|merg(?:e|ing)|open(?:ing)? (?:the |a )?(?:pr|pull request)|deploy(?:ing)?|go[- ]live|release|re-?run|bump|publish)\b/i;
const FIX = /\b(?:fix(?:es|ing)?|bug|broken|error|failing|crash\w*|regression|wrong|not working|doesn't work)\b/i;
const REVIEW = /\b(?:review|audit|check|verify|investigat\w*|look into|diagnos\w*)\b/i;
const BUILD = /\b(?:build(?:ing)?|add(?:ing)?|implement\w*|create|new|wizard|feature|page|integration|add-on)\b/i;

/** What kind of job a task is, for keeping score: the project and the verb. */
export function taskKind(t: { title?: string; instructions: string; project?: string }): string {
  const text = `${t.title ?? ""} ${t.instructions.slice(0, 300)}`;
  const verb = SHIP.test(text) ? "ship" : FIX.test(text) ? "fix" : REVIEW.test(text) ? "review" : BUILD.test(text) ? "build" : "other";
  return `${(t.project ?? "none").toLowerCase()}:${verb}`;
}

/** Words in a follow-up that say the earlier work didn't hold. */
export const REDO = /\b(?:still (?:broken|failing|wrong|not|doesn't|isn't|there)|didn't (?:work|fix|take)|doesn't work|isn't working|not working|broke (?:it|again)|broken again|that's wrong|it's wrong|wrong again|redo|try again|walk (?:it|that) back|revert|roll(?:ed)? (?:it )?back|undo (?:it|that))\b/i;

export function modelFamily(model: string): "opus" | "sonnet" | "haiku" | "other" {
  const m = model.toLowerCase();
  return m.includes("opus") ? "opus" : m.includes("sonnet") ? "sonnet" : m.includes("haiku") ? "haiku" : "other";
}

export function readLines(file = FILE()): RouteLine[] {
  try {
    return fs
      .readFileSync(file, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => {
        try {
          return JSON.parse(l) as RouteLine;
        } catch {
          return null;
        }
      })
      .filter((x): x is RouteLine => x !== null);
  } catch {
    return [];
  }
}

function append(line: RouteLine): void {
  try {
    fs.mkdirSync(path.dirname(FILE()), { recursive: true });
    fs.appendFileSync(FILE(), JSON.stringify(line) + "\n");
  } catch (e) {
    log("routes: couldn't write", String(e));
  }
}

/** A task ended: keep its score. Interruptions (no network, signed out) and cancellations aren't scored. */
export function noteTaskEnd(
  t: { id: number; thread?: number; title: string; instructions: string; project?: string; status: string; error?: string; costUsd?: number; startedAt?: string; endedAt?: string },
  model: string,
): void {
  if (t.status !== "done" && t.status !== "failed") return;
  if (t.status === "failed" && /^interrupted:/.test(t.error ?? "")) return;
  const minutes = t.startedAt && t.endedAt ? Math.round((Date.parse(t.endedAt) - Date.parse(t.startedAt)) / 60_000) : undefined;
  append({ at: new Date().toISOString(), task: t.id, thread: t.thread, kind: taskKind(t), model, outcome: t.status === "done" ? "done" : "failed", costUsd: t.costUsd, minutes });
}

/**
 * A new ask arrived in a thread. If it says the thread's last piece of work didn't hold, mark that task redone.
 * The new task then runs on Opus (threadNeedsDeep). Returns the task it marked, if any.
 */
export function noteFollowUp(thread: number | undefined, text: string, lines = readLines(), now = Date.now()): RouteLine | undefined {
  if (thread === undefined || !REDO.test(text)) return undefined;
  const last = [...lines].reverse().find((l) => l.thread === thread && now - Date.parse(l.at) < 3 * DAY);
  if (!last || last.outcome !== "done") return undefined;
  append({ ...last, at: new Date(now).toISOString(), outcome: "redone" });
  log("routes: redone", `#${last.task}`, last.kind, last.model);
  return last;
}

type Score = { tries: number; bad: number };

/** How each model has done on each kind of job in the last 60 days. A task's last word counts (a redo overrides done). */
export function scores(lines = readLines(), now = Date.now()): Map<string, Map<string, Score>> {
  const last = new Map<number, RouteLine>();
  for (const l of lines) if (now - Date.parse(l.at) < 60 * DAY) last.set(l.task, l);
  const out = new Map<string, Map<string, Score>>();
  for (const l of last.values()) {
    const fam = modelFamily(l.model);
    const byModel = out.get(l.kind) ?? new Map<string, Score>();
    const s = byModel.get(fam) ?? { tries: 0, bad: 0 };
    s.tries++;
    if (l.outcome !== "done") s.bad++;
    byModel.set(fam, s);
    out.set(l.kind, byModel);
  }
  return out;
}

/** Should this kind of job go to Opus, going by the record? Only once Sonnet has had enough tries to judge. */
export function learnedDeep(kind: string, lines = readLines(), now = Date.now()): boolean {
  const s = scores(lines, now).get(kind);
  const sonnet = s?.get("sonnet");
  if (!sonnet || sonnet.tries < MIN_SAMPLES) return false;
  const rate = sonnet.bad / sonnet.tries;
  if (rate < BAD_RATE) return false;
  const opus = s?.get("opus");
  // Opus has a record on this kind too and does no better: no reason to pay for it.
  if (opus && opus.tries >= MIN_SAMPLES && opus.bad / opus.tries >= rate) return false;
  return true;
}

/** Was this thread's last task redone on something other than Opus (so the next try should be on Opus)? */
export function threadNeedsDeep(thread: number | undefined, lines = readLines(), now = Date.now()): boolean {
  if (thread === undefined) return false;
  const last = lines.filter((l) => l.thread === thread && now - Date.parse(l.at) < 3 * DAY).at(-1);
  return Boolean(last && last.outcome === "redone" && modelFamily(last.model) !== "opus");
}

/** `kai routes`: how each model has done on each kind of job. */
export function routesText(lines = readLines(), now = Date.now()): string {
  const s = scores(lines, now);
  if (!s.size) return "No task results recorded yet. Each background task adds one when it ends.";
  const rows: string[] = ["Kind                     Model    Tries  Redone/failed  Next one goes to"];
  for (const [kind, byModel] of [...s.entries()].sort()) {
    for (const [model, sc] of byModel) {
      const pct = Math.round((sc.bad / sc.tries) * 100);
      rows.push(`${kind.padEnd(24)} ${model.padEnd(8)} ${String(sc.tries).padStart(5)}  ${`${sc.bad} (${pct}%)`.padStart(13)}  ${learnedDeep(kind, lines, now) ? "Opus" : "Sonnet"}`);
    }
  }
  return rows.join("\n");
}
