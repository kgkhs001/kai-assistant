import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-plans-test-"));
process.env.JARVIS_HOME = home;
process.env.JARVIS_BRAIN = "mock";

const { changesSomething, shellChanges, planGuard, planOf, savePlan, carryPlan, planText, planTools } = await import("../plans.js");
const { paths } = await import("../config.js");

test("looking is free; changing waits for the plan", () => {
  for (const c of ["git log --oneline -20", "git diff main", "gh pr list --json number,title", "gh run view 123 --log-failed", "rg -n 'fee cap' src", "cat package.json | jq .scripts", "curl -s https://api.channex.io/pricing", "npm test", "npm ci", "vercel logs reservation", "psql $DB -c 'select count(*) from tenants'", `python3 ${paths.workspace}/cost.py > ${paths.workspace}/out.csv`])
    assert.ok(!shellChanges(c), `looking: ${c}`);
  for (const c of ["git commit -am fix", "git push origin HEAD", "gh pr merge 510 --squash", "gh pr create --fill", "vercel deploy --prod", "npx prisma migrate deploy", "curl -X POST https://api.stripe.com/v1/refunds", "psql $DB -c 'update tenants set plan=1'", "rm -rf build", "sed -i '' s/a/b/ src/x.ts", "echo hi > src/notes.md"])
    assert.ok(shellChanges(c), `changing: ${c}`);
  assert.ok(!changesSomething("Write", { file_path: path.join(paths.workspace, "scratch.py") }), "scratch files are free");
  assert.ok(changesSomething("Edit", { file_path: "/Users/k/.jarvis/worktrees/kanha-9/src/app.ts" }), "the code waits");
  assert.ok(!changesSomething("mcp__jarvis__pw_run", { steps: [{ do: "goto", url: "https://app.channex.io" }, { do: "snapshot" }] }), "reading a dashboard");
  assert.ok(changesSomething("mcp__jarvis__pw_run", { steps: [{ do: "goto" }, { do: "fill", target: "#price", value: "99" }] }), "typing into a site");
  assert.ok(changesSomething("mcp__jarvis__mail_send", {}) && !changesSomething("Read", { file_path: "/x" }) && !changesSomething("WebSearch", {}));
});

test("the gate opens once the task has written its plan, and a continuation carries it", async () => {
  const guard = planGuard(41).hooks[0];
  const denied = (await guard({ tool_name: "Bash", tool_input: { command: "git push" } })) as { hookSpecificOutput?: { permissionDecision: string; permissionDecisionReason: string } };
  assert.equal(denied.hookSpecificOutput?.permissionDecision, "deny");
  assert.match(denied.hookSpecificOutput!.permissionDecisionReason, /^Plan first/);
  assert.deepEqual(await guard({ tool_name: "Bash", tool_input: { command: "git log" } }), {}, "looking needs no plan");
  const [plan, step] = planTools({ background: true, taskId: 41 });
  const call = (t: unknown, a: unknown) => (t as { handler: (a: unknown, x: unknown) => Promise<{ content: { text: string }[]; isError?: boolean }> }).handler(a, {});
  const r = await call(plan, {
    goal: "Get Kanha's CI green",
    looked_at: ["the failing run logs", "ci.yml", "the last 20 commits"],
    current_state: "tsc runs out of memory at the 2 GB default heap on every job",
    options: [{ name: "Raise the heap", why: "one line, fixes all jobs" }, { name: "Split the typecheck", why: "more work, faster CI" }],
    choice: "Raise the heap now; splitting can come later",
    steps: ["Add NODE_OPTIONS to the jobs", "Push and watch CI", "Rebase the red PRs"],
    verify: "Every PR's checks pass",
  });
  assert.match(r.content[0].text, /Step 1: Add NODE_OPTIONS/);
  assert.deepEqual(await guard({ tool_name: "Bash", tool_input: { command: "git push" } }), {}, "with a plan, changes go through");
  const s = await call(step, { step: 1, note: "added to 4 jobs" });
  assert.match(s.content[0].text, /Next, step 2: Push and watch CI/);
  assert.equal(planOf(41)!.now, 1);
  carryPlan(41, 42);
  assert.equal(planOf(42)!.carried, 41);
  assert.match(planText(planOf(42)!), /\[x\] 1\. Add NODE_OPTIONS[\s\S]*\[>\] 2\. Push and watch CI/);
  assert.equal(planTools({ background: false, taskId: 9 }).length, 0, "conversation has no task plan tools");
  void savePlan;
});

test("plan mode: the plan Claude writes becomes the board's goal and steps, and approving it leaves plan mode", async () => {
  const { parsePlan, acceptPlan } = await import("../plans.js");
  const md = `# Channel manager review for Kanha

## Goal
Find the cheapest channel manager that covers Booking.com, Expedia and Airbnb for our tenants.

## What I looked at
- Kanha's Channex integration (src/lib/channex)
- Channex's pricing page

## Steps
1. List every channel manager that resells to PMSs
2. **Price** each at 12 properties and 140 rooms
3. Prototype the cheapest one's API in a branch

## Risks
- Certification time with a new provider
`;
  const p = parsePlan(md);
  assert.equal(p.goal, "Find the cheapest channel manager that covers Booking.com, Expedia and Airbnb for our tenants.");
  assert.deepEqual(p.steps, ["List every channel manager that resells to PMSs", "Price each at 12 properties and 140 rooms", "Prototype the cheapest one's API in a branch"]);
  assert.equal(p.looked.length, 2);
  const r = acceptPlan(77, { plan: md }, "auto");
  assert.equal(r.behavior, "allow");
  assert.deepEqual(r.updatedPermissions, [{ type: "setMode", mode: "auto", destination: "session" }]);
  assert.equal(planOf(77)!.steps.length, 3);
  assert.equal(planOf(77)!.goal, p.goal);
});

test("big jobs plan first; quick ones and its own routines just go", async () => {
  const { isLarge } = await import("../tasks.js");
  assert.ok(isLarge({ instructions: "Fix the booking bug", project: "kanha" }, "deep"));
  assert.ok(isLarge({ instructions: "Compare channel managers" }, "deep"));
  assert.ok(isLarge({ instructions: "x".repeat(600) }, "standard"));
  assert.ok(!isLarge({ instructions: "What's the weather in Conway?" }, "standard"));
  assert.ok(!isLarge({ instructions: "x".repeat(900), project: "kanha", origin: "auto" }, "deep"));
});
