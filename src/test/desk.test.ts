import assert from "node:assert/strict";
import { test } from "node:test";
import { desktopBrands, desktopUserAgent } from "../desk.js";

// Reddit (and other bot walls) block "HeadlessChrome": the desk has to present as ordinary Chrome.
test("the desk's user agent doesn't say Headless", () => {
  const ua = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/142.0.0.0 Safari/537.36";
  const out = desktopUserAgent(ua);
  assert.ok(!/Headless/i.test(out));
  assert.match(out, /Chrome\/142\.0\.0\.0 Safari\/537\.36$/);
  assert.equal(desktopUserAgent(out), out);
});

test("the desk's client-hint brands don't say Headless", () => {
  const out = desktopBrands([
    { brand: "Chromium", version: "142" },
    { brand: "HeadlessChrome", version: "142" },
    { brand: "Not_A Brand", version: "99" },
  ]);
  assert.deepEqual(out.map((b) => b.brand), ["Chromium", "Google Chrome", "Not_A Brand"]);
  assert.deepEqual(desktopBrands(undefined), []);
});
