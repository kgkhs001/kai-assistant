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
