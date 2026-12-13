// "Where am I with what": everything in one payload, for the hover panel, the web dashboard and status_board.

import { pendingApprovals } from "./approvals.js";
import { isBusy } from "./brain.js";
import { companies } from "./companies.js";
import { config } from "./config.js";
import { learnedLately } from "./learn.js";
import { readChecks, worst, type Check, type Level } from "./monitors.js";
import { repairs } from "./selfheal.js";
import { skills } from "./skills.js";
import { allTasks, type Task } from "./tasks.js";
import { byPriority, readTickets, ticketLine } from "./tickets.js";

export type Row = { id: string; text: string; sub?: string; level?: Level; url?: string };
export type Dashboard = {
  at: string;
  name: string;
  /** Sets the edge glow: quiet (nothing to see), working, attention, or alert. */
  mood: "quiet" | "working" | "attention" | "alert";
  now: (Row & { taskId: number; minutes: number; auto: boolean })[];
  queued: Row[];
  needsYou: (Row & { kind: "approval" | "decision" | "connect" | "failed"; approvalId?: string })[];
  companies: { key: string; name: string; level: Level; rows: Row[] }[];
  money: { level: Level; rows: Row[] };
  system: { level: Level; rows: Row[] };
  fixes: Row[];
  done: Row[];
  learned: string[];
  skills: number;
  checkedAt?: string;
};

