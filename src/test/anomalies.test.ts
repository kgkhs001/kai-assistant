import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-anomalies-test-"));
process.env.JARVIS_HOME = home;
process.env.JARVIS_BRAIN = "mock";
process.env.TZ = "America/New_York";
for (const k of ["GA4_KEY_FILE", "GA4_PROPERTY_ID", "GA4_PROPERTIES"]) delete process.env[k];

const { anomalyChecks, bookingChecks, offNormal, parseUtc, processorCheck, recordDay, readHistory, ticketSpikeChecks, trafficCheck, weekSums } = await import("../anomalies.js");
const { COMPANIES_TEMPLATE } = await import("../companies.js");
const { MONITORS } = await import("../monitors.js");

const DAY = 86_400_000;
const NOW = Date.parse("2026-11-26T15:00:00Z");
const kanha = COMPANIES_TEMPLATE.companies[0];
const iso = (msAgo: number) => new Date(NOW - msAgo).toISOString().replace("Z", ""); // the way Postgres hands them back

/** n bookings a day for each of the 35 days, then `recentPerDay` for the last seven. */
function bookings(perDay: number, recentPerDay: number, cents = 20_000) {
  const rows = [];
  for (let d = 0; d < 35; d++) for (let i = 0; i < (d < 7 ? recentPerDay : perDay); i++) rows.push({ createdAt: iso(d * DAY + 3600_000 + i * 1000), totalCents: cents, status: "CONFIRMED" });
  return rows;
}

test("off normal needs a real gap: past the threshold, past the usual swing, and big enough to matter", () => {
  assert.equal(offNormal(10, [10, 11, 9, 10], { minDelta: 3 }), null);
  const drop = offNormal(5, [10, 11, 9, 10], { minDelta: 3 });
  assert.equal(drop?.dir, "drop");
  assert.equal(Math.round((drop?.pct ?? 0) * 100), -50);
  // A swing that's normal for this number isn't news.
  assert.equal(offNormal(4, [2, 18, 3, 17], { minDelta: 3 }), null);
  // Small numbers stay quiet: 1 against 2 is half, but it's one booking.
  assert.equal(offNormal(1, [2, 2, 2, 2], { minDelta: 3 }), null);
  // Spike-only metrics ignore drops.
  assert.equal(offNormal(0, [5, 5, 6, 5], { minDelta: 2, direction: "spike" }), null);
  assert.equal(offNormal(5, [0, 0, 0], { minDelta: 2, direction: "spike" })?.pct, Infinity);
  assert.equal(offNormal(5, [1], { minDelta: 1 }), null);
});

test("Postgres timestamps without a zone are UTC, not local time", () => {
  assert.equal(parseUtc("2026-11-26T15:00:00.000"), NOW);
  assert.equal(parseUtc("2026-11-26T15:00:00.000Z"), NOW);
  assert.equal(parseUtc("2026-11-26T10:00:00-05:00"), NOW);
});

test("week sums split the last seven days from the four weeks before, and drop weeks the data doesn't reach", () => {
  const rows = [0, 3, 8, 15, 22, 29, 40].map((d) => ({ at: NOW - d * DAY - 1000, value: 1 }));
  assert.deepEqual(weekSums(rows, NOW), { recent: 2, baseline: [1, 1, 1, 1] });
  assert.deepEqual(weekSums(rows, NOW, NOW - 22 * DAY), { recent: 2, baseline: [1, 1] });
});

