// Read-only access to the outside world for the checks and the ticket list. Nothing here writes: every call is a
// GET or a read-only CLI command, and the credentials never reach the model.

import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { envFileValue, githubToken, type Company } from "./companies.js";
import { config } from "./config.js";

const run = promisify(execFile);

/** `gh` as a given account, without changing which one is active. Returns parsed JSON. */
export async function gh<T>(account: string | undefined, args: string[], timeoutMs = 30_000): Promise<T> {
  const token = account ? await githubToken(account).catch(() => "") : "";
  const { stdout } = await run("gh", args, {
    timeout: timeoutMs,
    maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, ...(token ? { GH_TOKEN: token } : {}), GH_PROMPT_DISABLED: "1" },
  });
  return JSON.parse(stdout || "null") as T;
}

const VERCEL_AUTH = path.join(os.homedir(), "Library", "Application Support", "com.vercel.cli", "auth.json");

/**
 * A token of his own (VERCEL_TOKEN in ~/.jarvis/jarvis.env, made at vercel.com/account/tokens) wins: the CLI's sign-in
 * expires, and when it did on 2026-11-04 every check answered 403 for a month.
 */
function vercelToken(): string {
  if (process.env.VERCEL_TOKEN) return process.env.VERCEL_TOKEN;
  try {
    return (JSON.parse(fs.readFileSync(VERCEL_AUTH, "utf8")) as { token?: string }).token ?? "";
  } catch {
    return "";
  }
}

export type Deployment = { state: string; url: string; createdAt: number; sha?: string; message?: string };

/** The latest production deployment of a Vercel project. */
export async function latestProdDeployment(project: string, teamId?: string, fetchImpl = fetch): Promise<Deployment | null> {
  const token = vercelToken();
  if (!token) throw new Error("not signed in to the Vercel CLI");
  const q = new URLSearchParams({ app: project, target: "production", limit: "1" });
  if (teamId) q.set("teamId", teamId);
  const res = await fetchImpl(`https://api.vercel.com/v6/deployments?${q}`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15_000) });
  if (res.status === 401 || res.status === 403)
    throw new Error(`Vercel won't let Kai in (${res.status}): ${process.env.VERCEL_TOKEN ? "VERCEL_TOKEN in jarvis.env is expired or can't see this team" : "the Vercel CLI's sign-in has expired. Run `vercel login`, or for good: make a token at vercel.com/account/tokens and put it in ~/.jarvis/jarvis.env as VERCEL_TOKEN"}`);
  if (!res.ok) throw new Error(`Vercel answered ${res.status}`);
  const d = ((await res.json()) as { deployments?: Record<string, unknown>[] }).deployments?.[0];
  if (!d) return null;
  const meta = (d.meta ?? {}) as Record<string, string>;
  return {
    state: String(d.state ?? d.readyState ?? "UNKNOWN"),
    url: String(d.url ?? ""),
    createdAt: Number(d.createdAt ?? d.created ?? 0),
    sha: meta.githubCommitSha,
    message: meta.githubCommitMessage,
  };
}

/** SELECT through Supabase's REST API. GET only; `query` is a PostgREST query string. */
export async function supabaseSelect<T>(c: Company, table: string, query: string, fetchImpl = fetch): Promise<T[]> {
  if (!c.supabase) throw new Error(`${c.name} has no Supabase project on file`);
  const key = envFileValue(c.supabase.envFile, "SUPABASE_SERVICE_ROLE_KEY");
  if (!key) throw new Error(`no service key in ${c.supabase.envFile}`);
  const res = await fetchImpl(`https://${c.supabase.ref}.supabase.co/rest/v1/${encodeURIComponent(table)}?${query}`, {
    headers: { apikey: key, Authorization: `Bearer ${key}`, Accept: "application/json" },
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`Supabase answered ${res.status} for ${table}`);
  return (await res.json()) as T[];
}

/**
 * Open one of Kanha's encrypted columns. Envelope format, from the app's src/lib/crypto.ts:
 * v1.<iv>.<ciphertext>.<tag> or v2.<kid>.<iv>.<ciphertext>.<tag>, AES-256-GCM, the key from HKDF over ENCRYPTION_KEY.
 * Returns null when this Mac doesn't hold the key that wrote it.
 */
export function openEnvelope(envelope: string, rawHexKey: string): string | null {
  const parts = envelope.split(".");
  const fields = parts[0] === "v1" && parts.length === 4 ? parts.slice(1) : parts[0] === "v2" && parts.length === 5 ? parts.slice(2) : null;
  if (!fields || !/^[0-9a-fA-F]{64}$/.test(rawHexKey)) return null;
  try {
    const key = Buffer.from(crypto.hkdfSync("sha256", Buffer.from(rawHexKey, "hex"), Buffer.alloc(0), "lodgewise:pii:enc:v1", 32));
    const [iv, ct, tag] = fields.map((f) => Buffer.from(f, "base64url"));
    const d = crypto.createDecipheriv("aes-256-gcm", key, iv);
    d.setAuthTag(tag);
    return Buffer.concat([d.update(ct), d.final()]).toString("utf8");
  } catch {
    return null;
  }
}

/** GET from Stripe with the read-only key. */
export async function stripeGet<T>(endpoint: string, params: Record<string, string> = {}, fetchImpl = fetch): Promise<T> {
  if (!config.stripeReadKey) throw new Error("STRIPE_READ_KEY isn't set");
  const q = new URLSearchParams(params);
  const res = await fetchImpl(`https://api.stripe.com/v1/${endpoint}${q.size ? `?${q}` : ""}`, {
    headers: { Authorization: `Bearer ${config.stripeReadKey}` },
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`Stripe answered ${res.status} for ${endpoint}`);
  return (await res.json()) as T;
}

/** Is the site answering? Redirects are followed. */
export async function siteStatus(url: string, fetchImpl = fetch): Promise<{ ok: boolean; status: number; ms: number; error?: string }> {
  const start = Date.now();
  try {
    const res = await fetchImpl(url, { redirect: "follow", signal: AbortSignal.timeout(15_000), headers: { "User-Agent": "kai-uptime" } });
    return { ok: res.status < 500, status: res.status, ms: Date.now() - start };
  } catch (e) {
    return { ok: false, status: 0, ms: Date.now() - start, error: e instanceof Error ? e.message : String(e) };
  }
}
