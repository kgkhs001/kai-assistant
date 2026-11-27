// Off normal: not "is it broken" but "is it unlike itself". The other checks catch hard failures (a payment that
// failed, a site that's down); these compare the last week with the four before it, so a quiet slide in bookings, a
// processor that starts refusing cards overnight, a traffic cliff or a pile of new tickets reaches him on its own.
//
// Plain code on the same timer as the other checks, read-only like them, and it alerts the same way: a result that
// goes to warn or bad is told once. A number is only off when it's off by more than the threshold, by more than
// twice its usual week-to-week swing, and by enough to matter, so a small hotel's noise stays quiet.
//
// Sources: Kanha's own tables (bookings, payments, its webhook log, the bring-your-own processor setup once that's
// live), GA4 when it's connected, and the ticket list. Store sales have no feed yet (PRI*SCAN), so there's nothing
// to baseline there.

import fs from "node:fs";
import { companies, findCompany, type Company } from "./companies.js";
import { config, paths } from "./config.js";
import { ga4Connected, ga4Report, ga4Setup, type Report, type ReportQuery } from "./marketing.js";
import type { CheckResult, Level } from "./monitors.js";
import { usd } from "./money.js";
import { supabaseSelect } from "./sources.js";
import { readTickets, type Ticket } from "./tickets.js";

const DAY = 86_400_000;
const WEEK = 7 * DAY;

/** Postgres timestamps without a zone come back without a Z: they're UTC, not local. */
export const parseUtc = (s: string) => Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(s) ? s : `${s}Z`);

export type Off = { dir: "drop" | "spike"; pct: number; mean: number };

/**
 * The latest number against its baseline. Off only when the gap is past `threshold` of normal, past twice the usual
 * swing, and at least `minDelta`. Fewer than two baseline points is no baseline.
 */
export function offNormal(recent: number, baseline: number[], opts: { minDelta: number; threshold?: number; direction?: "both" | "drop" | "spike" }): Off | null {
  if (baseline.length < 2) return null;
  const mean = baseline.reduce((a, b) => a + b, 0) / baseline.length;
  const sd = Math.sqrt(baseline.reduce((a, b) => a + (b - mean) ** 2, 0) / (baseline.length - 1));
  const gap = recent - mean;
  const dir = gap < 0 ? "drop" : "spike";
  if (opts.direction && opts.direction !== "both" && opts.direction !== dir) return null;
  if (Math.abs(gap) < opts.minDelta || Math.abs(gap) <= (opts.threshold ?? 0.25) * mean || Math.abs(gap) <= 2 * sd) return null;
  return { dir, pct: mean ? gap / mean : Infinity, mean };
}

/**
 * The last seven days and the four weeks before, as sums. Weeks that start before `coveredFrom` (the data was cut
 * off there) are left out rather than counted as empty.
 */
export function weekSums(rows: { at: number; value: number }[], nowMs: number, coveredFrom = 0, weeks = 4): { recent: number; baseline: number[] } {
  const sums = Array<number>(weeks + 1).fill(0);
  for (const r of rows) {
    const k = Math.floor((nowMs - r.at) / WEEK);
    if (r.at <= nowMs && k >= 0 && k <= weeks) sums[k] += r.value;
  }
  const baseline = sums.slice(1).filter((_, i) => nowMs - (i + 2) * WEEK >= coveredFrom);
  return { recent: sums[0], baseline };
}

const pctText = (o: Off) => (Number.isFinite(o.pct) ? `${Math.round(Math.abs(o.pct) * 100)}%` : "from nothing");
const round = (n: number) => (n >= 10 ? Math.round(n) : Math.round(n * 10) / 10);

/** One weekly number as a check: ok with its normal, warn when it's off, info until there's a baseline. */
export function weeklyCheck(
  r: { id: string; group: string; title: string },
  sums: { recent: number; baseline: number[] },
  opts: { minDelta: number; threshold?: number; direction?: "both" | "drop" | "spike"; fmt?: (n: number) => string; noun?: string },
): CheckResult {
  const fmt = opts.fmt ?? ((n: number) => String(round(n)));
  const noun = opts.noun ? ` ${opts.noun}` : "";
  if (sums.baseline.length < 2) return { ...r, level: "info", summary: `${fmt(sums.recent)}${noun} this week, not enough history for a baseline yet` };
  const off = offNormal(sums.recent, sums.baseline, opts);
  const mean = sums.baseline.reduce((a, b) => a + b, 0) / sums.baseline.length;
  if (!off) return { ...r, level: "ok", summary: `${fmt(sums.recent)}${noun} this week, normal (usually ${fmt(mean)})` };
  return {
    ...r,
    level: "warn",
    summary: `${off.dir === "drop" ? "Down" : "Up"} ${pctText(off)} this week: ${fmt(sums.recent)}${noun} against ${fmt(mean)} a usual week`,
    detail: `Last 7 days ${fmt(sums.recent)}; the weeks before, newest first: ${sums.baseline.map(fmt).join(", ")}.`,
  };
}

