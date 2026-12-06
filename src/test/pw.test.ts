import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { after, test } from "node:test";

// Kai's Playwright browsers (pw.ts): a scratch home, so nothing here touches his profiles or flows.
const home = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-pw-test-"));
process.env.JARVIS_HOME = home;
process.env.JARVIS_BRAIN = "mock";
process.env.JARVIS_EMBED = "hash";

// Never his real Chrome from a test: a run that hits a sign-in page would otherwise move to it.
const noChrome = fs.mkdtempSync(path.join(os.tmpdir(), "pw-no-chrome-"));
process.env.JARVIS_PW_CHROME_DIR = noChrome;

const { Pw, targetKind, prepare, resolveUrl, checkFlow, urlMatches, runText, cookiesToRestore, mergeCookies, mergeOrigins, signInWall, isSolo, isAttachedName, siteOf, siteIn } = await import("../pw.js");
const { gate } = await import("../policy.js");
const { ALWAYS_ALLOW, BACKGROUND_OFF } = await import("../permissions.js");
const { browserPath } = await import("../desk.js");

test("a target is a snapshot ref, a Playwright selector, or the words on a control", () => {
  assert.equal(targetKind("e12"), "ref");
  assert.equal(targetKind("f1e3"), "ref");
  assert.equal(targetKind('role=button[name="Book now"]'), "selector");
  assert.equal(targetKind("#email"), "selector");
  assert.equal(targetKind("input[name=q]"), "selector");
  assert.equal(targetKind("text=Confirm"), "selector");
  assert.equal(targetKind("form >> button"), "selector");
  assert.equal(targetKind("Book now"), "words");
  assert.equal(targetKind("Email"), "words");
  assert.equal(targetKind("li"), "selector");
});

test("a saved flow runs anywhere: vars fill in, /paths go against base_url, and a missing var is an error", () => {
  const flow = { name: "kanha-booking", base_url: "https://staging.example.com", steps: [{ do: "goto" as const, url: "/book?room={{room}}" }, { do: "expect" as const, text: "Room {{room}}" }] };
  const steps = prepare(flow, { room: "7" });
  assert.equal(steps[0].url, "https://staging.example.com/book?room=7");
  assert.equal(steps[1].text, "Room 7");
  assert.equal(prepare(flow, { room: "7", base_url: "https://pr-12.vercel.app" })[0].url, "https://pr-12.vercel.app/book?room=7");
  assert.throws(() => prepare(flow, {}), /\{\{room\}\}/);
  assert.equal(resolveUrl("example.com"), "https://example.com");
  assert.throws(() => resolveUrl("/x"), /base_url/);
  assert.ok(urlMatches("https://a.com/confirm/123", "/confirm"));
  assert.ok(urlMatches("https://a.com/confirm/123", "/\\/confirm\\/\\d+$/"));
  assert.ok(!urlMatches("https://a.com/cart", "/confirm"));
});

test("a saved flow never carries his yes", () => {
  assert.match(checkFlow({ name: "pay", steps: [{ do: "click", target: "Pay now", confirm: true }] }) ?? "", /confirm/);
  assert.match(checkFlow({ name: "Bad Name", steps: [{ do: "reload" }] }) ?? "", /name/);
  assert.equal(checkFlow({ name: "ok-flow", steps: [{ do: "reload" }] }), null);
});

test("a pw_run step that pays or deletes goes to his yes; ordinary steps don't", () => {
  assert.equal(gate("mcp__jarvis__pw_run", { steps: [{ do: "click", target: "Search" }] }), null);
  assert.deepEqual(gate("mcp__jarvis__pw_run", { steps: [{ do: "goto", url: "x" }, { do: "click", target: "e4", what: "the Pay now button", confirm: true }] }), { kind: "money", why: 'press "the Pay now button" in its own browser' });
  assert.equal(gate("mcp__jarvis__pw_run", { steps: [{ do: "click", target: "Delete tenant", confirm: true }] })?.kind, "delete");
  // Running is reviewed; looking isn't. Putting things on his screen isn't for background tasks.
  for (const n of ["pw_read", "pw_shot", "pw_sessions", "pw_close"]) assert.ok(ALWAYS_ALLOW.includes(`mcp__jarvis__${n}`), n);
  for (const n of ["pw_run", "pw_flow_run", "pw_flow_save", "pw_attach"]) assert.ok(!ALWAYS_ALLOW.includes(`mcp__jarvis__${n}`), n);
  for (const n of ["pw_show", "pw_attach"]) assert.ok(BACKGROUND_OFF.includes(`mcp__jarvis__${n}`), n);
});

