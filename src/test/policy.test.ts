import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-policy-test-"));
process.env.JARVIS_HOME = home;
process.env.TZ = "America/New_York";

const { ensureHome, paths } = await import("../config.js");
ensureHome();
const { gate, movesMoney, deletesData, runnable, majorChange, autoModeConfig, allowFromNowOn, engineSettingsFile, alwaysAsk } = await import("../policy.js");
const { gateSummary, levelAllowed } = await import("../permissions.js");

test("reading a command for what actually runs here", () => {
  assert.ok(!/sudo/.test(runnable("cat > x.sh <<'EOF'\nsudo rm -rf /\nEOF")), "a file being written is text");
  assert.ok(/sudo/.test(runnable("bash <<'EOF'\nsudo rm -rf /\nEOF")), "a script handed to a shell runs");
  assert.ok(/rm -rf/.test(runnable('sh -c "rm -rf /tmp/x"')), "sh -c runs its string");
  assert.ok(!/rm -rf/.test(runnable("docker run --rm img bash -c 'rm -rf /'")), "inside a container isn't this Mac");
  assert.ok(!/rm -rf/.test(runnable("git commit -m 'never rm -rf / again'")), "a commit message is text");
  assert.ok(/npm test/.test(runnable("cd app && npm test")), "plain commands stay");
});

test("money: live Stripe writes and a live site's payment endpoints ask; test mode and reads don't", () => {
  assert.ok(movesMoney("stripe refunds create --charge ch_123 --amount 14900 --live"));
  assert.ok(movesMoney("kai as kanha stripe payouts create --amount 500000 --live"));
  assert.ok(movesMoney("curl -s https://api.stripe.com/v1/refunds -u \"$STRIPE_SECRET_KEY:\" -d charge=ch_1"));
  assert.ok(movesMoney("curl -X POST https://gargreservations.com/api/bookings/42/refund -H 'authorization: Bearer x'"));
  assert.ok(movesMoney(`node -e "const s=require('stripe')(process.env.STRIPE_SECRET_KEY); s.refunds.create({charge:'ch_1'})"`));
  for (const ok of [
    "stripe refunds create --charge ch_123", // the CLI is in test mode unless told otherwise
    "stripe charges list --limit 5 --live",
    "curl -s https://api.stripe.com/v1/charges?limit=3 -u \"$KEY:\"",
    "curl -s https://api.stripe.com/v1/refunds -u sk_test_abc123: -d charge=ch_1",
    "curl -X POST http://localhost:3000/api/bookings/42/refund",
    "curl -X POST https://reservation-git-fix-ggcweb.vercel.app/api/bookings/42/refund",
    "git commit -m 'stripe refunds create --live in the docs'",
    "npm test -- refund",
  ]) {
    assert.equal(movesMoney(ok), null, ok);
  }
});

test("deleting data: production databases, his real folders and whole cloud resources ask; scratch and build folders don't", () => {
  assert.ok(deletesData('psql "$PROD_DATABASE_URL" -c "DELETE FROM bookings WHERE id = 7"'));
  assert.ok(deletesData("psql postgresql://u:p@db.lnqunlaucbpgjobbyqls.supabase.co:5432/postgres -c 'TRUNCATE audit_log'"));
  assert.ok(deletesData("npx prisma migrate reset --force"));
  assert.ok(deletesData("supabase db reset --linked"));
  assert.ok(deletesData("rm -rf ~/Documents/Taxes"));
  assert.ok(deletesData(`rm -rf ${os.homedir()}/Developer/companies/kanha/reservation`));
  assert.ok(deletesData("gh repo delete ggcweb/Kanha --yes"));
  assert.ok(deletesData("aws s3 rm s3://kanha-backups --recursive"));
  for (const ok of [
    "psql postgresql://postgres:postgres@localhost:5432/kanha_test -c 'DELETE FROM bookings'",
    "docker exec -i pg psql -U postgres -c 'DROP TABLE tmp'",
    "DATABASE_URL=postgresql://x@127.0.0.1/dev npx prisma migrate reset --force",
    "supabase db reset",
    "rm -rf node_modules .next",
    "rm -rf ./dist",
    `rm -rf ${paths.workspace}/kanha-129-verify`,
    `rm -rf ${paths.worktrees}/kanha-113/node_modules`,
    "rm -rf /tmp/build-cache",
    "rm notes.txt",
    "grep -r 'DELETE FROM' src/",
    "git branch -D kairo/old-branch",
  ]) {
    assert.equal(deletesData(ok, path.join(paths.worktrees, "kanha-1")), null, ok);
  }
});

