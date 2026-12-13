import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-notch-test-"));
process.env.JARVIS_HOME = home;
process.env.JARVIS_BRAIN = "claude";
const { notchState, dismissPicture } = await import("../notch.js");
const { addShow, keepImage, readImage, tidySpec } = await import("../shows.js");

const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

test("a picture or a sketch is kept and served from Kai's own store; a web image stays a link", () => {
  const src = keepImage(PNG);
  assert.match(src, /^\/api\/shows\/img\/[0-9a-f]{16}\.png$/);
  const img = readImage(src.split("/").pop()!);
  assert.equal(img?.type, "image/png");
  assert.ok(img!.bytes.length > 50);
  const file = path.join(home, "shot.jpg");
  fs.writeFileSync(file, Buffer.from(PNG.split(",")[1], "base64"));
  assert.match(keepImage(file), /\.jpg$/);
  assert.equal(keepImage("https://example.com/a.png"), "https://example.com/a.png");
  assert.throws(() => keepImage(path.join(home, "notes.txt")), /Not an image/);
  assert.equal(readImage("../../etc/passwd"), null);
  assert.equal(tidySpec({ kind: "sketch", svg: "<svg></svg>", caption: "x" }).kind, "sketch");
});

test("the notch: a new picture comes down until it's put away; the lists are always there", async () => {
  const s0 = await notchState();
  assert.equal(s0.ask, null);
  assert.equal(s0.hud, null);
  assert.equal(s0.picture, null);
  assert.ok(Array.isArray(s0.island.rows));
  const show = addShow({ title: "Check-in screen idea", spec: { kind: "sketch", svg: "<svg xmlns='http://www.w3.org/2000/svg'/>" } });
  const s1 = await notchState();
  assert.equal(s1.picture?.id, show.id);
  assert.notEqual(s1.sig, s0.sig);
  assert.equal(dismissPicture(show.id), true);
  assert.equal((await notchState()).picture, null);
  assert.equal(dismissPicture("../x"), false);
});

test("each thing comes down once, then folds up until he hovers", async () => {
  const { hudDown, DROP } = await import("../notch.js");
  const t = 1_000_000;
  const walk = (over: Partial<{ id: string; done: boolean; endedAt: number | null }>) => ({ id: "h1", seq: 1, step: null, index: 0, total: 3, paused: false, done: false, endedAt: null, ...over });
  assert.equal(hudDown("h1", walk({}), t - 90_000, t), true, "down while Kai walks him through it");
  assert.equal(hudDown("h1", walk({ done: true, endedAt: t - 1_000 }), t - 60_000, t), true, "and a moment after");
  assert.equal(hudDown("h1", walk({ done: true, endedAt: t - DROP.afterWalk - 1 }), t - 60_000, t), false, "then up");
  assert.equal(hudDown("h1", null, t - 5_000, t), true, "no walkthrough: down a little while");
  assert.equal(hudDown("h1", null, t - DROP.hud - 1, t), false);
  assert.equal(hudDown("h1", walk({ id: "other" }), t - DROP.hud - 1, t), false, "someone else's walkthrough doesn't hold it");
  assert.equal(hudDown("h1", walk({}), t - DROP.hudMax - 1, t), false, "never down for good");

  const show = addShow({ title: "Rate grid", spec: { kind: "sketch", svg: "<svg xmlns='http://www.w3.org/2000/svg'/>" } });
  const s = await notchState();
  assert.equal(s.picture?.id, show.id);
  assert.equal(s.down.picture, true, "a new picture comes down");
  assert.equal(s.open, true);
});

test("the walkthrough waits for Kai's own voice: how long a sentence plays, from its WAV", async () => {
  const { wavMs, speechStarted, speechReady, voiceBusy } = await import("../walk.js");
  const rate = 24_000;
  const data = Buffer.alloc(rate * 2 * 2); // 2 s of 16-bit mono
  const h = Buffer.alloc(44);
  h.write("RIFF", 0); h.writeUInt32LE(36 + data.length, 4); h.write("WAVE", 8); h.write("fmt ", 12); h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
  h.write("data", 36); h.writeUInt32LE(data.length, 40);
  assert.equal(wavMs(Buffer.concat([h, data])), 2000);
  assert.equal(wavMs(Buffer.from("nope")), 0);
  assert.equal(voiceBusy(), false);
  speechStarted();
  assert.equal(voiceBusy(), true, "while the sentence is being made");
  speechReady(2000);
  assert.equal(voiceBusy(), true, "and while it plays");
  assert.equal(voiceBusy(Date.now() + 2500), false, "then quiet");
});

