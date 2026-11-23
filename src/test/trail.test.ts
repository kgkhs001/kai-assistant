import assert from "node:assert/strict";
import { test } from "node:test";
import { endTrail, noteTool, resetTrails, trailFor } from "../trail.js";

test("a task's research shows as searches, pages read and steps, without repeats", () => {
  resetTrails();
  noteTool(1, "WebSearch", { query: "boutique hotel occupancy New Hampshire 2026" }, "Searching the web…");
  noteTool(1, "WebFetch", { url: "https://www.example.com/report", prompt: "x" }, "Reading example.com…");
  noteTool(1, "WebFetch", { url: "https://www.example.com/report", prompt: "y" }, "Reading example.com…");
  noteTool(1, "mcp__jarvis__desk_open", { url: "https://booking.com/x" }, "Opening booking.com…");
  noteTool(1, "Bash", { command: "ls" }, "Listing files…");
  noteTool(1, "mcp__jarvis__hud_present", { title: "Occupancy" }, "Putting it on your screen…");
  const t = trailFor(1);
  assert.deepEqual(t.map((x) => x.kind), ["search", "read", "read", "step", "draw"]);
  assert.equal(t[1].host, "example.com");
  assert.equal(t[2].host, "booking.com");
  assert.equal(t[3].text, "Listing files");
  endTrail(1);
  assert.equal(trailFor(1).length, 5, "kept a while after it ends");
  assert.equal(trailFor(2).length, 0);
});
