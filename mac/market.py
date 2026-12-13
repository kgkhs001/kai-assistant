#!/usr/bin/env python3
"""Market data for Kai's trading mode (src/market.ts). Prints one JSON object.

  market.py snapshot SYM [SYM ...]   price, change, gap, premarket, VWAP, opening range, relative volume,
                                      prior day's high/low/close, ATR, moving averages, 52-week range, freshness
  market.py news SYM                  recent headlines and the next earnings date

Data from yfinance (Yahoo). It can lag a few minutes and miss a bar; every symbol says how old its last price is.
Uses the Python that has yfinance and pandas (the options-picks engine's: /usr/local/bin/python3.11).
"""

import datetime as dt
import json
import math
import sys
from zoneinfo import ZoneInfo

ET = ZoneInfo("America/New_York")

# NYSE full-day closures.
HOLIDAYS = {
    "2026-01-01", "2026-01-19", "2026-02-16", "2026-04-03", "2026-05-25", "2026-06-19", "2026-07-03",
    "2026-09-07", "2026-11-26", "2026-12-25",
    "2027-01-01", "2027-01-18", "2027-02-15", "2027-03-26", "2027-05-31", "2027-06-18", "2027-07-05",
    "2027-09-06", "2027-11-25", "2027-12-24",
}


def session(now):
    d = now.astimezone(ET)
    if d.weekday() >= 5 or d.strftime("%Y-%m-%d") in HOLIDAYS:
        return "closed"
    m = d.hour * 60 + d.minute
    if m < 4 * 60:
        return "closed"
    if m < 9 * 60 + 30:
        return "pre"
    if m < 16 * 60:
        return "regular"
    if m < 20 * 60:
        return "post"
    return "closed"


def num(x, nd=2):
    try:
        v = float(x)
    except (TypeError, ValueError):
        return None
    if math.isnan(v) or math.isinf(v):
        return None
    return round(v, nd)


def frame(df, sym, pd):
    """One symbol's rows out of a yf.download result, whatever shape it came back in."""
    if df is None or getattr(df, "empty", True):
        return None
    if isinstance(df.columns, pd.MultiIndex):
        if sym in df.columns.get_level_values(0):
            f = df[sym]
        elif sym in df.columns.get_level_values(1):
            f = df.xs(sym, axis=1, level=1)
        else:
            return None
    else:
        f = df
    f = f.dropna(how="all")
    return None if f.empty else f


def to_et(index):
    if getattr(index, "tz", None) is None:
        return index.tz_localize("UTC").tz_convert(ET)
    return index.tz_convert(ET)


