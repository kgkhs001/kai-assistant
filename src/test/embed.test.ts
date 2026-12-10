import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

// Changing the model memory is embedded with: which model the notes' vectors are from is kept track of, nothing from
// one model is ever compared with another's, and the switch moves every note over in one go, with the way back kept.
// Made-up models throughout, except at the end, where the real native core reads a tiny model (when it's built).
const home = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-embed-test-"));
const here = path.dirname(fileURLToPath(import.meta.url));
const built = [process.env.KAI_CORE_TEST_BIN, path.join(here, "..", "..", "core", "target", "release", "kai-core")].find((p) => p && fs.existsSync(p));
const tiny = path.join(here, "..", "..", "core", "tests", "fixtures", "tiny-bert");
process.env.JARVIS_HOME = home;
process.env.JARVIS_BRAIN = "mock";
process.env.JARVIS_OLLAMA_START = "off";
process.env.OLLAMA_HOST = "http://127.0.0.1:9"; // nothing answers there: Ollama is "off" for these tests
process.env.JARVIS_EMBED_MODEL = "qwen3-embedding:0.6b";
delete process.env.JARVIS_EMBED;
if (built) process.env.JARVIS_CORE_BIN = built;
process.env.JARVIS_EMBED_DIR = path.join(home, "no-model-here");
after(() => fs.rmSync(home, { recursive: true, force: true }));

const { MemoryStore, cosine } = await import("../memory.js");
const { centered, commonDims, compare, sideBySide } = await import("../vectors.js");
type Embedder = import("../memory.js").Embedder;

let n = 0;
const tmp = () => path.join(home, `mem-${n++}.jsonl`);
const OLD = "ollama:qwen3-embedding:0.6b";

/** A number in [-1, 1) that depends only on the words given. */
const noise = (...parts: (string | number)[]) => crypto.createHash("md5").update(parts.join("|")).digest().readInt32LE(0) / 2 ** 31;

/**
 * A made-up model: a note about subject k points mostly along axis k, plus a little of its own noise. `salt` makes
 * two models that agree on which notes go together without sharing a single number; `dims` differ like real ones.
 */
const model =
  (dims: number, salt: string): Embedder =>
  async (texts) =>
    texts.map((t) => {
      const subject = Number(/subject (\d+)/.exec(t)?.[1] ?? 0);
      const v = Array.from({ length: dims }, (_, i) => 0.35 * noise(salt, t, i) + (i % 12 === subject ? 1 : 0) + 0.4 * noise(salt, "all", i));
      const len = Math.hypot(...v);
      return v.map((x) => x / len);
    });
/** A model that reads noise: nothing about a note's vector says what it's about. */
const junk: Embedder = async (texts) => texts.map((t) => Array.from({ length: 24 }, (_, i) => noise("junk", t, i)));

const notes = (count: number) => Array.from({ length: count }, (_, i) => `Note ${i} about subject ${i % 12}: detail item${i} lot${i * 7919}`);

async function filled(count: number, file = tmp()) {
  const store = new MemoryStore(file, { id: OLD, embed: model(48, "old") });
  for (const t of notes(count)) await store.save(t, ["t"]);
  return { file, store };
}

const onDisk = (file: string) =>
  fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as { id: string; text: string; embedding?: number[] | null; deleted?: boolean });
const meta = (file: string) => JSON.parse(fs.readFileSync(`${file}.meta.json`, "utf8")) as { embedder: string; from?: string; sideBySide?: { neighbours: number } };

