import assert from "node:assert/strict";
import { test } from "node:test";

const { Fails, nextRoutes } = await import("../fallback.js");

test("ordinary editing failures get no advice", () => {
  assert.equal(nextRoutes("Edit", { file_path: "x" }, "String to replace not found", new Fails()), "");
  assert.equal(nextRoutes("Read", { file_path: "x" }, "ENOENT", new Fails()), "");
});

test("a failed web step lists the next ways in, his signed-in Chrome before the screen", () => {
  const a = nextRoutes("mcp__jarvis__pw_run", { steps: [] }, "Timeout waiting for selector", new Fails());
  assert.match(a, /pw_attach/);
  assert.ok(a.indexOf("pw_attach") < a.indexOf("desktop_"));
});

test("signed out: another way in first, a sign-in card only as the last resort", () => {
  const a = nextRoutes("Bash", { command: "vercel ls" }, "Error: 403 Forbidden: the Vercel CLI's sign-in has expired", new Fails());
  assert.match(a, /kai as <company>/);
  assert.match(a, /pw_signin/);
  assert.match(a, /deploy/);
});

test("a missing command means install it", () => {
  assert.match(nextRoutes("Bash", { command: "ffmpeg -i a.mov b.mp4" }, "bash: ffmpeg: command not found", new Fails()), /install it/);
});

test("the same way failing twice says to move on", () => {
  const f = new Fails();
  nextRoutes("mcp__jarvis__applescript", { script: "tell application \"Mail\"" }, "error -1728", f);
  assert.match(nextRoutes("mcp__jarvis__applescript", { script: "tell application \"Mail\"" }, "error -1728", f), /failed 2 times.*next route/);
});
