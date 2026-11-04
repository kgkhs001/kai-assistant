---
name: company-sweep
description: Morning pass over both companies: triage what's red, prepare the fixes, and hand Krishna one short list.
when: "check the companies", "anything on fire", or on its schedule when a company check is red
schedule: weekdays 08:00
only_if: company.
---
For Kanha and Gopala Labs:

1. tickets_list with refresh. status_board for the rest.
2. For anything high or urgent that isn't already being worked: find the cause with read-only commands (`kai as <company> gh run view --log-failed`, deploy logs, the code). If it's a clear code bug, ticket_work is off-limits in a background task, so describe the fix precisely in your report.
3. Dependabot PRs: check whether CI is green and whether it's a patch or minor bump. List the ones that are safe to merge. Don't merge.
4. PRs open more than 7 days: one line each, close or finish.

Report in at most five lines, worst first, each with the next step: "Kanha CI red on main: lockfile mismatch from #256. Fix is regenerating the lock." Nothing to report: "Both clean."