test("a kept cookie jar puts back the session cookies a closed browser dropped, but not expired or already-present ones", () => {
  const c = (name: string, expires: number, domain = ".twilio.com") => ({ name, value: name, domain, path: "/", expires, httpOnly: true, secure: true, sameSite: "Lax" as const });
  const now = 1_800_000_000;
  const saved = [c("tw-session", -1), c("remember", now + 3600), c("old", now - 10), c("csrf", -1), c("tw-session", -1, "console.twilio.com")];
  const back = cookiesToRestore(saved, [c("csrf", -1)], now).map((x) => `${x.name}@${x.domain}`);
  assert.deepEqual(back, ["tw-session@.twilio.com", "remember@.twilio.com", "tw-session@console.twilio.com"]);
  assert.deepEqual(cookiesToRestore([], [], now), []);
});

test("the pw tools are on the server, and background tasks don't get the on-screen ones", async () => {
  const { pwTools } = await import("../pwTools.js");
  const fg = pwTools().map((t) => t.name);
  const bg = pwTools({ background: true }).map((t) => t.name);
  for (const n of ["pw_run", "pw_read", "pw_shot", "pw_sessions", "pw_close", "pw_flow_save", "pw_flow_run", "pw_show", "pw_attach"]) assert.ok(fg.includes(n), n);
  assert.ok(!bg.includes("pw_show") && !bg.includes("pw_attach"));
  const { jarvisTools } = await import("../tools.js");
  assert.ok(jarvisTools().some((t) => t.name === "pw_run"));
});

// ---------------------------------------------------------------- against a real Chrome, when there is one

const PAGES: Record<string, string> = {
  "/": `<!doctype html><title>Rates</title><h1>Find a room</h1>
    <form action="/results"><label>Guest email <input name="email"></label><label>Password <input type="password" name="pw"></label><button>Search</button></form>
    <form action="/paid"><button>Pay now</button></form>
    <div id="late"></div><script>setTimeout(() => { document.getElementById("late").innerHTML = "<button onclick=\\"this.textContent='Held'\\">Hold room</button>"; }, 600);</script>`,
  "/results": `<!doctype html><title>Results</title><p>Results for <span id="who"></span></p><ul><li>Cottage 1</li><li>Cottage 2</li></ul>
    <script>document.getElementById("who").textContent = new URLSearchParams(location.search).get("email")</script>`,
  "/ua": `<!doctype html><title>UA</title><p id="ua"></p><script>document.getElementById("ua").textContent = navigator.userAgent + " " + (navigator.userAgentData ? navigator.userAgentData.brands.map((b) => b.brand).join(",") : "")</script>`,
  "/paid": `<!doctype html><title>Paid</title><p>Charged.</p>`,
  "/me": "",
};

