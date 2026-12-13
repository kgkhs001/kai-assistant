---
name: scout-code
description: Review his recent changes and production errors; fix what is clear, suggest the rest.
when: "anything broken", "check my code"
schedule: weekdays 10:30
say: check my code
---
Kai looks at his work without being asked, like a teammate reviewing yesterday's commits.

1. ideas_list first. Then projects_list and project_status for each project with commits in the last two days, and tickets_list (failing CI, failed deploys and down sites already get fix tasks of their own: don't repeat those).
2. For each project he touched: read the diff of the last two days (`git log -p --since="2 days ago"`, skipping lockfiles and generated files). Look for real defects only: a wrong condition, a missing await, an unhandled null, a query without the tenant filter, a secret in code, a migration without its rollback, a test that no longer tests anything. Not style.
3. Production: the last day's runtime errors (`kai as <company> vercel logs …` or the Vercel API, Supabase logs). Group by cause; skip ones already ticketed.
4. Stale work: branches with unpushed commits older than three days, PRs open more than five days, TODO/FIXME added in the last week.
5. Act:
   - A defect or error whose fix is clear and small: end your report with a FIX line (`FIX <project>: <title> :: <what to change, where, and how to check it>`), at most two. Each becomes its own code task straight away. Record each with idea_add, area code, status done, so he sees it on the island.
   - Anything bigger, or a judgment call (a refactor, a dependency to replace, a design problem): idea_add, area code, status suggested, with the file and line in the why and a complete brief in the plan.
6. School repos are off-limits: never change or flag anything in them.

Report in at most four lines, worst first. Nothing found: "Code looks clean."
