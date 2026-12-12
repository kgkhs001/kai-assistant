import assert from "node:assert/strict";
import { test } from "node:test";
import { parseTurn, speedText } from "../speed.js";

// `kai speed`: the turn lines brain.ts writes, read back.
const now = Date.parse("2026-12-10T12:00:00.000Z");
const line = (minsAgo: number, rest: string) => `${new Date(now - minsAgo * 60_000).toISOString()} ${rest}`;
const turn = (minsAgo: number, lane: string, model: string, effort: string, first: number, total: number, o: { tools?: number; cold?: boolean; words?: number; end?: string; why?: string; prep?: number } = {}) =>
  line(minsAgo, `turn voice ${lane} ${model} ${effort} prep=${o.prep ?? 120} first=${first} total=${total} tools=${o.tools ?? 0} cold=${o.cold ? 1 : 0} words=${o.words ?? 9} end=${o.end ?? "ok"} why=${(o.why ?? "default").replace(/ /g, "_")}`);

test("a turn's line reads back as it was written, and other lines aren't mistaken for one", () => {
  const t = parseTurn(turn(5, "deep", "opus", "high", 4200, 19000, { tools: 3, cold: true, words: 6, why: "engineering or a real decision" }))!;
  assert.deepEqual({ ...t, at: 0 }, { at: 0, channel: "voice", lane: "deep", model: "opus", effort: "high", prep: 120, first: 4200, total: 19000, tools: 3, cold: true, words: 6, end: "ok", why: "engineering or a real decision" });
  assert.equal(parseTurn(line(1, "turn error The model returned an error.")), null);
  assert.equal(parseTurn(line(1, "route standard sonnet medium (default)")), null);
  assert.equal(parseTurn("not a log line"), null);
});

test("the report says how long answers take by lane, what a cold start costs, and what else is slow", () => {
  const lines = [
    turn(60, "quick", "sonnet", "low", 900, 1400),
    turn(50, "quick", "sonnet", "low", 1100, 1500),
    turn(45, "standard", "sonnet", "medium", 1800, 6000, { tools: 2 }),
    turn(40, "standard", "sonnet", "medium", 2200, 4000),
    turn(35, "standard", "sonnet", "medium", 6500, 9000, { cold: true }),
    turn(30, "deep", "opus", "high", 5200, 31000, { tools: 4, words: 5, why: "engineering or a real decision" }),
    turn(20, "standard", "sonnet", "medium", -1, 800, { end: "stopped" }),
    turn(9 * 24 * 60, "deep", "opus", "high", 9000, 60000), // too old to count
    line(44, "recalled 2 notes by meaning 110ms"),
    line(39, "recalled 1 note (+2 it already has) by meaning 150ms"),
    line(33, "tts: worker ready load=11800ms"),
    line(32, "tts: stopping worker hung on a sentence"),
    line(31, "tts: stopping worker memory is tight"),
    line(29, "turn error The model returned an error: API Error: Can't reach the API"),
  ];
  const text = speedText(lines, { now });
  assert.match(text, /^7 turns in the last 7 days\. Until the first words: 2\.2 s usually, 6\.5 s for the slow one in ten\. Until done: 6\.0 s, 31\.0 s\./);
  assert.match(text, /quick \(sonnet, low\): 2 \(29%\), first words 1\.1 s \/ 1\.1 s, done 1\.5 s/);
  assert.match(text, /deep \(opus, high\): 1 \(14%\), first words 5\.2 s \/ 5\.2 s, done 31\.0 s/);
  assert.match(text, /had to start first \(1 of 6\): first words 6\.5 s, against 1\.8 s/);
  assert.match(text, /With no tools: done in 4\.0 s\. With tools \(2, 4 each usually\): 31\.0 s/);
  assert.match(text, /1 deep turn was eight words or fewer/);
  assert.match(text, /Ended in an error: 0\. Cut off by him: 1\./);
  assert.match(text, /Recall \(2\): 150 ms usually/);
  assert.match(text, /The voice model: loaded once, 11\.8 s usually, 11\.8 s at worst; stopped once for hanging on a sentence; let go once because memory was tight/);
  assert.match(text, /Turn errors in the log: 1 \(1 couldn't reach the API\)/);
  // Nothing timed yet: it says so, and still reports what the log does have.
  const before = speedText([line(44, "recalled 2 notes by meaning 210ms")], { now });
  assert.match(before, /^No turns timed in the last 7 days/);
  assert.match(before, /Recall \(1\): 210 ms/);
});
