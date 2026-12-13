// Trading mode's instruments. Data and arithmetic, never orders:
//   market_snapshot  price, change, gap, premarket range, VWAP, the 15-minute opening range, relative volume,
//                    prior day's high/low/close, ATR, 20/50/200-day averages, 52-week range, and how old the price is
//   market_scan      the watchlist and a list of liquid names and sector ETFs, ranked by gap and relative volume
//   market_news      headlines and the next earnings date for a symbol
//   trade_plan       sizes an idea to his risk per trade (shares, or option contracts from the premium and delta),
//                    gives 1R/2R and the +10% option target, checks it against his daily limits, and logs the idea
//                    so the after-close review can grade it
//   market_watchlist what's on the watchlist
// The numbers come from mac/market.py (yfinance, the same Python the options-picks engine uses). Kai never places,
// changes or cancels an order; Krishna places every trade himself.

import { tool } from "@anthropic-ai/claude-agent-sdk";
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { z } from "zod";
import { config, paths } from "./config.js";
import { modeDir, registerContext, setBoardRows } from "./modes.js";

const run = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));
export const MARKET_PY = path.join(here, "..", "mac", "market.py");

/** The Python with yfinance and pandas: his options engine pins python3.11 for the same reason. */
export function python(): string {
  if (process.env.JARVIS_MARKET_PYTHON) return process.env.JARVIS_MARKET_PYTHON;
  for (const p of ["/usr/local/bin/python3.11", "/opt/homebrew/bin/python3.11"]) if (fs.existsSync(p)) return p;
  return "python3";
}

// ---------------------------------------------------------------- the clock

const HOLIDAYS = new Set([
  "2026-01-01", "2026-01-19", "2026-02-16", "2026-04-03", "2026-05-25", "2026-06-19", "2026-07-03", "2026-09-07", "2026-11-26", "2026-12-25",
  "2027-01-01", "2027-01-18", "2027-02-15", "2027-03-26", "2027-05-31", "2027-06-18", "2027-07-05", "2027-09-06", "2027-11-25", "2027-12-24",
]);

export type Session = "pre" | "regular" | "post" | "closed";

/** Where the US stock market is right now (Eastern time). */
export function marketSession(now = new Date()): Session {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", weekday: "short", hour12: false })
      .formatToParts(now)
      .map((x) => [x.type, x.value]),
  );
  if (p.weekday === "Sat" || p.weekday === "Sun" || HOLIDAYS.has(`${p.year}-${p.month}-${p.day}`)) return "closed";
  const m = (Number(p.hour) % 24) * 60 + Number(p.minute);
  if (m < 240) return "closed";
  if (m < 570) return "pre";
  if (m < 960) return "regular";
  if (m < 1200) return "post";
  return "closed";
}

/** Worth scouting: premarket from 8:00 through the close. */
export function marketAwake(now = new Date()): boolean {
  const s = marketSession(now);
  if (s === "regular") return true;
  if (s !== "pre") return false;
  const h = Number(new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "2-digit", hour12: false }).format(now)) % 24;
  return h >= 8;
}

// ---------------------------------------------------------------- his settings and the watchlist

export type Risk = { account: number; riskPerTrade: number; tradesPerDay: number; dailyCap: number };

export function riskSettings(): Risk {
  let c: Record<string, unknown> = {};
  try {
    c = JSON.parse(fs.readFileSync(path.join(paths.workspace, "trading", "config.json"), "utf8")) as Record<string, unknown>;
  } catch {
    /* defaults below */
  }
  const n = (k: string, d: number) => (typeof c[k] === "number" && (c[k] as number) > 0 ? (c[k] as number) : d);
  return { account: n("account_size", 5000), riskPerTrade: n("risk_per_trade_usd", 250), tradesPerDay: n("max_trades_per_day", 2), dailyCap: n("daily_loss_cap_usd", 500) };
}

const DEFAULT_WATCH = ["SPY", "QQQ", "IWM", "NVDA", "TSLA", "AAPL", "AMD", "META", "AMZN", "MSFT", "GOOGL", "AVGO", "PLTR", "COIN", "MSTR", "NFLX", "SMCI"];
/** Liquid names and sector ETFs the scan looks across, beyond the watchlist (he wants more than QQQ). */
export const UNIVERSE = [
  ...DEFAULT_WATCH,
  "DIA", "XLK", "XLF", "XLE", "XLV", "XLY", "XLI", "SMH", "ARKK", "TLT", "GLD", "USO",
  "ORCL", "CRM", "ADBE", "INTC", "MU", "QCOM", "ARM", "TSM", "SHOP", "UBER", "ABNB", "SNOW", "NET", "CRWD", "PANW", "DDOG",
  "JPM", "BAC", "GS", "XOM", "CVX", "LLY", "UNH", "BA", "DIS", "NKE", "WMT", "COST", "HOOD", "SOFI", "RIVN", "MARA", "RIOT",
];

