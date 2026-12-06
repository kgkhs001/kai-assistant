// The companies Krishna runs and which accounts each one uses, so "check Kanha" or "TruckDay's CI" needs no
// account talk. The registry is a plain file (~/.jarvis/companies.json): edit it, or let Kai update it.
//
// Credentials stay with the engine: GitHub tokens from `gh`, Vercel's from its CLI login, Supabase keys from the
// project's own .env, Stripe's from jarvis.env. Tools hand the model results, never the keys.

import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import { promisify } from "node:util";
import { config, paths } from "./config.js";

const run = promisify(execFile);
const home = os.homedir();
const expand = (p: string) => p.replace(/^~(?=$|\/)/, home);

export type Company = {
  key: string;
  name: string;
  legalName?: string;
  /** What it sells, in a few words. */
  what: string;
  aliases: string[];
  /** Keys in projects.json. The first is the main codebase: tickets work there. */
  projects: string[];
  github?: { account: string; repos: string[] };
  /** No teamId means the personal scope of the Vercel login. */
  vercel?: { project: string; teamId?: string }[];
  /** Service key and encryption key are read from envFile at runtime. */
  supabase?: { ref: string; envFile: string; supportTables?: boolean };
  stripe?: { account: string; live: boolean; note?: string };
  /** Checked for uptime. */
  sites: string[];
  email?: string;
  /** Business-only facts worth having at hand. */
  notes?: string;
  /** Not one of the two companies: client sites and the like. Watched for uptime only. */
  minor?: boolean;
};

export const COMPANIES_TEMPLATE: { _help: string[]; companies: Company[] } = {
  _help: ["The companies Kai runs for Krishna. projects are keys in projects.json; the first is the main codebase."],
  companies: [
    {
      key: "kanha",
      name: "Kanha",
      legalName: "Kanha LLC",
      what: "multi-tenant hotel PMS SaaS (gargreservations.com)",
      aliases: ["kanha", "connor", "kana", "kanna", "khanna", "reservation", "reservations", "pms", "superbook", "gargreservations"],
      projects: ["kanha"],
      github: { account: "ggcweb", repos: ["ggcweb/Kanha"] },
      vercel: [{ project: "reservation", teamId: "team_EDCMBc5gNc7sPMjqibHAHcJC" }],
      supabase: { ref: "lnqunlaucbpgjobbyqls", envFile: "~/Developer/companies/kanha/reservation/.env", supportTables: true },
      stripe: { account: "acct_1UVxYLQ764eyBmSH", live: true, note: "Platform account, Stripe Connect" },
      sites: ["https://gargreservations.com"],
      email: "kanhallc9@gmail.com",
      notes: "428 White Mountain Highway North, Conway, NH. Governing law: New Hampshire. Sandbox tenant: White Mountain Cottages. Pricing lives in docs/PRICING.md.",
    },
    {
      key: "gopala-labs",
      name: "Gopala Labs",
      legalName: "Gopala Labs LLC",
      what: "TruckDay: receiving and back-office PWA for independent grocery and c-stores",
      aliases: ["gopala", "gopala labs", "truckday", "truck day", "ag order receiving", "receiving app"],
      projects: ["truckday"],
      github: { account: "ggcweb", repos: ["ggcweb/TruckDay"] },
      vercel: [{ project: "truckday" }],
      sites: ["https://gopalalabs.com"],
      notes: "Billing is parked on purpose (billingEnabled() is off), so no Stripe. docs/DECISIONS.md is private: it stays on this Mac. Patent attorney: Steve Johnson. AGNE deal in negotiation.",
    },
    {
      key: "clients",
      name: "Client sites",
      legalName: "Akal LLC / Garg Web Development",
      what: "freelance sites",
      aliases: ["freelance", "ggcweb", "clients", "client sites"],
      projects: ["merrill", "haveli", "wm-cottages", "crawford-notch", "exit-28-pizza", "pnb-deli", "saco-website", "loyalty-program"],
      sites: ["https://merrillfarminn.com", "https://havelinorthconway.com"],
      minor: true,
    },
  ],
};

