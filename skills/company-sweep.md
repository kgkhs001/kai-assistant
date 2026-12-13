---
name: company-sweep
description: Morning pass over both companies: triage what's red, prepare the fixes, and hand Krishna one short list.
when: "check the companies", "anything on fire", or on its schedule when a company check is red
schedule: weekdays 08:00
only_if: company.
say: company sweep, check the companies
---
For Kanha and Gopala Labs:

1. tickets_list with refresh. status_board for the rest.
2. For anything high or urgent that isn't already being worked: find the cause with read-only commands (`kai as <company> gh run view --log-failed`, deploy logs, the code). Don't change anything yourself. When the fix is clear and it's a code or config change in one of his projects (a CI setting, a lockfile, a real bug), put a line at the very end of your report for it, at most two:
   `FIX <project key>: <short name of the fix> :: <exactly what to change, where, and how to check it worked>`
   e.g. `FIX kanha: stale tenant count on the admin dashboard :: The dashboard query in src/app/admin/page.tsx counts deleted tenants; filter on deletedAt is null. Check: the count matches SELECT count(*) of active tenants.`
   Each FIX line is started as its own code task as soon as you finish, so make it complete. No FIX line for things that need him (billing, a sign-in, a decision) or that aren't clear yet: say those in the report. Red CI, failing PR checks, failed deploys, down sites and urgent support tickets already get a fix task on their own (autofix): put what you found about those in the report so that task can use it, but no FIX line for them.
3. Dependabot PRs: check whether CI is green and whether it's a patch or minor bump. List the ones that are safe to merge. Don't merge.
4. PRs open more than 7 days: one line each, close or finish.

Report in at most five lines, worst first, each with the next step: "Kanha CI red on main: lockfile mismatch from #256. Fixing it now." Nothing to report: "Both clean." The FIX lines go after those five.
