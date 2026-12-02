import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-mail-test-"));
process.env.JARVIS_HOME = home;
process.env.JARVIS_BRAIN = "mock";
process.env.JARVIS_TZ = "America/New_York";

const mail = await import("../mail.js");
const { mailTools } = await import("../mailTools.js");
const { ALWAYS_ALLOW, levelAllowed } = await import("../permissions.js");
const { CODE_CALLABLE } = await import("../codemode.js");
const { gate } = await import("../policy.js");

type Call = { url: string; method: string; body?: string; auth?: string };
const store = new Map<string, string>();
function zoho(reply: (c: Call) => unknown, tokenStatus = 200) {
  const calls: Call[] = [];
  let n = 0;
  const f = (async (url: string, init?: RequestInit) => {
    const c: Call = { url: String(url), method: init?.method ?? "GET", body: init?.body ? String(init.body) : undefined, auth: (init?.headers as Record<string, string> | undefined)?.Authorization };
    calls.push(c);
    if (c.url.startsWith("https://accounts.zoho.com/oauth/v2/token")) {
      const p = new URLSearchParams(c.body);
      if (p.get("grant_type") === "authorization_code")
        return new Response(JSON.stringify(p.get("code") === "good" ? { access_token: "tok-a", refresh_token: "ref-1", expires_in: 3600 } : { error: "invalid_code" }), { status: tokenStatus });
      return new Response(JSON.stringify({ access_token: `tok-${++n}`, expires_in: 3600 }), { status: tokenStatus });
    }
    if (c.url.startsWith("https://mail.zoho.com/api/accounts?") || c.url === "https://mail.zoho.com/api/accounts") return new Response(JSON.stringify({ status: { code: 200 }, data: [{ accountId: "777", primaryEmailAddress: "kanhallc9@gargreservations.com" }] }));
    if (/\/api\/accounts\/777\/folders(\?|$)/.test(c.url))
      return new Response(JSON.stringify({ status: { code: 200 }, data: [{ folderId: "11", folderName: "Inbox", folderType: "Inbox", path: "/Inbox" }, { folderId: "22", folderName: "Sent", folderType: "Sent", path: "/Sent" }] }));
    const body = reply(c);
    return new Response(JSON.stringify({ status: { code: 200 }, data: body }));
  }) as typeof fetch;
  mail._setMailSeams({ fetch: f, secrets: { get: async (a) => store.get(a) ?? null, set: async (a, v) => void store.set(a, v) } });
  return calls;
}
const kanha = mail.findAccount("kanha");

test("not connected: tools say so in a line, with the one command", async () => {
  store.clear();
  zoho(() => ({}));
  const t = mailTools().find((x) => x.name === "mail_inbox")!;
  const r = (await (t.handler as (a: unknown, b: unknown) => Promise<unknown>)({}, {})) as { content: { text: string }[]; isError?: boolean };
  assert.equal(r.isError, true);
  assert.match(r.content[0]!.text, /kai mail connect kanha/);
});

test("connect trades the code, keeps the secret in the store (not on disk), and finds the account", async () => {
  store.clear();
  zoho(() => ({}));
  await assert.rejects(mail.connectZoho(kanha, "id", "sec", "bad"), /invalid or expired/);
  const id = await mail.connectZoho(kanha, " id ", "sec", "good");
  assert.equal(id, "777");
  assert.deepEqual(JSON.parse(store.get("kanhallc9@gargreservations.com")!), { clientId: "id", clientSecret: "sec", refreshToken: "ref-1" });
  const onDisk = fs.readFileSync(path.join(home, "mail.json"), "utf8");
  assert.doesNotMatch(onDisk, /sec|ref-1/);
});

