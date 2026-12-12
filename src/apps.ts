// His apps, connected: Notion, Gmail and anything else with an MCP server, available to Kai in conversation and in
// background tasks as mcp__app_<name>__<tool>.
//
// A built-in catalog knows how to run the common ones and where he gets the one token or sign-in each needs. He
// connects one once (`kai connect notion`, or the board's Connect box): the token goes in ~/.jarvis/secrets (0600),
// the app is switched on in ~/.jarvis/apps.json, and every session from then on has it. Anything not in the catalog
// can be added to apps.json by hand, the same way as devices.json ({"command", "args", "env"} or {"url", "headers"}).
// Values may use ${secret:<name>} and ${ENV_VAR}.

import type { McpServerConfig } from "@anthropic-ai/claude-agent-sdk";
import fs from "node:fs";
import path from "node:path";
import { config, log, paths } from "./config.js";

export type AppSpec = {
  title: string;
  /** What it lets Kai do, in a few words. */
  does: string;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  /** The one thing he has to provide, and where he gets it. */
  token?: { secret: string; page: string; how: string; check?: { url: string; header: (t: string) => Record<string, string> } };
  /** A sign-in step the app's own server runs instead of a token (it opens the browser once). */
  signIn?: { args: string[]; how: string };
};

export const CATALOG: Record<string, AppSpec> = {
  notion: {
    title: "Notion",
    does: "search, read, create and update pages and databases",
    command: "npx",
    args: ["-y", "--prefer-offline", "@notionhq/notion-mcp-server"],
    env: { NOTION_TOKEN: "${secret:notion}" },
    token: {
      secret: "notion",
      page: "https://www.notion.so/profile/integrations",
      how: "Create an internal integration, copy its secret (starts with ntn_), then share the pages Kai should see with it (… menu → Connections).",
      check: { url: "https://api.notion.com/v1/users/me", header: (t) => ({ Authorization: `Bearer ${t}`, "Notion-Version": "2022-06-28" }) },
    },
  },
  gmail: {
    title: "Gmail",
    does: "search, read, draft, send and label his Gmail",
    command: "npx",
    args: ["-y", "--prefer-offline", "@artymclabin/gmail-mcp"],
    signIn: {
      args: ["-y", "@artymclabin/gmail-mcp", "auth"],
      how: "Needs a Google Cloud OAuth client (Desktop app) saved as ~/.gmail-mcp/gcp-oauth.keys.json; then a browser window asks him to allow it once.",
    },
  },
};

type AppEntry = Partial<AppSpec> & { enabled?: boolean };
const FILE = () => path.join(paths.home, "apps.json");
const SECRETS = () => path.join(paths.home, "secrets");

function readApps(): Record<string, AppEntry> {
  try {
    const raw = JSON.parse(fs.readFileSync(FILE(), "utf8")) as Record<string, AppEntry>;
    return Object.fromEntries(Object.entries(raw).filter(([k, v]) => !k.startsWith("_") && v && typeof v === "object"));
  } catch {
    return {};
  }
}

function writeApps(apps: Record<string, AppEntry>): void {
  fs.mkdirSync(path.dirname(FILE()), { recursive: true });
  fs.writeFileSync(FILE(), JSON.stringify({ _help: "Apps Kai can use. `kai connect <app>` adds one; set enabled:false to turn one off.", ...apps }, null, 2) + "\n");
}

export function secret(name: string): string {
  try {
    return fs.readFileSync(path.join(SECRETS(), `${name}.token`), "utf8").trim();
  } catch {
    return "";
  }
}

function saveSecret(name: string, value: string): void {
  fs.mkdirSync(SECRETS(), { recursive: true, mode: 0o700 });
  const f = path.join(SECRETS(), `${name}.token`);
  fs.writeFileSync(f, value.trim() + "\n", { mode: 0o600 });
  fs.chmodSync(f, 0o600);
}

function fill(v: string): string {
  return v.replace(/\$\{secret:([a-z0-9_-]+)\}/gi, (_, k: string) => secret(k)).replace(/\$\{([A-Z0-9_]+)\}/g, (_, k: string) => process.env[k] ?? "");
}