const watchFile = () => path.join(modeDir("trading"), "watchlist.json");

export function watchlist(): string[] {
  try {
    const w = JSON.parse(fs.readFileSync(watchFile(), "utf8")) as string[];
    return Array.isArray(w) && w.length ? w : DEFAULT_WATCH;
  } catch {
    return DEFAULT_WATCH;
  }
}

const SYMBOL = /^[A-Z][A-Z0-9.^-]{0,9}$/;
export const cleanSymbols = (xs: string[]) => [...new Set(xs.map((s) => s.trim().toUpperCase().replace(/^\$/, "")).filter((s) => SYMBOL.test(s)))];

export function editWatchlist(add: string[] = [], remove: string[] = []): string[] {
  const rm = new Set(cleanSymbols(remove));
  const w = [...new Set([...watchlist(), ...cleanSymbols(add)])].filter((s) => !rm.has(s)).slice(0, 40);
  fs.mkdirSync(modeDir("trading"), { recursive: true });
  fs.writeFileSync(watchFile(), JSON.stringify(w));
  return w;
}

// ---------------------------------------------------------------- data

export type Quote = {
  last?: number; change_pct?: number; gap_pct?: number; prev_close?: number; prev_high?: number; prev_low?: number;
  open?: number; day_high?: number; day_low?: number; vwap?: number; vs_vwap?: string; or15_high?: number; or15_low?: number;
  pm_high?: number; pm_low?: number; pm_last?: number; pm_volume?: number; pm_volume_pct_of_avg?: number; post_last?: number;
  volume?: number; avg_volume20?: number; rvol?: number; atr14?: number; sma20?: number; sma50?: number; sma200?: number;
  vs_sma20?: string; vs_sma50?: string; vs_sma200?: string; high52?: number; low52?: number; last_at?: string; age_min?: number; session_day?: string;
};
export type Snapshot = { asof: string; session: string; symbols: Record<string, Quote>; errors: Record<string, string>; error?: string };

type Runner = (args: string[]) => Promise<string>;
const defaultRunner: Runner = async (args) => (await run(python(), [MARKET_PY, ...args], { timeout: 150_000, maxBuffer: 16 * 1024 * 1024 })).stdout;

export async function marketData<T extends { error?: string }>(args: string[], runner: Runner = defaultRunner): Promise<T> {
  let raw: string;
  try {
    raw = await runner(args);
  } catch (e) {
    const err = e as { stdout?: string; message?: string };
    raw = err.stdout ?? "";
    if (!raw.trim()) throw new Error(`The market data script didn't run (${python()}): ${String(err.message ?? e).slice(0, 200)}`);
  }
  const line = raw.trim().split("\n").filter(Boolean).pop() ?? "";
  let parsed: T;
  try {
    parsed = JSON.parse(line) as T;
  } catch {
    throw new Error(`The market data script said something unexpected: ${line.slice(0, 200)}`);
  }
  if (parsed.error) throw new Error(parsed.error);
  return parsed;
}

