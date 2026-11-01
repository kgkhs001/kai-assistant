import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { cosine, hashEmbedder, MemoryStore } from "../memory.js";

const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-mem-")), "m.jsonl");

test("save, search, list, forget round-trip", async () => {
  const store = new MemoryStore(tmp(), hashEmbedder);
  await store.save("Krishna's campground closes for the season on October 15", ["business", "campground"]);
  await store.save("Sam prefers the 6am gym slot", ["people"]);
  await store.save("Merrill Farm Inn website deploys with rsync to SiteGround", ["mfi", "website"]);

  const hits = await store.search("when does the campground close");
  assert.equal(hits[0].text.includes("campground"), true);

  assert.equal(store.list(10).length, 3);
  assert.equal(store.list(10, "people").length, 1);

  const id = hits[0].id;
  assert.equal(store.forget(id), true);
  assert.equal(store.forget(id), false);
  assert.equal(store.list(10).length, 2);
});

test("survives a reload and skips duplicates", async () => {
  const file = tmp();
  const a = new MemoryStore(file, hashEmbedder);
  await a.save("Deploy Fridays are banned");
  await a.save("Deploy Fridays are banned");
  const b = new MemoryStore(file, hashEmbedder);
  assert.equal(b.load().length, 1);
});

test("keyword search works with no embeddings", async () => {
  const store = new MemoryStore(tmp(), async (t) => t.map(() => []));
  await store.save("The Route 16 store gets its Coca-Cola delivery on Tuesdays");
  const hits = await store.search("coca-cola delivery");
  assert.equal(hits.length, 1);
});

test("cosine basics", () => {
  assert.equal(cosine([1, 0], [1, 0]), 1);
  assert.equal(cosine([1, 0], [0, 1]), 0);
});