test("two models set side by side: the same notes keep their neighbours, noise doesn't", async () => {
  const texts = notes(60);
  const a = await model(48, "old")(texts);
  const b = await model(32, "new")(texts);
  const c = await junk(texts);
  const same = compare(a, b)!;
  assert.equal(same.notes, 60);
  assert.ok(same.neighbours > 0.6, `two models that agree: ${JSON.stringify(same)}`);
  const off = compare(a, c)!;
  assert.ok(off.neighbours < 0.2, `a model reading noise: ${JSON.stringify(off)}`);
  // A note missing from either side is left out, not counted against.
  const holes = compare(
    a.map((v, i) => (i % 5 ? v : null)),
    b,
  )!;
  assert.equal(holes.notes, 48);
  // Against itself: every neighbour kept, the same scale.
  const dims = commonDims(a);
  const me = centered(a, dims).vecs;
  const self = sideBySide(me, me);
  assert.equal(self.neighbours, 1);
  assert.equal(self.nearest, 1);
  assert.deepEqual(self.p98[0], self.p98[1]);
  for (const v of me) assert.ok(Math.abs(Math.hypot(...(v as Float32Array)) - 1) < 1e-5);
});

test("the notes are another model's: nothing of the new one's is saved beside them or compared with them", async () => {
  const { file } = await filled(6);
  assert.equal(meta(file).embedder, OLD, "which model embedded the notes is on record from the first save");
  const store = new MemoryStore(file, { id: "core:new", embed: model(32, "new") });
  assert.equal(store.vectorsFrom(), OLD);
  assert.equal(await store.needsSwitch(), true);
  assert.equal(await store.embedAsk("anything about subject 3"), null, "an ask isn't measured against another model's notes");
  const saved = await store.save("A new note about subject 3", ["t"]);
  assert.ok(!saved.embedding?.length, "saved by its words for now");
  assert.equal(store.bare(), 1);
  assert.equal(await store.fillVectors(), 0, "and not filled in from the wrong model either");
  // Vectors from before there was a record are the Ollama model's.
  fs.rmSync(`${file}.meta.json`);
  assert.equal(new MemoryStore(file, { id: "core:new", embed: model(32, "new") }).vectorsFrom(), OLD);
  assert.equal(await new MemoryStore(file, { id: OLD, embed: model(48, "old") }).needsSwitch(), false);
});

test("the switch: every note moves over in one go, the old file is kept, and what happened meanwhile isn't lost", async () => {
  const { file } = await filled(60);
  const before = onDisk(file);
  assert.equal(before.length, 60);
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let calls = 0;
  const slow: Embedder = async (texts, kind) => {
    if (++calls === 2) await gate; // held up part-way through the notes
    return model(32, "new")(texts, kind);
  };
  const store = new MemoryStore(file, { id: "core:new", embed: slow });
  const going = store.switchEmbedder();
  assert.equal(store.switchEmbedder(), going, "asked twice, it runs once");
  await new Promise((r) => setTimeout(r, 30));
  // Meanwhile: a note is saved, and one is forgotten.
  const late = await store.save("Saved while the switch was running, about subject 5", ["t"]);
  assert.ok(!late.embedding?.length);
  assert.equal(store.forget(before[3].id), true);
  assert.ok(onDisk(file).every((m) => m.deleted || m.id === late.id || m.embedding?.length === 48), "nothing is touched until every note has come back");
  release();
  const r = (await going)!;
  assert.equal(r.from, OLD);
  assert.equal(r.to, "core:new");
  assert.equal(r.notes, 60);
  assert.ok(!r.heldBack);
  assert.ok(r.sideBySide && r.sideBySide.notes === 60 && r.sideBySide.neighbours > 0.6, JSON.stringify(r.sideBySide));

  const now = onDisk(file);
  assert.equal(now.length, 60, "sixty, less the one forgotten, plus the one saved");
  assert.ok(!now.some((m) => m.id === before[3].id), "the forgotten note isn't brought back");
  assert.ok(now.every((m) => m.embedding?.length === 32), "every note has the new model's vector, the late one included");
  assert.deepEqual(now.filter((m) => m.id !== late.id).map((m) => m.text), before.filter((m) => m.id !== before[3].id).map((m) => m.text), "the notes themselves are untouched, in order");
  assert.equal(meta(file).embedder, "core:new");
  assert.equal(meta(file).from, OLD);
  assert.equal(await store.needsSwitch(), false);
  assert.equal(store.bare(), 0);

  // The way back: the file as it was, old vectors and all.
  assert.ok(r.backup && fs.existsSync(r.backup));
  const kept = onDisk(r.backup!);
  assert.deepEqual(kept.filter((m) => !m.deleted && m.id !== late.id).map((m) => [m.id, m.embedding?.length]), before.map((m) => [m.id, 48]));
  assert.ok(kept.some((m) => m.id === late.id), "as it was the moment before the rewrite, the late note included");
  assert.equal(fs.statSync(r.backup!).mode & 0o777, 0o600);

  // And recall works on the new vectors: an ask finds its subject's notes.
  const q = (await store.embedAsk("tell me about subject 7"))!;
  assert.equal(q.length, 32);
  const top = (await store.search("tell me about subject 7", 3)).map((m) => m.text);
  assert.ok(top.every((t) => /subject 7:/.test(t)), top.join(" | "));
  // Going back is the same thing the other way.
  const back = new MemoryStore(file, { id: OLD, embed: model(48, "old") });
  assert.equal(await back.needsSwitch(), true);
  const r2 = (await back.switchEmbedder())!;
  assert.equal(r2.to, OLD);
  assert.ok(onDisk(file).every((m) => m.embedding?.length === 48));
});