export function ensureCompanies(): boolean {
  if (fs.existsSync(paths.companies)) return false;
  fs.mkdirSync(paths.home, { recursive: true });
  fs.writeFileSync(paths.companies, JSON.stringify(COMPANIES_TEMPLATE, null, 2) + "\n", { mode: 0o600 });
  return true;
}

export function companies(): Company[] {
  try {
    return (JSON.parse(fs.readFileSync(paths.companies, "utf8")) as { companies?: Company[] }).companies ?? COMPANIES_TEMPLATE.companies;
  } catch {
    return COMPANIES_TEMPLATE.companies;
  }
}

/** The company he means: its key, name, or anything he'd call it (voice transcripts included). */
export function findCompany(q: string, list = companies()): Company | null {
  const s = q.trim().toLowerCase();
  if (!s) return null;
  return (
    list.find((c) => c.key === s || c.name.toLowerCase() === s) ??
    list.find((c) => c.aliases.includes(s)) ??
    list.find((c) => c.aliases.some((a) => a.length > 3 && s.includes(a))) ??
    null
  );
}

export function companyOfProject(projectKey: string, list = companies()): Company | null {
  return list.find((c) => c.projects.includes(projectKey)) ?? null;
}

/** One value out of a KEY=VALUE file (a project's .env), quotes stripped. */
export function envFileValue(file: string, key: string): string {
  try {
    for (const raw of fs.readFileSync(expand(file), "utf8").split(/\r?\n/)) {
      const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(raw);
      if (!m || m[1] !== key) continue;
      return m[2].trim().replace(/^(['"])(.*)\1$/, "$2");
    }
  } catch {
    /* no file */
  }
  return "";
}

export async function githubToken(account: string): Promise<string> {
  const { stdout } = await run("gh", ["auth", "token", "-u", account], { timeout: 10_000 });
  return stdout.trim();
}

/** The environment that points every CLI at this company, without changing any global login. */
export async function companyEnv(c: Company): Promise<Record<string, string>> {
  const env: Record<string, string> = { KAI_COMPANY: c.key };
  if (c.github) {
    env.GH_TOKEN = await githubToken(c.github.account).catch(() => "");
    env.GH_REPO = c.github.repos[0] ?? "";
    if (!env.GH_TOKEN) delete env.GH_TOKEN;
  }
  const v = c.vercel?.[0];
  if (v?.teamId) env.VERCEL_ORG_ID = v.teamId;
  if (v && process.env.VERCEL_TOKEN) env.VERCEL_TOKEN = process.env.VERCEL_TOKEN;
  if (c.stripe) env.STRIPE_ACCOUNT = c.stripe.account;
  if (c.supabase) env.SUPABASE_PROJECT_REF = c.supabase.ref;
  return env;
}

/** The registry, short, for the system prompt. */
export function companiesPrompt(): string {
  const rows = companies().map((c) => {
    const bits = [c.what];
    if (c.github) bits.push(`GitHub ${c.github.repos.join(", ")}`);
    if (c.vercel?.length) bits.push(`Vercel ${c.vercel.map((v) => v.project).join(", ")}`);
    if (c.supabase) bits.push(`Supabase ${c.supabase.ref}`);
    if (c.stripe) bits.push(`Stripe ${c.stripe.account}`);
    if (c.email) bits.push(c.email);
    return `- ${c.name}${c.minor ? " (uptime only)" : ""}: ${bits.join(" · ")}${c.notes ? `. ${c.notes}` : ""}`;
  });
  return `## The companies
${rows.join("\n")}
Accounts switch on their own: run any CLI through \`${config.name.toLowerCase()} as <company> <command>\` (\`kai as kanha gh pr list\`), which sets the right tokens for that one command and changes no global login. Personal and school GitHub is the kgkhs001 account: \`gh auth token -u kgkhs001\`.`;
}
