import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import zlib from "node:zlib";

const { acceptedEncodings, Assets, contentHash, dutyTtl, etagMatches, frame, Hub, memo, represent, snapshot } = await import("../live.js");

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-live-test-"));

test("the fingerprint ignores the time stamp and nothing else", () => {
  const a = { at: "2026-11-21T10:00:00.000Z", name: "Kai", threads: [{ id: 1, at: "x" }] };
  const later = { ...a, at: "2026-11-21T10:00:03.000Z" };
  assert.equal(contentHash(a), contentHash(later), "only the stamp moved: same content");
  assert.notEqual(contentHash(a), contentHash({ ...a, name: "Kairo" }));
  assert.notEqual(contentHash(a), contentHash({ ...a, threads: [{ id: 1, at: "y" }] }), "an 'at' deeper down is content");
  assert.notEqual(contentHash(a, []), contentHash(later, []), "told to ignore nothing, the stamp counts");
  assert.equal(contentHash([1, 2]), contentHash([1, 2]));
  assert.notEqual(contentHash([1, 2]), contentHash([2, 1]));
  assert.match(contentHash(undefined), /^[\w-]{20}$/);
});

test("a snapshot is serialized once and carries a weak ETag of its content", () => {
  const s = snapshot({ at: "now", n: 1 }, undefined, 5, 2);
  assert.equal(s.body, '{"at":"now","n":1}', "the body keeps the stamp; only the hash leaves it out");
  assert.equal(s.etag, `W/"${s.hash}"`);
  assert.equal(snapshot({ at: "later", n: 1 }).etag, s.etag);
  assert.notEqual(snapshot({ at: "now", n: 2 }).etag, s.etag);
  assert.deepEqual([s.at, s.cost], [5, 2]);
});

test("the memo works it out once however many ask, again when stale, and at once when told", () => {
  let clock = 1000;
  let calls = 0;
  const m = memo(() => ({ at: clock, n: ++calls }), { ttl: 1000, now: () => clock });
  const first = m.get();
  for (let i = 0; i < 50; i++) assert.equal(m.get(), first, "the very same snapshot for everyone");
  assert.equal(calls, 1);
  clock += 999;
  assert.equal(m.get(), first);
  clock += 1;
  assert.equal(m.get().value.n, 2, "a second later it's worked out again");
  m.stale();
  assert.equal(m.get().value.n, 3, "he changed something: no waiting for the second to pass");
  assert.equal(calls, 3);
});

test("how long a snapshot lasts can depend on what's in it and what it cost", () => {
  let clock = 0;
  let busy = true;
  let calls = 0;
  const m = memo(
    () => {
      calls++;
      clock += 150; // working it out takes 150 ms
      return { busy };
    },
    { ttl: (s) => dutyTtl(s.value.busy ? 1000 : 3000, s.cost), now: () => clock },
  );
  assert.equal(m.get().cost, 150);
  clock += 2000;
  m.get();
  assert.equal(calls, 1, "150 ms of work is redone every 3 s, not every second");
  clock += 1000;
  busy = false;
  m.get();
  assert.equal(calls, 2);
  assert.equal(dutyTtl(1000, 2), 1000);
  assert.equal(dutyTtl(3000, 2), 3000);
  assert.equal(dutyTtl(1000, 100), 2000);
  assert.equal(dutyTtl(1000, 5000), 5000, "but never staler than five seconds");
});

test("with a pulse, the costly work is redone when something moved, and now and then regardless", () => {
  let clock = 0;
  let calls = 0;
  let doing = "reading the code";
  let pulses = 0;
  const m = memo(() => ({ n: ++calls }), { ttl: 1000, idle: 5000, pulse: () => (pulses++, doing), now: () => clock });
  m.get();
  for (clock = 100; clock < 1000; clock += 100) m.get();
  assert.deepEqual([calls, pulses], [1, 1], "inside the first second nothing is looked at, not even the pulse");
  for (clock = 1000; clock < 5000; clock += 1000) m.get();
  assert.equal(calls, 1, "four more seconds, nothing moved: still the first snapshot");
  assert.equal(pulses, 5, "only the cheap pulse was read");
  doing = "running the tests";
  clock = 4500;
  assert.equal(m.get().value.n, 2, "a task moved on: worked out again at once");
  clock = 4600;
  doing = "editing a file";
  assert.equal(m.get().value.n, 2, "but never more than once a second");
  clock = 5500;
  assert.equal(m.get().value.n, 3);
  clock = 10_499;
  assert.equal(m.get().value.n, 3);
  clock = 10_500;
  assert.equal(m.get().value.n, 4, "five quiet seconds: redone anyway, for the slow things the pulse doesn't see");
  m.stale();
  assert.equal(m.get().value.n, 5, "and at once when told something changed");
});