test("a week of bookings well under normal is flagged; a normal week reads ok with its baseline", () => {
  const normal = bookingChecks(kanha, bookings(3, 3), NOW);
  assert.deepEqual(normal.map((c) => c.level), ["ok", "ok"]);
  assert.match(normal[0].summary, /21 bookings this week, normal \(usually 21\)/);

  const slump = bookingChecks(kanha, bookings(3, 1), NOW);
  assert.equal(slump[0].id, "anomaly.kanha.bookings");
  assert.equal(slump[0].group, "kanha");
  assert.equal(slump[0].level, "warn");
  assert.match(slump[0].summary, /Down 67% this week: 7 bookings against 21/);
  assert.equal(slump[1].level, "warn");
  assert.match(slump[1].summary, /Down 67%.*\$1,400 against \$4,200/);

  // Holds and cancellations aren't bookings.
  const holds = [...bookings(3, 0), ...Array.from({ length: 21 }, (_, i) => ({ createdAt: iso(i * 1000), totalCents: 20_000, status: i % 2 ? "HOLD" : "CANCELLED" }))];
  assert.equal(bookingChecks(kanha, holds, NOW)[0].level, "warn");
  assert.equal(bookingChecks(kanha, [], NOW)[0].level, "ok");
});

test("a processor that starts failing charges overnight is bad, like a site that's down", () => {
  const pay = (hoursAgo: number, status: string, provider = "custom", org = "o1") => ({ organizationId: org, provider, status, createdAt: iso(hoursAgo * 3600_000), organization: { name: "White Mountain Cottages" } });
  const week = Array.from({ length: 20 }, (_, i) => pay(30 + i * 6, i === 0 ? "FAILED" : "SUCCEEDED"));
  assert.equal(processorCheck(kanha, [...week, pay(2, "SUCCEEDED"), pay(3, "SUCCEEDED")], [], [], NOW).level, "ok");

  const failing = processorCheck(kanha, [...week, pay(1, "FAILED"), pay(2, "FAILED"), pay(3, "FAILED"), pay(4, "SUCCEEDED")], [], [], NOW);
  assert.equal(failing.id, "anomaly.kanha.processors");
  assert.equal(failing.level, "bad");
  assert.match(failing.summary, /White Mountain Cottages \(custom\): 3 of 4 charges failed in the last day, usually 5%/);

  // Normally busy, then nothing at all: the processor or its webhooks went quiet.
  assert.match(processorCheck(kanha, week, [], [], NOW).summary, /no charges in the last day/);

  // The bring-your-own setup refused its credentials.
  const refused = processorCheck(kanha, [], [{ processor: "CUSTOM", status: "FAILED", lastFailureReason: "401 from the processor", organization: { name: "WMC" } }], [], NOW);
  assert.equal(refused.level, "bad");
  assert.match(refused.summary, /WMC's own processor is refusing its credentials: 401/);
  assert.equal(processorCheck(kanha, [], [{ processor: "CUSTOM", status: "ACTIVE", lastFailureAt: iso(3600_000) }], [], NOW).level, "warn");
  assert.equal(processorCheck(kanha, [], [{ processor: "CUSTOM", status: "ACTIVE", lastFailureAt: iso(3 * DAY) }], [], NOW).level, "ok");

  // Webhooks that arrived and never got through.
  const stuck = Array.from({ length: 4 }, () => ({ type: "payment_intent.succeeded", receivedAt: iso(2 * 3600_000) }));
  assert.match(processorCheck(kanha, [], null, stuck, NOW).summary, /4 Stripe webhooks .* never went through/);
});

test("a jump in open tickets or failing builds against the last week is flagged; one day of history isn't a baseline", () => {
  const t = (source: string, priority = "normal") => ({ id: Math.random().toString(), company: "kanha", source, priority, title: "x", status: "open", updatedAt: "" }) as never;
  let h = { days: {} as Record<string, Record<string, number>> };
  for (const day of ["2026-11-20", "2026-11-21", "2026-11-22", "2026-11-23"]) h = recordDay(h, day, { "tickets.kanha": 2, "builds.kanha": 0 });
  h = recordDay(h, "2026-11-23", { "tickets.kanha": 1 });
  assert.equal(h.days["2026-11-23"]["tickets.kanha"], 2, "a day keeps its high");

  const quiet = ticketSpikeChecks([kanha], [t("issue"), t("issue")], h, "2026-11-26");
  assert.deepEqual(quiet.map((c) => c.level), ["ok", "ok"]);
  const spike = ticketSpikeChecks([kanha], [t("issue"), t("issue"), t("support"), t("issue"), t("issue"), t("issue"), t("ci"), t("deploy"), t("pr", "low")], h, "2026-11-26");
  assert.equal(spike[0].level, "warn");
  assert.match(spike[0].summary, /Spike: 8 open, usually 2/);
  assert.equal(spike[1].level, "warn");
  assert.match(spike[1].summary, /Spike: 2 failing, usually 0/);
  assert.equal(ticketSpikeChecks([kanha], [], { days: { "2026-11-25": { "tickets.kanha": 0 } } }, "2026-11-26")[0].level, "info");

  let long = { days: {} as Record<string, Record<string, number>> };
  for (let i = 0; i < 40; i++) long = recordDay(long, `2026-10-${String(i + 1).padStart(2, "0")}`, { x: i });
  assert.equal(Object.keys(long.days).length, 35);
});

test("GA4 traffic: last week's sessions against the four weeks before", () => {
  const rows: string[][] = [];
  for (let d = 1; d <= 35; d++) {
    const day = new Date(Date.parse("2026-11-26T12:00:00Z") - d * DAY).toISOString().slice(0, 10).replace(/-/g, "");
    rows.push([day, String(d <= 7 ? 20 : 100)]);
  }
  const r = { property: "123", start: "35daysAgo", end: "yesterday", dimensions: 1, headers: ["date", "sessions"], rows, rowCount: rows.length };
  const c = trafficCheck({ name: "kanha", id: "123" }, r, "2026-11-26");
  assert.equal(c.id, "anomaly.ga4.123");
  assert.equal(c.group, "kanha");
  assert.equal(c.level, "warn");
  assert.equal(c.title, "Kanha traffic");
  assert.match(c.summary, /Down 80% this week: 140 sessions against 700/);
  assert.equal(trafficCheck({ name: "merrill", id: "9" }, { ...r, rows: rows.map(([d]) => [d, "100"]) }, "2026-11-26").level, "ok");
});

test("the anomaly check runs on the standing schedule, reads only, and keeps the day's ticket counts", async () => {
  const m = MONITORS.find((x) => x.id === "anomalies");
  assert.ok(m, "anomalies is one of the standing checks");
  assert.equal(m.net, true);

  const asked: string[] = [];
  const select = async <T>(_c: unknown, table: string, query: string): Promise<T[]> => {
    asked.push(`${table}?${query}`);
    if (table === "Reservation") return bookings(3, 0) as T[];
    if (table === "PaymentProcessorConfig") throw new Error("Supabase answered 404 for PaymentProcessorConfig");
    return [];
  };
  const historyFile = path.join(home, "anomalies.json");
  const out = await anomalyChecks({ now: NOW, select, tickets: () => [], historyFile, list: [kanha], ga4On: false });
  const byId = Object.fromEntries(out.map((c) => [c.id, c]));
  assert.equal(byId["anomaly.kanha.bookings"].level, "warn");
  assert.equal(byId["anomaly.kanha.processors"].level, "ok", "no bring-your-own table yet is fine");
  assert.equal(byId["anomaly.kanha.tickets"].level, "info");
  assert.ok(asked.every((q) => q.includes("select=")), "only reads");
  assert.ok(asked[0].includes("importedAt=is.null"), "OTA imports aren't new bookings");
  assert.equal(readHistory(historyFile).days["2026-11-26"]["tickets.kanha"], 0);

  // A source that's down is a note, not an alert.
  const broken = await anomalyChecks({ now: NOW, select: async () => { throw new Error("Supabase answered 500 for Reservation"); }, tickets: () => [], historyFile, list: [kanha], ga4On: false });
  assert.ok(broken.filter((c) => c.id.startsWith("anomaly.kanha.")).every((c) => c.level === "info" || c.level === "ok"));
});