const chrome = browserPath();
const server = http.createServer((req, res) => {
  const p = new URL(req.url ?? "/", "http://x").pathname;
  // A sign-in held only in a session cookie, the way Twilio's console and Retell's dashboard hold theirs.
  if (p === "/login") {
    res.writeHead(200, { "Content-Type": "text/html", "Set-Cookie": "sid=krishna; Path=/; HttpOnly" });
    return void res.end("<!doctype html><title>Signed in</title><p>Welcome</p>");
  }
  if (p === "/signin") {
    res.writeHead(200, { "Content-Type": "text/html" });
    return void res.end('<!doctype html><title>Sign in</title><form><input name="email"><input type="password" name="pw"><button>Sign in</button></form>');
  }
  if (p === "/me") {
    const who = /(?:^|;\s*)sid=([^;]+)/.exec(req.headers.cookie ?? "")?.[1];
    res.writeHead(200, { "Content-Type": "text/html" });
    return void res.end(`<!doctype html><title>Me</title><p>${who ? `Signed in as ${who}` : "Please log in"}</p>`);
  }
  res.writeHead(PAGES[p] ? 200 : 404, { "Content-Type": "text/html" });
  res.end(PAGES[p] ?? "not found");
});
await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
const pw = new Pw(path.join(home, "pw"), 60_000);
after(async () => {
  await pw.close();
  server.close();
  fs.rmSync(home, { recursive: true, force: true });
});

test("pw_run: fills, presses and asserts in one call, waiting for the page by itself", { skip: !chrome && "no Chrome here", timeout: 60_000 }, async () => {
  const r = await pw.run(
    [
      { do: "goto", url: `${base}/` },
      { do: "click", target: "Hold room" }, // drawn 600 ms after load: the step waits for it
      { do: "expect", text: "Held" },
      { do: "fill", target: "Guest email", value: "guest@example.com" },
      { do: "click", target: "Search" },
      { do: "expect", url: "/results", title: "Results", text: "Results for guest@example.com" },
      { do: "expect", target: "li", count: 2 },
      { do: "expect", not_text: "Charged" },
    ],
    { session: "test" },
  );
  assert.ok(r.ok, runText(r));
  assert.equal(r.steps.length, 8);
  assert.match(r.snapshot ?? "", /Cottage 1/);
  assert.match(r.snapshot ?? "", /\[ref=(f\d+)?e\d+\]/);
  // Its sign-ins live in a profile of its own, and bot walls see an ordinary Chrome.
  assert.ok(fs.existsSync(pw.profileDir("test")));
  const ua = await pw.run([{ do: "goto", url: `${base}/ua` }, { do: "expect", text: "Chrome/" }, { do: "expect", not_text: "Headless" }], { session: "test" });
  assert.ok(ua.ok, runText(ua));
  // A ref from the snapshot is something to act on next time.
  const home1 = await pw.run([{ do: "goto", url: `${base}/` }], { session: "test" });
  const ref = /button "Search" \[ref=((?:f\d+)?e\d+)\]/.exec(home1.snapshot ?? "")?.[1];
  assert.ok(ref, home1.snapshot ?? "no snapshot");
  const byRef = await pw.run([{ do: "click", target: ref }, { do: "expect", url: "/results" }], { session: "test" });
  assert.ok(byRef.ok, runText(byRef));
});

