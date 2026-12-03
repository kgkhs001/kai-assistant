// Real mailboxes Kai can read and write, not just a compose window in the browser.
//
// Today: Kanha's Zoho Mail inbox (kanhallc9@gargreservations.com, Zoho Mail Free, US data center). The free plan has no
// IMAP/SMTP (Zoho made those paid-only), so this talks to the Zoho Mail REST API with OAuth instead, which can also do
// what IMAP can't: scheduled sends, Zoho's own search syntax, drafts that show up in his Drafts folder.
//
// Credentials: a Zoho "Self Client" (client id + secret) and a long-lived refresh token, stored together as one JSON
// item in the macOS Keychain (service "kai-mail", account = the mailbox address). Nothing secret is written to disk.
// `kai mail connect` stores them. The non-secret bits (Zoho's account id, folder ids) are cached in ~/.jarvis/mail.json.

import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { config, paths } from "./config.js";
import { isMac, secretStore } from "./platform.js";

const run = promisify(execFile);

export type MailAccount = {
  /** Short name used in tools: "kanha". */
  id: string;
  provider: "zoho";
  address: string;
  company?: string;
  /** Zoho data center domain suffix: "com" (US), "eu", "in", "com.au"... */
  dc: string;
};

export const MAIL_ACCOUNTS: MailAccount[] = [{ id: "kanha", provider: "zoho", address: "kanhallc9@gargreservations.com", company: "kanha", dc: "com" }];

export const ZOHO_SCOPES = "ZohoMail.messages.ALL,ZohoMail.folders.ALL,ZohoMail.accounts.READ";
export const KEYCHAIN_SERVICE = "kai-mail";

export type ZohoSecret = { clientId: string; clientSecret: string; refreshToken: string };

// ---------------------------------------------------------------- seams (swapped out in tests)

type SecretStore = { get(account: string): Promise<string | null>; set(account: string, value: string): Promise<void> };