const minutes = (iso?: string) => (iso ? Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 60_000)) : 0);
const when = (iso?: string) => {
  const m = minutes(iso);
  return m < 60 ? `${m}m` : m < 2880 ? `${Math.round(m / 60)}h` : `${Math.round(m / 1440)}d`;
};
const firstSentence = (s = "") => (/^(.+?[.!?])(\s|$)/.exec(s.replace(/\s+/g, " ").trim())?.[1] ?? s).slice(0, 140);
/** Older reports hold everything a task said along the way: the outcome is in the last paragraph, not the first. */
export const outcome = (report = "") => firstSentence(report.trim().split(/\n\s*\n/).filter((p) => !/^(sources?:|\[)/i.test(p.trim())).pop() ?? "");
const taskRow = (t: Task): Row => ({ id: String(t.id), text: t.title.replace(/^the /, ""), sub: t.status === "done" ? outcome(t.summary) : t.error });

export function dashboard(): Dashboard {
  const store = readChecks();
  const checks = Object.values(store.checks);
  const tasks = allTasks();
  const tickets = readTickets();

  const now = tasks
    .filter((t) => t.status === "running" || t.status === "waiting")
    .map((t) => ({ id: String(t.id), taskId: t.id, text: t.title.replace(/^the /, ""), sub: t.status === "waiting" ? "Waiting for your okay" : t.activity?.replace(/…$/, ""), minutes: minutes(t.startedAt), auto: Boolean(t.origin) }));

  const needsYou: Dashboard["needsYou"] = [];
  for (const a of pendingApprovals()) needsYou.push({ id: a.id, kind: "approval", approvalId: a.id, text: a.summary, sub: a.detail === a.summary ? undefined : a.detail.slice(0, 160), level: "warn" });
  // Repairs held for his okay (they reach for credentials or a new address) can only be applied by him at a keyboard
  // (kai heal apply), never from a page Kai could call itself. One row for all of them, saying how.
  const held = repairs().filter((x) => x.status === "needs-okay");
  if (held.length === 1) needsYou.push({ id: held[0].id, kind: "decision", text: `Apply self-repair: ${held[0].title}`, sub: `In Terminal: kai heal apply ${held[0].id.slice(0, 8)}`, level: "warn" });
  else if (held.length > 1) needsYou.push({ id: `repairs:${held.map((r) => r.id.slice(0, 6)).join(",")}`, kind: "decision", text: `${held.length} self-repairs wait for your okay`, sub: "In Terminal: kai heal (lists them), then kai heal apply <id>", level: "warn" });
  for (const t of tasks.filter((x) => x.status === "failed" && !x.origin && minutes(x.endedAt) < 1440 && !/interrupted/.test(x.error ?? ""))) needsYou.push({ id: `task-${t.id}`, kind: "failed", text: `${t.title.replace(/^the /, "")} didn't finish`, sub: t.error?.slice(0, 140), level: "warn" });
  for (const c of checks.filter((x) => x.needs && x.level !== "ok" && x.group !== "connect")) needsYou.push({ id: c.id, kind: "decision", text: c.needs as string, sub: c.title, level: c.level });
  for (const c of checks.filter((x) => x.needs && x.group === "connect" && x.level !== "ok")) needsYou.push({ id: c.id, kind: "connect", text: `Connect ${c.title}`, sub: c.needs, level: "info" });

  const of = (group: string) => checks.filter((c) => c.group === group);
  const row = (c: Check): Row => ({ id: c.id, text: c.title, sub: c.summary, level: c.level });
  const offNormal = (group: string) => of(group).filter((c) => c.id.startsWith("anomaly.") && (c.level === "warn" || c.level === "bad"));

  const companyRows = companies().map((c) => {
    const mine = tickets.tickets.filter((t) => t.company === c.key).sort(byPriority);
    const rows: Row[] = mine.slice(0, c.minor ? 2 : 6).map((t) => ({ id: t.id, text: t.title, sub: `${t.source}, ${t.status}`, level: t.priority === "urgent" ? "bad" : t.priority === "high" ? "warn" : t.priority === "normal" ? "info" : "ok", url: t.url }));
    const check = store.checks[`company.${c.key}.tickets`];
    // What's off normal for this company sits at the top of its block and counts toward its colour.
    const off = offNormal(c.key);
    return { key: c.key, name: c.name, level: worst([check?.level ?? "ok", ...off.map((x) => x.level)]), rows: [...off.map(row), ...rows] };
  });

  const moneyCheck = store.checks["money.status"];
  const moneyRows: Row[] = (moneyCheck?.detail ?? "")
    .split("\n")
    .filter(Boolean)
    .map((line, i) => ({ id: `money-${i}`, text: line.replace(/^(LATE\/BAD|Watch): /, ""), level: /^LATE\/BAD/.test(line) ? "bad" : /^Watch/.test(line) ? "warn" : undefined }));

  const systemChecks = of("system");
  const sysRows = systemChecks.filter((c) => c.level === "warn" || c.level === "bad").map(row);
  const sysLevel = worst(systemChecks.map((c) => c.level));

  const fixes: Row[] = repairs()
    .slice(0, 5)
    .map((r) => ({ id: r.id, text: r.title, sub: `${r.status}${r.note ? `: ${r.note}` : ""}`, level: r.status === "failed" || r.status === "rolled-back" ? "warn" : r.status === "applied" ? "ok" : "info" }));

  const done = tasks.filter((t) => t.status === "done" && minutes(t.endedAt) < 2880).slice(0, 6).map((t) => ({ ...taskRow(t), sub: `${when(t.endedAt)} ago${t.summary ? ` · ${outcome(t.summary)}` : ""}` }));

  const hot = [...companyRows.map((c) => c.level), moneyCheck?.level ?? "ok", sysLevel];
  const overall = worst(hot);
  const mood: Dashboard["mood"] = overall === "bad" ? "alert" : needsYou.some((n) => n.kind !== "connect") || overall === "warn" ? "attention" : now.length || isBusy() ? "working" : "quiet";

  return {
    at: new Date().toISOString(),
    name: config.name,
    mood,
    now,
    queued: tasks.filter((t) => t.status === "queued").map(taskRow),
    needsYou,
    companies: companyRows,
    money: { level: moneyCheck?.level ?? "ok", rows: moneyRows },
    system: { level: sysLevel, rows: sysRows },
    fixes,
    done,
    learned: learnedLately(),
    skills: skills().length,
    checkedAt: Object.values(store.lastRun).length ? new Date(Math.max(...Object.values(store.lastRun))).toISOString() : undefined,
  };
}

/** The same thing as text, for the model. */
export function boardText(): string {
  const d = dashboard();
  const lines: string[] = [];
  const list = (head: string, rows: string[]) => {
    if (rows.length) lines.push(`${head}:\n${rows.map((r) => `- ${r}`).join("\n")}`);
  };
  list("Running", d.now.map((n) => `${n.text} (${n.minutes}m${n.sub ? `, ${n.sub}` : ""})`));
  list("Needs Krishna", d.needsYou.filter((n) => n.kind !== "connect").map((n) => `${n.text}${n.sub ? ` — ${n.sub}` : ""}`));
  const open = readTickets().tickets.filter((t) => t.priority === "urgent" || t.priority === "high");
  list("Hot tickets", open.slice(0, 10).map(ticketLine));
  for (const c of d.companies) if (!["ok"].includes(c.level)) lines.push(`${c.name}: ${c.rows.length} open, ${c.level}`);
  list("Off normal", Object.values(readChecks().checks).filter((c) => c.id.startsWith("anomaly.") && (c.level === "warn" || c.level === "bad")).map((c) => `${c.title}: ${c.summary}`));
  list("Money", d.money.rows.map((r) => r.text));
  list("Kai itself", d.system.rows.map((r) => `${r.text}: ${r.sub}`));
  list("Done lately", d.done.map((r) => `${r.text}: ${r.sub}`));
  return lines.join("\n\n") || "All quiet.";
}