test("pw_run won't pay without his yes, won't type a password, and a failed check says where, with a picture", { skip: !chrome && "no Chrome here", timeout: 60_000 }, async () => {
  const pay = await pw.run([{ do: "goto", url: `${base}/` }, { do: "click", target: "Pay now" }], { session: "test" });
  assert.ok(!pay.ok && pay.stoppedForYes, runText(pay));
  assert.ok(!pay.url.includes("/paid"));
  assert.match(pay.stoppedForYes ?? "", /confirm: true/);

  const secret = await pw.run([{ do: "fill", target: "Password", value: "hunter2" }], { session: "test" });
  assert.ok(!secret.ok && !secret.stoppedForYes);
  assert.match(secret.steps[0].error ?? "", /password or card field/);

  const bad = await pw.run([{ do: "expect", text: "Sold out", timeout_ms: 800 }], { session: "test" });
  assert.ok(!bad.ok);
  assert.match(bad.steps[0].error ?? "", /"Sold out" isn't on the page/);
  assert.ok(bad.shot && bad.shotFile && fs.existsSync(bad.shotFile));
  assert.match(runText(bad), /FAILED · 0\/1 steps/);

  // With his yes (the gate asks him before the tool ever runs), it presses.
  const yes = await pw.run([{ do: "click", target: "Pay now", confirm: true }, { do: "expect", text: "Charged" }], { session: "test" });
  assert.ok(yes.ok, runText(yes));
});

test("a saved flow runs again by name against a base address, and its runs are kept", { skip: !chrome && "no Chrome here", timeout: 60_000 }, async () => {
  pw.saveFlow({ name: "search", description: "guest search", base_url: base, steps: [{ do: "goto", url: "/" }, { do: "fill", target: "Guest email", value: "{{email}}" }, { do: "press", target: "Guest email", key: "Enter" }, { do: "expect", text: "Results for {{email}}" }] });
  const one = await pw.runFlow("search", { vars: { email: "a@b.co" }, session: "test" });
  assert.ok(one.ok, runText(one));
  assert.equal(one.previous, undefined);
  const two = await pw.runFlow("search", { vars: { email: "c@d.co" }, session: "test" });
  assert.ok(two.ok && two.previous?.ok);
  const listed = pw.flows().find((f) => f.name === "search");
  assert.ok(listed?.last?.ok);
  assert.equal(pw.history("search").length, 2);
  assert.throws(() => pw.saveFlow({ name: "pay", steps: [{ do: "click", target: "Pay now", confirm: true }] }), /confirm/);
});

test("a sign-in held in a session cookie survives the browser closing (idle) and starting again", { skip: !chrome && "no Chrome here", timeout: 60_000 }, async () => {
  const first = await pw.run([{ do: "goto", url: `${base}/login` }, { do: "goto", url: `${base}/me` }, { do: "expect", text: "Signed in as krishna" }], { session: "jar", snapshot: false });
  assert.ok(first.ok, runText(first));
  await pw.close("jar", "idle");
  const again = await pw.run([{ do: "goto", url: `${base}/me` }, { do: "expect", text: "Signed in as krishna" }], { session: "jar", snapshot: false });
  assert.ok(again.ok, runText(again));
  await pw.close("jar");
});

test("a session shown on his screen keeps the sign-in he makes there, and quits once its window is closed", { skip: !chrome && "no Chrome here", timeout: 60_000 }, async () => {
  // Stands in for the window pw_show opens (headless here, so nothing appears on his screen).
  const dir = pw.profileDir("shown");
  fs.mkdirSync(dir, { recursive: true });
  const proc = spawn(chrome!, ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${dir}`, "--no-first-run", `${base}/login`], { stdio: "ignore" });
  const exited = new Promise<void>((r) => proc.once("exit", () => r()));
  try {
    await (pw as unknown as { watchShown(n: string, d: string, ms: number): Promise<void> }).watchShown("shown", dir, 200);
    let kept: { name: string }[] = [];
    for (let i = 0; i < 50 && !kept.some((c) => c.name === "sid"); i++) {
      await new Promise((r) => setTimeout(r, 100));
      try {
        kept = JSON.parse(fs.readFileSync(pw.cookieFile("shown"), "utf8")).cookies;
      } catch {
        /* not yet */
      }
    }
    assert.ok(kept.some((c) => c.name === "sid"), "the sign-in cookie wasn't kept");
    // He closes the window: the watcher quits that Chrome so the profile is free again.
    const port = fs.readFileSync(path.join(dir, "DevToolsActivePort"), "utf8").split("\n")[0];
    for (const t of (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as { id: string; type: string }[]) if (t.type === "page") await fetch(`http://127.0.0.1:${port}/json/close/${t.id}`);
    await Promise.race([exited, new Promise((_, no) => setTimeout(() => no(new Error("the shown Chrome didn't quit")), 15_000))]);
    const r = await pw.run([{ do: "goto", url: `${base}/me` }, { do: "expect", text: "Signed in as krishna" }], { session: "shown", snapshot: false });
    assert.ok(r.ok, runText(r));
    await pw.close("shown");
  } finally {
    proc.kill("SIGKILL");
  }
});

test("one set of sign-ins: newer cookies win, expired ones drop out (a sign-out), localStorage merges by site", () => {
  const c = (name: string, value: string, expires = -1, domain = "console.twilio.com") => ({ name, value, domain, path: "/", expires, httpOnly: true, secure: true, sameSite: "Lax" as const });
  const now = 1_800_000_000;
  const merged = mergeCookies([c("sid", "old"), c("pref", "x", now + 100)], [c("sid", "new"), c("pref", "gone", now - 1), c("a", "1", -1, "retellai.com")], now);
  assert.deepEqual(merged.map((k) => `${k.name}=${k.value}`).sort(), ["a=1", "sid=new"]);
  const o = mergeOrigins([{ origin: "https://app.x.com", localStorage: [{ name: "token", value: "1" }, { name: "theme", value: "dark" }] }], [{ origin: "https://app.x.com", localStorage: [{ name: "token", value: "2" }] }]);
  assert.deepEqual(o, [{ origin: "https://app.x.com", localStorage: [{ name: "token", value: "2" }, { name: "theme", value: "dark" }] }]);
  assert.ok(isSolo("solo-kanha-twilio") && !isSolo("kanha-twilio"));
});

test("a sign-in page is recognised by its address or a password box, and not mistaken elsewhere", () => {
  assert.equal(signInWall("https://www.twilio.com/login?next=/console", false), "www.twilio.com");
  assert.equal(signInWall("https://accounts.google.com/v3/signin/identifier", false), "accounts.google.com");
  assert.equal(signInWall("https://dashboard.retellai.com/sign-in", false), "dashboard.retellai.com");
  assert.equal(signInWall("https://app.example.com/home", true), "app.example.com");
  assert.equal(signInWall("https://blog.example.com/author/krishna", false), null);
  assert.equal(signInWall("https://www.authentic.com/", false), null);
  assert.equal(signInWall("about:blank", true), null);
});

test("a sign-in made in one session reaches a session with another name; a solo session keeps to itself", { skip: !chrome && "no Chrome here", timeout: 60_000 }, async () => {
  const signedIn = await pw.run([{ do: "goto", url: `${base}/login` }], { session: "share-a", snapshot: false });
  assert.ok(signedIn.ok, runText(signedIn));
  await pw.close("share-a");
  // A task that names its session after the site (the old way): it starts signed in.
  const other = await pw.run([{ do: "goto", url: `${base}/me` }, { do: "expect", text: "Signed in as krishna" }], { session: "kanha-share", snapshot: false });
  assert.ok(other.ok, runText(other));
  await pw.close("kanha-share");
  const solo = await pw.run([{ do: "goto", url: `${base}/me` }, { do: "expect", text: "Please log in" }], { session: "solo-share", snapshot: false });
  assert.ok(solo.ok, runText(solo));
  await pw.close("solo-share");
});

test("a run that lands on a sign-in page says so and points at pw_signin, instead of failing quietly", { skip: !chrome && "no Chrome here", timeout: 60_000 }, async () => {
  const r = await pw.run([{ do: "goto", url: `${base}/signin` }], { session: "wall", snapshot: false });
  assert.equal(r.signIn, "127.0.0.1");
  assert.match(runText(r), /pw_signin/);
  await pw.close("wall");
});

test("attaching to a running Chrome gives Kai a tab of its own, and closing leaves that Chrome running", { skip: !chrome && "no Chrome here", timeout: 60_000 }, async () => {
  // Stands in for his Chrome: a separate one, on a scratch profile, with debugging on.
  const dir = fs.mkdtempSync(path.join(home, "his-chrome-"));
  const proc = spawn(chrome!, ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${dir}`, "--no-first-run", "about:blank"], { stdio: "ignore" });
  try {
    let port = "";
    for (let i = 0; i < 60 && !port; i++) {
      await new Promise((r) => setTimeout(r, 150));
      try {
        port = fs.readFileSync(path.join(dir, "DevToolsActivePort"), "utf8").split("\n")[0];
      } catch {
        /* not yet */
      }
    }
    assert.ok(port, "the stand-in Chrome didn't start");
    assert.throws(() => pw.chromeEndpoint("ws://example.com:9222/devtools"), /this Mac/);
    process.env.JARVIS_PW_CHROME_DIR = dir;
    const before = ((await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as { type: string }[]).filter((t) => t.type === "page").length;
    await pw.attach();
    const r = await pw.run([{ do: "goto", url: `${base}/results?email=x@y.z` }, { do: "expect", text: "Results for x@y.z" }], { session: "chrome" });
    assert.ok(r.ok, runText(r));
    assert.equal(((await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as { type: string }[]).filter((t) => t.type === "page").length, before + 1);
    // His closing Kai's tab, or Kai's tab going idle, mustn't drop the connection: another one is another "allow" question.
    const first = await pw.session("chrome");
    const conn = first.browser;
    await first.page.close();
    const again = await pw.run([{ do: "goto", url: `${base}/results?email=a@b.c` }, { do: "expect", text: "Results for a@b.c" }], { session: "chrome" });
    assert.ok(again.ok, runText(again));
    assert.equal((await pw.session("chrome")).browser, conn, "a closed tab reconnected instead of opening a new tab");
    await (pw as unknown as { closeTab(s: unknown): Promise<void> }).closeTab(await pw.session("chrome"));
    assert.ok(pw.list().some((x) => x.name === "chrome" && x.attached), "going idle dropped the connection");
    const later = await pw.run([{ do: "goto", url: `${base}/results?email=c@d.e` }, { do: "expect", text: "Results for c@d.e" }], { session: "chrome" });
    assert.ok(later.ok, runText(later));
    assert.equal((await pw.session("chrome")).browser, conn);
    assert.equal(((await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as { type: string }[]).filter((t) => t.type === "page").length, before + 1, "only one tab of Kai's at a time");
    // Closing one tab keeps the connection (another would be another question for him); closing everything lets go.
    await pw.close("chrome");
    assert.ok((pw as unknown as { conn: unknown }).conn, "closing Kai's tab dropped the connection");
    await pw.close();
    const res = await fetch(`http://127.0.0.1:${port}/json/version`);
    assert.ok(res.ok, "closing the session closed his Chrome");
    const pages = ((await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as { type: string }[]).filter((t) => t.type === "page").length;
    assert.equal(pages, before, "Kai's tab should be the only one closed");
    // Used again (from a background task too), it attaches again by itself.
    const back = await pw.session("chrome");
    assert.notEqual(back.browser, conn);
    await pw.close();
  } finally {
    process.env.JARVIS_PW_CHROME_DIR = noChrome;
    proc.kill("SIGKILL");
  }
});

test("signed-in sites go to his Chrome: chrome tabs by name, sites remembered, runs routed there", () => {
  assert.ok(isAttachedName("chrome") && isAttachedName("chrome-t12") && !isAttachedName("main") && !isAttachedName("chromebook"));
  assert.equal(siteOf("https://www.Vercel.com/dashboard"), "vercel.com");
  assert.equal(siteOf("/relative"), null);
  assert.ok(siteIn("app.vercel.com", ["vercel.com"]) && !siteIn("notvercel.com", ["vercel.com"]));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pw-sites-"));
  const p = new Pw(dir);
  p.rememberSite("console.twilio.com", null);
  assert.deepEqual(p.hisChromeSites(), ["console.twilio.com"]);
  (p as unknown as { canAttach(): boolean }).canAttach = () => true;
  assert.equal(p.route([{ do: "goto", url: "https://console.twilio.com/us1/home" }], "chrome-t3"), "chrome-t3");
  assert.equal(p.route([{ do: "goto", url: "https://example.com" }]), "main");
  (p as unknown as { canAttach(): boolean }).canAttach = () => false;
  assert.equal(p.route([{ do: "goto", url: "https://console.twilio.com/" }]), "main", "his Chrome not there: Kai's own browser");
  const r = runText({ ok: false, ms: 1, steps: [], url: "https://x.com/login", title: "", signIn: "x.com", session: "chrome" });
  assert.match(r, /his own Chrome either/);
});
