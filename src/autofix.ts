// Fixing what's broken without being asked. The checks already find it (tickets.ts: failing CI, failed deploys, sites
// that are down, urgent support tickets), and until now that's where it stopped: on Dec 3 and Dec 4 Kai reported
// Kanha's CI dying of a 2 GB heap, twice, and nothing happened. He wants the opposite (2026-12-05): if Kai finds an
// issue, it assumes it should fix it, and tells him afterwards.
//
// Plain code on the heartbeat. Only things that are broken get a task (feature requests in the issue list don't),
// related failures become one task (seven red PRs with the same cause are one fix), and it's held to a budget: a few
// a day, the same fix not retried within a day, and after three tries in a week it stops and leaves it to him.

import fs from "node:fs";
import path from "node:path";
import { companies as allCompanies, type Company } from "./companies.js";
import { config, log, paths } from "./config.js";
import { allTasks, startTask } from "./tasks.js";
import { readTickets, type Ticket } from "./tickets.js";

export type Fix = { key: string; title: string; project?: string; instructions: string };
type Ledger = { tries: Record<string, string[]>; gaveUp: Record<string, string> };

export const AUTOFIX_LIMITS = { perDay: 6, perTick: 2, retryAfterMs: 24 * 3600_000, maxTries: 3, triesWindowMs: 7 * 24 * 3600_000 };

const file = () => path.join(paths.home, "autofix.json");
export const autofixOn = () => !/^(off|false|0|no)$/i.test(process.env.JARVIS_AUTOFIX ?? "on");

function readLedger(): Ledger {
  try {
    const v = JSON.parse(fs.readFileSync(file(), "utf8")) as Partial<Ledger>;
    return { tries: v.tries ?? {}, gaveUp: v.gaveUp ?? {} };
  } catch {
    return { tries: {}, gaveUp: {} };
  }
}

function writeLedger(l: Ledger): void {
  fs.mkdirSync(path.dirname(file()), { recursive: true });
  fs.writeFileSync(file(), JSON.stringify(l, null, 2), { mode: 0o600 });
}

const BROKEN_ISSUE = /\b(bug|broken|breaks|error|errors|crash\w*|fail\w*|down|outage|500|regression|not working|doesn't work|can't|cannot)\b/i;
const host = (u: string) => {
  try {
    return new URL(u).hostname.replace(/^www\./, "");
  } catch {
    return u;
  }
};
const lines = (ts: Ticket[]) => ts.map((t) => `- ${t.title} (${t.status}${t.url ? `, ${t.url}` : ""})`).join("\n");

const AFTER = `Find the real cause first (logs, the failing step, the code), fix it on this branch, run the project's checks, and once they pass merge and deploy it the way his level allows. Then check it's actually fixed (the job is green, the page loads, the ticket's problem is gone) and close what you fixed. If the cause is something only he can do (a bill to pay, a sign-in, a decision), do everything around it and say exactly what that one thing is.`;

/** What should be fixed, from the ticket list: one fix per broken thing, related failures grouped. Pure. */
export function planFixes(tickets: Ticket[], companies: Company[]): Fix[] {
  const out: Fix[] = [];
  for (const c of companies) {
    const mine = tickets.filter((t) => t.company === c.key);
    if (!mine.length) continue;
    const project = c.minor ? undefined : c.projects[0];
    // Red CI on main and PRs whose checks fail: usually one cause, so one task.
    const red = mine.filter((t) => t.source === "ci" || (t.source === "pr" && /checks failing/i.test(t.status)));
    if (red.length && project)
      out.push({
        key: `${c.key}:ci`,
        title: `getting ${c.name} CI green`,
        project,
        instructions: `${c.name}'s checks are failing:\n${lines(red)}\n\nGet them green. They often share one cause (a CI setting, a lockfile, the runner running out of memory, a test broken on main): fix it once, then rerun or rebase the PRs so each one goes green. ${AFTER}`,
      });
    const deploys = mine.filter((t) => t.source === "deploy");
    if (deploys.length && project)
      out.push({ key: `${c.key}:deploy`, title: `the failed ${c.name} deploy`, project, instructions: `The latest production deploy failed:\n${lines(deploys)}\n\nRead the build log, fix the cause, and redeploy. ${AFTER}` });
    for (const t of mine.filter((x) => x.source === "site"))
      out.push({
        key: `${c.key}:site:${host(t.url ?? t.title)}`,
        title: `${host(t.url ?? t.title)} being down`,
        project,
        instructions: `${t.url ?? t.title} isn't answering (${t.status}). Find out why (DNS, hosting, the last deploy, an expired certificate or plan) and get it back up. ${AFTER}`,
      });
    for (const t of mine.filter((x) => x.source === "support" && (x.priority === "urgent" || x.priority === "high")))
      out.push({ key: t.id, title: `the ${c.name} support ticket "${t.title.slice(0, 60)}"`, project, instructions: `A customer support ticket (${t.priority}): "${t.title}"${t.who ? ` from ${t.who}` : ""}, ${t.status}${t.url ? `, ${t.url}` : ""}.\n\nReproduce it, fix it, and draft the reply to the customer in the ticket. ${AFTER}` });
    for (const t of mine.filter((x) => x.source === "issue" && (x.priority === "urgent" || x.priority === "high") && BROKEN_ISSUE.test(x.title) && !/\bKB-\d+/.test(x.title)))
      if (project) out.push({ key: t.id, title: `the ${c.name} issue "${t.title.slice(0, 60)}"`, project, instructions: `An open issue that says something is broken: "${t.title}"${t.url ? ` (${t.url})` : ""}.\n\nReproduce it and fix it. ${AFTER}` });
  }
  return out;
}

