---
name: scout-seo
description: SEO mode's scout: Search Console movements, striking-distance queries, audits and speed for his sites; fixes technical SEO in the site's repo.
when: Weekdays 9:40 while in SEO mode, or "check the rankings", "how's SEO doing".
schedule: weekdays 09:40
mode: seo
say: seo check, check seo, check the rankings, rankings check, seo audit
---

SEO mode's playbook applies. Real numbers first, fixes shipped in code, every change logged.

1. ideas_list and the mode notebook: what's been changed lately and when to re-check it.
2. Each site in SEO mode's list: seo_search_console (by query, 28 days against the 28 before) and with striking: true. Note clear movers (a query or page up or down 3+ positions, clicks ±20%).
3. seo_audit the home page and the two pages with the most impressions (pages: 10 once a week per site, to catch duplicates and broken links); seo_speed on the home page once a week.
4. Technical problems with a clear fix (missing or duplicate titles and descriptions, no canonical, broken structured data, missing sitemap entries, broken links, a heavy hero image): end your report with FIX lines, at most two: `FIX <project>: <title> :: <the change, the page, and "seo_audit the live page after deploy">`.
5. Content and authority ideas with evidence (a striking-distance query and the page to improve; a directory or citation to claim; a comparison page to write): idea_add, area growth, with the query's impressions and position.
6. mode_note what changed and the before numbers, so the next run can tell whether it worked; mode_board: each site's clicks trend and audit score.
7. Report the one or two movements that matter, as numbers. Nothing new: "Rankings steady." and stop.
