import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-island-test-"));
process.env.JARVIS_HOME = home;
process.env.JARVIS_BRAIN = "claude";

const { addIdea, listIdeas, sameIdea, ideasText } = await import("../ideas.js");
const { island, clearRow, islandRows } = await import("../island.js");
const { appList, appServers, connectApp, appsPrompt, disconnectApp } = await import("../apps.js");

test("ideas: a near-duplicate of a recent idea is refused", () => {
  assert.ok(sameIdea("List Kanha on Capterra", "List Kanha on Capterra and GetApp"));
  assert.ok(!sameIdea("List Kanha on Capterra", "Raise TruckDay's price to $149"));
  const a = addIdea({ area: "growth", project: "kanha", title: "List Kanha on Capterra", why: "Capterra sends 30% of PMS demo requests", evidence: ["https://www.capterra.com"], plan: "Create the listing." });
  assert.ok(a.idea);
  assert.ok(addIdea({ area: "growth", title: "List Kanha on Capterra today", why: "x", evidence: [], plan: "Create the listing." }).duplicate);
  addIdea({ area: "code", project: "kanha", title: "Fixed the tenant filter in reports", why: "reports counted other hotels", evidence: [], plan: "done", status: "done" });
  assert.match(ideasText(), /Waiting for him:[\s\S]*Capterra/);
});

test("the island shows suggested ideas with Do it, and what the scouts did as done", () => {
  const rows = island().rows;
  const idea = rows.find((r) => r.group === "idea");
  assert.equal(idea?.act, "idea");
  assert.match(idea?.text ?? "", /Capterra/);
  assert.ok(rows.some((r) => r.group === "done" && /tenant filter/.test(r.text)));
  assert.equal(island().counts.idea, 1);
});

test("clearing a row hides it, and an idea cleared is set aside for good", () => {
  const idea = islandRows().find((r) => r.group === "idea")!;
  assert.equal(clearRow(idea.id), true);
  assert.equal(island().rows.some((r) => r.id === idea.id), false);
  assert.equal(listIdeas().find((i) => `idea:${i.id}` === idea.id)?.status, "dismissed");
  assert.equal(clearRow("nope"), false);
});

test("apps: nothing runs until he connects it; a connected app is in every session as app_<name>", async () => {
  assert.equal(appList().find((a) => a.name === "notion")?.ready, false);
  assert.deepEqual(Object.keys(appServers()), []);
  assert.match(appsPrompt(), /Not connected yet: .*Notion/);
  const no = await connectApp("notion");
  assert.equal(no.ok, false);
  assert.match(no.text, /notion\.so\/profile\/integrations/);
  // Write the token as connectApp would after a good check (the check needs the network).
  fs.mkdirSync(path.join(home, "secrets"), { recursive: true });
  fs.writeFileSync(path.join(home, "secrets", "notion.token"), "ntn_test\n");
  fs.writeFileSync(path.join(home, "apps.json"), JSON.stringify({ notion: { enabled: true } }));
  const s = appServers().app_notion as { type: string; command: string; env: Record<string, string> };
  assert.equal(s.type, "stdio");
  assert.equal(s.env.NOTION_TOKEN, "ntn_test");
  assert.match(appsPrompt(), /Connected apps: Notion \(mcp__app_notion__\*/);
  assert.match(disconnectApp("notion"), /off/);
  assert.deepEqual(Object.keys(appServers()), []);
  assert.match((await connectApp("myspace")).text, /don't know/);
});
