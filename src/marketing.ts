// Marketing numbers: Google Analytics 4, read-only. Traffic, channels, conversions and funnels for gargreservations.com
// and the client sites. A service-account key signs its own token with the analytics.readonly scope, so nothing here can
// change a property, and the key never reaches the model. Other platforms (Meta Ads, Google Ads) wait for his opt-in.

import crypto from "node:crypto";
import fs from "node:fs";
import { config } from "./config.js";

export type Ga4Setup = { keyFile: string; propertyId: string; properties: string };
type ServiceKey = { client_email: string; private_key: string; token_uri?: string };

const SCOPE = "https://www.googleapis.com/auth/analytics.readonly";
const TOKEN_URI = "https://oauth2.googleapis.com/token";
const DATA_API = "https://analyticsdata.googleapis.com/v1beta";
const ADMIN_API = "https://analyticsadmin.googleapis.com/v1beta";

export const NOT_CONNECTED =
  "Google Analytics isn't connected yet. It needs a service-account JSON key with Viewer access on the GA4 property: set GA4_KEY_FILE (the key's path) and GA4_PROPERTY_ID in Kai's settings, then restart.";

export const ga4Setup = (): Ga4Setup => config.ga4;
export const ga4Connected = (s: Ga4Setup = ga4Setup()): boolean => Boolean(s.keyFile && fs.existsSync(s.keyFile));

function readKey(file: string): ServiceKey {
  let key: Partial<ServiceKey>;
  try {
    key = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<ServiceKey>;
  } catch {
    throw new Error("The GA4 key file can't be read as JSON.");
  }
  if (!key.client_email || !key.private_key) throw new Error("The GA4 key file isn't a service-account key (no client_email or private_key).");
  return key as ServiceKey;
}

const b64url = (v: string | Buffer) => Buffer.from(v).toString("base64url");

/** The signed assertion Google trades for an access token (RFC 7523), good for an hour. */
export function signAssertion(key: ServiceKey, nowSec = Math.floor(Date.now() / 1000), scope = SCOPE): string {
  const head = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims = b64url(JSON.stringify({ iss: key.client_email, scope, aud: key.token_uri || TOKEN_URI, iat: nowSec, exp: nowSec + 3600 }));
  const sig = crypto.createSign("RSA-SHA256").update(`${head}.${claims}`).sign(key.private_key);
  return `${head}.${claims}.${b64url(sig)}`;
}

const tokens = new Map<string, { token: string; until: number }>();

async function accessToken(s: Ga4Setup, fetchImpl: typeof fetch, scope = SCOPE): Promise<string> {
  if (!ga4Connected(s)) throw new Error(NOT_CONNECTED);
  const key = readKey(s.keyFile);
  const cached = tokens.get(`${key.client_email} ${scope}`);
  if (cached && cached.until > Date.now()) return cached.token;
  const res = await fetchImpl(key.token_uri || TOKEN_URI, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: signAssertion(key, undefined, scope) }).toString(),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`Google refused the GA4 key (${res.status}).`);
  const t = (await res.json()) as { access_token?: string; expires_in?: number };
  if (!t.access_token) throw new Error("Google sent no access token for the GA4 key.");
  tokens.set(`${key.client_email} ${scope}`, { token: t.access_token, until: Date.now() + Math.max(60, (t.expires_in ?? 3600) - 60) * 1000 });
  return t.access_token;
}

/** A token for another read-only Google API with the same service-account key (Search Console: seo.ts). */
export const googleToken = (scope: string, fetchImpl: typeof fetch = fetch, s: Ga4Setup = ga4Setup()) => accessToken(s, fetchImpl, scope);

/** Forget cached tokens (tests, or after the key changes). */
export const forgetGa4Tokens = () => tokens.clear();