test("If-None-Match: weak and strong forms match, lists and * work, nothing matches nothing", () => {
  const tag = snapshot({ n: 1 }).etag;
  assert.ok(etagMatches(tag, tag));
  assert.ok(etagMatches(tag.replace(/^W\//, ""), tag), "the strong form of the same tag");
  assert.ok(etagMatches(`"other", ${tag}`, tag));
  assert.ok(etagMatches([`"other"`, tag], tag));
  assert.ok(etagMatches("*", tag));
  assert.ok(!etagMatches(undefined, tag));
  assert.ok(!etagMatches("", tag));
  assert.ok(!etagMatches('W/"something-else"', tag));
  assert.ok(!etagMatches("W/", "W/"), "an empty tag is no tag");
});

test("Accept-Encoding: brotli first, then gzip, and a q of 0 means no", () => {
  assert.deepEqual(acceptedEncodings("gzip, deflate, br, zstd"), ["br", "gzip"]);
  assert.deepEqual(acceptedEncodings("gzip, deflate"), ["gzip"]);
  assert.deepEqual(acceptedEncodings("br;q=0, gzip;q=0.5"), ["gzip"]);
  assert.deepEqual(acceptedEncodings("identity, *;q=0.1"), ["br", "gzip"]);
  assert.deepEqual(acceptedEncodings("*;q=0"), []);
  assert.deepEqual(acceptedEncodings("GZIP"), ["gzip"]);
  assert.deepEqual(acceptedEncodings(undefined), []);
  assert.deepEqual(acceptedEncodings("gzip;q=abc"), []);
});

test("a page is read once per version, compressed once, and sent in the smallest form the client takes", async () => {
  const file = path.join(dir, "page.html");
  const text = "<!doctype html>" + "<p>the same line over and over</p>\n".repeat(400);
  fs.writeFileSync(file, text);
  const assets = new Assets();
  const plain = await assets.get(file);
  assert.equal(plain.raw.toString(), text);
  assert.equal(plain.gzip, undefined, "nobody asked for it compressed yet");
  const a = await assets.get(file, { compress: true });
  assert.equal(a, plain, "the same entry, from memory");
  assert.ok(a.gzip && a.br && a.br.length < a.gzip.length && a.gzip.length < a.raw.length / 10);
  assert.equal(zlib.gunzipSync(a.gzip).toString(), text);
  assert.equal(zlib.brotliDecompressSync(a.br).toString(), text);
  const gz = a.gzip;
  assert.equal((await assets.get(file, { compress: true })).gzip, gz, "compressed once, not per request");

  assert.deepEqual(represent(a, "gzip, deflate, br"), { body: a.br, encoding: "br" });
  assert.deepEqual(represent(a, "gzip, deflate"), { body: a.gzip, encoding: "gzip" });
  assert.deepEqual(represent(a, undefined), { body: a.raw });
  assert.deepEqual(represent(a, "br;q=0"), { body: a.raw });

  // A new version on disk (an edit, a self-update): a new ETag and fresh compressed forms.
  const next = text.replace("the same line", "another line");
  fs.writeFileSync(file, next);
  fs.utimesSync(file, new Date(), new Date(Date.now() + 5000));
  const b = await assets.get(file, { compress: true });
  assert.notEqual(b.etag, a.etag);
  assert.equal(zlib.gunzipSync(b.gzip!).toString(), next);
  assert.ok(etagMatches(b.etag, b.etag) && !etagMatches(a.etag, b.etag));

  // Something that doesn't get smaller goes out as it is.
  const noise = path.join(dir, "noise.bin");
  fs.writeFileSync(noise, Buffer.from(Array.from({ length: 64 }, (_, i) => (i * 97 + 13) % 256)));
  const n = await assets.get(noise, { compress: true });
  assert.deepEqual(represent(n, "gzip, br"), { body: n.raw });
  await assert.rejects(assets.get(path.join(dir, "missing.html")));
});

/** A feed whose content the test changes by hand, counting how often it was read. */
function feed(event: string, value: unknown = 0) {
  const f = { event, value, reads: 0, read: () => (f.reads++, { hash: contentHash(f.value, []), body: JSON.stringify(f.value) }) };
  return f;
}

test("a page that connects gets the board at once, then only what changes", () => {
  const board = feed("board", { n: 1 });
  const look = feed("look", { seq: 4 });
  const hub = new Hub([board, look]);
  const got: string[] = [];
  const leave = hub.join((c) => got.push(c));
  assert.deepEqual(got, [frame("board", '{"n":1}'), frame("look", '{"seq":4}')]);
  assert.equal(frame("board", '{"n":1}'), 'event: board\ndata: {"n":1}\n\n');
  hub.check();
  hub.check();
  assert.equal(got.length, 2, "nothing changed: nothing sent");
  look.value = { seq: 5 };
  hub.check();
  assert.deepEqual(got.slice(2), [frame("look", '{"seq":5}')]);
  board.value = { n: 2 };
  hub.check();
  hub.check();
  assert.deepEqual(got.slice(3), [frame("board", '{"n":2}')]);
  leave();
  board.value = { n: 3 };
  hub.check();
  assert.equal(got.length, 4, "it hung up: nothing more");
});

test("the loop runs only while someone is connected, and each feed is read once for all of them", () => {
  const board = feed("board");
  const dash = feed("dashboard");
  const hub = new Hub([board, dash], { everyMs: 60_000 });
  assert.ok(!hub.running);
  hub.check();
  assert.equal(board.reads + dash.reads, 0, "nobody listening: nothing is even worked out");

  const a: string[] = [], b: string[] = [], d: string[] = [];
  const leaveA = hub.join((c) => a.push(c), ["board"]);
  const leaveB = hub.join((c) => b.push(c), ["board"]);
  assert.ok(hub.running);
  assert.equal(hub.size, 2);
  assert.equal(dash.reads, 0, "no page asked for the dashboard");
  const before = board.reads;
  board.value = 1;
  hub.check();
  assert.equal(board.reads, before + 1, "read once, sent to both");
  assert.deepEqual([a.at(-1), b.at(-1)], [frame("board", "1"), frame("board", "1")]);

  const leaveD = hub.join((c) => d.push(c), ["dashboard"]);
  assert.deepEqual(d, [frame("dashboard", "0")], "only what it asked for");
  leaveA();
  leaveB();
  assert.ok(hub.running, "the second page is still open");
  leaveD();
  leaveD();
  assert.ok(!hub.running);
  assert.equal(hub.size, 0);
});

test("a dead line is dropped, a feed that fails doesn't stop the others, and the line is kept warm", () => {
  let clock = 0;
  const board = feed("board");
  const bad = { event: "bad", read: (): { hash: string; body: string } => { throw new Error("couldn't read"); } };
  const hub = new Hub([bad, board], { heartbeatMs: 15_000, everyMs: 60_000, now: () => clock });
  const ok: string[] = [];
  let alive = true;
  hub.join((c) => ok.push(c));
  hub.join(() => { if (!alive) throw new Error("gone"); });
  assert.deepEqual(ok, [frame("board", "0")], "the failing feed is skipped, the board still arrives");
  assert.equal(hub.size, 2);

  clock = 14_000;
  hub.tick();
  assert.equal(ok.length, 1, "no ping yet");
  clock = 15_000;
  hub.tick();
  assert.equal(ok.at(-1), ": ping\n\n");
  hub.tick();
  assert.equal(ok.filter((c) => c === ": ping\n\n").length, 1, "one ping per 15 s, not one per round");

  alive = false;
  board.value = 1;
  hub.check();
  assert.equal(hub.size, 1, "the page whose line broke is forgotten");
  assert.equal(ok.at(-1), frame("board", "1"));

  // A line that is already dead when the page connects never starts the loop.
  const lonely = new Hub([feed("board")], { everyMs: 60_000 });
  lonely.join(() => { throw new Error("gone"); });
  assert.ok(!lonely.running);
});

test("the loop really ticks on its own, and stops when the page leaves", async () => {
  const board = feed("board", 0);
  const hub = new Hub([board], { everyMs: 5 });
  const got: string[] = [];
  const leave = hub.join((c) => got.push(c));
  board.value = 1;
  await new Promise((r) => setTimeout(r, 60));
  assert.deepEqual(got, [frame("board", "0"), frame("board", "1")]);
  leave();
  const reads = board.reads;
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(board.reads, reads, "no reads after the last page left");
});