test("inbox lists newest with ids, unread marks and previews", async () => {
  const calls = zoho((c) =>
    c.url.includes("/messages/view")
      ? [
          { messageId: "900", folderId: "11", sender: "Jane Guest", fromAddress: "jane@x.com", subject: "Late check-in?", summary: "Hi, we&#39;ll arrive at 11pm", receivedTime: String(Date.now()), status: "0" },
          { messageId: "901", folderId: "11", sender: "billing@vendor.com", fromAddress: "billing@vendor.com", subject: "Invoice", summary: "", receivedTime: "1700000000000", status: "1", hasAttachment: "1" },
        ]
      : [],
  );
  const t = mailTools().find((x) => x.name === "mail_inbox")!;
  const r = (await (t.handler as (a: unknown, b: unknown) => Promise<unknown>)({ unread_only: false, limit: 5 }, {})) as { content: { text: string }[] };
  const out = r.content[0]!.text;
  assert.match(out, /● \[11\/900\].*Jane Guest <jane@x.com> · Late check-in\?/);
  assert.match(out, /we'll arrive/);
  assert.match(out, /\[11\/901\].*📎/);
  const view = calls.find((c) => c.url.includes("/messages/view"))!;
  assert.match(view.url, /folderId=11/);
  assert.match(view.auth!, /^Zoho-oauthtoken tok-/);
});

test("search wraps plain words, passes Zoho syntax through", async () => {
  const calls = zoho(() => []);
  await mail.searchMail(kanha, "booking refund");
  await mail.searchMail(kanha, "sender:jane@x.com");
  const keys = calls.filter((c) => c.url.includes("/messages/search")).map((c) => new URL(c.url).searchParams.get("searchKey"));
  assert.deepEqual(keys, ["entire:booking refund", "sender:jane@x.com"]);
});

test("read returns text, threads replies, and marks read", async () => {
  const calls = zoho((c) => {
    if (c.url.endsWith("/details")) return { sender: "Jane Guest", fromAddress: "jane@x.com", toAddress: "kanhallc9@gargreservations.com", subject: "Late check-in?", receivedTime: "1700000000000" };
    if (c.url.includes("/content")) return { content: "<div>Hi,<br>Can we arrive at 11?</div><blockquote>old stuff</blockquote><style>x{}</style>" };
    if (c.url.endsWith("/header")) return { headerContent: "Message-ID: <abc@mail.x.com>\r\nReferences: <root@x.com>\r\nSubject: Late" };
    return {};
  });
  const m = await mail.readMail(kanha, "11/900");
  assert.equal(m.text, "Hi,\nCan we arrive at 11?\n\n[quoted text]");
  assert.equal(m.messageIdHeader, "<abc@mail.x.com>");
  assert.ok(calls.some((c) => c.method === "PUT" && c.url.endsWith("/updatemessage") && JSON.parse(c.body!).mode === "markAsRead"));

  const drafts = zoho((c) => (c.url.endsWith("/details") ? { fromAddress: "jane@x.com", subject: "Late check-in?" } : c.url.endsWith("/header") ? { headerContent: "Message-ID: <abc@mail.x.com>" } : {}));
  const said = await mail.draftMail(kanha, { to: "jane@x.com", subject: "", body: "Yes, no problem.\n\nKrishna", replyTo: "11/900" });
  const post = drafts.find((c) => c.method === "POST" && c.url.endsWith("/api/accounts/777/messages"))!;
  const b = JSON.parse(post.body!);
  assert.equal(b.mode, "draft");
  assert.equal(b.subject, "Re: Late check-in?");
  assert.equal(b.inReplyTo, "<abc@mail.x.com>");
  assert.equal(b.fromAddress, "kanhallc9@gargreservations.com");
  assert.match(b.content, /Yes, no problem\.<\/div><div><br><\/div><div>Krishna/);
  assert.match(said, /Drafts/);
});

test("send schedules in Eastern time, and replies go to the reply endpoint", async () => {
  const calls = zoho((c) => (c.url.endsWith("/details") ? { fromAddress: "jane@x.com", subject: "Re: Late" } : {}));
  const at = new Date(Date.now() + 86_400_000 * 3);
  await mail.sendMail(kanha, { to: "a@b.com", subject: "Hello", body: "Hi", sendAt: at.toISOString() });
  const s = JSON.parse(calls.find((c) => c.method === "POST" && c.url.startsWith("https://mail.zoho.com"))!.body!);
  assert.equal(s.isSchedule, true);
  assert.equal(s.scheduleType, 6);
  assert.equal(s.timeZone, "America/New_York");
  assert.match(s.scheduleTime, /^\d\d\/\d\d\/\d{4} \d\d:\d\d:\d\d$/);
  await mail.sendMail(kanha, { to: "jane@x.com", subject: "", body: "Sure", replyTo: "11/900" });
  const r = calls.filter((c) => c.method === "POST" && c.url.startsWith("https://mail.zoho.com")).pop()!;
  assert.match(r.url, /\/messages\/900$/);
  assert.equal(JSON.parse(r.body!).action, "reply");
  assert.equal(JSON.parse(r.body!).subject, "Re: Late");
  assert.throws(() => mail.zohoSchedule("2020-01-01T00:00"), /past/);
});

test("schedule time is converted to New York wall time", () => {
  const now = Date.parse("2026-12-01T12:00:00Z");
  assert.deepEqual(mail.zohoSchedule("2026-12-02T14:30:00Z", "America/New_York", now), { scheduleTime: "12/02/2026 09:30:00", timeZone: "America/New_York" });
});

test("permissions: reads and drafts run; sending is gated like a text", () => {
  for (const n of ["mail_accounts", "mail_inbox", "mail_search", "mail_read", "mail_mark", "mail_draft"]) assert.ok(ALWAYS_ALLOW.includes(`mcp__jarvis__${n}`), n);
  assert.ok(!ALWAYS_ALLOW.includes("mcp__jarvis__mail_send"));
  assert.ok(levelAllowed("money").includes("mcp__jarvis__mail_send"));
  assert.ok(!levelAllowed("ship").includes("mcp__jarvis__mail_send"));
  assert.equal(gate("mcp__jarvis__mail_send", {}, { level: "money" }), null);
  assert.equal(gate("mcp__jarvis__mail_send", {}, { level: "careful" })?.kind, "send");
  assert.ok(CODE_CALLABLE.includes("mail_inbox") && !CODE_CALLABLE.includes("mail_send") && !CODE_CALLABLE.includes("mail_draft"));
});