/** "kanha", "Merrill", "properties/123" or "123" → the property's digits. Empty means the default property. */
export function resolveProperty(which: string | undefined, s: Ga4Setup = ga4Setup()): string {
  const q = (which ?? "").trim().toLowerCase().replace(/^properties\//, "");
  if (!q) {
    if (!s.propertyId) throw new Error("No default GA4 property: set GA4_PROPERTY_ID, or name one.");
    return s.propertyId;
  }
  if (/^\d+$/.test(q)) return q;
  const named = s.properties
    .split(",")
    .map((p) => p.split("=").map((x) => x.trim()))
    .filter(([n, id]) => n && /^\d+$/.test(id ?? ""));
  const hit = named.find(([n]) => n.toLowerCase() === q) ?? named.find(([n]) => n.toLowerCase().includes(q) || q.includes(n.toLowerCase()));
  if (!hit) throw new Error(`No GA4 property called "${which}". Known: ${named.map(([n]) => n).join(", ") || "none (set GA4_PROPERTIES)"}.`);
  return hit[1];
}

export type ReportQuery = {
  property?: string;
  start?: string;
  end?: string;
  metrics?: string[];
  dimensions?: string[];
  /** Keep rows where this dimension's value contains this text: { dimension: "pagePath", contains: "/book" }. */
  filter?: { dimension: string; contains: string };
  limit?: number;
};
export type Report = { property: string; start: string; end: string; dimensions: number; headers: string[]; rows: string[][]; rowCount: number; totals?: string[] };

const NAME = /^[A-Za-z][A-Za-z0-9_:]*$/;
const DATE = /^(\d{4}-\d{2}-\d{2}|today|yesterday|\d{1,4}daysAgo)$/;

/** The request body for runReport, checked so a bad name fails here with a clear line rather than as a 400. */
export function reportBody(q: ReportQuery) {
  const metrics = q.metrics?.length ? q.metrics : ["sessions", "totalUsers", "keyEvents"];
  const dimensions = q.dimensions ?? [];
  for (const n of [...metrics, ...dimensions, ...(q.filter ? [q.filter.dimension] : [])]) if (!NAME.test(n)) throw new Error(`"${n}" isn't a GA4 metric or dimension name.`);
  if (metrics.length > 10 || dimensions.length > 9) throw new Error("GA4 takes at most 10 metrics and 9 dimensions.");
  const start = q.start || "28daysAgo";
  const end = q.end || "today";
  for (const d of [start, end]) if (!DATE.test(d)) throw new Error(`"${d}" isn't a date GA4 reads (YYYY-MM-DD, today, yesterday, NdaysAgo).`);
  return {
    dateRanges: [{ startDate: start, endDate: end }],
    metrics: metrics.map((name) => ({ name })),
    ...(dimensions.length ? { dimensions: dimensions.map((name) => ({ name })) } : {}),
    ...(q.filter ? { dimensionFilter: { filter: { fieldName: q.filter.dimension, stringFilter: { matchType: "CONTAINS", value: q.filter.contains, caseSensitive: false } } } } : {}),
    orderBys: [{ metric: { metricName: metrics[0] }, desc: true }],
    limit: String(Math.min(Math.max(1, q.limit ?? 20), 250)),
    metricAggregations: ["TOTAL"],
  };
}

type RunReport = {
  dimensionHeaders?: { name: string }[];
  metricHeaders?: { name: string }[];
  rows?: { dimensionValues?: { value: string }[]; metricValues?: { value: string }[] }[];
  totals?: { metricValues?: { value: string }[] }[];
  rowCount?: number;
};

async function googleError(res: Response, what: string): Promise<Error> {
  const msg = ((await res.json().catch(() => ({}))) as { error?: { message?: string } }).error?.message;
  if (res.status === 403) return new Error(`The GA4 key has no access to ${what}: add the service account as a Viewer in GA4 Admin, and enable the API.${msg ? ` (${msg})` : ""}`);
  return new Error(`GA4 answered ${res.status} for ${what}${msg ? `: ${msg}` : ""}`);
}

/** One GA4 report. runReport is a POST, but it only reads. */
export async function ga4Report(q: ReportQuery, s: Ga4Setup = ga4Setup(), fetchImpl: typeof fetch = fetch): Promise<Report> {
  const property = resolveProperty(q.property, s);
  const body = reportBody(q);
  const token = await accessToken(s, fetchImpl);
  const res = await fetchImpl(`${DATA_API}/properties/${property}:runReport`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw await googleError(res, `property ${property}`);
  const r = (await res.json()) as RunReport;
  const dims = (r.dimensionHeaders ?? []).map((h) => h.name);
  return {
    property,
    start: body.dateRanges[0].startDate,
    end: body.dateRanges[0].endDate,
    dimensions: dims.length,
    headers: [...dims, ...(r.metricHeaders ?? []).map((h) => h.name)],
    rows: (r.rows ?? []).map((row) => [...(row.dimensionValues ?? []).map((v) => v.value), ...(row.metricValues ?? []).map((v) => v.value)]),
    rowCount: r.rowCount ?? r.rows?.length ?? 0,
    totals: r.totals?.[0]?.metricValues?.map((v) => v.value),
  };
}

const pretty = (v: string) => (/^-?\d+\.\d{3,}$/.test(v) ? String(Math.round(Number(v) * 100) / 100) : v);

export function reportText(r: Report): string {
  if (!r.rows.length) return `GA4 property ${r.property}, ${r.start} to ${r.end}: no data.`;
  const lines = [`GA4 property ${r.property}, ${r.start} to ${r.end} (${r.rowCount} row${r.rowCount === 1 ? "" : "s"}):`, r.headers.join(" | ")];
  for (const row of r.rows) lines.push(row.map(pretty).join(" | "));
  // Totals only mean something across rows, and only when the rows are split by a dimension.
  if (r.totals?.length && r.dimensions && r.rows.length > 1) lines.push(["TOTAL", ...Array(r.dimensions - 1).fill(""), ...r.totals].map(pretty).join(" | "));
  return lines.join("\n");
}

/** Every GA4 property the key can see, with its id, so he can name them in GA4_PROPERTIES. */
export async function ga4Properties(s: Ga4Setup = ga4Setup(), fetchImpl: typeof fetch = fetch): Promise<string> {
  const token = await accessToken(s, fetchImpl);
  const res = await fetchImpl(`${ADMIN_API}/accountSummaries?pageSize=200`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw await googleError(res, "the account list");
  const r = (await res.json()) as { accountSummaries?: { displayName?: string; propertySummaries?: { property: string; displayName?: string }[] }[] };
  const lines = (r.accountSummaries ?? []).flatMap((a) => (a.propertySummaries ?? []).map((p) => `${p.displayName ?? "(unnamed)"}: ${p.property.replace(/^properties\//, "")} (account ${a.displayName ?? "?"})`));
  return lines.length ? lines.join("\n") : "The GA4 key can't see any properties yet: add its email as a Viewer in GA4 Admin → Property access management.";
}