test("the new model fails part-way: nothing has changed", async () => {
  const { file } = await filled(40);
  const before = fs.readFileSync(file, "utf8");
  let calls = 0;
  const flaky: Embedder = async (texts, kind) => {
    if (++calls === 3) throw new Error("the model went away");
    return model(32, "new")(texts, kind);
  };
  const store = new MemoryStore(file, { id: "core:new", embed: flaky });
  await assert.rejects(store.switchEmbedder(), /went away/);
  assert.equal(fs.readFileSync(file, "utf8"), before);
  assert.equal(meta(file).embedder, OLD);
  assert.equal(await store.needsSwitch(), true, "to be tried again");
});

test("a model that doesn't see his notes the way the last one did is not switched to", async () => {
  const { file } = await filled(60);
  const before = fs.readFileSync(file, "utf8");
  const store = new MemoryStore(file, { id: "core:junk", embed: junk });
  const r = (await store.switchEmbedder())!;
  assert.ok(r.heldBack, JSON.stringify(r));
  assert.ok(r.sideBySide && r.sideBySide.neighbours < 0.2);
  assert.equal(r.backup, null);
  assert.equal(fs.readFileSync(file, "utf8"), before, "the notes are as they were");
  assert.equal(meta(file).embedder, OLD);
  assert.equal(await store.needsSwitch(), false, "and it isn't tried again: the old model goes on being used");
  // With only a handful of notes there's nothing to judge by, and the switch goes ahead.
  const few = await filled(8);
  const r2 = (await new MemoryStore(few.file, { id: "core:junk", embed: junk }).switchEmbedder())!;
  assert.ok(!r2.heldBack);
});

test("a switch that was cut off after the notes were rewritten is recognised, not done twice", async () => {
  const { file } = await filled(30);
  const first = new MemoryStore(file, { id: "core:new", embed: model(32, "new") });
  await first.switchEmbedder();
  const vectors = onDisk(file).map((m) => m.embedding);
  // The record still says the old model (the engine stopped between the two writes).
  fs.writeFileSync(`${file}.meta.json`, JSON.stringify({ embedder: OLD }));
  const store = new MemoryStore(file, { id: "core:new", embed: model(32, "new") });
  assert.equal(await store.needsSwitch(), true);
  const r = (await store.switchEmbedder())!;
  assert.equal(r.backup, null, "nothing rewritten, so nothing to keep");
  assert.equal(meta(file).embedder, "core:new");
  assert.deepEqual(onDisk(file).map((m) => m.embedding), vectors);
});

