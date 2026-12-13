import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-hud-test-"));
process.env.JARVIS_HOME = home;
process.env.JARVIS_BRAIN = "mock";
process.env.JARVIS_PRESENCE = "off";

const { ensureHome } = await import("../config.js");
ensureHome();
const { addHud, closeHud, findHud, getHud, hudNow, pendingHud, presentHud, resetHud, tidyHud, videoThumb } = await import("../hud.js");
const { threadTools } = await import("../threadTools.js");

const tool = (name: string, ctx = {}) => threadTools(ctx).find((t) => t.name === name) as unknown as { handler: (a: Record<string, unknown>, extra?: unknown) => Promise<{ content: { text: string }[]; isError?: boolean }> };
const call = async (name: string, args: Record<string, unknown>, ctx = {}) => {
  const r = await tool(name, ctx).handler(args, {});
  return { text: r.content.map((c) => c.text).join("\n"), isError: Boolean(r.isError) };
};

const vr = {
  title: "State of VR",
  note: "Quest owns the market; Vision Pro owns the headlines.",
  blocks: [
    { title: "Headsets sold", kind: "numbers", size: "l", cites: [1, 2], items: [{ label: "Quest, all time", value: "20M" }, { label: "Vision Pro", value: "~0.5M", tone: "warn" }] },
    { title: "Launch price", kind: "bars", unit: "USD", cites: [2], items: [{ label: "Quest 3", value: 499, display: "$499" }, { label: "Vision Pro", value: 3499, display: "$3,499" }] },
    { title: "What people play", kind: "text", points: ["Social sandboxes", "Fitness", "Rhythm games"] },
    { title: "Watch", kind: "media", items: [{ title: "Quest 3 review", url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ" }] },
  ],
  sources: [
    { title: "Meta earnings call", url: "https://investor.atmeta.com/q3" },
    { title: "IDC AR/VR tracker", url: "https://www.idc.com/arvr" },
  ],
};

test("a report keeps only what it can draw and only real web links", () => {
  const t = tidyHud({
    title: "  x  ",
    blocks: [
      { title: "empty", body: { kind: "steps", items: [] } },
      { title: "ok", cites: [1, 9, 1], body: { kind: "quote", text: "hi" } },
      { title: "links", body: { kind: "media", items: [{ title: "bad", url: "file:///etc/passwd" }, { title: "local", url: "http://127.0.0.1:4141/api/hud/close" }, { title: "good", url: "https://youtu.be/abcdefghijk" }] } },
    ],
    sources: [{ title: "", url: "https://www.example.com/a" }, { title: "nope", url: "javascript:alert(1)" }],
  });
  assert.equal(t.blocks.length, 2, "the empty block is left out");
  assert.deepEqual(t.blocks[0].cites, [1], "cites point at sources that exist, once each");
  assert.equal(t.sources.length, 1);
  assert.equal(t.sources[0].title, "example.com");
  const media = t.blocks[1].body as { kind: "media"; items: { url: string; image?: string }[] };
  assert.equal(media.items.length, 1);
  assert.equal(media.items[0].image, "https://i.ytimg.com/vi/abcdefghijk/hqdefault.jpg");
  assert.equal(videoThumb("https://example.com/watch?v=abcdefghijk"), undefined);
  assert.throws(() => addHud({ title: "nothing", blocks: [{ title: "e", body: { kind: "text" } }] }));
});

test("presenting from the conversation puts it on the screen; closing gives the desktop back", async () => {
  const r = await call("hud_present", vr);
  assert.equal(r.isError, false, r.text);
  assert.match(r.text, /on his screen/);
  const now = await hudNow();
  assert.ok(now.open);
  const h = getHud(now.open!)!;
  assert.equal(h.blocks.length, 4);
  assert.equal(h.sources.length, 2);
  assert.equal((h.blocks[1].body as { kind: string }).kind, "bars");
  const before = now.seq;
  assert.equal((await call("hud_close", {})).text, "Closed.");
  const after = await hudNow();
  assert.equal(after.open, null);
  assert.ok(after.seq > before, "the voice app sees the change");
  assert.equal((await call("hud_close", {})).text, "Nothing was up.");
});

test("a block missing its content is a clear error, not a blank square", async () => {
  const r = await call("hud_present", { title: "Broken", blocks: [{ title: "Prices", kind: "bars" }] });
  assert.equal(r.isError, true);
  assert.match(r.text, /Prices/);
});

test("from a background task it waits while he's away, then goes up when he's back", async () => {
  const { setAway } = await import("../away.js");
  setAway(true);
  const r = await call("hud_present", { ...vr, title: "Cottage prices near Conway" }, { taskId: 7, background: true });
  assert.equal(r.isError, false, r.text);
  assert.match(r.text, /when he's back/);
  assert.equal((await hudNow()).open, null, "nothing takes the screen while he's out");
  assert.equal(pendingHud()?.title, "Cottage prices near Conway");
  setAway(false);
  const now = await hudNow();
  assert.equal(getHud(now.open!)?.title, "Cottage prices near Conway");
  assert.equal(pendingHud(), undefined);
  closeHud();
});

test("he can ask for any report back by name", async () => {
  assert.equal(findHud("vr")?.title, "State of VR");
  assert.equal(findHud("cottage")?.title, "Cottage prices near Conway");
  assert.equal(findHud()?.title, "Cottage prices near Conway", "no words: the newest");
  const r = await call("hud_open", { which: "the VR report" });
  assert.match(r.text, /State of VR/);
  assert.equal(getHud((await hudNow()).open!)?.title, "State of VR");
  assert.equal((await call("hud_open", { which: "zebra migration" })).isError, true);
  // Kept on disk: a restart still has them.
  resetHud();
  assert.equal(findHud("vr")?.title, "State of VR");
  assert.equal((await presentHud(findHud("vr")!.id, { now: true })), "shown");
});

test("the same report again replaces the one that's up instead of a second walkthrough", async () => {
  const { addHud, taskPresented } = await import("../hud.js");
  const blocks = [{ title: "Pick", body: { kind: "numbers" as const, items: [{ label: "Price", value: "$1,499" }] } }];
  const a = addHud({ title: "MacBook for dev work, Dec 2026", blocks, task: 961 } as never);
  const b = addHud({ title: "MacBook for dev work — Dec 2026", blocks, task: 961 } as never);
  assert.equal(b.id, a.id);
  assert.equal(b.again, true);
  const c = addHud({ title: "Something else", blocks, task: 961 } as never);
  assert.notEqual(c.id, a.id);
  assert.equal(taskPresented(961), true);
  assert.equal(taskPresented(962), false);
});
