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
