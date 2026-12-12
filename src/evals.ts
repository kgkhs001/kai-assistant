// Kai's replay test set (evals/cases.json). The idea from Anthropic's agent-eval guide and OpenJarvis's bench: a fix
// isn't a fix until a case that failed before passes and keeps passing. Routing and the outside-text guard are
// checked in npm test, so every self-repair has to pass them before it can apply. Reply cases call the model, so they
// run on demand (`kai eval --live`): each is asked three times, because a reply that's short once in three isn't short.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { routeTask } from "./router.js";
import { scanInjection } from "./taint.js";

export type RouteCase = { title: string; instructions: string; project?: string; model: "opus" | "sonnet" };
export type GuardCase = { text: string; flagged: boolean };
export type ReplyCase = { ask: string; voice?: boolean; maxWords: number };
export type Cases = { route: RouteCase[]; guard: GuardCase[]; reply: ReplyCase[] };

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export function loadCases(file = path.join(ROOT, "evals", "cases.json")): Cases {
  const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<Cases>;
  return { route: raw.route ?? [], guard: raw.guard ?? [], reply: raw.reply ?? [] };
}

export type Result = { kind: string; name: string; ok: boolean; got: string };

const neutral = { deepKind: () => false, redone: () => false };

export function runOffline(c = loadCases()): Result[] {
  const out: Result[] = [];
  for (const r of c.route) {
    const got = routeTask(r, neutral).model;
    out.push({ kind: "route", name: r.title, ok: got.includes(r.model), got });
  }
  for (const g of c.guard) {
    const got = scanInjection(g.text).length > 0;
    out.push({ kind: "guard", name: g.text.slice(0, 60), ok: got === g.flagged, got: got ? "flagged" : "clean" });
  }
  return out;
}

const OFFER = /\b(?:want me to|do you want me to|should i|shall i|would you like|let me know|there's more|want the rest)\b/i;

/** Hold one reply to the case: short enough, and no offer or teaser at the end. */
export function judgeReply(c: ReplyCase, text: string): { ok: boolean; why: string } {
  const words = text.trim().split(/\s+/).filter(Boolean).length;
  if (words > c.maxWords) return { ok: false, why: `${words} words (max ${c.maxWords})` };
  if (OFFER.test(text)) return { ok: false, why: "ends with an offer or a teaser" };
  return { ok: true, why: `${words} words` };
}

/** The reply cases against the real brain, three tries each. Costs a little usage. */
export async function runLive(c = loadCases(), tries = 3): Promise<Result[]> {
  const { runJarvis } = await import("./brain.js");
  const out: Result[] = [];
  for (const r of c.reply) {
    const notes: string[] = [];
    let passed = 0;
    for (let i = 0; i < tries; i++) {
      const res = await runJarvis(r.ask, { oneShot: true, channel: "eval", voice: r.voice, approver: async () => false });
      const j = judgeReply(r, res.text);
      if (j.ok) passed++;
      notes.push(j.why);
    }
    out.push({ kind: "reply", name: r.ask, ok: passed === tries, got: `${passed}/${tries} (${notes.join("; ")})` });
  }
  return out;
}

export function resultsText(results: Result[]): string {
  const bad = results.filter((r) => !r.ok);
  const lines = results.map((r) => `${r.ok ? "✓" : "✗"} ${r.kind.padEnd(5)} ${r.name}${r.ok ? "" : `  → ${r.got}`}`);
  return `${results.length - bad.length}/${results.length} pass\n${lines.join("\n")}`;
}
