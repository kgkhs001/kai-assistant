// SEO mode's instruments. Three tools that measure instead of guessing:
//   seo_audit           fetches a page (or crawls a site's links) and checks what Google checks: status and
//                       redirects, robots.txt and noindex, the canonical, the sitemap, title and description, headings,
//                       structured data, images, links, and duplicates across pages. Each problem comes with its fix.
//   seo_speed           Core Web Vitals from Google's PageSpeed Insights: real-user numbers (CrUX) when Google has
//                       them, the lab run otherwise, and the biggest savings.
//   seo_search_console  what people actually searched and where his pages ranked: clicks, impressions, CTR and
//                       position by query or page, against the period before; striking-distance queries (5 to 20).
//                       It signs in with the same service-account key as Google Analytics (read-only scope), so
//                       nothing here can change a site.
// Every audit and Search Console look puts a row on SEO mode's board (what the notch shows for it).

import { tool } from "@anthropic-ai/claude-agent-sdk";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { companies } from "./companies.js";
import { config } from "./config.js";
import { ga4Setup, googleToken } from "./marketing.js";
import { modeDir, registerContext, setBoardRows } from "./modes.js";
import { listProjects } from "./projects.js";

const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36 KaiSEO/1.0";

// ---------------------------------------------------------------- reading a page

export type PageFacts = {
  title: string;
  description: string;
  robots: string;
  canonical: string;
  lang: string;
  viewport: boolean;
  h1: string[];
  h2: number;
  ogTitle: boolean;
  ogImage: boolean;
  schemaTypes: string[];
  schemaBroken: number;
  images: number;
  imagesNoAlt: number;
  imagesNoSize: number;
  links: string[];
  externalLinks: number;
  words: number;
  hreflang: number;
};

const decode = (s: string) =>
  s
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/\s+/g, " ")
    .trim();

/** The value of an attribute in a tag's text. */
function attr(tag: string, name: string): string {
  const m = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i").exec(tag);
  return m ? decode(m[1] ?? m[2] ?? m[3] ?? "") : "";
}

const tags = (html: string, name: string) => html.match(new RegExp(`<${name}\\b[^>]*>`, "gi")) ?? [];

function metaContent(html: string, key: string, by: "name" | "property" = "name"): string | null {
  for (const t of tags(html, "meta")) if (attr(t, by).toLowerCase() === key) return attr(t, "content");
  return null;
}

function schemaTypesOf(node: unknown, out: Set<string>): void {
  if (Array.isArray(node)) return node.forEach((n) => schemaTypesOf(n, out));
  if (!node || typeof node !== "object") return;
  const o = node as Record<string, unknown>;
  const t = o["@type"];
  if (typeof t === "string") out.add(t);
  else if (Array.isArray(t)) t.forEach((x) => typeof x === "string" && out.add(x));
  if (o["@graph"]) schemaTypesOf(o["@graph"], out);
}