const same = (a: string, b: string) => a.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim() === b.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

/** Which planned fixes go now: not being worked, not tried in the last day, not given up on, within today's budget. Pure. */
export function chooseFixes(fixes: Fix[], ledger: Ledger, active: string[], now = Date.now()): Fix[] {
  const today = new Date(now).toDateString();
  let usedToday = Object.values(ledger.tries).flat().filter((iso) => new Date(iso).toDateString() === today).length;
  const out: Fix[] = [];
  for (const f of fixes) {
    if (out.length >= AUTOFIX_LIMITS.perTick || usedToday >= AUTOFIX_LIMITS.perDay) break;
    if (ledger.gaveUp[f.key]) continue;
    if (active.some((t) => same(t, f.title))) continue;
    const tries = (ledger.tries[f.key] ?? []).filter((iso) => now - Date.parse(iso) < AUTOFIX_LIMITS.triesWindowMs);
    if (tries.length && now - Date.parse(tries[tries.length - 1]) < AUTOFIX_LIMITS.retryAfterMs) continue;
    if (tries.length >= AUTOFIX_LIMITS.maxTries) continue;
    out.push(f);
    usedToday++;
  }
  return out;
}

/** On the heartbeat: start the fixes that are due. */
export async function autofixTick(now = Date.now()): Promise<Fix[]> {
  if (!autofixOn()) return [];
  const cache = readTickets();
  if (!cache.at) return [];
  const fixes = planFixes(cache.tickets, allCompanies());
  if (!fixes.length) return [];
  const ledger = readLedger();
  // Tried three times in a week and still broken: it's his now (it's on the board as a ticket already).
  for (const f of fixes) {
    const tries = (ledger.tries[f.key] ?? []).filter((iso) => now - Date.parse(iso) < AUTOFIX_LIMITS.triesWindowMs);
    if (tries.length >= AUTOFIX_LIMITS.maxTries && !ledger.gaveUp[f.key]) {
      ledger.gaveUp[f.key] = new Date(now).toISOString();
      log("autofix gave up", f.key, `${tries.length} tries in a week`);
    }
  }
  const active = allTasks().filter((t) => ["queued", "running", "waiting"].includes(t.status)).map((t) => t.title);
  const go = chooseFixes(fixes, ledger, active, now);
  // A fix that's no longer needed (the ticket went away) may be tried again later if it comes back.
  for (const k of Object.keys(ledger.gaveUp)) if (!fixes.some((f) => f.key === k)) delete ledger.gaveUp[k];
  for (const f of go) {
    try {
      const t = await startTask({ title: f.title, project: f.project, instructions: `${config.name} found this on its own checks; nobody asked, and he wants it fixed without being asked.\n\n${f.instructions}` });
      (ledger.tries[f.key] ??= []).push(new Date(now).toISOString());
      log("autofix started", f.key, `#${t.id}`);
    } catch (e) {
      log("autofix not started", f.key, String(e));
    }
  }
  writeLedger(ledger);
  return go;
}
