import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-marketing-test-"));
process.env.JARVIS_HOME = home;
process.env.JARVIS_BRAIN = "mock";
for (const k of ["GA4_KEY_FILE", "GA4_PROPERTY_ID", "GA4_PROPERTIES"]) delete process.env[k];

const { NOT_CONNECTED, forgetGa4Tokens, ga4Connected, ga4Properties, ga4Report, reportBody, reportText, resolveProperty, signAssertion } = await import("../marketing.js");
const { opsTools } = await import("../opsTools.js");
const { ALWAYS_ALLOW } = await import("../permissions.js");
const { CODE_CALLABLE } = await import("../codemode.js");

const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const keyFile = path.join(home, "ga4-key.json");
fs.writeFileSync(keyFile, JSON.stringify({ type: "service_account", client_email: "kai@test.iam.gserviceaccount.com", private_key: privateKey.export({ type: "pkcs8", format: "pem" }) }));
const setup = { keyFile, propertyId: "111", properties: "kanha=111, merrill=222,haveli=333" };

type Call = { url: string; init?: RequestInit };
function google(reply: (c: Call) => { status?: number; body: unknown }) {
  const calls: Call[] = [];
  const f = (async (url: string, init?: RequestInit) => {
    const c = { url: String(url), init };
    calls.push(c);
    if (c.url.startsWith("https://oauth2.googleapis.com/token")) return new Response(JSON.stringify({ access_token: "tok-1", expires_in: 3600 }), { status: 200 });
    const r = reply(c);
    return new Response(JSON.stringify(r.body), { status: r.status ?? 200 });
  }) as unknown as typeof fetch;
  return { f, calls };
}