// ---- Kanha: bookings and booked revenue ----

export type BookingRow = { createdAt: string; totalCents: number; status: string };

export function bookingChecks(c: Company, rows: BookingRow[], nowMs: number, coveredFrom = 0): CheckResult[] {
  // A hold is an unfinished checkout and a cancellation isn't business: neither is a booking.
  const real = rows.filter((r) => r.status !== "HOLD" && r.status !== "CANCELLED").map((r) => ({ at: parseUtc(r.createdAt), cents: r.totalCents ?? 0 }));
  return [
    weeklyCheck({ id: `anomaly.${c.key}.bookings`, group: c.key, title: `${c.name} bookings` }, weekSums(real.map((r) => ({ at: r.at, value: 1 })), nowMs, coveredFrom), { minDelta: 3, noun: "bookings" }),
    weeklyCheck({ id: `anomaly.${c.key}.revenue`, group: c.key, title: `${c.name} booked revenue` }, weekSums(real.map((r) => ({ at: r.at, value: r.cents })), nowMs, coveredFrom), { minDelta: 25_000, fmt: (n) => usd(Math.round(n)).replace(/\.\d\d$/, "") }),
  ];
}

// ---- Kanha: payment processor health ----

export type PaymentRow = { organizationId: string; provider: string; status: string; createdAt: string; organization?: { name?: string } | null };
export type ProcessorRow = { processor: string; status: string; lastFailureAt?: string | null; lastFailureReason?: string | null; organization?: { name?: string } | null };
export type WebhookRow = { type: string; receivedAt: string };

/**
 * Is each hotel's processor still taking cards? Per hotel and processor: the last day's failure rate against the week
 * before, a processor that normally charges going silent, a bring-your-own setup that's been refused, and webhooks
 * that arrived but never got through. `processors` is null while that table doesn't exist yet.
 */
export function processorCheck(c: Company, payments: PaymentRow[], processors: ProcessorRow[] | null, stuckWebhooks: WebhookRow[], nowMs: number): CheckResult {
  const found: { level: Level; text: string }[] = [];
  const name = (o?: { name?: string } | null) => o?.name ?? "A hotel";

  for (const p of processors ?? []) {
    const label = p.processor === "CUSTOM" ? "own processor" : "Stripe Connect";
    if (p.status === "FAILED") found.push({ level: "bad", text: `${name(p.organization)}'s ${label} is refusing its credentials${p.lastFailureReason ? `: ${p.lastFailureReason}` : ""}` });
    else if (p.status === "ACTIVE" && p.lastFailureAt && nowMs - parseUtc(p.lastFailureAt) < DAY) found.push({ level: "warn", text: `${name(p.organization)}'s ${label} failed in the last day${p.lastFailureReason ? `: ${p.lastFailureReason}` : ""}` });
  }

  const groups = new Map<string, PaymentRow[]>();
  for (const p of payments) {
    if (p.status !== "SUCCEEDED" && p.status !== "FAILED") continue;
    const k = `${p.organizationId}\u0000${p.provider}`;
    groups.set(k, [...(groups.get(k) ?? []), p]);
  }
  for (const rows of groups.values()) {
    const at = (r: PaymentRow) => nowMs - parseUtc(r.createdAt);
    const last = rows.filter((r) => at(r) >= 0 && at(r) < DAY);
    const week = rows.filter((r) => at(r) >= DAY && at(r) < 8 * DAY);
    const failed = last.filter((r) => r.status === "FAILED").length;
    const rate = last.length ? failed / last.length : 0;
    const usual = week.length ? week.filter((r) => r.status === "FAILED").length / week.length : 0;
    const who = `${name(rows[0].organization)} (${rows[0].provider})`;
    if (failed >= 3 && rate >= 0.5 && rate >= 2 * usual) found.push({ level: "bad", text: `${who}: ${failed} of ${last.length} charges failed in the last day, usually ${Math.round(usual * 100)}%` });
    else if (failed >= 2 && rate >= Math.max(0.25, 2 * usual)) found.push({ level: "warn", text: `${who}: ${failed} of ${last.length} charges failed in the last day, usually ${Math.round(usual * 100)}%` });
    else if (!last.length && week.length >= 14) found.push({ level: "warn", text: `${who}: no charges in the last day, ${round(week.length / 7)} a day usually` });
  }

  if (stuckWebhooks.length >= 3) {
    const types = [...new Set(stuckWebhooks.map((w) => w.type))].slice(0, 3).join(", ");
    found.push({ level: stuckWebhooks.length >= 10 ? "bad" : "warn", text: `${stuckWebhooks.length} Stripe webhooks in the last day never went through (${types})` });
  }

  const rank = { ok: 0, info: 1, warn: 2, bad: 3 } as const;
  found.sort((a, b) => rank[b.level] - rank[a.level]);
  const level: Level = found[0]?.level ?? "ok";
  return {
    id: `anomaly.${c.key}.processors`,
    group: c.key,
    title: `${c.name} payment processors`,
    level,
    summary: found[0]?.text ?? "Taking charges normally",
    detail: found.map((f) => f.text).join("\n") || undefined,
  };
}