test("the gate: what waits for his yes at each level", () => {
  const merge = ["Bash", { command: "gh pr merge 369 --repo ggcweb/Kanha --merge --admin" }] as const;
  const text = ["mcp__jarvis__send_imessage", { to: "+1555", text: "On my way" }] as const;
  const deploy = ["mcp__jarvis__project_deploy", { project: "merrill" }] as const;
  const refund = ["Bash", { command: "stripe refunds create --charge ch_1 --live" }] as const;
  assert.equal(gate(...merge, { level: "money" }), null);
  assert.equal(gate(...text, { level: "money" }), null);
  assert.equal(gate(...deploy, { level: "money" }), null);
  assert.equal(gate(...refund, { level: "money" })?.kind, "money");
  assert.equal(gate(...merge, { level: "ship" }), null);
  assert.equal(gate(...text, { level: "ship" })?.kind, "send");
  assert.equal(gate(...merge, { level: "careful" })?.kind, "ship");
  assert.equal(gate(...deploy, { level: "careful" })?.kind, "ship");
  assert.equal(gate(...refund, { level: "careful" })?.kind, "money");
  assert.deepEqual(alwaysAsk("money"), []);
  assert.ok(levelAllowed("money").includes("mcp__jarvis__send_imessage"));
  assert.ok(!levelAllowed("ship").includes("mcp__jarvis__send_imessage"));
  // What the question says.
  assert.equal(gateSummary(gate(...refund)!, "Bash", refund[1]), "move money: Stripe refund create, live");
  assert.match(gateSummary(gate("Bash", { command: "rm -rf ~/Documents/Taxes" })!, "Bash", {}), /^delete ~\/Documents\/Taxes and everything in it$/);
});

test("a self-repair applies itself, unless it rewrites Kai's own permission code", () => {
  assert.equal(gate("mcp__jarvis__self_apply", { id: "abc" }, { level: "money", protectedRepair: () => false }), null);
  assert.equal(gate("mcp__jarvis__self_apply", { id: "abc" }, { level: "money", protectedRepair: (id) => id === "abc" })?.kind, "self");
});

test("passing on his yes to a parked money step is itself confirmed with him; a no isn't", () => {
  const parked = () => ({ id: "p1", kind: "money", summary: "move money: Stripe refund create, live" });
  assert.equal(gate("mcp__jarvis__parked_answer", { which: "refund", yes: true }, { parked })?.kind, "money");
  assert.equal(gate("mcp__jarvis__parked_answer", { which: "refund", yes: false }, { parked }), null);
  assert.equal(gate("mcp__jarvis__parked_answer", { which: "nothing", yes: true }, { parked: () => null }), null);
});

test("major code changes are told apart from the small stuff", () => {
  assert.equal(majorChange([{ path: "src/components/rates/row.tsx", added: 12, removed: 4 }]), null);
  assert.match(majorChange([{ path: "src/a.ts", added: 300, removed: 150 }]) ?? "", /450 lines across 1 file/);
  assert.match(majorChange([{ path: "prisma/migrations/20261116_add_ach/migration.sql", added: 9, removed: 0 }]) ?? "", /database schema/);
  assert.match(majorChange([{ path: "src/lib/stripe-payments.ts", added: 70, removed: 10 }]) ?? "", /payment or sign-in code/);
  assert.equal(majorChange([{ path: "src/lib/stripe-payments.test.ts", added: 200, removed: 0 }]), null);
  assert.match(majorChange([], ["a", "b", "c", "d", "e"]) ?? "", /removes 5 files/);
});

test("the safety classifier is told which systems are his, and what his level clears", () => {
  const money = autoModeConfig("money");
  const env = money.environment.join("\n");
  assert.equal(money.environment[0], "$defaults", "his entries are added to the built-in ones, never replace them");
  assert.equal(money.allow[0], "$defaults");
  assert.match(env, /sole owner and only engineer/);
  assert.match(env, /ggcweb/);
  assert.match(env, /gargreservations\.com/);
  assert.match(env, /lnqunlaucbpgjobbyqls/);
  const allow = money.allow.join("\n");
  assert.match(allow, /Read-only access to Krishna's own production systems/);
  assert.match(allow, /Production deploys of Krishna's own projects are allowed/);
  assert.match(allow, /gh pr merge --admin/);
  assert.match(allow, /Sending messages on Krishna's behalf/);
  assert.match(allow, /Payments, refunds and other money movements are not covered/);
  const careful = autoModeConfig("careful").allow.join("\n");
  assert.match(careful, /Read-only access/);
  assert.ok(!/Production deploys/.test(careful) && !/Sending messages/.test(careful));
  assert.ok(!/Sending messages/.test(autoModeConfig("ship").allow.join("\n")));
  // No rule ever clears money or deletion.
  assert.ok(!/refunds? (is|are) allowed|deleting .* is allowed/i.test(allow));
});

test("a blocked step he allows becomes one of his own rules, and reaches the engine's settings", () => {
  allowFromNowOn("Pulling Kanha's production env with `vercel env pull` is allowed on Krishna's own systems: he approved it on Nov 16, 2026.");
  assert.match(autoModeConfig().allow.at(-1) ?? "", /vercel env pull/);
  const file = engineSettingsFile();
  const written = JSON.parse(fs.readFileSync(file, "utf8")) as { autoMode: { allow: string[]; environment: string[]; soft_deny?: string[]; hard_deny?: string[] } };
  assert.ok(written.autoMode.allow.some((r) => /vercel env pull/.test(r)));
  assert.equal(written.autoMode.soft_deny, undefined, "the built-in block rules are left exactly as they are");
  assert.equal(written.autoMode.hard_deny, undefined);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});