test("a one-line card comes up silently; a picture with parts is walked through, skipping what the reply just said", async () => {
  const { worthWalking, alreadySaid, speechStarted, speechReady } = await import("../walk.js");
  const card = { title: "AI-use disclosure — draft", say: "Here's the disclosure I'd post, holding it until you say go.", blocks: [{ title: "Draft", note: "Not posted yet", body: { kind: "text", text: "Drafted only." } }] };
  assert.equal(worthWalking(card as never), false, "a status card isn't walked through");
  const flow = { title: "How a booking flows", blocks: [{ title: "Flow", body: { kind: "steps", steps: [{ title: "Guest books" }, { title: "Stripe charges" }, { title: "Channex syncs" }] }, says: ["The guest books on the site.", "Stripe takes the card.", "Channex tells the OTAs."] }] };
  assert.equal(worthWalking(flow as never), true);
  speechStarted("Here's the Iteration 3 disclosure I'd post: your code, Kai only for research and outlines. Not posted yet.");
  speechReady(0);
  assert.ok(alreadySaid("Here's the Iteration 3 disclosure I'd post — your code, Kai only for research and outlines.") >= 0.6);
  assert.ok(alreadySaid("Stripe takes the card and holds it until check-in.") < 0.3);
});

test("a mode's scout queued while he's in another mode is dropped", async () => {
  const { offModeScout } = await import("../tasks.js");
  const { setMode } = await import("../modes.js");
  setMode("auto");
  assert.equal(offModeScout({ title: "the scout market run", origin: "auto" }), true);
  assert.equal(offModeScout({ title: "the scout inbox run", origin: "auto" }), false, "not a mode's scout");
  assert.equal(offModeScout({ title: "the scout market run" }), false, "he asked for it");
  setMode("trading");
  assert.equal(offModeScout({ title: "the scout market run", origin: "auto" }), false);
  setMode("auto");
});

test("nothing opens on his screen unless he asked: open, editors and activating AppleScripts are caught", async () => {
  const { opensSomething, opensFromScript } = await import("../permissions.js");
  for (const c of ["open -a TextEdit report.rtf", "open -g https://docs.google.com/x", "cd x && open .", "code .", `osascript -e 'tell application "Safari" to activate'`, `osascript -e 'open location "https://x.com"'`]) assert.ok(opensSomething(c), c);
  for (const c of ["git status", "openssl rand -hex 8", "npm run build", "cat open.txt", `osascript -e 'tell application "Music" to pause'`]) assert.ok(!opensSomething(c), c);
  assert.ok(opensFromScript('tell application "Calendar" to make new window'));
});

test("the notch's Now: what Kai is doing in the conversation and every task running", async () => {
  const s = await notchState();
  assert.ok(s.now);
  assert.equal(s.now.live, null, "nothing asked right now");
  assert.ok(Array.isArray(s.now.tasks));
  assert.equal(typeof s.now.queued, "number");
});

test("the calendar is disconnected: nothing reads it and the app isn't started", async () => {
  const { calendarEvents } = await import("../mac.js");
  assert.deepEqual(await calendarEvents(3), []);
});

test("an old report is put away after 45 minutes instead of sitting on top of the notch", async () => {
  const { addHud, presentHud, hudNow } = await import("../hud.js");
  const h = addHud({ title: "Old draft card", blocks: [{ title: "x", body: { kind: "text", text: "x" } }] } as never);
  const { getHud } = await import("../hud.js");
  (getHud(h.id) as { at: string }).at = new Date(Date.now() - 50 * 60_000).toISOString();
  await presentHud(h.id, { now: true, walk: false });
  assert.equal((await hudNow()).open, h.id);
  const s = await notchState();
  assert.equal(s.hud, null);
  assert.equal((await hudNow()).open, null);
});

test("the notch lists recent work by thread, each one opening in full", async () => {
  const { recentThreads } = await import("../notch.js");
  const s = await notchState();
  assert.ok(Array.isArray(s.threads));
  assert.deepEqual(recentThreads(), s.threads);
  for (const r of s.island.rows.filter((x) => x.group === "done")) assert.equal(typeof (r.thread ?? 0), "number");
});