const f2 = (n?: number) => (n == null ? "-" : n >= 1000 ? n.toFixed(0) : n.toFixed(2));
const pct = (n?: number) => (n == null ? "-" : `${n >= 0 ? "+" : ""}${n.toFixed(1)}%`);
const vol = (n?: number) => (n == null ? "-" : n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}K` : String(n));

export function quoteLine(sym: string, q: Quote): string {
  const bits = [`${sym} ${f2(q.last)} (${pct(q.change_pct)})`];
  if (q.gap_pct != null) bits.push(`gap ${pct(q.gap_pct)}`);
  if (q.rvol != null) bits.push(`RVOL ${q.rvol.toFixed(1)}`);
  if (q.vwap != null) bits.push(`VWAP ${f2(q.vwap)} (${q.vs_vwap})`);
  if (q.or15_high != null) bits.push(`15-min range ${f2(q.or15_low)}-${f2(q.or15_high)}`);
  if (q.pm_high != null) bits.push(`premarket ${f2(q.pm_low)}-${f2(q.pm_high)} on ${vol(q.pm_volume)}${q.pm_volume_pct_of_avg != null ? ` (${q.pm_volume_pct_of_avg}% of a normal day)` : ""}`);
  bits.push(`prior day H ${f2(q.prev_high)} L ${f2(q.prev_low)} C ${f2(q.prev_close)}`);
  if (q.atr14 != null) bits.push(`ATR ${f2(q.atr14)}`);
  const trend = ["sma20", "sma50", "sma200"].map((k) => (q[`vs_${k}` as keyof Quote] ? `${q[`vs_${k}` as keyof Quote]} ${k.slice(3)}d` : "")).filter(Boolean);
  if (trend.length) bits.push(trend.join("/"));
  if (q.high52 != null) bits.push(`52w ${f2(q.low52)}-${f2(q.high52)}`);
  if (q.volume != null) bits.push(`vol ${vol(q.volume)} vs avg ${vol(q.avg_volume20)}`);
  bits.push(q.last_at ? `as of ${q.last_at.slice(11, 16)} ET${q.age_min != null && q.age_min > 20 ? ` (${q.age_min} min old)` : ""}` : "daily close");
  return bits.join(" · ");
}

/** Biggest movers with volume behind them first: |gap| (or |change|) times relative volume. */
export function rankMovers(s: Snapshot, opts: { minRvol?: number; minGap?: number } = {}): [string, Quote][] {
  return Object.entries(s.symbols)
    .filter(([, q]) => (opts.minRvol == null || (q.rvol ?? 0) >= opts.minRvol) && (opts.minGap == null || Math.abs(q.gap_pct ?? q.change_pct ?? 0) >= opts.minGap))
    .map(([k, q]) => [k, q, Math.abs(q.gap_pct ?? q.change_pct ?? 0) * Math.max(0.5, q.rvol ?? 1)] as const)
    .sort((a, b) => b[2] - a[2])
    .map(([k, q]) => [k, q]);
}

// ---------------------------------------------------------------- sizing an idea

export type PlanIn = {
  symbol: string; side: "long" | "short"; entry: number; stop: number; targets?: number[];
  kind?: "shares" | "option"; premium?: number; delta?: number; risk?: number; setup?: string; why?: string;
};

export function tradePlan(p: PlanIn, r: Risk = riskSettings()): { text: string; size: number; riskUsd: number; targets: number[] } {
  const long = p.side === "long";
  const perShare = long ? p.entry - p.stop : p.stop - p.entry;
  if (!(perShare > 0)) throw new Error(`The stop has to be ${long ? "below" : "above"} the entry for a ${p.side}.`);
  const risk = Math.min(p.risk ?? r.riskPerTrade, r.dailyCap);
  const targets = p.targets?.length ? p.targets : [1, 2].map((k) => +(p.entry + (long ? 1 : -1) * k * perShare).toFixed(2));
  const rOf = (t: number) => ((long ? t - p.entry : p.entry - t) / perShare).toFixed(1);
  const lines: string[] = [];
  let size: number;
  let riskUsd: number;
  if ((p.kind ?? "shares") === "option") {
    if (!p.premium || !p.delta) throw new Error("An option plan needs the premium and the delta.");
    const d = Math.min(1, Math.abs(p.delta));
    const lossPer = d * perShare * 100; // what one contract loses if the stock hits the stop (delta only; gamma and theta make it a little worse)
    size = Math.floor(risk / lossPer);
    riskUsd = +(size * lossPer).toFixed(0);
    const cost = size * p.premium * 100;
    const move10 = (p.premium * 0.1) / d;
    lines.push(
      `${p.symbol} ${p.side} via options: ${size} contract${size === 1 ? "" : "s"} at about $${p.premium.toFixed(2)} (≈$${cost.toFixed(0)} in premium, delta ${d.toFixed(2)}).`,
      `If ${p.symbol} hits the stop at ${p.stop}: about -$${riskUsd} (each contract ≈ -$${lossPer.toFixed(0)}). His +10% on the premium (≈$${(p.premium * 1.1).toFixed(2)}) needs about a ${move10.toFixed(2)} move in the stock${long ? " up" : " down"}, to ${(p.entry + (long ? 1 : -1) * move10).toFixed(2)}.`,
    );
    if (size === 0) lines.push(`One contract risks more than $${risk} to that stop: tighten the stop, pick a lower-delta strike, or pass.`);
  } else {
    size = Math.floor(risk / perShare);
    riskUsd = +(size * perShare).toFixed(0);
    lines.push(`${p.symbol} ${p.side}: ${size} shares at ${p.entry} (≈$${(size * p.entry).toFixed(0)}), stop ${p.stop} (${perShare.toFixed(2)} a share): -$${riskUsd} if it's hit.`);
    if (size * p.entry > r.account) lines.push(`That's more than the $${r.account} account: size down to ${Math.floor(r.account / p.entry)} shares (risk -$${(Math.floor(r.account / p.entry) * perShare).toFixed(0)}).`);
  }
  lines.push(`Targets: ${targets.map((t) => `${t} (${rOf(t)}R)`).join(", ")}.`);
  lines.push(`His limits: $${r.riskPerTrade} a trade, ${r.tradesPerDay} trades a day, stop for the day at -$${r.dailyCap}.`);
  // Kept so the after-close review can grade the idea against what the stock did.
  try {
    fs.mkdirSync(modeDir("trading"), { recursive: true });
    fs.appendFileSync(path.join(modeDir("trading"), "ideas.jsonl"), JSON.stringify({ at: new Date().toISOString(), ...p, size, riskUsd, targets }) + "\n");
  } catch {
    /* the plan still stands */
  }
  return { text: lines.join("\n"), size, riskUsd, targets };
}

