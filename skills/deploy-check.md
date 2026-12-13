---
name: deploy-check
description: Confirm a deploy actually worked on production, not just that it built.
when: right after any merge to main or deploy, "did it deploy", "is it live"
say: deploy check, did it deploy
inline: yes
---
1. The latest production deployment: state, commit, and whether that commit is the one that was just merged.
2. Hit the real site: the home page and the page or endpoint the change touched. Check the status and that the change is actually there.
3. Runtime logs for the last few minutes (`vercel logs`, `kai as <company> ...`): new errors since the deploy?
4. Migrations: did they run, and did they finish?

One line: "Live and clean." or what's wrong with the evidence. If it broke production, go straight to the incident skill.
