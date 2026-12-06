import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-autofix-test-"));
process.env.JARVIS_HOME = home;
process.env.JARVIS_BRAIN = "mock";

const { planFixes, chooseFixes, AUTOFIX_LIMITS } = await import("../autofix.js");

const kanha = { key: "kanha", name: "Kanha", what: "PMS", aliases: [], projects: ["kanha"], sites: ["https://gargreservations.com"] };
const clients = { key: "clients", name: "Client sites", what: "sites", aliases: [], projects: ["merrill"], sites: [], minor: true };
const t = (id: string, source: string, priority: string, title: string, status = "open", company = "kanha") => ({ id, company, source, priority, title, status, updatedAt: "2026-12-04T00:00:00Z", url: `https://x/${id}` });

test("only broken things become fixes: red checks grouped into one, features left alone", () => {
  const fixes = planFixes(
    [
      t("pr1", "pr", "high", "RV site length", "open, checks failing"),
      t("pr2", "pr", "high", "Season rates", "open, checks failing"),
      t("ci1", "ci", "high", "CI on main", "failing"),
      t("i1", "issue", "high", "Campsite map picker (KB-021)"),
      t("i2", "issue", "high", "Checkout page crashes on Safari"),
      t("s1", "support", "urgent", "Can't check guests in"),
      t("s2", "support", "normal", "Question about invoices"),
      { ...t("site1", "site", "high", "https://merrillfarminn.com is down", "fetch failed", "clients"), url: "https://merrillfarminn.com" },
    ] as never,
    [kanha, clients] as never,
  );
  const keys = fixes.map((f) => f.key);
  assert.deepEqual(keys.filter((k) => k === "kanha:ci"), ["kanha:ci"], "seven red PRs with one cause are one fix");
  assert.ok(keys.includes("i2") && !keys.includes("i1"), "a broken thing in the issues, not a feature request");
  assert.ok(keys.includes("s1") && !keys.includes("s2"), "urgent support, not a question");
  assert.ok(keys.includes("clients:site:merrillfarminn.com"));
  assert.match(fixes.find((f) => f.key === "kanha:ci")!.instructions, /RV site length[\s\S]*Season rates[\s\S]*CI on main/);
});

test("held to a budget: not while it's being worked, not twice in a day, not after three tries in a week", () => {
  const now = Date.parse("2026-12-05T15:00:00Z");
  const f = (key: string) => ({ key, title: `fix ${key}`, instructions: "x" });
  const hour = 3600_000;
  assert.deepEqual(chooseFixes([f("a")], { tries: {}, gaveUp: {} }, ["Fix A"], now), [], "already being worked");
  assert.deepEqual(chooseFixes([f("a")], { tries: { a: [new Date(now - 2 * hour).toISOString()] }, gaveUp: {} }, [], now), [], "tried two hours ago");
  assert.equal(chooseFixes([f("a")], { tries: { a: [new Date(now - 30 * hour).toISOString()] }, gaveUp: {} }, [], now).length, 1, "tried yesterday: again");
  const three = [5, 4, 3].map((d) => new Date(now - d * 24 * hour).toISOString());
  assert.deepEqual(chooseFixes([f("a")], { tries: { a: three }, gaveUp: {} }, [], now), [], "three tries this week: his now");
  const many = ["a", "b", "c", "d"].map(f);
  assert.equal(chooseFixes(many, { tries: {}, gaveUp: {} }, [], now).length, AUTOFIX_LIMITS.perTick, "a couple at a time");
});
