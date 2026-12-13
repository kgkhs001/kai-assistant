---
name: code-clean
description: Weekly code hygiene across the company repos: dead branches, stale copies, dependency risk, uncommitted piles.
when: "clean up the code", "code cleanliness", "tidy the repos", or on its schedule
schedule: sun 14:00
say: clean up the code, code cleanup
---
Scope: Kanha and TruckDay, then client sites. Skip school repos entirely: nothing automated goes near graded work.

1. cleanup_run to clear finished task copies. It only removes what's already merged.
2. For each repo, read-only: merged branches still around (local and remote), branches older than 30 days with no PR, `npm audit --omit=dev` highs and criticals, TODO/FIXME added in the last week, files with over 800 lines changed recently, uncommitted file piles.
3. Standing rule: a branch that's merged gets deleted, locally and remotely. Delete the merged ones. Never delete an unmerged branch: list it.
4. Mechanical fixes only (formatter, unused imports, lint --fix) on your own branch, and only where the repo's checks pass afterwards. No refactors nobody asked for. Don't push: report the branch.
5. Save the full list to ~/Documents/Kairo/code-clean-<date>.md.

Report in three lines at most: what you cleared, the worst risk found, and what needs a decision.