/** Each app with what it needs and whether it's ready. */
export function appList(): { name: string; spec: AppSpec; enabled: boolean; ready: boolean; missing?: string }[] {
  const mine = readApps();
  const names = new Set([...Object.keys(CATALOG), ...Object.keys(mine)]);
  return [...names].sort().map((name) => {
    const spec = { ...(CATALOG[name] ?? { title: name, does: "" }), ...mine[name] } as AppSpec;
    const enabled = mine[name]?.enabled ?? false;
    const runnable = Boolean(spec.command || spec.url);
    const needsToken = spec.token && !secret(spec.token.secret);
    const missing = !runnable ? "no command or url" : needsToken ? `a token (${spec.token!.page})` : undefined;
    return { name, spec, enabled, ready: enabled && !missing, missing };
  });
}

/** MCP servers for the apps he's connected, for every session (named app_<name>). */
export function appServers(): Record<string, McpServerConfig> {
  const out: Record<string, McpServerConfig> = {};
  for (const a of appList()) {
    if (!a.ready) continue;
    const s = a.spec;
    if (s.url) {
      out[`app_${a.name}`] = { type: "http", url: fill(s.url), headers: Object.fromEntries(Object.entries(s.headers ?? {}).map(([k, v]) => [k, fill(v)])) };
    } else if (s.command) {
      out[`app_${a.name}`] = {
        type: "stdio",
        command: s.command,
        args: (s.args ?? []).map(fill),
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "", ...Object.fromEntries(Object.entries(s.env ?? {}).map(([k, v]) => [k, fill(v)])) },
      };
    }
  }
  return out;
}

/** One line for the system prompt: what's connected, and what he could connect. */
export function appsPrompt(): string {
  const list = appList();
  const on = list.filter((a) => a.ready).map((a) => `${a.spec.title} (mcp__app_${a.name}__*: ${a.spec.does})`);
  const off = list.filter((a) => !a.ready).map((a) => a.spec.title);
  return [
    on.length ? `Connected apps: ${on.join("; ")}. Use them before the browser for anything in those apps.` : "",
    off.length ? `Not connected yet: ${off.join(", ")}. If a job needs one, use another way now (his real Chrome is signed in), and tell him once, in a line, that \`kai connect <app>\` would make it direct.` : "",
  ]
    .filter(Boolean)
    .join(" ");
}

/** Check a token works before keeping it. */
async function checkToken(spec: AppSpec, token: string): Promise<string | null> {
  const c = spec.token?.check;
  if (!c) return null;
  try {
    const r = await fetch(c.url, { headers: c.header(token), signal: AbortSignal.timeout(10_000) });
    return r.ok ? null : `${spec.title} said ${r.status} to that token.`;
  } catch (e) {
    return `Couldn't reach ${spec.title} to check the token (${e instanceof Error ? e.message : String(e)}). Saved it anyway.`;
  }
}

/** Connect an app: keep its token (if it takes one) and switch it on. Returns what happened, in a sentence. */
export async function connectApp(name: string, token?: string): Promise<{ ok: boolean; text: string }> {
  const key = name.toLowerCase();
  const spec = { ...(CATALOG[key] ?? {}), ...readApps()[key] } as AppSpec;
  if (!spec.title) return { ok: false, text: `I don't know ${name} yet. Add it to ${FILE()} with its MCP server's command or url.` };
  if (spec.token) {
    if (!token) return { ok: false, text: `${spec.title} needs a token: ${spec.token.page}. ${spec.token.how}` };
    const bad = await checkToken(spec, token);
    if (bad && !/Saved it anyway/.test(bad)) return { ok: false, text: bad };
    saveSecret(spec.token.secret, token);
  }
  const apps = readApps();
  apps[key] = { ...apps[key], enabled: true };
  writeApps(apps);
  log("app connected", key);
  return { ok: true, text: `${spec.title} is connected. ${config.name} can ${spec.does} from the next conversation on.` };
}

export function disconnectApp(name: string): string {
  const apps = readApps();
  const key = name.toLowerCase();
  if (!apps[key]) return `${name} wasn't connected.`;
  apps[key] = { ...apps[key], enabled: false };
  writeApps(apps);
  return `${CATALOG[key]?.title ?? name} is off. Its token is still in ${SECRETS()} if you turn it back on.`;
}

/** `kai apps`. */
export function appsText(): string {
  return appList()
    .map((a) => `${a.ready ? "✓" : a.enabled ? "!" : "·"} ${a.spec.title.padEnd(10)} ${a.ready ? "connected" : a.enabled ? `needs ${a.missing}` : `kai connect ${a.name}`}  ${a.spec.does}`)
    .join("\n");
}