/** Ideas sized today (Eastern), for the daily limit. */
export function ideasToday(now = new Date()): number {
  const day = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(now);
  try {
    return fs
      .readFileSync(path.join(modeDir("trading"), "ideas.jsonl"), "utf8")
      .split("\n")
      .filter(Boolean)
      .filter((l) => new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date(JSON.parse(l).at)) === day).length;
  } catch {
    return 0;
  }
}

registerContext("trading", () => {
  const r = riskSettings();
  const s = marketSession();
  return [
    `Market now: ${s === "pre" ? "premarket" : s === "regular" ? "open" : s === "post" ? "after hours" : "closed"} (Eastern).`,
    `His settings (trading config): account $${r.account}, risk $${r.riskPerTrade} a trade, ${r.tradesPerDay} trades a day, stop for the day at -$${r.dailyCap}. He usually takes profit around +10% on options and is happy to make more when the move is there.`,
    `Ideas sized today: ${ideasToday()}. Watchlist: ${watchlist().join(" ")}.`,
    `The options picks engine and his trade journal: ${path.join(paths.workspace, "trading")} (skills options-picks and options-review).`,
  ].join("\n");
});

// ---------------------------------------------------------------- tools

type Result = { content: { type: "text"; text: string }[]; isError?: boolean };
const out = (t: string): Result => ({ content: [{ type: "text", text: t }] });
const fail = (e: unknown): Result => ({ content: [{ type: "text", text: `Error: ${e instanceof Error ? e.message : String(e)}` }], isError: true });

function boardFrom(s: Snapshot, symbols: string[]): void {
  const rows = symbols
    .filter((k) => s.symbols[k])
    .slice(0, 6)
    .map((k) => {
      const q = s.symbols[k];
      return { key: `q:${k}`, text: `${k} ${f2(q.last)} ${pct(q.change_pct)}`, sub: [q.rvol != null ? `RVOL ${q.rvol.toFixed(1)}` : "", q.vwap != null ? `${q.vs_vwap} VWAP` : "", q.gap_pct != null ? `gap ${pct(q.gap_pct)}` : ""].filter(Boolean).join(" · ") || undefined, tone: ((q.change_pct ?? 0) >= 0 ? "green" : "red") as "green" | "red" };
    });
  if (rows.length) setBoardRows("trading", rows);
}