// ---- Tickets and failing builds: Kai keeps its own daily history ----

type History = { days: Record<string, Record<string, number>> };

export function readHistory(file = paths.anomalies): History {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as History;
  } catch {
    return { days: {} };
  }
}

/** Today's reading, kept as the day's high, and five weeks of days at most. */
export function recordDay(h: History, day: string, values: Record<string, number>): History {
  const today = { ...(h.days[day] ?? {}) };
  for (const [k, v] of Object.entries(values)) today[k] = Math.max(today[k] ?? 0, v);
  const days = { ...h.days, [day]: today };
  for (const d of Object.keys(days).sort().slice(0, -35)) delete days[d];
  return { days };
}

/** Today's counts against the last seven days before it. */
export function ticketSpikeChecks(list: Company[], tickets: Ticket[], h: History, day: string): CheckResult[] {
  const prior = Object.keys(h.days).filter((d) => d < day).sort().slice(-7);
  const out: CheckResult[] = [];
  for (const c of list) {
    const mine = tickets.filter((t) => t.company === c.key);
    const metrics = [
      { key: `tickets.${c.key}`, id: `anomaly.${c.key}.tickets`, title: `${c.name} ticket volume`, now: mine.filter((t) => t.priority !== "low").length, minDelta: 3, noun: "open" },
      { key: `builds.${c.key}`, id: `anomaly.${c.key}.builds`, title: `${c.name} failing builds`, now: mine.filter((t) => t.source === "ci" || t.source === "deploy").length, minDelta: 2, noun: "failing" },
    ];
    for (const m of metrics) {
      const base = prior.map((d) => h.days[d][m.key]).filter((v): v is number => typeof v === "number");
      const r = { id: m.id, group: c.key, title: m.title };
      if (base.length < 3) {
        out.push({ ...r, level: "info", summary: `${m.now} ${m.noun}, building a baseline` });
        continue;
      }
      const off = offNormal(m.now, base, { minDelta: m.minDelta, direction: "spike" });
      const mean = round(base.reduce((a, b) => a + b, 0) / base.length);
      out.push(off ? { ...r, level: "warn", summary: `Spike: ${m.now} ${m.noun}, usually ${mean}`, detail: `The last ${base.length} days: ${base.join(", ")}.` } : { ...r, level: "ok", summary: `${m.now} ${m.noun}, normal (usually ${mean})` });
    }
  }
  return out;
}

// ---- GA4 traffic ----

/** The properties to watch: the default one and every named one, each once. */
export function ga4Properties(setup = ga4Setup()): { name: string; id: string }[] {
  const named = setup.properties
    .split(",")
    .map((p) => p.split("=").map((x) => x.trim()))
    .filter(([n, id]) => n && /^\d+$/.test(id ?? ""))
    .map(([name, id]) => ({ name, id }));
  if (setup.propertyId && !named.some((p) => p.id === setup.propertyId)) named.unshift({ name: "site", id: setup.propertyId });
  return named;
}

/** GA4 dates are YYYYMMDD; each counts at its noon so it lands in one window. */
export function trafficCheck(p: { name: string; id: string }, r: Report, todayIso: string): CheckResult {
  const rows = r.rows.flatMap((row) => {
    const m = /^(\d{4})(\d{2})(\d{2})$/.exec(row[0] ?? "");
    return m ? [{ at: Date.parse(`${m[1]}-${m[2]}-${m[3]}T12:00:00Z`), value: Number(row[1]) || 0 }] : [];
  });
  const c = findCompany(p.name);
  const group = c?.key ?? "clients";
  const label = c && !c.minor ? c.name : p.name.charAt(0).toUpperCase() + p.name.slice(1);
  return weeklyCheck({ id: `anomaly.ga4.${p.id}`, group, title: `${label} traffic` }, weekSums(rows, Date.parse(`${todayIso}T00:00:00Z`)), { minDelta: 30, noun: "sessions" });
}

