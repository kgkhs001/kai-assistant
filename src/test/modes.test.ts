import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-modes-test-"));
process.env.JARVIS_HOME = home;
process.env.JARVIS_BRAIN = "claude";
const { modes, findMode, currentMode, setMode, detectMode, modeFor, modePrompt, addModeNote, modeNotes, setBoardRows, boardRows } = await import("../modes.js");
await import("../modeContexts.js");
const { analyzeHtml, pageIssues, scoreOf, parseRobots, robotsAllows, sitemapLocs, pickProperty, windows, gscText, audit } = await import("../seo.js");
const { tradePlan, rankMovers, quoteLine, marketSession, marketData, marketTools, cleanSymbols } = await import("../market.js");

test("the modes ship with playbooks, and he can call them what he likes", () => {
  const keys = modes().map((m) => m.key);
  assert.deepEqual(keys.slice(0, 5), ["auto", "build", "seo", "trading", "ops"]);
  for (const m of modes().slice(1)) assert.ok(m.body.length > 800, `${m.key} has a real playbook`);
  assert.equal(findMode("SEO mode")?.key, "seo");
  assert.equal(findMode("dev")?.key, "build");
  assert.equal(findMode("stocks")?.key, "trading");
  assert.equal(findMode("back to normal")?.key, "auto");
  assert.equal(findMode("airplane"), undefined);
});