/** What's on a page that search engines read. */
export function analyzeHtml(html: string, url: string): PageFacts {
  const head = html.slice(0, 400_000);
  const titleM = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(head);
  const canonicalTag = tags(head, "link").find((t) => attr(t, "rel").toLowerCase().split(/\s+/).includes("canonical"));
  const hreflang = tags(head, "link").filter((t) => attr(t, "rel").toLowerCase() === "alternate" && attr(t, "hreflang")).length;
  const types = new Set<string>();
  let broken = 0;
  for (const m of html.matchAll(/<script\b[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      schemaTypesOf(JSON.parse(m[1].trim()), types);
    } catch {
      broken++;
    }
  }
  const body = html.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>|<noscript[\s\S]*?<\/noscript>|<svg[\s\S]*?<\/svg>/gi, " ");
  const h1 = [...body.matchAll(/<h1\b[^>]*>([\s\S]*?)<\/h1>/gi)].map((m) => decode(m[1].replace(/<[^>]+>/g, " "))).filter(Boolean);
  const h2 = (body.match(/<h2\b/gi) ?? []).length;
  const imgs = tags(body, "img");
  const base = new URL(url);
  const links: string[] = [];
  let external = 0;
  for (const a of tags(body, "a")) {
    const href = attr(a, "href");
    if (!href || /^(?:#|mailto:|tel:|javascript:|sms:)/i.test(href)) continue;
    let u: URL;
    try {
      u = new URL(href, base);
    } catch {
      continue;
    }
    if (!/^https?:$/.test(u.protocol)) continue;
    u.hash = "";
    if (u.hostname.replace(/^www\./, "") === base.hostname.replace(/^www\./, "")) {
      const s = u.toString();
      if (!links.includes(s)) links.push(s);
    } else external++;
  }
  const text = decode(body.replace(/<[^>]+>/g, " "));
  return {
    title: titleM ? decode(titleM[1]) : "",
    description: metaContent(head, "description") ?? "",
    robots: [metaContent(head, "robots"), metaContent(head, "googlebot")].filter(Boolean).join(", ").toLowerCase(),
    canonical: canonicalTag ? attr(canonicalTag, "href") : "",
    lang: (/<html\b[^>]*>/i.exec(head)?.[0] ?? "").match(/\slang\s*=\s*["']?([a-zA-Z-]+)/)?.[1] ?? "",
    viewport: metaContent(head, "viewport") !== null,
    h1,
    h2,
    ogTitle: metaContent(head, "og:title", "property") !== null,
    ogImage: metaContent(head, "og:image", "property") !== null,
    schemaTypes: [...types],
    schemaBroken: broken,
    images: imgs.length,
    imagesNoAlt: imgs.filter((t) => !/\salt\s*=/i.test(t)).length,
    imagesNoSize: imgs.filter((t) => !(/\swidth\s*=/i.test(t) && /\sheight\s*=/i.test(t)) && !/\sfill\b|data-nimg="fill"/i.test(t)).length,
    links,
    externalLinks: external,
    words: text ? text.split(/\s+/).length : 0,
    hreflang,
  };
}

// ---------------------------------------------------------------- what's wrong, and the fix

export type Issue = { level: "high" | "medium" | "low"; what: string; fix: string };
export type PageCheck = { url: string; finalUrl: string; status: number; redirects: number; ms: number; bytes: number; robotsBlocked: boolean; inSitemap: boolean | null; facts: PageFacts | null };

const WEIGHT = { high: 15, medium: 6, low: 2 } as const;

/** The problems on one page, worst first, each with what to do about it. */
export function pageIssues(c: PageCheck): Issue[] {
  const out: Issue[] = [];
  const add = (level: Issue["level"], what: string, fix: string) => out.push({ level, what, fix });
  if (c.status >= 400 || c.status === 0) add("high", `It answers ${c.status || "nothing"}.`, "Fix the page or redirect it (301) to the right one, and take it out of the sitemap and internal links.");
  if (c.redirects > 1) add("medium", `${c.redirects} redirects before the page.`, "Link and list the final address directly; collapse the chain to one 301.");
  if (!c.finalUrl.startsWith("https://")) add("high", "Not served over HTTPS.", "Serve it on https and 301 http to it.");
  if (c.robotsBlocked) add("high", "robots.txt blocks it.", "Remove the Disallow rule that covers this path (unless it really should stay out of Google).");
  const f = c.facts;
  if (!f) return out;
  if (/noindex/.test(f.robots)) add("high", "The page says noindex.", "Remove the noindex robots meta tag (or the X-Robots-Tag header) if it should rank.");
  if (!f.title) add("high", "No title.", "Add a title of 50 to 60 characters: the main phrase people search, then the brand or the place.");
  else if (f.title.length > 65) add("medium", `The title is ${f.title.length} characters and gets cut off in results.`, "Shorten it to 50 to 60 characters, main phrase first.");
  else if (f.title.length < 25) add("medium", `The title is only ${f.title.length} characters ("${f.title}").`, "Lengthen it to 50 to 60 characters with the phrase and the place or what it is.");
  if (!f.description) add("medium", "No meta description.", "Add one of 140 to 160 characters that says what's here and gives a reason to click.");
  else if (f.description.length > 170) add("low", `The meta description is ${f.description.length} characters.`, "Trim it to 140 to 160 so it isn't cut off.");
  else if (f.description.length < 70) add("low", `The meta description is short (${f.description.length} characters).`, "Write 140 to 160 characters with a reason to click.");
  if (!f.h1.length) add("medium", "No H1.", "Give the page one H1 that says what it is, with the main phrase.");
  else if (f.h1.length > 1) add("low", `${f.h1.length} H1s.`, "Keep one H1; make the others H2.");
  if (!f.canonical) add("medium", "No canonical link.", "Add <link rel=\"canonical\"> pointing to this page's preferred address.");
  else {
    try {
      const canon = new URL(f.canonical, c.finalUrl);
      const here = new URL(c.finalUrl);
      const strip = (u: URL) => `${u.hostname.replace(/^www\./, "")}${u.pathname.replace(/\/$/, "")}`;
      if (strip(canon) !== strip(here)) add("medium", `The canonical points elsewhere (${canon.toString()}).`, "Point it at this page, unless this page really is a duplicate of that one.");
    } catch {
      add("medium", "The canonical isn't a valid address.", "Use the page's full https address.");
    }
  }
  if (!f.schemaTypes.length) add("medium", "No structured data.", "Add JSON-LD that matches the page: Hotel or LodgingBusiness, Campground, Organization, SoftwareApplication, FAQPage, BreadcrumbList.");
  if (f.schemaBroken) add("high", `${f.schemaBroken} structured-data block${f.schemaBroken > 1 ? "s don't" : " doesn't"} parse.`, "Fix the JSON in the ld+json script (Google's Rich Results Test shows where).");
  if (!f.viewport) add("high", "No viewport meta tag (not mobile-friendly).", 'Add <meta name="viewport" content="width=device-width, initial-scale=1">.');
  if (!f.lang) add("low", "No lang on <html>.", 'Add lang="en".');
  if (f.imagesNoAlt) add(f.imagesNoAlt > 3 ? "medium" : "low", `${f.imagesNoAlt} of ${f.images} images have no alt text.`, "Describe each image in its alt (empty alt only for decoration).");
  if (f.imagesNoSize > 2) add("low", `${f.imagesNoSize} images have no width and height.`, "Set width and height (or use next/image) so the layout doesn't shift (CLS).");
  if (f.words < 250) add("medium", `Thin page: about ${f.words} words.`, "Add what a searcher needs to decide: what it is, prices, photos, answers to the common questions.");
  if (!f.ogTitle || !f.ogImage) add("low", "Missing Open Graph title or image.", "Add og:title and og:image so shares look right.");
  if (c.inSitemap === false) add("low", "Not in the sitemap.", "Add it to the sitemap (or drop it if it shouldn't be indexed).");
  if (c.ms > 1800) add("medium", `The HTML took ${(c.ms / 1000).toFixed(1)} s to arrive.`, "Cache the page (static or ISR), check the server and the database calls behind it.");
  const order = { high: 0, medium: 1, low: 2 };
  return out.sort((a, b) => order[a.level] - order[b.level]);
}

export function scoreOf(issues: Issue[]): number {
  return Math.max(0, 100 - issues.reduce((n, i) => n + WEIGHT[i.level], 0));
}

// ---------------------------------------------------------------- robots.txt and the sitemap

type Rules = { allow: string[]; disallow: string[]; sitemaps: string[] };

/** The rules for every crawler (User-agent: *), and the sitemaps it lists. */
export function parseRobots(txt: string): Rules {
  const r: Rules = { allow: [], disallow: [], sitemaps: [] };
  let mine = false;
  let lastWasAgent = false;
  for (const raw of txt.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, "").trim();
    const m = /^([a-z-]+)\s*:\s*(.*)$/i.exec(line);
    if (!m) continue;
    const k = m[1].toLowerCase();
    const v = m[2].trim();
    if (k === "sitemap") {
      r.sitemaps.push(v);
      continue;
    }
    if (k === "user-agent") {
      mine = lastWasAgent ? mine || v === "*" : v === "*";
      lastWasAgent = true;
      continue;
    }
    lastWasAgent = false;
    if (!mine) continue;
    if (k === "disallow" && v) r.disallow.push(v);
    if (k === "allow" && v) r.allow.push(v);
  }
  return r;
}

const ruleMatch = (rule: string, p: string) => {
  const re = new RegExp(`^${rule.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\\\$$/, "$")}`);
  return re.test(p);
};

/** Google's rule: the longest matching rule wins; on a tie, allow. */
export function robotsAllows(r: Rules, pathAndQuery: string): boolean {
  let best = { len: -1, allow: true };
  for (const a of r.allow) if (ruleMatch(a, pathAndQuery) && a.length >= best.len) best = { len: a.length, allow: true };
  for (const d of r.disallow) if (ruleMatch(d, pathAndQuery) && d.length > best.len) best = { len: d.length, allow: false };
  return best.allow;
}

export function sitemapLocs(xml: string): { urls: string[]; children: string[] } {
  const locs = [...xml.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/gi)].map((m) => decode(m[1]));
  return /<sitemapindex\b/i.test(xml) ? { urls: [], children: locs } : { urls: locs, children: [] };
}

// ---------------------------------------------------------------- fetching

type Got = { status: number; finalUrl: string; redirects: number; ms: number; text: string; bytes: number };

async function get(url: string, fetchImpl: typeof fetch = fetch): Promise<Got> {
  let at = url;
  let redirects = 0;
  const t0 = Date.now();
  for (;;) {
    let res: Response;
    try {
      res = await fetchImpl(at, { redirect: "manual", headers: { "User-Agent": UA, Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8" }, signal: AbortSignal.timeout(20_000) });
    } catch {
      return { status: 0, finalUrl: at, redirects, ms: Date.now() - t0, text: "", bytes: 0 };
    }
    const loc = res.headers.get("location");
    if (res.status >= 300 && res.status < 400 && loc && redirects < 6) {
      redirects++;
      at = new URL(loc, at).toString();
      continue;
    }
    const text = await res.text().catch(() => "");
    return { status: res.status, finalUrl: at, redirects, ms: Date.now() - t0, text, bytes: Buffer.byteLength(text) };
  }
}

async function sitemapUrls(origin: string, rules: Rules, fetchImpl: typeof fetch): Promise<{ urls: Set<string>; found: string | null }> {
  const first = rules.sitemaps.length ? rules.sitemaps : [`${origin}/sitemap.xml`];
  const urls = new Set<string>();
  let found: string | null = null;
  const queue = [...first];
  let fetched = 0;
  while (queue.length && fetched < 6 && urls.size < 5000) {
    const u = queue.shift()!;
    fetched++;
    const g = await get(u, fetchImpl);
    if (g.status !== 200 || !/<(?:urlset|sitemapindex)\b/i.test(g.text)) continue;
    found ??= u;
    const s = sitemapLocs(g.text);
    s.urls.forEach((x) => urls.add(x.replace(/\/$/, "")));
    queue.push(...s.children);
  }
  return { urls, found };
}

export type Audit = { site: string; pages: (PageCheck & { issues: Issue[]; score: number })[]; siteIssues: Issue[]; score: number; robots: boolean; sitemap: string | null };

/** Audit a page, or crawl up to `pages` of the site's own links starting there. */
export async function audit(start: string, pages = 1, fetchImpl: typeof fetch = fetch): Promise<Audit> {
  const startUrl = new URL(/^https?:\/\//i.test(start) ? start : `https://${start}`);
  const origin = startUrl.origin;
  const robotsGot = await get(`${origin}/robots.txt`, fetchImpl);
  const rules = robotsGot.status === 200 ? parseRobots(robotsGot.text) : { allow: [], disallow: [], sitemaps: [] };
  const sm = await sitemapUrls(origin, rules, fetchImpl);
  const max = Math.max(1, Math.min(25, pages));
  const seen = new Set<string>([startUrl.toString()]);
  const queue = [startUrl.toString()];
  const out: Audit["pages"] = [];
  while (queue.length && out.length < max) {
    const batch = queue.splice(0, Math.min(4, max - out.length));
    const done = await Promise.all(
      batch.map(async (u) => {
        const g = await get(u, fetchImpl);
        const html = /<html|<head|<body/i.test(g.text) ? g.text : "";
        const facts = html ? analyzeHtml(html, g.finalUrl) : null;
        const p = new URL(g.finalUrl);
        const check: PageCheck = {
          url: u,
          finalUrl: g.finalUrl,
          status: g.status,
          redirects: g.redirects,
          ms: g.ms,
          bytes: g.bytes,
          robotsBlocked: !robotsAllows(rules, p.pathname + p.search),
          inSitemap: sm.found ? sm.urls.has(g.finalUrl.replace(/\/$/, "")) || sm.urls.has(u.replace(/\/$/, "")) : null,
          facts,
        };
        const issues = pageIssues(check);
        return { ...check, issues, score: scoreOf(issues) };
      }),
    );
    for (const d of done) {
      out.push(d);
      for (const l of d.facts?.links ?? []) {
        const clean = l.replace(/\?.*$/, "");
        if (seen.has(clean) || /\.(?:jpg|jpeg|png|gif|webp|svg|pdf|zip|mp4|css|js|ico|xml)$/i.test(clean)) continue;
        seen.add(clean);
        queue.push(clean);
      }
    }
  }
  const siteIssues: Issue[] = [];
  if (robotsGot.status !== 200) siteIssues.push({ level: "low", what: "No robots.txt.", fix: "Add one that allows crawling and lists the sitemap." });
  if (!sm.found) siteIssues.push({ level: "high", what: "No sitemap found (not in robots.txt, not at /sitemap.xml).", fix: "Generate sitemap.xml with every live page (Next.js: app/sitemap.ts), list it in robots.txt, and submit it in Search Console." });
  else if (!rules.sitemaps.length) siteIssues.push({ level: "low", what: "robots.txt doesn't list the sitemap.", fix: `Add "Sitemap: ${sm.found}" to robots.txt.` });
  const dup = (pick: (f: PageFacts) => string, label: string) => {
    const by = new Map<string, string[]>();
    for (const p of out) {
      const v = p.facts ? pick(p.facts) : "";
      if (v) by.set(v, [...(by.get(v) ?? []), p.finalUrl]);
    }
    for (const [v, urls] of by) if (urls.length > 1) siteIssues.push({ level: "medium", what: `${urls.length} pages share the ${label} "${v.slice(0, 70)}".`, fix: `Give each page its own ${label}: ${urls.slice(0, 3).map((u) => new URL(u).pathname).join(", ")}.` });
  };
  if (out.length > 1) {
    dup((f) => f.title, "title");
    dup((f) => f.description, "description");
  }
  const broken = out.filter((p) => p.status >= 400 || p.status === 0);
  if (broken.length && out.length > 1) siteIssues.push({ level: "high", what: `${broken.length} broken internal link${broken.length > 1 ? "s" : ""}.`, fix: `Fix or redirect: ${broken.slice(0, 4).map((p) => new URL(p.url).pathname).join(", ")}.` });
  const pageAvg = out.reduce((n, p) => n + p.score, 0) / Math.max(1, out.length);
  const score = Math.max(0, Math.round(pageAvg - siteIssues.reduce((n, i) => n + WEIGHT[i.level] / 2, 0)));
  return { site: startUrl.hostname.replace(/^www\./, ""), pages: out, siteIssues, score, robots: robotsGot.status === 200, sitemap: sm.found };
}

export function auditText(a: Audit): string {
  const lines = [`${a.site}: ${a.score}/100 over ${a.pages.length} page${a.pages.length > 1 ? "s" : ""}. robots.txt ${a.robots ? "yes" : "no"}, sitemap ${a.sitemap ?? "none"}.`];
  for (const i of a.siteIssues) lines.push(`[site ${i.level}] ${i.what} Fix: ${i.fix}`);
  for (const p of [...a.pages].sort((x, y) => x.score - y.score)) {
    const f = p.facts;
    lines.push(`\n${new URL(p.finalUrl).pathname || "/"} (${p.status}, ${p.score}/100, ${p.ms} ms${p.redirects ? `, ${p.redirects} redirect${p.redirects > 1 ? "s" : ""}` : ""})`);
    if (f) lines.push(`  title (${f.title.length}): ${f.title || "-"}\n  description (${f.description.length}): ${f.description.slice(0, 170) || "-"}\n  H1: ${f.h1.join(" | ") || "-"} · H2s ${f.h2} · words ${f.words} · schema ${f.schemaTypes.join(", ") || "none"} · images ${f.images} (no alt ${f.imagesNoAlt}) · internal links ${f.links.length}`);
    for (const i of p.issues) lines.push(`  [${i.level}] ${i.what} Fix: ${i.fix}`);
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------- Core Web Vitals (PageSpeed Insights)

type Psi = {
  loadingExperience?: { overall_category?: string; metrics?: Record<string, { percentile?: number; category?: string }> };
  lighthouseResult?: { categories?: Record<string, { score?: number | null }>; audits?: Record<string, { title?: string; displayValue?: string; numericValue?: number; score?: number | null; details?: { type?: string; overallSavingsMs?: number } }> };
};

export function speedText(url: string, strategy: string, r: Psi): { text: string; perf: number | null } {
  const cats = r.lighthouseResult?.categories ?? {};
  const pct = (k: string) => (cats[k]?.score == null ? null : Math.round((cats[k]!.score as number) * 100));
  const perf = pct("performance");
  const a = r.lighthouseResult?.audits ?? {};
  const field = r.loadingExperience?.metrics ?? {};
  const f = (k: string, unit: "ms" | "cls") => {
    const m = field[k];
    if (!m || m.percentile == null) return null;
    return unit === "cls" ? `${(m.percentile / 100).toFixed(2)} (${m.category?.toLowerCase()})` : `${(m.percentile / 1000).toFixed(m.percentile < 1000 ? 2 : 1)} s (${m.category?.toLowerCase()})`;
  };
  const lines = [`${url} on ${strategy}: performance ${perf ?? "?"}/100, SEO ${pct("seo") ?? "?"}, accessibility ${pct("accessibility") ?? "?"}, best practices ${pct("best-practices") ?? "?"}.`];
  const lcp = f("LARGEST_CONTENTFUL_PAINT_MS", "ms");
  if (lcp || field.INTERACTION_TO_NEXT_PAINT || field.CUMULATIVE_LAYOUT_SHIFT_SCORE)
    lines.push(`Real visitors (Chrome, 28 days, 75th percentile): LCP ${lcp ?? "-"}, INP ${f("INTERACTION_TO_NEXT_PAINT", "ms") ?? "-"}, CLS ${f("CUMULATIVE_LAYOUT_SHIFT_SCORE", "cls") ?? "-"}. Good is LCP under 2.5 s, INP under 0.2 s, CLS under 0.1.`);
  else lines.push("Google has no real-visitor data for this page yet (too little traffic): the lab numbers below are what there is.");
  const lab = ["largest-contentful-paint", "cumulative-layout-shift", "total-blocking-time", "first-contentful-paint", "speed-index"].map((k) => (a[k]?.displayValue ? `${a[k]!.title}: ${a[k]!.displayValue}` : "")).filter(Boolean);
  if (lab.length) lines.push(`Lab run: ${lab.join(" · ")}.`);
  const opps = Object.values(a)
    .filter((x) => x.details?.type === "opportunity" && (x.details.overallSavingsMs ?? 0) > 100)
    .sort((x, y) => (y.details?.overallSavingsMs ?? 0) - (x.details?.overallSavingsMs ?? 0))
    .slice(0, 6);
  if (opps.length) lines.push(`Biggest savings: ${opps.map((o) => `${o.title} (~${((o.details?.overallSavingsMs ?? 0) / 1000).toFixed(1)} s)`).join("; ")}.`);
  return { text: lines.join("\n"), perf };
}

// ---------------------------------------------------------------- Search Console

const GSC = "https://www.googleapis.com/webmasters/v3";
const GSC_SCOPE = "https://www.googleapis.com/auth/webmasters.readonly";

function keyEmail(): string {
  try {
    return String((JSON.parse(fs.readFileSync(ga4Setup().keyFile, "utf8")) as { client_email?: string }).client_email ?? "");
  } catch {
    return "";
  }
}

export const gscHowTo = (site: string) =>
  `Search Console doesn't let Kai see ${site} yet. In Search Console, open ${site} → Settings → Users and permissions → Add user: ${keyEmail() || "the service account's email (in the GA4 key file)"}, permission Restricted (read-only). Then ask again.`;

async function gscFetch<T>(url: string, body: unknown | undefined, fetchImpl: typeof fetch): Promise<T> {
  const token = await googleToken(GSC_SCOPE, fetchImpl);
  const res = await fetchImpl(url, {
    method: body ? "POST" : "GET",
    headers: { Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) {
    const msg = await res.text().catch(() => "");
    throw Object.assign(new Error(`Search Console said ${res.status}: ${msg.slice(0, 200)}`), { status: res.status });
  }
  return (await res.json()) as T;
}

/** Which Search Console property is this site: a domain property if Kai has one, else the URL-prefix one. */
export function pickProperty(entries: { siteUrl: string }[], site: string): string | null {
  const host = site.replace(/^https?:\/\//, "").replace(/\/.*$/, "").replace(/^www\./, "").toLowerCase();
  const urls = entries.map((e) => e.siteUrl);
  return urls.find((u) => u.toLowerCase() === `sc-domain:${host}`) ?? urls.find((u) => u.toLowerCase().replace(/^https?:\/\/(?:www\.)?/, "").replace(/\/$/, "") === host) ?? null;
}

type GscRow = { keys: string[]; clicks: number; impressions: number; ctr: number; position: number };

const day = (d: Date) => d.toISOString().slice(0, 10);

/** The two windows compared: the last `days` ending 2 days ago (Search Console lags), and the same length before. */
export function windows(days: number, now = new Date()): { cur: [string, string]; prev: [string, string] } {
  const end = new Date(now.getTime() - 2 * 86400_000);
  const start = new Date(end.getTime() - (days - 1) * 86400_000);
  const pend = new Date(start.getTime() - 86400_000);
  const pstart = new Date(pend.getTime() - (days - 1) * 86400_000);
  return { cur: [day(start), day(end)], prev: [day(pstart), day(pend)] };
}

export function gscText(site: string, dim: string, cur: GscRow[], prev: GscRow[], striking: boolean, limit: number): { text: string; clicks: number; prevClicks: number; position: number } {
  const before = new Map(prev.map((r) => [r.keys[0], r]));
  const sum = (rows: GscRow[]) => rows.reduce((n, r) => n + r.clicks, 0);
  const imps = cur.reduce((n, r) => n + r.impressions, 0);
  const avgPos = imps ? cur.reduce((n, r) => n + r.position * r.impressions, 0) / imps : 0;
  let rows = [...cur];
  if (striking) rows = rows.filter((r) => r.position >= 4.5 && r.position <= 20.5 && r.impressions >= 10).sort((a, b) => b.impressions - a.impressions);
  rows = rows.slice(0, limit);
  const pctd = (a: number, b: number) => (b ? `${a >= b ? "+" : ""}${Math.round(((a - b) / b) * 100)}%` : a ? "new" : "0");
  const lines = [
    `${site}, by ${dim}: ${sum(cur)} clicks (${pctd(sum(cur), sum(prev))} vs the period before), ${imps} impressions, average position ${avgPos.toFixed(1)}.${striking ? " Striking distance (positions 5 to 20, most impressions first): these are the fastest wins." : ""}`,
    `${dim} | clicks | impressions | CTR | position | change in position`,
  ];
  for (const r of rows) {
    const b = before.get(r.keys[0]);
    const moved = b ? b.position - r.position : null;
    lines.push(`${r.keys[0]} | ${r.clicks} | ${r.impressions} | ${(r.ctr * 100).toFixed(1)}% | ${r.position.toFixed(1)} | ${moved == null ? "new" : `${moved >= 0 ? "up" : "down"} ${Math.abs(moved).toFixed(1)}`}`);
  }
  if (!rows.length) lines.push(striking ? "Nothing in striking distance with 10+ impressions." : "No rows for this window.");
  return { text: lines.join("\n"), clicks: sum(cur), prevClicks: sum(prev), position: avgPos };
}

// ---------------------------------------------------------------- the sites, for SEO mode's context

export function seoSites(): string[] {
  const out = new Set<string>();
  for (const c of companies()) for (const s of (c as { sites?: string[] }).sites ?? []) out.add(s.replace(/\/$/, ""));
  for (const p of listProjects()) if (p.prod && /^https?:\/\//.test(p.prod) && !/localhost|vercel\.app$/.test(p.prod)) out.add(p.prod.replace(/\/$/, ""));
  try {
    const extra = JSON.parse(fs.readFileSync(path.join(modeDir("seo"), "sites.json"), "utf8")) as string[];
    for (const s of extra) if (typeof s === "string") out.add(s.replace(/\/$/, ""));
  } catch {
    /* none added */
  }
  return [...out];
}

registerContext("seo", () => {
  const sites = seoSites();
  const email = keyEmail();
  return [
    `His sites: ${sites.length ? sites.join(", ") : "none listed yet"}. Add more to ${path.join(modeDir("seo"), "sites.json")} (a JSON list) as you find them.`,
    email
      ? `Search Console signs in as ${email} (read-only). A site it can't see needs that address added as a user (Restricted) in Search Console; seo_search_console says so.`
      : "Search Console needs the Google service-account key (the GA4 key file). Until then: audits, speed and his Chrome.",
    `PageSpeed: ${process.env.PAGESPEED_API_KEY ? "with his API key" : "without a key (Google allows a little; set PAGESPEED_API_KEY in jarvis.env for more)"}.`,
  ].join("\n");
});

// ---------------------------------------------------------------- tools

type Result = { content: { type: "text"; text: string }[]; isError?: boolean };
const out = (t: string): Result => ({ content: [{ type: "text", text: t }] });
const fail = (e: unknown): Result => ({ content: [{ type: "text", text: `Error: ${e instanceof Error ? e.message : String(e)}` }], isError: true });
const toneOf = (score: number) => (score >= 85 ? "green" : score >= 65 ? "amber" : "red") as "green" | "amber" | "red";

export function seoTools(fetchImpl: typeof fetch = fetch) {
  return [
    tool(
      "seo_audit",
      `Audit a page the way Google reads it: status and redirects, robots.txt and noindex, canonical, sitemap, title, description, headings, structured data, images, links, speed of the HTML; with pages > 1 it crawls the site's own links and adds duplicates and broken links. Every problem comes with its fix and a score. Use it before and after every SEO change. Writes the site's row on SEO mode's board.`,
      { url: z.string().min(4).max(500).describe("A page or a domain"), pages: z.number().int().min(1).max(25).optional().describe("Crawl this many pages from there (default 1)") },
      async ({ url, pages }) => {
        try {
          const a = await audit(url, pages ?? 1, fetchImpl);
          const worst = [...a.siteIssues, ...a.pages.flatMap((p) => p.issues)].filter((i) => i.level !== "low").slice(0, 2);
          setBoardRows("seo", [{ key: `audit:${a.site}`, text: `${a.site}: ${a.score}/100`, sub: worst.length ? worst.map((i) => i.what).join(" ") : "No serious problems", tone: toneOf(a.score) }]);
          return out(auditText(a));
        } catch (e) {
          return fail(e);
        }
      },
    ),
    tool(
      "seo_speed",
      "Core Web Vitals for a page from Google's PageSpeed Insights: real-visitor LCP, INP and CLS when Google has them, the lab run, the Lighthouse scores (performance, SEO, accessibility), and the biggest savings. Mobile by default, since Google ranks on mobile.",
      { url: z.string().min(4).max(500), strategy: z.enum(["mobile", "desktop"]).optional() },
      async ({ url, strategy }) => {
        try {
          const u = /^https?:\/\//i.test(url) ? url : `https://${url}`;
          const q = new URLSearchParams({ url: u, strategy: strategy ?? "mobile" });
          for (const c of ["performance", "seo", "accessibility", "best-practices"]) q.append("category", c);
          if (process.env.PAGESPEED_API_KEY) q.set("key", process.env.PAGESPEED_API_KEY);
          const res = await fetchImpl(`https://www.googleapis.com/pagespeedonline/v5/runPagespeed?${q}`, { signal: AbortSignal.timeout(90_000) });
          if (res.status === 429) throw new Error("PageSpeed Insights is rate-limited without a key. A free key from Google Cloud (PageSpeed Insights API) goes in jarvis.env as PAGESPEED_API_KEY.");
          if (!res.ok) throw new Error(`PageSpeed Insights said ${res.status}: ${(await res.text()).slice(0, 200)}`);
          const r = speedText(u, strategy ?? "mobile", (await res.json()) as Psi);
          const host = new URL(u).hostname.replace(/^www\./, "");
          if (r.perf != null) setBoardRows("seo", [{ key: `speed:${host}`, text: `${host}: speed ${r.perf}/100 (${strategy ?? "mobile"})`, tone: toneOf(r.perf) }]);
          return out(r.text);
        } catch (e) {
          return fail(e);
        }
      },
    ),
    tool(
      "seo_search_console",
      `What people searched and where his pages ranked, from Google Search Console: clicks, impressions, CTR and average position by query, page, country, device or date, for the last N days against the N days before (with each row's change in position). striking: true lists the queries at positions 5 to 20 with the most impressions, the fastest wins. contains filters to queries or pages containing a phrase. Without site: the properties Kai can see. Writes the site's clicks on SEO mode's board.`,
      {
        site: z.string().max(200).optional().describe("Domain or property, e.g. gargreservations.com"),
        by: z.enum(["query", "page", "country", "device", "date"]).optional(),
        days: z.number().int().min(3).max(480).optional().describe("Default 28"),
        striking: z.boolean().optional(),
        contains: z.string().max(100).optional(),
        limit: z.number().int().min(1).max(200).optional(),
      },
      async ({ site, by, days, striking, contains, limit }) => {
        try {
          const list = await gscFetch<{ siteEntry?: { siteUrl: string; permissionLevel: string }[] }>(`${GSC}/sites`, undefined, fetchImpl);
          const entries = list.siteEntry ?? [];
          if (!site) return out(entries.length ? `Search Console properties Kai can see: ${entries.map((e) => e.siteUrl).join(", ")}.` : `Kai can't see any Search Console property yet. ${gscHowTo("each site")}`);
          const prop = pickProperty(entries, site);
          if (!prop) return out(gscHowTo(site));
          const dim = by ?? "query";
          const n = days ?? 28;
          const w = windows(n);
          const filter = contains ? [{ filters: [{ dimension: dim === "page" ? "page" : "query", operator: "contains", expression: contains }] }] : undefined;
          const ask = (range: [string, string]) =>
            gscFetch<{ rows?: GscRow[] }>(`${GSC}/sites/${encodeURIComponent(prop)}/searchAnalytics/query`, { startDate: range[0], endDate: range[1], dimensions: [dim], rowLimit: 1000, dataState: "final", ...(filter ? { dimensionFilterGroups: filter } : {}) }, fetchImpl);
          const [cur, prev] = await Promise.all([ask(w.cur), ask(w.prev)]);
          const host = site.replace(/^https?:\/\//, "").replace(/\/.*$/, "").replace(/^www\./, "");
          const r = gscText(host, dim, cur.rows ?? [], prev.rows ?? [], Boolean(striking), limit ?? (striking ? 25 : 20));
          if (!contains) {
            const change = r.prevClicks ? Math.round(((r.clicks - r.prevClicks) / r.prevClicks) * 100) : 0;
            setBoardRows("seo", [{ key: `gsc:${host}`, text: `${host}: ${r.clicks} clicks / ${n} days (${change >= 0 ? "+" : ""}${change}%)`, sub: `Average position ${r.position.toFixed(1)}`, tone: change >= 0 ? "green" : change > -15 ? "amber" : "red" }]);
          }
          return out(`${r.text}\n(${w.cur[0]} to ${w.cur[1]} against ${w.prev[0]} to ${w.prev[1]}; property ${prop})`);
        } catch (e) {
          const status = (e as { status?: number }).status;
          if (status === 403 && site) return out(gscHowTo(site));
          return fail(e);
        }
      },
    ),
  ];
}