export function marketTools(runner: Runner = defaultRunner) {
  return [
    tool(
      "market_snapshot",
      "Live-ish market data for up to 25 symbols: price and change, gap, premarket high/low and volume, VWAP, the 15-minute opening range, relative volume, prior day's high/low/close, ATR, 20/50/200-day averages, 52-week range, and how old the price is. Every number in a trade idea comes from here. Without symbols: the watchlist.",
      { symbols: z.array(z.string().max(12)).max(25).optional() },
      async ({ symbols }) => {
        try {
          const syms = symbols?.length ? cleanSymbols(symbols) : watchlist();
          const s = await marketData<Snapshot>(["snapshot", ...syms], runner);
          boardFrom(s, syms);
          const lines = syms.map((k) => (s.symbols[k] ? quoteLine(k, s.symbols[k]) : `${k}: ${s.errors[k] ?? "no data"}`));
          return out(`Market ${s.session}, ${s.asof.slice(11, 16)} ET (Yahoo data, can lag a few minutes).\n${lines.join("\n")}`);
        } catch (e) {
          return fail(e);
        }
      },
    ),
    tool(
      "market_scan",
      "Where the action is: the watchlist plus about 60 liquid stocks and sector ETFs (or the symbols given), ranked by gap or move times relative volume. min_rvol and min_gap filter. Then market_news on the leaders for why they're moving.",
      { symbols: z.array(z.string().max(12)).max(80).optional(), min_rvol: z.number().min(0).max(50).optional(), min_gap: z.number().min(0).max(100).optional(), limit: z.number().int().min(1).max(30).optional() },
      async ({ symbols, min_rvol, min_gap, limit }) => {
        try {
          const syms = symbols?.length ? cleanSymbols(symbols) : [...new Set([...watchlist(), ...UNIVERSE])];
          const s = await marketData<Snapshot>(["snapshot", ...syms.slice(0, 80)], runner);
          const ranked = rankMovers(s, { minRvol: min_rvol, minGap: min_gap }).slice(0, limit ?? 12);
          if (!ranked.length) return out(`Market ${s.session}: nothing passes those filters across ${Object.keys(s.symbols).length} symbols.`);
          return out(`Market ${s.session}, ${s.asof.slice(11, 16)} ET. Top movers with volume behind them, of ${Object.keys(s.symbols).length}:\n${ranked.map(([k, q]) => quoteLine(k, q)).join("\n")}`);
        } catch (e) {
          return fail(e);
        }
      },
    ),
    tool(
      "market_news",
      "Why a stock is moving: its recent headlines (publisher and time) and the next earnings date. Check it before any idea: a move with no catalyst and thin volume isn't one.",
      { symbol: z.string().min(1).max(12) },
      async ({ symbol }) => {
        try {
          const [sym] = cleanSymbols([symbol]);
          if (!sym) throw new Error("That isn't a ticker.");
          const r = await marketData<{ symbol: string; news: { title: string; publisher?: string; time?: string; link?: string }[]; earnings: string[] | null; error?: string }>(["news", sym], runner);
          const lines = r.news.map((n) => `- ${n.time ? `${String(n.time).slice(0, 16).replace("T", " ")} ` : ""}${n.publisher ? `[${n.publisher}] ` : ""}${n.title}${n.link ? ` (${n.link})` : ""}`);
          return out(`${sym}: next earnings ${r.earnings?.join(" to ") ?? "not listed"}.\n${lines.join("\n") || "No recent headlines."}`);
        } catch (e) {
          return fail(e);
        }
      },
    ),
    tool(
      "trade_plan",
      `Size a trade idea to ${config.user}'s risk: shares (or option contracts from the premium and delta) so the loss at the stop is his risk per trade, the targets in R (1R and 2R unless given), the stock move his +10% on the premium needs, and his daily limits. Logged so the after-close review can grade it. Use it for every idea; never size in your head. It's a suggestion: he places every order himself.`,
      {
        symbol: z.string().min(1).max(12),
        side: z.enum(["long", "short"]),
        entry: z.number().positive(),
        stop: z.number().positive(),
        targets: z.array(z.number().positive()).max(4).optional(),
        kind: z.enum(["shares", "option"]).optional(),
        premium: z.number().positive().optional().describe("Option price per share, e.g. 3.20"),
        delta: z.number().min(-1).max(1).optional(),
        risk: z.number().positive().optional().describe("Dollars at the stop, if not his usual"),
        setup: z.string().max(80).optional().describe("Opening range breakout, VWAP reclaim, …"),
        why: z.string().max(300).optional(),
      },
      async (a) => {
        try {
          const [sym] = cleanSymbols([a.symbol]);
          if (!sym) throw new Error("That isn't a ticker.");
          const r = riskSettings();
          const n = ideasToday();
          const plan = tradePlan({ ...a, symbol: sym }, r);
          const over = n >= r.tradesPerDay ? `\nThat's idea ${n + 1} today; his limit is ${r.tradesPerDay} trades a day, so it replaces one, not adds to them.` : "";
          return out(`${plan.text}${over}\nA suggestion, not an order: he places it himself.`);
        } catch (e) {
          return fail(e);
        }
      },
    ),
    tool(
      "market_watchlist",
      "The trading watchlist (what market_snapshot and the market scout look at first): add or remove symbols, or just read it.",
      { add: z.array(z.string().max(12)).max(20).optional(), remove: z.array(z.string().max(12)).max(20).optional() },
      async ({ add, remove }) => {
        try {
          const w = add?.length || remove?.length ? editWatchlist(add, remove) : watchlist();
          return out(`Watchlist (${w.length}): ${w.join(" ")}`);
        } catch (e) {
          return fail(e);
        }
      },
    ),
  ];
}