test("switching modes sticks, and the prompt carries that mode's playbook and live context", () => {
  assert.equal(currentMode().key, "auto");
  assert.match(modePrompt(), /Everything mode/);
  assert.doesNotMatch(modePrompt(), /## SEO mode: how you work/);
  const r = setMode("trading");
  assert.equal(r.changed, true);
  assert.equal(currentMode().key, "trading");
  const p = modePrompt();
  assert.match(p, /## Trading mode: how you work/);
  assert.match(p, /never place, change or cancel an order/);
  assert.match(p, /risk \$250 a trade/, "his risk settings are in the live context");
  assert.equal(setMode("trading").changed, false);
  assert.match(modePrompt("seo"), /This work is SEO work/);
  assert.match(modePrompt("build"), /graphify query/);
  setMode("normal");
  assert.equal(currentMode().key, "auto");
  assert.throws(() => setMode("airplane"), /There's no "airplane" mode/);
});

test("work gets the mode its words say; a project named means building unless it's SEO", () => {
  const k = (t: string, p?: string) => detectMode(t, p)?.key ?? null;
  assert.equal(k("what's NVDA doing premarket?"), "trading");
  assert.equal(k("any day trade ideas on $TSLA"), "trading");
  assert.equal(k("why isn't Merrill Farm Inn ranking on Google for north conway inn"), "seo");
  assert.equal(k("fix the meta descriptions on the Kanha site", "kanha"), "seo");
  assert.equal(k("add a promo code feature", "kanha"), "build");
  assert.equal(k("reply to the new guest reviews on TripAdvisor"), "ops");
  assert.equal(k("Kanha support ticket from White Mountain Cottages about calls", "kanha"), "build", "\"support\" and \"calls\" aren't trading");
  assert.equal(k("what's the weather"), null);
  assert.equal(k("do this in seo mode: check the blog"), "seo");
  setMode("seo");
  assert.equal(modeFor("check the blog").key, "seo", "nothing says otherwise: the mode he's in");
  setMode("auto");
});

test("the notebook keeps lessons and rolls the oldest off; the board keeps the newest rows", () => {
  assert.equal(addModeNote("seo", "Merrill: title change on /rooms moved 'north conway inn' 14 → 6 in 3 weeks"), "Noted.");
  assert.equal(addModeNote("seo", "Merrill: title change on /rooms moved 'north conway inn' 14 → 6 in 3 weeks"), "Already in the notebook.");
  assert.match(modeNotes("seo"), /14 → 6/);
  for (let i = 0; i < 200; i++) addModeNote("seo", `lesson ${i} ${"x".repeat(80)}`);
  const all = fs.readFileSync(path.join(home, "modes", "seo", "NOTES.md"), "utf8");
  assert.ok(all.length <= 16_000);
  assert.match(all, /^# What Kai has learned/);
  assert.match(all, /lesson 199/);
  setBoardRows("trading", [{ key: "q:NVDA", text: "NVDA 140 +2%" }]);
  setBoardRows("trading", [{ key: "q:NVDA", text: "NVDA 141 +3%", tone: "green" }, { key: "q:SPY", text: "SPY 600" }]);
  assert.deepEqual(boardRows("trading").map((r) => r.text), ["NVDA 141 +3%", "SPY 600"]);
  setBoardRows("trading", [], ["q:SPY"]);
  assert.equal(boardRows("trading").length, 1);
});

test("SEO: a page is read the way Google reads it, and every problem has its fix", () => {
  const html = `<!doctype html><html lang="en"><head><title>Inn</title><meta name="robots" content="noindex">
    <script type="application/ld+json">{"@context":"https://schema.org","@graph":[{"@type":"Hotel"},{"@type":"BreadcrumbList"}]}</script>
    <script type="application/ld+json">{broken</script></head>
    <body><h1>Welcome</h1><h1>Rooms</h1><img src="a.jpg"><img src="b.jpg" alt="view" width="10" height="10">
    <a href="/rooms">Rooms</a><a href="https://www.example.com/rates#x">Rates</a><a href="https://other.com">x</a><a href="mailto:a@b.c">m</a></body></html>`;
  const f = analyzeHtml(html, "https://example.com/");
  assert.equal(f.title, "Inn");
  assert.deepEqual(f.schemaTypes.sort(), ["BreadcrumbList", "Hotel"]);
  assert.equal(f.schemaBroken, 1);
  assert.equal(f.h1.length, 2);
  assert.equal(f.imagesNoAlt, 1);
  assert.deepEqual(f.links, ["https://example.com/rooms", "https://www.example.com/rates"]);
  assert.equal(f.externalLinks, 1);
  const issues = pageIssues({ url: "https://example.com/", finalUrl: "https://example.com/", status: 200, redirects: 0, ms: 300, bytes: 900, robotsBlocked: false, inSitemap: false, facts: f });
  const text = issues.map((i) => `${i.level} ${i.what}`).join("\n");
  assert.match(text, /^high The page says noindex/m);
  assert.match(text, /high 1 structured-data block doesn't parse/);
  assert.match(text, /medium The title is only 3 characters/);
  assert.match(text, /No viewport/);
  assert.ok(issues.every((i) => i.fix.length > 10));
  assert.ok(scoreOf(issues) < 50);
});

test("SEO: robots.txt rules, the sitemap, and which Search Console property a site is", () => {
  const r = parseRobots("User-agent: Googlebot\nDisallow: /\n\nUser-agent: *\nDisallow: /admin\nAllow: /admin/public\nDisallow: /*.pdf$\nSitemap: https://x.com/sitemap.xml");
  assert.deepEqual(r.sitemaps, ["https://x.com/sitemap.xml"]);
  assert.equal(robotsAllows(r, "/rooms"), true);
  assert.equal(robotsAllows(r, "/admin/settings"), false);
  assert.equal(robotsAllows(r, "/admin/public/page"), true, "the longer allow wins");
  assert.equal(robotsAllows(r, "/files/menu.pdf"), false);
  assert.deepEqual(sitemapLocs("<sitemapindex><sitemap><loc>https://x.com/a.xml</loc></sitemap></sitemapindex>"), { urls: [], children: ["https://x.com/a.xml"] });
  assert.deepEqual(sitemapLocs("<urlset><url><loc> https://x.com/ </loc></url></urlset>").urls, ["https://x.com/"]);
  const props = [{ siteUrl: "https://www.merrillfarminn.com/" }, { siteUrl: "sc-domain:gargreservations.com" }];
  assert.equal(pickProperty(props, "gargreservations.com"), "sc-domain:gargreservations.com");
  assert.equal(pickProperty(props, "https://merrillfarminn.com/rooms"), "https://www.merrillfarminn.com/");
  assert.equal(pickProperty(props, "truckday.app"), null);
  const w = windows(28, new Date("2026-12-12T12:00:00Z"));
  assert.deepEqual(w.cur, ["2026-11-13", "2026-12-10"]);
  assert.deepEqual(w.prev, ["2026-10-16", "2026-11-12"]);
  const row = (q: string, clicks: number, imp: number, pos: number) => ({ keys: [q], clicks, impressions: imp, ctr: imp ? clicks / imp : 0, position: pos });
  const g = gscText("merrillfarminn.com", "query", [row("north conway inn", 30, 900, 6.2), row("inn nh", 2, 400, 14), row("merrill farm inn", 100, 300, 1.1)], [row("north conway inn", 20, 800, 9.5)], true, 10);
  assert.match(g.text, /132 clicks \(\+560% vs the period before\)/);
  assert.match(g.text, /north conway inn \| 30 \| 900 \| 3\.3% \| 6\.2 \| up 3\.3/);
  assert.doesNotMatch(g.text, /merrill farm inn \|/, "position 1 isn't striking distance");
});

test("SEO: an audit crawls the site's own links and finds duplicates and broken pages", async () => {
  const pages: Record<string, [number, string]> = {
    "https://ex.com/robots.txt": [200, "User-agent: *\nAllow: /\nSitemap: https://ex.com/sitemap.xml"],
    "https://ex.com/sitemap.xml": [200, "<urlset><url><loc>https://ex.com/</loc></url></urlset>"],
    "https://ex.com/": [200, `<html lang="en"><head><title>Same title for both pages here ok</title><meta name="viewport" content="x"></head><body><h1>Hi</h1><a href="/a">a</a><a href="/gone">g</a></body></html>`],
    "https://ex.com/a": [200, `<html lang="en"><head><title>Same title for both pages here ok</title><meta name="viewport" content="x"></head><body><h1>A</h1></body></html>`],
  };
  const fake = (async (u: string) => {
    const [status, body] = pages[u] ?? [404, "not found"];
    return new Response(body, { status });
  }) as unknown as typeof fetch;
  const a = await audit("ex.com", 5, fake);
  assert.equal(a.pages.length, 3);
  assert.ok(a.sitemap);
  const site = a.siteIssues.map((i) => i.what).join("\n");
  assert.match(site, /2 pages share the title/);
  assert.match(site, /1 broken internal link/);
  assert.equal(a.pages.find((p) => p.url.endsWith("/a"))?.inSitemap, false);
});

test("trading: an idea is sized to his risk, never past his limits, and logged for the review", () => {
  const r = { account: 5000, riskPerTrade: 250, tradesPerDay: 2, dailyCap: 500 };
  const p = tradePlan({ symbol: "AMD", side: "long", entry: 150, stop: 148, setup: "ORB" }, r);
  assert.equal(p.size, 125);
  assert.equal(p.riskUsd, 250);
  assert.deepEqual(p.targets, [152, 154]);
  assert.match(p.text, /more than the \$5000 account/);
  const o = tradePlan({ symbol: "NVDA", side: "short", entry: 140, stop: 141.5, kind: "option", premium: 3.2, delta: -0.6 }, r);
  assert.equal(o.size, 2, "each contract loses ~$90 to the stop: 2 fit in $250");
  assert.match(o.text, /\+10% on the premium .* needs about a 0\.53 move in the stock down/);
  assert.throws(() => tradePlan({ symbol: "X", side: "long", entry: 10, stop: 11 }, r), /stop has to be below/);
  const log = fs.readFileSync(path.join(home, "modes", "trading", "ideas.jsonl"), "utf8").trim().split("\n");
  assert.equal(log.length, 2);
  assert.deepEqual(cleanSymbols(["$nvda", "spy", "bad symbol!", "NVDA"]), ["NVDA", "SPY"]);
});

test("trading: the market clock, the movers, and the data script's answers", async () => {
  assert.equal(marketSession(new Date("2026-12-12T15:00:00Z")), "closed", "Saturday");
  assert.equal(marketSession(new Date("2026-12-11T13:00:00Z")), "pre");
  assert.equal(marketSession(new Date("2026-12-11T15:00:00Z")), "regular");
  assert.equal(marketSession(new Date("2026-12-25T15:00:00Z")), "closed", "Christmas");
  const snap = { asof: "2026-12-11T10:30:00-05:00", session: "regular", errors: { ZZZ: "no daily data" }, symbols: { A: { last: 10, change_pct: 1, gap_pct: 0.5, rvol: 1 }, B: { last: 20, change_pct: -6, gap_pct: -5, rvol: 3, vwap: 21, vs_vwap: "below", last_at: "2026-12-11T10:29-05:00", age_min: 1 } } };
  assert.deepEqual(rankMovers(snap).map(([k]) => k), ["B", "A"]);
  assert.match(quoteLine("B", snap.symbols.B), /^B 20\.00 \(-6\.0%\) · gap -5\.0% · RVOL 3\.0 · VWAP 21\.00 \(below\)/);
  const tools = marketTools(async () => JSON.stringify(snap));
  const snapTool = tools.find((t) => t.name === "market_snapshot")!;
  const res = await (snapTool.handler as (a: unknown, e: unknown) => Promise<{ content: { text: string }[] }>)({ symbols: ["B", "ZZZ"] }, {});
  assert.match(res.content[0].text, /Market regular/);
  assert.match(res.content[0].text, /ZZZ: no daily data/);
  await assert.rejects(marketData(["snapshot", "X"], async () => JSON.stringify({ error: "missing Python package (yfinance)" })), /yfinance/);
});

test("saying the mode switches it at once, without the model", async () => {
  const { matchReflex, reflex } = await import("../reflex.js");
  const deps = { script: async () => "", shell: async () => "", running: () => [], addTimer: () => {}, now: () => new Date(), installed: () => false };
  assert.equal(matchReflex("SEO mode")?.reflex.name, "mode");
  const r = await reflex("Kai, switch to trading mode", deps);
  assert.equal(r?.text, "Trading mode.");
  assert.equal(currentMode().key, "trading");
  assert.equal(await reflex("airplane mode", deps), null, "not a mode: the model takes it");
  assert.equal((await reflex("back to normal", deps))?.text, "Everything mode.");
});