def snapshot(symbols):
    import pandas as pd
    import yfinance as yf

    now = dt.datetime.now(ET)
    today = now.date()
    out = {"asof": now.isoformat(timespec="seconds"), "session": session(now), "symbols": {}, "errors": {}}
    kw = dict(group_by="ticker", auto_adjust=False, progress=False, threads=True)
    daily = yf.download(symbols, period="1y", interval="1d", **kw)
    intra = yf.download(symbols, period="5d", interval="5m", prepost=True, **kw)

    for sym in symbols:
        try:
            d = frame(daily, sym, pd)
            if d is None or len(d) < 2:
                out["errors"][sym] = "no daily data (wrong symbol, or Yahoo didn't answer)"
                continue
            d = d.copy()
            d.index = [i.date() if hasattr(i, "date") else i for i in d.index]
            # The session these numbers are about: today if it traded (or is trading), else the last one that did.
            i = frame(intra, sym, pd)
            if i is not None:
                i = i.copy()
                i.index = to_et(i.index)
            days = sorted({t.date() for t in i.index}) if i is not None else []
            sess_day = today if today in days else (days[-1] if days else (d.index[-1] if d.index[-1] == today else None))
            # "Previous" means the day before that session, so a weekend shows Friday's move, not zero.
            done = d[[x < sess_day for x in d.index]] if sess_day else d
            if len(done) < 2:
                out["errors"][sym] = "not enough history"
                continue
            prev = done.iloc[-1]
            closes = done["Close"].astype(float)
            highs, lows = done["High"].astype(float), done["Low"].astype(float)
            prev_close = float(prev["Close"])
            tr = pd.concat([highs - lows, (highs - closes.shift()).abs(), (lows - closes.shift()).abs()], axis=1).max(axis=1)
            atr = float(tr.tail(14).mean()) if len(tr) >= 15 else None
            avg_vol = float(done["Volume"].tail(20).mean()) if len(done) >= 5 else None

            s = {
                "prev_close": num(prev_close),
                "prev_high": num(prev["High"]),
                "prev_low": num(prev["Low"]),
                "atr14": num(atr),
                "sma20": num(closes.tail(20).mean()) if len(closes) >= 20 else None,
                "sma50": num(closes.tail(50).mean()) if len(closes) >= 50 else None,
                "sma200": num(closes.tail(200).mean()) if len(closes) >= 200 else None,
                "high52": num(highs.tail(252).max()),
                "low52": num(lows.tail(252).min()),
                "avg_volume20": int(avg_vol) if avg_vol else None,
            }

            last = float(d.iloc[-1]["Close"])
            last_at = None
            if i is not None:
                bars = i[[t.date() == sess_day for t in i.index]] if sess_day else i.iloc[0:0]
                if not bars.empty:
                    mins = [t.hour * 60 + t.minute for t in bars.index]
                    pre = bars[[m < 570 for m in mins]]
                    reg = bars[[570 <= m < 960 for m in mins]]
                    post = bars[[m >= 960 for m in mins]]
                    last = float(bars.iloc[-1]["Close"])
                    last_at = bars.index[-1]
                    s["session_day"] = str(sess_day)
                    if not pre.empty:
                        s["pm_high"] = num(pre["High"].max())
                        s["pm_low"] = num(pre["Low"].min())
                        s["pm_last"] = num(pre.iloc[-1]["Close"])
                        s["pm_volume"] = int(pre["Volume"].sum())
                    if not reg.empty:
                        vol = reg["Volume"].astype(float)
                        tp = (reg["High"].astype(float) + reg["Low"].astype(float) + reg["Close"].astype(float)) / 3
                        s["open"] = num(reg.iloc[0]["Open"])
                        s["day_high"] = num(reg["High"].max())
                        s["day_low"] = num(reg["Low"].min())
                        s["volume"] = int(vol.sum())
                        s["vwap"] = num((tp * vol).sum() / vol.sum()) if vol.sum() > 0 else None
                        orb = reg.head(3)  # the first 15 minutes, in 5-minute bars
                        s["or15_high"] = num(orb["High"].max())
                        s["or15_low"] = num(orb["Low"].min())
                        if avg_vol:
                            if sess_day == today and out["session"] == "regular":
                                elapsed = (now.hour * 60 + now.minute - 570) / 390
                            else:
                                elapsed = 1.0
                            s["rvol"] = num(vol.sum() / (avg_vol * max(0.05, min(1.0, elapsed))), 2)
                    if not post.empty:
                        s["post_last"] = num(post.iloc[-1]["Close"])

            s["last"] = num(last)
            s["change_pct"] = num((last - prev_close) / prev_close * 100) if prev_close else None
            ref_open = s.get("open") or s.get("pm_last")
            s["gap_pct"] = num((ref_open - prev_close) / prev_close * 100) if ref_open and prev_close else None
            if last_at is not None:
                s["last_at"] = last_at.isoformat(timespec="minutes")
                s["age_min"] = int((now - last_at).total_seconds() // 60)
            if avg_vol and s.get("pm_volume") is not None:
                s["pm_volume_pct_of_avg"] = num(s["pm_volume"] / avg_vol * 100, 1)
            for k in ("sma20", "sma50", "sma200", "vwap"):
                if s.get(k):
                    s[f"vs_{k}"] = "above" if last >= s[k] else "below"
            out["symbols"][sym] = s
        except Exception as e:  # one bad symbol shouldn't sink the rest
            out["errors"][sym] = f"{type(e).__name__}: {e}"
    return out


def news(sym):
    import yfinance as yf

    t = yf.Ticker(sym)
    items = []
    try:
        for n in (t.news or [])[:10]:
            c = n.get("content") if isinstance(n, dict) else None
            if c:  # newer yfinance
                items.append({
                    "title": c.get("title"),
                    "publisher": (c.get("provider") or {}).get("displayName"),
                    "time": c.get("pubDate") or c.get("displayTime"),
                    "link": (c.get("canonicalUrl") or {}).get("url") or (c.get("clickThroughUrl") or {}).get("url"),
                })
            elif isinstance(n, dict):
                ts = n.get("providerPublishTime")
                items.append({
                    "title": n.get("title"),
                    "publisher": n.get("publisher"),
                    "time": dt.datetime.fromtimestamp(ts, ET).isoformat(timespec="minutes") if ts else None,
                    "link": n.get("link"),
                })
    except Exception as e:
        items.append({"title": f"(news unavailable: {type(e).__name__})"})
    earnings = None
    try:
        cal = t.calendar
        dates = cal.get("Earnings Date") if isinstance(cal, dict) else None
        if dates:
            earnings = [str(x) for x in (dates if isinstance(dates, (list, tuple)) else [dates])]
    except Exception:
        pass
    return {"symbol": sym, "news": [i for i in items if i.get("title")], "earnings": earnings}


def main():
    if len(sys.argv) < 3:
        print(json.dumps({"error": "usage: market.py snapshot SYM... | news SYM"}))
        return 2
    cmd, args = sys.argv[1], [a.upper() for a in sys.argv[2:]]
    try:
        if cmd == "snapshot":
            res = snapshot(args[:80])
        elif cmd == "news":
            res = news(args[0])
        else:
            res = {"error": f"unknown command {cmd}"}
    except ImportError as e:
        res = {"error": f"missing Python package ({e.name}). Install with: {sys.executable} -m pip install yfinance pandas"}
    except Exception as e:
        res = {"error": f"{type(e).__name__}: {e}"}
    print(json.dumps(res, default=str))
    return 0


if __name__ == "__main__":
    sys.exit(main())
