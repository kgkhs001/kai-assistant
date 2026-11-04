---
name: incident
description: Production is down or badly broken: stop the bleeding first, then find the cause.
when: a site is down, checkout or login broken for real users, an urgent ticket, "it's down"
---
Move fast and say little. Krishna hears the state of the world, not the process.

1. Confirm it from outside: the real URL, the real flow. Note when it started.
2. What changed? The last deploy, migrations, env changes, a provider's status page.
3. Fastest safe recovery first. If the last deploy caused it, get ready to roll back: `vercel rollback` needs Krishna's yes, so ask in one line with the reason. Don't roll a migration back without the same yes.
4. Once it's stable: root cause, a test, the real fix on a branch.
5. Write a short note in ~/Documents/Kairo with the timeline, cause and fix.

First message: "Kanha checkout down since 4:12, last deploy 4:10 is why. Roll back?" Then updates only when something changes.