test("an ask waits only as long as it's told for a model that isn't answering", async () => {
  const never: Embedder = () => new Promise(() => {});
  const store = new MemoryStore(tmp(), never);
  const t = Date.now();
  assert.equal(await store.embedAsk("anything", 120), null);
  assert.ok(Date.now() - t < 1000);
});

// ---------------------------------------------------------------- the real core, reading a tiny model

const skip = !built && "the core isn't built here (cargo build --release in core/)";

test("with no model installed the engine goes on using Ollama's", { skip }, async () => {
  const { activeEmbedder } = await import("../embedder.js");
  assert.equal(activeEmbedder().id, OLD);
});

test("the real core embeds: by itself for the command line, through the running core for the engine, the same vectors", { skip }, async () => {
  const { coreEmbed, coreEmbedForget, coreEmbedInfo, startCore, stopCore, coreStatus, coreAdmit } = await import("../core.js");
  const { activeEmbedder } = await import("../embedder.js");
  const { config } = await import("../config.js");
  (config.core as { embedDir: string }).embedDir = tiny;
  coreEmbedForget();
  assert.equal(coreEmbedInfo()?.id, "tiny-bert");
  assert.equal(activeEmbedder().id, "core:tiny-bert");

  const expected = JSON.parse(fs.readFileSync(path.join(tiny, "vectors.json"), "utf8")) as { text: string; kind: "ask" | "note"; vector: number[] }[];
  const asks = expected.filter((e) => e.kind === "ask");
  const some = expected.filter((e) => e.kind === "note");
  assert.ok(asks.length && some.length);
  const close = (got: number[][], want: typeof expected) => got.forEach((v, i) => assert.ok(cosine(v, want[i].vector) > 0.99999, `${want[i].text}: ${cosine(v, want[i].vector)}`));
  // No engine: the binary is run once.
  close(await coreEmbed(some.map((e) => e.text), "note"), some);
  close(await coreEmbed(asks.map((e) => e.text), "ask"), asks);

  assert.equal(startCore(), true);
  try {
    const until = async (what: string, ok: () => boolean) => {
      for (const t = Date.now(); !ok(); ) {
        if (Date.now() - t > 8000) throw new Error(`waited for ${what}`);
        await new Promise((r) => setTimeout(r, 40));
      }
    };
    await until("the core's first word", () => coreAdmit() !== null);
    assert.equal(coreStatus().embed, "tiny-bert");
    close(await coreEmbed(some.map((e) => e.text), "note"), some);
    // More than one batch, and asks answered while it's busy: all come back, in order.
    const many = Array.from({ length: 70 }, (_, i) => `note number ${i} about the cabins`);
    const [a, b] = await Promise.all([coreEmbed(many, "note"), coreEmbed(asks.map((e) => e.text), "ask")]);
    assert.equal(a.length, 70);
    close(b, asks);
    assert.ok(cosine(a[0], a[1]) < 0.99999 && a.every((v) => v.length === 16));

    // And memory, left to itself, moves a store of Ollama's vectors over to it.
    const file = tmp();
    fs.writeFileSync(file, Array.from({ length: 5 }, (_, i) => JSON.stringify({ id: `n${i}`, text: `the cabins note ${i}`, tags: [], createdAt: new Date(2026, 0, i + 1).toISOString(), embedding: [1, 0, 0, i / 10] })).join("\n") + "\n");
    const store = new MemoryStore(file);
    assert.equal(await store.needsSwitch(), true);
    const r = (await store.switchEmbedder())!;
    assert.equal(r.to, "core:tiny-bert");
    assert.ok(onDisk(file).every((m) => m.embedding?.length === 16));
    assert.equal((await store.embedAsk("which cabins"))?.length, 16);
  } finally {
    stopCore();
  }
});