// ---- The check ----

export type Deps = {
  now?: number;
  select?: <T>(c: Company, table: string, query: string) => Promise<T[]>;
  ga4?: (q: ReportQuery) => Promise<Report>;
  ga4On?: boolean;
  tickets?: () => Ticket[];
  historyFile?: string;
  list?: Company[];
};

const LIMIT = 5000;
const missingTable = (e: unknown) => /answered (400|404)/.test(e instanceof Error ? e.message : String(e));
const brief = (e: unknown) => (e instanceof Error ? e.message : String(e)).split("\n")[0].slice(0, 160);

export async function anomalyChecks(d: Deps = {}): Promise<CheckResult[]> {
  const nowMs = d.now ?? Date.now();
  const select = d.select ?? (<T>(c: Company, t: string, q: string) => supabaseSelect<T>(c, t, q));
  const list = d.list ?? companies();
  const out: CheckResult[] = [];
  const since = (ms: number) => new Date(nowMs - ms).toISOString();

  for (const c of list.filter((x) => x.supabase?.supportTables)) {
    try {
      const rows = await select<BookingRow>(c, "Reservation", `select=createdAt,totalCents,status&importedAt=is.null&createdAt=gte.${since(5 * WEEK)}&order=createdAt.desc&limit=${LIMIT}`);
      // Cut off at the limit: only the weeks the rows reach are a baseline.
      const coveredFrom = rows.length >= LIMIT ? parseUtc(rows[rows.length - 1].createdAt) : 0;
      out.push(...bookingChecks(c, rows, nowMs, coveredFrom));
    } catch (e) {
      out.push({ id: `anomaly.${c.key}.bookings`, group: c.key, title: `${c.name} bookings`, level: "info", summary: `Couldn't read bookings: ${brief(e)}` });
    }
    try {
      const payments = await select<PaymentRow>(c, "Payment", `select=organizationId,provider,status,createdAt,organization:Organization(name)&createdAt=gte.${since(8 * DAY)}&limit=${LIMIT}`);
      const processors = await select<ProcessorRow>(c, "PaymentProcessorConfig", "select=processor,status,lastFailureAt,lastFailureReason,organization:Organization(name)").catch((e) => {
        if (missingTable(e)) return null;
        throw e;
      });
      // Stamped processed only after the handler answered 200, so one still open after an hour failed.
      const stuck = await select<WebhookRow>(c, "StripeWebhookEvent", `select=type,receivedAt&processedAt=is.null&receivedAt=gte.${since(DAY)}&receivedAt=lt.${since(3600_000)}&limit=100`).catch((e) => {
        if (missingTable(e)) return [];
        throw e;
      });
      out.push(processorCheck(c, payments, processors, stuck, nowMs));
    } catch (e) {
      out.push({ id: `anomaly.${c.key}.processors`, group: c.key, title: `${c.name} payment processors`, level: "info", summary: `Couldn't read payments: ${brief(e)}` });
    }
  }

  const day = new Date(nowMs).toLocaleDateString("en-CA", { timeZone: config.timezone });
  const file = d.historyFile ?? paths.anomalies;
  const tickets = (d.tickets ?? (() => readTickets().tickets))();
  const before = readHistory(file);
  out.push(...ticketSpikeChecks(list, tickets, before, day));
  const counts: Record<string, number> = {};
  for (const c of list) {
    const mine = tickets.filter((t) => t.company === c.key);
    counts[`tickets.${c.key}`] = mine.filter((t) => t.priority !== "low").length;
    counts[`builds.${c.key}`] = mine.filter((t) => t.source === "ci" || t.source === "deploy").length;
  }
  fs.writeFileSync(file, JSON.stringify(recordDay(before, day, counts), null, 2), { mode: 0o600 });

  if (d.ga4On ?? ga4Connected()) {
    const report = d.ga4 ?? ((q: ReportQuery) => ga4Report(q));
    for (const p of ga4Properties()) {
      try {
        const r = await report({ property: p.id, start: "35daysAgo", end: "yesterday", metrics: ["sessions"], dimensions: ["date"], limit: 100 });
        out.push(trafficCheck(p, r, day));
      } catch (e) {
        out.push({ id: `anomaly.ga4.${p.id}`, group: findCompany(p.name)?.key ?? "clients", title: `${p.name} traffic`, level: "info", summary: `Couldn't read GA4: ${brief(e)}` });
      }
    }
  }
  return out;
}