test("not connected: the tool says what it needs and never calls Google", async () => {
  const none = { keyFile: "", propertyId: "", properties: "" };
  assert.equal(ga4Connected(none), false);
  assert.equal(ga4Connected({ ...none, keyFile: path.join(home, "missing.json") }), false);
  const { f, calls } = google(() => ({ body: {} }));
  await assert.rejects(ga4Report({ property: "123" }, none, f), (e: Error) => e.message === NOT_CONNECTED);
  await assert.rejects(ga4Properties(none, f), /isn't connected/);
  assert.equal(calls.length, 0);

  // Through the registered tool, with nothing in the settings.
  const t = opsTools().find((x) => x.name === "marketing_ga4_report") as unknown as { handler: (a: unknown, e: unknown) => Promise<unknown> };
  const out = (await t.handler({ property: "123" }, {})) as { content: { text: string }[]; isError?: boolean };
  assert.equal(out.isError, true);
  assert.match(out.content[0].text, /isn't connected yet.*GA4_KEY_FILE/);
});

test("the token assertion is signed by the key, read-only scope, an hour long", () => {
  const key = JSON.parse(fs.readFileSync(keyFile, "utf8"));
  const jwt = signAssertion(key, 1_000);
  const [h, c, sig] = jwt.split(".");
  assert.deepEqual(JSON.parse(Buffer.from(h, "base64url").toString()), { alg: "RS256", typ: "JWT" });
  const claims = JSON.parse(Buffer.from(c, "base64url").toString());
  assert.equal(claims.scope, "https://www.googleapis.com/auth/analytics.readonly");
  assert.equal(claims.iss, "kai@test.iam.gserviceaccount.com");
  assert.equal(claims.exp - claims.iat, 3600);
  assert.ok(crypto.createVerify("RSA-SHA256").update(`${h}.${c}`).verify(publicKey, Buffer.from(sig, "base64url")));
});

test("sites resolve by name, id or the default; unknown names say what's known", () => {
  assert.equal(resolveProperty(undefined, setup), "111");
  assert.equal(resolveProperty("Merrill", setup), "222");
  assert.equal(resolveProperty("haveli north conway", setup), "333");
  assert.equal(resolveProperty("properties/999", setup), "999");
  assert.throws(() => resolveProperty("truckday", setup), /Known: kanha, merrill, haveli/);
  assert.throws(() => resolveProperty("", { ...setup, propertyId: "" }), /GA4_PROPERTY_ID/);
});

test("bad metric names and dates fail before anything is sent", () => {
  assert.throws(() => reportBody({ metrics: ["sessions; drop"] }), /isn't a GA4 metric/);
  assert.throws(() => reportBody({ start: "last week" }), /isn't a date/);
  const b = reportBody({ dimensions: ["sessionDefaultChannelGroup"], filter: { dimension: "pagePath", contains: "/book" }, limit: 5000 });
  assert.deepEqual(b.metrics.map((m) => m.name), ["sessions", "totalUsers", "keyEvents"]);
  assert.deepEqual(b.dateRanges, [{ startDate: "28daysAgo", endDate: "today" }]);
  assert.equal(b.limit, "250");
  assert.equal(b.dimensionFilter?.filter.stringFilter.value, "/book");
});

test("a report: one token, a runReport on the right property, rows and totals back as text", async () => {
  forgetGa4Tokens();
  const { f, calls } = google((c) => {
    assert.equal(c.url, "https://analyticsdata.googleapis.com/v1beta/properties/222:runReport");
    assert.equal((c.init?.headers as Record<string, string>).Authorization, "Bearer tok-1");
    return {
      body: {
        dimensionHeaders: [{ name: "sessionDefaultChannelGroup" }],
        metricHeaders: [{ name: "sessions" }, { name: "keyEvents" }],
        rows: [
          { dimensionValues: [{ value: "Organic Search" }], metricValues: [{ value: "412" }, { value: "9" }] },
          { dimensionValues: [{ value: "Direct" }], metricValues: [{ value: "180" }, { value: "3" }] },
        ],
        totals: [{ metricValues: [{ value: "592" }, { value: "12" }] }],
        rowCount: 2,
      },
    };
  });
  const r = await ga4Report({ property: "merrill", dimensions: ["sessionDefaultChannelGroup"], metrics: ["sessions", "keyEvents"] }, setup, f);
  assert.deepEqual(r.rows, [["Organic Search", "412", "9"], ["Direct", "180", "3"]]);
  const text = reportText(r);
  assert.match(text, /property 222, 28daysAgo to today \(2 rows\)/);
  assert.match(text, /sessionDefaultChannelGroup \| sessions \| keyEvents/);
  assert.match(text, /TOTAL \| 592 \| 12/);
  const body = JSON.parse(String(calls[1].init?.body));
  assert.deepEqual(body.dimensions, [{ name: "sessionDefaultChannelGroup" }]);

  // The token is reused for the next call.
  await ga4Report({ property: "merrill" }, setup, f);
  assert.equal(calls.filter((c) => c.url.includes("oauth2")).length, 1);
});

test("no access says how to grant it; properties list the ids", async () => {
  forgetGa4Tokens();
  const denied = google(() => ({ status: 403, body: { error: { message: "User does not have sufficient permissions" } } }));
  await assert.rejects(ga4Report({}, setup, denied.f), /add the service account as a Viewer/);
  const list = google(() => ({ body: { accountSummaries: [{ displayName: "Kanha LLC", propertySummaries: [{ property: "properties/111", displayName: "gargreservations.com" }] }] } }));
  assert.match(await ga4Properties(setup, list.f), /gargreservations\.com: 111 \(account Kanha LLC\)/);
  assert.equal(reportText({ property: "1", start: "a", end: "b", dimensions: 0, headers: [], rows: [], rowCount: 0 }), "GA4 property 1, a to b: no data.");
});

test("the GA4 tools are registered, read-only lookups callable from scripts", () => {
  const names = opsTools().map((t) => t.name);
  for (const n of ["marketing_ga4_report", "marketing_ga4_properties"]) {
    assert.ok(names.includes(n), n);
    assert.ok(ALWAYS_ALLOW.includes(`mcp__jarvis__${n}`), n);
    assert.ok(CODE_CALLABLE.includes(n), n);
  }
});