const keychain: SecretStore = {
  async get(account) {
    try {
      const { stdout } = await run("/usr/bin/security", ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", account, "-w"]);
      return stdout.trim() || null;
    } catch {
      return null;
    }
  },
  async set(account, value) {
    await run("/usr/bin/security", ["add-generic-password", "-U", "-s", KEYCHAIN_SERVICE, "-a", account, "-l", `Kai mail (${account})`, "-w", value]);
  },
};

// macOS: the Keychain. Windows: sealed with DPAPI in ~/.jarvis/secrets. Linux: the keyring (secret-tool) or a 0600 file.
let secrets: SecretStore = isMac ? keychain : secretStore(KEYCHAIN_SERVICE, path.join(paths.home, "secrets"));
let fetchFn: typeof fetch = (...a) => fetch(...a);

export function _setMailSeams(s: { secrets?: SecretStore; fetch?: typeof fetch }): void {
  if (s.secrets) secrets = s.secrets;
  if (s.fetch) fetchFn = s.fetch;
  tokens.clear();
}

// ---------------------------------------------------------------- account lookup and cache

type Cache = Record<string, { accountId?: string; folders?: { id: string; name: string; path?: string; type?: string }[] }>;
const cacheFile = () => path.join(paths.home, "mail.json");
const readCache = (): Cache => {
  try {
    return JSON.parse(fs.readFileSync(cacheFile(), "utf8")) as Cache;
  } catch {
    return {};
  }
};
const writeCache = (c: Cache) => fs.writeFileSync(cacheFile(), JSON.stringify(c, null, 2), { mode: 0o600 });

export function findAccount(which?: string): MailAccount {
  if (!which) return MAIL_ACCOUNTS[0]!;
  const w = which.toLowerCase().trim();
  const a = MAIL_ACCOUNTS.find((x) => x.id === w || x.address === w || x.company === w || x.address.split("@")[1] === w);
  if (!a) throw new Error(`No mailbox called "${which}". Connected: ${MAIL_ACCOUNTS.map((x) => `${x.id} (${x.address})`).join(", ")}.`);
  return a;
}

export const NOT_CONNECTED = (a: MailAccount) =>
  `The ${a.id} mailbox (${a.address}) isn't connected yet: Krishna runs "kai mail connect ${a.id}" once (two minutes in Zoho's API console).`;

async function readSecret(a: MailAccount): Promise<ZohoSecret | null> {
  const raw = await secrets.get(a.address);
  if (!raw) return null;
  try {
    const s = JSON.parse(raw) as ZohoSecret;
    return s.clientId && s.clientSecret && s.refreshToken ? s : null;
  } catch {
    return null;
  }
}

export async function isConnected(a: MailAccount): Promise<boolean> {
  return (await readSecret(a)) !== null;
}

// ---------------------------------------------------------------- OAuth

const accountsHost = (a: MailAccount) => `https://accounts.zoho.${a.dc}`;
const mailHost = (a: MailAccount) => `https://mail.zoho.${a.dc}`;
const tokens = new Map<string, { token: string; until: number }>();

/** Trade a Self Client grant code for a refresh token, check it works, and keep it in the Keychain. */
export async function connectZoho(a: MailAccount, clientId: string, clientSecret: string, code: string): Promise<string> {
  const body = new URLSearchParams({ grant_type: "authorization_code", client_id: clientId.trim(), client_secret: clientSecret.trim(), code: code.trim() });
  const r = await fetchFn(`${accountsHost(a)}/oauth/v2/token`, { method: "POST", body });
  const j = (await r.json().catch(() => ({}))) as { refresh_token?: string; access_token?: string; expires_in?: number; error?: string };
  if (!j.refresh_token) {
    throw new Error(
      j.error === "invalid_code"
        ? "Zoho says that code is invalid or expired (they last a few minutes, and only work once). Generate a new one and run this again."
        : `Zoho didn't return a refresh token (${j.error ?? `HTTP ${r.status}`}).`,
    );
  }
  await secrets.set(a.address, JSON.stringify({ clientId: clientId.trim(), clientSecret: clientSecret.trim(), refreshToken: j.refresh_token } satisfies ZohoSecret));
  if (j.access_token) tokens.set(a.address, { token: j.access_token, until: Date.now() + ((j.expires_in ?? 3600) - 120) * 1000 });
  const id = await accountId(a, true);
  return id;
}

async function accessToken(a: MailAccount, fresh = false): Promise<string> {
  const t = tokens.get(a.address);
  if (!fresh && t && t.until > Date.now()) return t.token;
  const s = await readSecret(a);
  if (!s) throw new Error(NOT_CONNECTED(a));
  const body = new URLSearchParams({ grant_type: "refresh_token", client_id: s.clientId, client_secret: s.clientSecret, refresh_token: s.refreshToken });
  const r = await fetchFn(`${accountsHost(a)}/oauth/v2/token`, { method: "POST", body });
  const j = (await r.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error?: string };
  if (!j.access_token) {
    throw new Error(
      j.error === "invalid_code" || j.error === "invalid_client"
        ? `Zoho rejected the saved login for ${a.address} (${j.error}); it was revoked or the client was deleted. Run "kai mail connect ${a.id}" again.`
        : `Couldn't get a Zoho token for ${a.address} (${j.error ?? `HTTP ${r.status}`}).`,
    );
  }
  tokens.set(a.address, { token: j.access_token, until: Date.now() + ((j.expires_in ?? 3600) - 120) * 1000 });
  return j.access_token;
}

async function zoho<T = unknown>(a: MailAccount, method: string, p: string, body?: unknown, query?: Record<string, string | number | boolean | undefined>): Promise<T> {
  const u = new URL(mailHost(a) + p);
  for (const [k, v] of Object.entries(query ?? {})) if (v !== undefined && v !== "") u.searchParams.set(k, String(v));
  for (let attempt = 0; attempt < 2; attempt++) {
    const r = await fetchFn(u.toString(), {
      method,
      headers: { Authorization: `Zoho-oauthtoken ${await accessToken(a, attempt > 0)}`, Accept: "application/json", ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (r.status === 401 && attempt === 0) continue;
    const j = (await r.json().catch(() => ({}))) as { status?: { code?: number; description?: string }; data?: { errorCode?: string; moreInfo?: string } & T };
    if (!r.ok || (j.status?.code && j.status.code >= 400)) {
      const why = j.data?.moreInfo || j.data?.errorCode || j.status?.description || `HTTP ${r.status}`;
      throw new Error(`Zoho Mail ${method} ${p.replace(/\d{6,}/g, "…")}: ${why}`);
    }
    return j.data as T;
  }
  throw new Error("Zoho Mail kept refusing the token.");
}

async function accountId(a: MailAccount, refresh = false): Promise<string> {
  const c = readCache();
  if (!refresh && c[a.address]?.accountId) return c[a.address]!.accountId!;
  const list = await zoho<{ accountId: string; primaryEmailAddress?: string; emailAddress?: { mailId: string }[] }[]>(a, "GET", "/api/accounts");
  const hit = list.find((x) => x.primaryEmailAddress === a.address || x.emailAddress?.some((e) => e.mailId === a.address)) ?? list[0];
  if (!hit) throw new Error(`Zoho returned no mail account for ${a.address}.`);
  c[a.address] = { ...c[a.address], accountId: String(hit.accountId) };
  writeCache(c);
  return String(hit.accountId);
}

export async function folders(a: MailAccount, refresh = false) {
  const c = readCache();
  if (!refresh && c[a.address]?.folders?.length) return c[a.address]!.folders!;
  const acc = await accountId(a);
  const list = await zoho<{ folderId: string; folderName: string; path?: string; folderType?: string }[]>(a, "GET", `/api/accounts/${acc}/folders`);
  const fs_ = list.map((f) => ({ id: String(f.folderId), name: f.folderName, path: f.path, type: f.folderType }));
  c[a.address] = { ...c[a.address], folders: fs_ };
  writeCache(c);
  return fs_;
}

async function folderId(a: MailAccount, name = "Inbox"): Promise<string> {
  const find = (l: Awaited<ReturnType<typeof folders>>) =>
    l.find((f) => f.id === name || f.name.toLowerCase() === name.toLowerCase() || f.type?.toLowerCase() === name.toLowerCase() || f.path?.toLowerCase() === `/${name.toLowerCase()}`);
  const hit = find(await folders(a)) ?? find(await folders(a, true));
  if (!hit) throw new Error(`No folder "${name}" in ${a.address}. Folders: ${(await folders(a)).map((f) => f.name).join(", ")}.`);
  return hit.id;
}

// ---------------------------------------------------------------- reading

export type MailSummary = {
  id: string;
  folderId: string;
  messageId: string;
  from: string;
  subject: string;
  summary: string;
  received: number;
  unread: boolean;
  replied: boolean;
  hasAttachment: boolean;
  threadCount?: number;
};

type ZohoListItem = {
  messageId: string;
  folderId: string;
  sender?: string;
  fromAddress?: string;
  subject?: string;
  summary?: string;
  receivedTime?: string | number;
  receivedtime?: string | number;
  status?: string;
  status2?: string;
  hasAttachment?: string | boolean;
  threadCount?: string | number;
};

const decodeEntities = (s: string) =>
  s
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_m, n: string) => String.fromCodePoint(Number(n)))
    .replace(/&amp;/g, "&");

const toSummary = (m: ZohoListItem): MailSummary => ({
  id: `${m.folderId}/${m.messageId}`,
  folderId: String(m.folderId),
  messageId: String(m.messageId),
  from: m.sender && m.fromAddress && !m.sender.includes(m.fromAddress) ? `${decodeEntities(m.sender)} <${m.fromAddress}>` : decodeEntities(m.sender || m.fromAddress || "?"),
  subject: decodeEntities(m.subject || "(no subject)"),
  summary: decodeEntities(m.summary || "").replace(/\s+/g, " ").trim(),
  received: Number(m.receivedTime ?? m.receivedtime ?? 0),
  unread: String(m.status) === "0" || m.status === "unread",
  replied: m.status2 === "reply" || String(m.status2) === "1",
  hasAttachment: m.hasAttachment === true || m.hasAttachment === "1" || m.hasAttachment === "true",
  threadCount: m.threadCount ? Number(m.threadCount) : undefined,
});

export async function listMail(a: MailAccount, o: { folder?: string; unreadOnly?: boolean; limit?: number } = {}): Promise<MailSummary[]> {
  const acc = await accountId(a);
  const fid = await folderId(a, o.folder || "Inbox");
  const list = await zoho<ZohoListItem[]>(a, "GET", `/api/accounts/${acc}/messages/view`, undefined, {
    folderId: fid,
    limit: Math.min(Math.max(o.limit ?? 15, 1), 200),
    status: o.unreadOnly ? "unread" : "all",
    sortorder: false,
  });
  return (list ?? []).map(toSummary);
}

export async function searchMail(a: MailAccount, query: string, limit = 15): Promise<MailSummary[]> {
  const acc = await accountId(a);
  // Plain words become a whole-message search; Zoho syntax (sender:, subject:, in:, has:, newMails...) passes through.
  const key = /^[\w-]+:|newMails|^entire:/.test(query.trim()) ? query.trim() : `entire:${query.trim()}`;
  const list = await zoho<ZohoListItem[]>(a, "GET", `/api/accounts/${acc}/messages/search`, undefined, {
    searchKey: key,
    limit: Math.min(Math.max(limit, 1), 200),
    receivedTime: Date.now() + 60_000,
  });
  return (list ?? []).map(toSummary);
}

export function htmlToText(html: string): string {
  return decodeEntities(
    html
      .replace(/<(script|style|head)[\s\S]*?<\/\1>/gi, "")
      .replace(/<blockquote[\s\S]*?<\/blockquote>/gi, "\n[quoted text]\n")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/(p|div|tr|li|h\d)>/gi, "\n")
      .replace(/<li[^>]*>/gi, "• ")
      .replace(/<a [^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, (_m, href: string, label: string) => (label.replace(/<[^>]+>/g, "").trim() === href ? href : `${label} (${href})`))
      .replace(/<[^>]+>/g, ""),
  )
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function splitId(a: MailAccount, id: string): Promise<{ folderId: string; messageId: string }> | { folderId: string; messageId: string } {
  const m = id.trim().match(/^(\d+)\/(\d+)$/);
  if (m) return { folderId: m[1]!, messageId: m[2]! };
  if (/^\d+$/.test(id.trim())) return folderId(a).then((f) => ({ folderId: f, messageId: id.trim() }));
  throw new Error(`"${id}" isn't a message id from mail_inbox or mail_search (they look like 123/456).`);
}

export type MailFull = { id: string; from: string; to: string; cc: string; subject: string; date: number; text: string; messageIdHeader?: string; references?: string };

export async function readMail(a: MailAccount, id: string, markRead = true): Promise<MailFull> {
  const acc = await accountId(a);
  const { folderId: fid, messageId } = await splitId(a, id);
  const base = `/api/accounts/${acc}/folders/${fid}/messages/${messageId}`;
  const [details, content, header] = await Promise.all([
    zoho<{ sender?: string; fromAddress?: string; toAddress?: string; ccAddress?: string; subject?: string; receivedTime?: string; sentDateInGMT?: string }>(a, "GET", `${base}/details`),
    zoho<{ content?: string }>(a, "GET", `${base}/content`, undefined, { includeBlockContent: true }),
    zoho<{ headerContent?: string }>(a, "GET", `${base}/header`).catch(() => ({ headerContent: "" })),
  ]);
  const hdr = header.headerContent ?? "";
  const field = (name: string) => hdr.match(new RegExp(`^${name}:\\s*([\\s\\S]*?)(?=\\r?\\n\\S|$)`, "im"))?.[1]?.replace(/\s+/g, " ").trim();
  if (markRead) await markMailRead(a, [id]).catch(() => undefined);
  return {
    id: `${fid}/${messageId}`,
    from: decodeEntities(details.sender && details.fromAddress && !details.sender.includes(details.fromAddress) ? `${details.sender} <${details.fromAddress}>` : details.fromAddress || details.sender || "?"),
    to: decodeEntities(details.toAddress ?? ""),
    cc: decodeEntities(details.ccAddress ?? ""),
    subject: decodeEntities(details.subject ?? "(no subject)"),
    date: Number(details.receivedTime ?? details.sentDateInGMT ?? 0),
    text: htmlToText(content.content ?? ""),
    messageIdHeader: field("Message-ID"),
    references: field("References"),
  };
}

export async function markMailRead(a: MailAccount, ids: string[], read = true): Promise<void> {
  const acc = await accountId(a);
  const msgIds = await Promise.all(ids.map(async (i) => (await splitId(a, i)).messageId));
  await zoho(a, "PUT", `/api/accounts/${acc}/updatemessage`, { mode: read ? "markAsRead" : "markAsUnread", messageId: msgIds });
}

// ---------------------------------------------------------------- writing

export type Outgoing = { to: string; subject: string; body: string; cc?: string; bcc?: string; replyTo?: string; sendAt?: string };

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
/** Plain text in, simple HTML out: paragraphs and line breaks kept, links clickable. */
export function textToHtml(t: string): string {
  return t
    .trim()
    .split(/\n{2,}/)
    .map((p) => `<div>${esc(p).replace(/\n/g, "<br>").replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1">$1</a>')}</div>`)
    .join("<div><br></div>");
}

/** Zoho's custom schedule: "MM/DD/YYYY HH:MM:SS" in a named time zone. */
export function zohoSchedule(sendAt: string, tz = config.timezone, now = Date.now()): { scheduleTime: string; timeZone: string } {
  const d = new Date(sendAt);
  if (Number.isNaN(d.getTime())) throw new Error(`"${sendAt}" isn't a date and time I can read (use ISO, like 2026-12-02T09:00).`);
  if (d.getTime() < now + 60_000) throw new Error(`${sendAt} is in the past or less than a minute away; send it now instead.`);
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" })
      .formatToParts(d)
      .map((x) => [x.type, x.value]),
  );
  return { scheduleTime: `${p.month}/${p.day}/${p.year} ${p.hour}:${p.minute}:${p.second}`, timeZone: tz };
}

async function replyHeaders(a: MailAccount, replyTo?: string): Promise<{ inReplyTo?: string; refHeader?: string; subject?: string; from?: string; messageId?: string }> {
  if (!replyTo) return {};
  const orig = await readMail(a, replyTo, false);
  const mid = orig.messageIdHeader;
  return {
    inReplyTo: mid,
    refHeader: [orig.references, mid].filter(Boolean).join(" ") || undefined,
    subject: /^re:/i.test(orig.subject) ? orig.subject : `Re: ${orig.subject}`,
    from: orig.from,
    messageId: (await splitId(a, replyTo)).messageId,
  };
}

/** Save a draft in the mailbox's Drafts folder (he can open it in Zoho and send it himself). */
export async function draftMail(a: MailAccount, m: Outgoing): Promise<string> {
  const acc = await accountId(a);
  const r = await replyHeaders(a, m.replyTo);
  await zoho(a, "POST", `/api/accounts/${acc}/messages`, {
    mode: "draft",
    fromAddress: a.address,
    toAddress: m.to,
    ccAddress: m.cc,
    bccAddress: m.bcc,
    subject: m.subject || r.subject || "",
    content: textToHtml(m.body),
    mailFormat: "html",
    inReplyTo: r.inReplyTo,
    refHeader: r.refHeader,
  });
  return `Draft saved in ${a.address} → Drafts${m.replyTo ? ` (reply to ${r.from})` : ""}: "${m.subject || r.subject}" to ${m.to}.`;
}

/** Send now, or at sendAt (Zoho holds it and sends it then, even if this Mac is asleep). */
export async function sendMail(a: MailAccount, m: Outgoing): Promise<string> {
  const acc = await accountId(a);
  const r = await replyHeaders(a, m.replyTo);
  const sched = m.sendAt ? { isSchedule: true, scheduleType: 6, ...zohoSchedule(m.sendAt) } : {};
  const payload = {
    fromAddress: a.address,
    toAddress: m.to,
    ccAddress: m.cc,
    bccAddress: m.bcc,
    subject: m.subject || r.subject || "",
    content: textToHtml(m.body),
    mailFormat: "html",
    ...sched,
  };
  if (r.messageId) await zoho(a, "POST", `/api/accounts/${acc}/messages/${r.messageId}`, { ...payload, action: "reply" });
  else await zoho(a, "POST", `/api/accounts/${acc}/messages`, payload);
  const when = m.sendAt ? `scheduled for ${new Date(m.sendAt).toLocaleString("en-US", { timeZone: config.timezone, weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}` : "sent";
  return `${m.replyTo ? "Reply" : "Email"} ${when} from ${a.address} to ${m.to}: "${payload.subject}".`;
}

// ---------------------------------------------------------------- formatting

export function fmtWhen(ms: number, now = Date.now()): string {
  if (!ms) return "";
  const d = new Date(ms);
  const sameDay = d.toLocaleDateString("en-CA", { timeZone: config.timezone }) === new Date(now).toLocaleDateString("en-CA", { timeZone: config.timezone });
  return d.toLocaleString("en-US", sameDay ? { timeZone: config.timezone, hour: "numeric", minute: "2-digit" } : { timeZone: config.timezone, month: "short", day: "numeric" });
}

export function listText(a: MailAccount, list: MailSummary[], heading: string): string {
  if (!list.length) return `${heading}: nothing.`;
  const unread = list.filter((m) => m.unread).length;
  return [
    `${heading} — ${list.length} shown${unread ? `, ${unread} unread` : ""}:`,
    ...list.map((m) => `${m.unread ? "● " : "  "}[${m.id}] ${fmtWhen(m.received)} · ${m.from} · ${m.subject}${m.hasAttachment ? " 📎" : ""}${m.replied ? " (replied)" : ""}${m.summary ? `\n     ${m.summary.slice(0, 160)}` : ""}`),
  ].join("\n");
}
