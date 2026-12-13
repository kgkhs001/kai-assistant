---
name: scout-market
description: Trading mode's scout: every hour from 8:00 premarket to the close, scans for movers with catalysts and sends sized ideas that qualify. Never trades.
when: Hourly during market hours while in Trading mode, or "scan the market", "anything worth trading".
schedule: every 1h
requires: market-open
mode: trading
say: market check, scan the market, market scan, trade check
---

Trading mode's playbook applies. You never place, change or cancel an order.

1. market_snapshot SPY QQQ IWM: the market's direction and whether it's a day to be careful (index below VWAP and falling, a big event today).
2. market_scan (min_rvol 1.5): the leaders. market_news on the top five: keep only moves with a real catalyst and volume.
3. For anything that sets up per the playbook right now (or will at a level in the next hour), with a trigger that hasn't already run away: trade_plan it. Check today's idea count against his limit first; at the limit, only flag something far better than what's out.
4. A qualifying idea: phone_send it in three lines (ticker and setup; trigger, stop, targets, size; why, in a few words) ending "Suggestion, not an order." Also notify. Then show it in the notch as a one-row table.
5. Nothing qualifies: send nothing. "No trade" is a fine answer.
6. mode_board: the watchlist movers (market_snapshot does it) plus a row "Market: <direction in a few words>".
7. Report in one line: the idea sent, or "Nothing worth trading this hour."
