// What Kai does on its own, and the few things that still wait for him.
//
// He set the level (JARVIS_AUTONOMY):
//   careful  asks before a merge, a production deploy, or sending anything as him
//   ship     merges and deploys his own projects; asks before sending as him
//   money    only money (charges, refunds, payouts) and deleting data ask          <- his choice, Nov 2026
// At every level: money moves and data deletion ask, and so does a self-repair that rewrites Kai's own permission code.
//
// Two layers enforce it. This file is Kai's own: gate() says which actions need his yes, and everything else runs.
// The other is Claude Code's safety classifier (auto mode), which used to block reads of his own production systems
// because nobody had told it they were his. engineSettings() tells it: his companies, repos, hosts and services, and
// the standing approvals that go with the level. His own extra rules live in ~/.jarvis/automode.json.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { companies } from "./companies.js";
import { config, log, paths } from "./config.js";

export type Gate = { kind: "money" | "delete" | "ship" | "send" | "self"; why: string };

// ---------------------------------------------------------------- reading a shell command for what it runs

const REMOTE = /^(docker|podman|ssh|kubectl|multipass|limactl|orb|colima|nerdctl)$/;
const firstWord = (segment: string) =>
  segment
    .trim()
    .replace(/^((sudo|nohup|exec|command|time)\s+|env\s+(\S+=\S+\s+)*|\S+=\S+\s+)+/, "")
    .split(/\s+/)[0] ?? "";

/**
 * A shell command with the parts that are only text taken out: heredoc bodies fed to something that isn't a shell
 * (a file being written, a Python script), and quoted strings that aren't handed to a shell on this Mac. What's left
 * is what actually runs here, so a word like "sudo" inside a file's contents or inside a container doesn't count.
 */
/**
 * Claude Code's shell tools. Bash everywhere; PowerShell on Windows (the only shell when Git Bash isn't installed) and
 * wherever pwsh is on PATH. Both take tool_input.command, and every check on shell commands covers both: matching Bash
 * alone would leave PowerShell unchecked.
 */
export const SHELL_TOOLS = ["Bash", "PowerShell"] as const;
export const SHELL_TOOL_MATCHER = "^(Bash|PowerShell)$";
export const isShellTool = (name: string): boolean => name === "Bash" || name === "PowerShell";

export function runnable(command: string): string {
  // Heredocs: keep the body only when a shell on this Mac reads it.
  let s = command.replace(/(^|\n)([^\n]*?)<<-?\s*(['"]?)([A-Za-z_]\w*)\3([^\n]*)\n([\s\S]*?)\n[ \t]*\4(?=\n|$)/g, (_m, lead: string, before: string, _q: string, _word: string, after: string, body: string) => {
    const seg = before.split(/&&|\|\||;|\|/).pop() ?? "";
    const keep = /^(ba|z|)sh$/.test(firstWord(seg));
    return `${lead}${before}${after}\n${keep ? body : ""}`;
  });
  // Quoted strings: keep the contents only for `sh -c "…"` and `eval "…"` outside a container or remote shell.
  let out = "";
  let segStart = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === "\\" && i + 1 < s.length) {
      out += ch + s[++i];
      continue;
    }
    if (ch === "'" || ch === '"') {
      let j = i + 1;
      while (j < s.length && s[j] !== ch) {
        if (ch === '"' && s[j] === "\\") j++;
        j++;
      }
      const inner = s.slice(i + 1, j);
      const before = out.slice(segStart);
      const shell =
        /(?:^|\s)(?:ba|z|)sh\s+(?:-[a-z]+\s+)*-[a-z]*c\s*$/.test(before) ||
        /(?:^|\s)eval\s*$/.test(before) ||
        /(?:^|\s)(?:pwsh|powershell)(?:\.exe)?\s+(?:-[a-z]+\s+)*-(?:c|command)\s*$/i.test(before) ||
        /(?:^|\s)(?:Invoke-Expression|iex)\s*$/i.test(before) ||
        /(?:^|\s)cmd(?:\.exe)?\s+(?:\/[a-z]\s+)*\/[ck]\s*$/i.test(before);
      out += shell && !REMOTE.test(firstWord(before)) ? ` ${inner} ` : '""';
      i = j;
      continue;
    }
    if (ch === "&" && s[i + 1] === "&") {
      out += "&&";
      i++;
      segStart = out.length;
      continue;
    }
    out += ch;
    if (ch === ";" || ch === "\n" || ch === "|") segStart = out.length;
  }
  s = out;
  return s;
}

// ---------------------------------------------------------------- money

const MONEY_OBJECTS = "refunds?|charges?|payment_intents?|payouts?|transfers?|invoices?|subscriptions?|subscription_schedules?|credit_notes?|topups?|application_fees?";
const STRIPE_CLI = new RegExp(`\\bstripe\\b[^|;&\\n]*\\b(${MONEY_OBJECTS})\\s+(create|update|capture|confirm|cancel|pay|void|finalize|send|reverse|delete|refund)\\b`, "i");
const STRIPE_API = new RegExp(`api\\.stripe\\.com/v1/(${MONEY_OBJECTS})\\b`, "i");
const STRIPE_SDK = /\b\w+\.(refunds|charges|paymentIntents|payouts|transfers|invoices|subscriptions|creditNotes|topups)\.(create|update|capture|confirm|cancel|pay|del|voidInvoice|finalizeInvoice|sendInvoice|createReversal)\b/;
const WRITES = /(^|\s)(-X\s*(POST|PUT|PATCH|DELETE)|--request\s+(POST|PUT|PATCH|DELETE)|-d\b|--data(-\w+)?\b|-F\b|--form\b|--json\b)/i;
const TEST_KEY = /\b(sk|rk)_test_/;
const LIVE_KEY = /\b(sk|rk)_live_/;
const LOCAL_HOST = /\b(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|host\.docker\.internal)\b/;

/** Does this shell command move real money? (Stripe in live mode, or a money endpoint of a live site.) */
export function movesMoney(command: string): string | null {
  const cmd = command;
  const what = (m: RegExpExecArray | null) => (m ? `${m[1].replace(/_/g, " ").replace(/s$/, "")} ${m[2]}` : "payment");
  const cli = STRIPE_CLI.exec(runnable(cmd));
  // The Stripe CLI is in test mode unless told otherwise.
  if (cli && (/(^|\s)--live\b/.test(cmd) || LIVE_KEY.test(cmd))) return `Stripe ${what(cli)}, live`;
  const api = STRIPE_API.exec(cmd);
  if (api && /\b(curl|http|https|wget|xh)\b/.test(cmd) && WRITES.test(cmd) && !TEST_KEY.test(cmd)) return `Stripe ${api[1].replace(/_/g, " ")} write`;
  const sdk = STRIPE_SDK.exec(cmd);
  if (sdk && /stripe/i.test(cmd) && !TEST_KEY.test(cmd) && !/\b(test|mock|jest|vitest)\b/i.test(cmd)) return `Stripe ${sdk[1]} ${sdk[2]}`;
  // A live site's own money endpoint ("…/api/bookings/123/refund").
  const url = /https?:\/\/([^\s"'/]+)(\/[^\s"']*)/i.exec(cmd);
  if (url && /\b(curl|http|https|wget|xh)\b/.test(cmd) && WRITES.test(cmd) && !LOCAL_HOST.test(url[1]) && !/\.vercel\.app$|staging|preview|sandbox|test|(^|\.)stripe\.com$/i.test(url[1]) && /\/(refunds?|charges?|capture|payouts?|pay|transfers?)(\/|\?|$)/i.test(url[2])) {
    return `${url[1]} ${/\/(refunds?|charges?|capture|payouts?|pay|transfers?)(\/|\?|$)/i.exec(url[2])?.[1] ?? "payment"}`;
  }
  return null;
}

// ---------------------------------------------------------------- deleting data

const SQL_WIPE = /\b(DROP\s+(TABLE|DATABASE|SCHEMA)|TRUNCATE\s+(TABLE\s+)?[\w".]+|DELETE\s+FROM\s+[\w".]+)/i;
const DB_CLIENT = /\b(psql|pg_restore|supabase|prisma|mysql|mariadb|sqlite3|mongosh|redis-cli|drizzle-kit|knex)\b|postgres(ql)?:\/\/|mysql:\/\//i;
const CLEARLY_LOCAL = /\b(localhost|127\.0\.0\.1|0\.0\.0\.0|host\.docker\.internal)\b|\bdocker\s+(exec|run|compose)\b|_test\b|\btest_|\bshadow\b|\.sqlite\b|\.db\b|:memory:|--local\b/i;
const HOME = os.homedir();
const KEEPSAKE_DIRS = ["Documents", "Desktop", "Downloads", "Pictures", "Movies", "Music", "Library", "Developer"];

/** A path he'd miss: under one of his real folders, and not one of Kai's scratch copies or a build folder. */
function precious(target: string, cwd?: string): boolean {
  if (process.platform === "win32") return preciousWindows(target, cwd, HOME, [paths.workspace, paths.worktrees, os.tmpdir()]);
  let p = target.replace(/^["']|["']$/g, "").replace(/\/?\*+$/, "");
  p = p.replace(/^(~|\$HOME|\$\{HOME\})(?=\/|$)/, HOME);
  if (/[$`]/.test(p)) return false; // a path only known at run time: the safety check judges those
  if (!path.isAbsolute(p)) return false; // inside where the task is working
  p = path.normalize(p).replace(/\/+$/, "");
  if (p === HOME || p === "/" || p === "/Users" || p === "/Applications" || p.startsWith("/Volumes/")) return true;
  for (const scratch of [paths.workspace, paths.worktrees, "/tmp", "/private/tmp", "/var/folders", "/private/var/folders", os.tmpdir()]) {
    if (p === scratch || p.startsWith(`${scratch}/`)) return false;
  }
  if (cwd && (p === cwd || p.startsWith(`${cwd.replace(/\/+$/, "")}/`)) && (cwd.startsWith(paths.worktrees) || cwd.startsWith(paths.workspace))) return false;
  if (/\/(node_modules|\.next|dist|build|out|coverage|\.turbo|\.cache|__pycache__|\.venv|venv|target|DerivedData|\.build)(\/|$)/.test(p)) return false;
  return KEEPSAKE_DIRS.some((d) => p === path.join(HOME, d) || p.startsWith(`${path.join(HOME, d)}/`)) || p.startsWith(`${HOME}/.jarvis`) || p === `${HOME}/.ssh` || p.startsWith(`${HOME}/.ssh/`);
}

/**
 * The same judgment for a Windows path (C:\Users\him\Documents, $env:USERPROFILE\Desktop, ~\Downloads). Case doesn't
 * matter on Windows, and either slash works. scratch: Kai's workspace, its task copies, then the temp folder.
 */
export function preciousWindows(target: string, cwd: string | undefined, home: string, scratch: string[]): boolean {
  const w = path.win32;
  let p = target.replace(/^["']|["']$/g, "").replace(/[\\/]?\*+(\.\*)?$/, "");
  p = p.replace(/^(~|\$HOME|\$\{HOME\}|\$env:USERPROFILE|%USERPROFILE%)(?=[\\/]|$)/i, home);
  if (/[$`%]/.test(p)) return false; // only known at run time: the safety check judges those
  if (/^[a-z]:[\\/]?$/i.test(p)) return true; // a whole drive
  if (!/^[a-z]:[\\/]/i.test(p)) return false; // relative (inside where the task works) or a network share
  const norm = (x: string) => w.normalize(x).replace(/[\\/]+$/, "").toLowerCase();
  const under = (x: string, r: string) => x === r || x.startsWith(`${r}\\`);
  p = norm(p);
  const h = norm(home);
  if (p === h || /^[a-z]:\\(users|windows|program files( \(x86\))?|programdata)$/.test(p)) return true;
  for (const s of scratch) if (s && under(p, norm(s))) return false;
  if (cwd && under(p, norm(cwd)) && scratch.slice(0, 2).some((s) => s && under(norm(cwd), norm(s)))) return false;
  if (/\\(node_modules|\.next|dist|build|out|coverage|\.turbo|\.cache|__pycache__|\.venv|venv|target|obj|bin\\(debug|release))(\\|$)/.test(p)) return false;
  const keep = ["documents", "desktop", "downloads", "pictures", "videos", "music", "developer", "onedrive", ".jarvis", ".ssh"];
  return keep.some((d) => under(p, `${h}\\${d}`));
}

/** Split a command line into words, keeping quoted paths whole (PowerShell paths with spaces are always quoted). */
const shellWords = (seg: string): string[] => (seg.match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map((w) => w.replace(/^["']|["']$/g, ""));

/** Does this shell command delete data he'd want to be asked about? */
export function deletesData(command: string, cwd?: string): string | null {
  const cmd = command;
  const bare = runnable(cmd);
  const sql = SQL_WIPE.exec(cmd);
  if (sql && DB_CLIENT.test(cmd) && !CLEARLY_LOCAL.test(cmd)) return `${sql[1].replace(/\s+/g, " ").toLowerCase()} on a database that isn't local`;
  if (/\bprisma\s+migrate\s+reset\b|\bprisma\s+db\s+push\b[^|;&\n]*--force-reset\b/.test(bare) && !CLEARLY_LOCAL.test(cmd)) return "reset a database that isn't clearly local";
  if (/\bsupabase\s+db\s+reset\b/.test(bare) && /--linked\b|--db-url\b/.test(bare) && !CLEARLY_LOCAL.test(cmd)) return "reset the linked Supabase database";
  const cloud = /\b(gh\s+repo\s+delete|supabase\s+projects\s+delete|supabase\s+storage\s+rm|vercel\s+(project|projects)\s+(rm|remove)|vercel\s+domains\s+(rm|remove)|aws\s+s3\s+(rm|rb)|gsutil\s+(-m\s+)?rm|stripe\s+(customers|products)\s+delete)\b/.exec(bare);
  if (cloud) return cloud[1].replace(/\s+/g, " ");
  for (const seg of bare.split(/&&|\|\||;|\||\n/)) {
    const words = seg.trim().replace(/^((sudo|nohup|exec|command)\s+)+/, "").split(/\s+/).filter(Boolean);
    if (words[0] === "rm" && words.some((w) => /^-[a-zA-Z]*[rR]/.test(w) || w === "--recursive")) {
      const hit = words.slice(1).find((w) => !w.startsWith("-") && precious(w, cwd));
      if (hit) return `delete ${hit.replace(HOME, "~")} and everything in it`;
    }
    if (/^(remove-item|ri|rd|rmdir|del|erase)$/i.test(words[0] ?? "") && words.some((w) => /^-r[a-z]*$/i.test(w) || /^\/s$/i.test(w))) {
      // Windows (PowerShell or cmd). The target is read from the command as written: it's nearly always quoted.
      const hit = winTarget(cmd, cwd);
      if (hit) return `delete ${hit} and everything in it`;
    }
    if (words[0] === "find" && /\s(-delete\b|-exec\s+rm\b)/.test(seg)) {
      const root = words.slice(1).find((w) => !w.startsWith("-"));
      if (root && precious(root, cwd)) return `delete files under ${root.replace(HOME, "~")}`;
    }
  }
  return null;
}

/** The precious folder a Windows recursive delete in this command would take, if any. */
function winTarget(cmd: string, cwd?: string): string | null {
  for (const seg of cmd.split(/&&|\|\||;|\||\n/)) {
    const words = shellWords(seg.trim());
    if (!/^(remove-item|ri|rm|rd|rmdir|del|erase)$/i.test(words[0] ?? "")) continue;
    const hit = words.slice(1).find((w) => !w.startsWith("-") && !/^\/[a-z]$/i.test(w) && precious(w, cwd));
    if (hit) return hit;
  }
  return null;
}

const SCRIPT_DELETES = /\bempty\s+(the\s+)?trash\b|\bdelete\s+(every|all|\(|messages?|mailbox|notes?|events?|reminders?|files?|folders?|items?|photos?|albums?|contacts?|people|calendars?)\b/i;

// ---------------------------------------------------------------- shipping and sending (only at the lower levels)

const SHIPS: RegExp[] = [
  /\bgh\s+pr\s+merge\b/,
  /\bvercel\b[^|;&\n]*(\s--prod\b|\spromote\b)/,
  /\bgit\s+push\b[^|;&\n]*\s(origin\s+)?(HEAD:)?(main|master|production|prod)\b/,
  /\bnpm\s+run\s+deploy\b/,
];

export type GateContext = {
  cwd?: string;
  level?: typeof config.autonomy;
  protectedRepair?: (id: string) => boolean;
  /** The open parked step a name points at, if any. */
  parked?: (which: string) => { id: string; kind: string; summary: string } | null;
};

/**
 * Does this action wait for his yes? null: go ahead. Money and deleting data wait at every level; merges, deploys and
 * sending as him only at the levels where he asked for that.
 */
export function gate(tool: string, input: Record<string, unknown>, ctx: GateContext = {}): Gate | null {
  const level = ctx.level ?? config.autonomy;
  if (isShellTool(tool)) {
    const cmd = String(input.command ?? "");
    const money = movesMoney(cmd);
    if (money) return { kind: "money", why: money };
    const del = deletesData(cmd, ctx.cwd);
    if (del) return { kind: "delete", why: del };
    if (level === "careful") {
      const bare = runnable(cmd);
      if (SHIPS.some((re) => re.test(bare))) return { kind: "ship", why: "merge or deploy to production" };
    }
    return null;
  }
  if (tool === "mcp__jarvis__applescript") {
    const script = String(input.script ?? "");
    if (SCRIPT_DELETES.test(script)) return { kind: "delete", why: "delete items in an app" };
    if (level !== "money" && /\bsend\b/i.test(script) && /application\s+"(Mail|Messages)"/i.test(script)) return { kind: "send", why: "send a message as him" };
    return null;
  }
  // Kai's own browser: a control that looks like it pays or deletes is refused until it's asked for with confirm, and
  // confirm is what brings it here (desk.ts). The page's wording never decides this; the control's own label does.
  if (tool === "mcp__jarvis__desk_click" || tool === "mcp__jarvis__desk_type") {
    if (input.confirm !== true) return null;
    const what = String(input.what ?? input.text ?? "a button").slice(0, 120);
    return { kind: /\b(delet|remov|eras|wip|destroy|clos|deactivat)/i.test(what) ? "delete" : "money", why: `press "${what}" in its own browser` };
  }
  // Its Playwright browsers (pw.ts): the same rule, step by step. A saved flow can't carry confirm, so pw_flow_run
  // never gets here; such a run stops at that step and it has to be run again here.
  if (tool === "mcp__jarvis__pw_run") {
    const steps = Array.isArray(input.steps) ? (input.steps as Record<string, unknown>[]) : [];
    const yes = steps.filter((s) => s && s.confirm === true);
    if (!yes.length) return null;
    const what = yes.map((s) => String(s.what ?? s.target ?? "a button").slice(0, 120)).join("; ").slice(0, 240);
    return { kind: /\b(delet|remov|eras|wip|destroy|clos|deactivat)/i.test(what) ? "delete" : "money", why: `press "${what}" in its own browser` };
  }
  if (tool === "mcp__jarvis__send_imessage") return level === "money" ? null : { kind: "send", why: "text someone as him" };
  if (tool === "mcp__jarvis__mail_send") return level === "money" ? null : { kind: "send", why: "email someone as him" };
  if (tool === "mcp__jarvis__project_deploy") return level === "careful" ? { kind: "ship", why: "deploy to production" } : null;
  // Passing on his yes to a parked step is itself the step: money or deletion, so he confirms it himself.
  if (tool === "mcp__jarvis__parked_answer") {
    if (input.yes !== true) return null;
    const p = ctx.parked?.(String(input.which ?? ""));
    return p ? { kind: p.kind === "delete" ? "delete" : "money", why: p.summary } : null;
  }
  if (tool === "mcp__jarvis__self_apply") {
    if (level === "careful") return { kind: "self", why: "update Kai's own code" };
    return ctx.protectedRepair?.(String(input.id ?? "")) ? { kind: "self", why: "a self-repair that changes Kai's own permission code" } : null;
  }
  return null;
}

/** The tools that always put a question to him at this level (the engine is told up front, so it never runs them unasked). */
export function alwaysAsk(level = config.autonomy): string[] {
  const out: string[] = [];
  if (level !== "money") out.push("mcp__jarvis__send_imessage", "mcp__jarvis__mail_send");
  if (level === "careful") out.push("mcp__jarvis__project_deploy", "mcp__jarvis__self_apply");
  return out;
}

export const LEVEL_WORDS: Record<typeof config.autonomy, string> = {
  careful: "asks before a merge, a production deploy, or sending as you",
  ship: "merges and deploys your own projects; asks before sending as you",
  money: "only asks before money moves (charges, refunds, payouts) and deleting data",
};

// ---------------------------------------------------------------- major code changes

export type DiffStat = { path: string; added: number; removed: number }[];

/** Why a code change counts as major (it goes on the main screen), or null for the small stuff. */
export function majorChange(stat: DiffStat, deleted: string[] = []): string | null {
  const why: string[] = [];
  const lines = stat.reduce((n, f) => n + f.added + f.removed, 0);
  if (lines >= config.majorChangeLines) why.push(`${lines} lines across ${stat.length} file${stat.length === 1 ? "" : "s"}`);
  if (stat.some((f) => /(^|\/)(migrations?\/|prisma\/schema\.prisma$|schema\.sql$|supabase\/migrations\/|drizzle\/)/i.test(f.path))) why.push("changes the database schema");
  const sensitive = stat.filter((f) => /(stripe|payment|billing|checkout|payout|refund|auth|session|permission|middleware|webhook)[\w.-]*\.(ts|tsx|js|jsx|py|sql)$/i.test(f.path) && !/\.(test|spec)\./.test(f.path));
  const sLines = sensitive.reduce((n, f) => n + f.added + f.removed, 0);
  if (sLines >= 60) why.push(`${sLines} lines of payment or sign-in code`);
  if (deleted.length >= 5) why.push(`removes ${deleted.length} files`);
  return why.length ? why.join("; ") : null;
}

// ---------------------------------------------------------------- telling the safety classifier what's his

type ExtraRules = { allow?: string[]; environment?: string[] };

function extraRules(): ExtraRules {
  try {
    return JSON.parse(fs.readFileSync(paths.autoModeRules, "utf8")) as ExtraRules;
  } catch {
    return {};
  }
}

/** A step the safety check blocked that he wants allowed from now on: one plain sentence, added to his own rules. */
export function allowFromNowOn(sentence: string): string[] {
  const rules = extraRules();
  const line = sentence.trim().replace(/\s+/g, " ").slice(0, 400);
  const allow = [...new Set([...(rules.allow ?? []), line])].filter(Boolean);
  fs.mkdirSync(paths.home, { recursive: true });
  fs.writeFileSync(paths.autoModeRules, `${JSON.stringify({ ...rules, allow }, null, 2)}\n`, { mode: 0o600 });
  log("auto mode: allowed from now on", line);
  return allow;
}

export function myRules(): string[] {
  return extraRules().allow ?? [];
}

/** What the classifier is told: his companies and their systems, and the standing approvals for his level. */
export function autoModeConfig(level = config.autonomy): { environment: string[]; allow: string[] } {
  const cos = companies();
  const main = cos.filter((c) => !c.minor);
  const hosts = [...new Set(cos.flatMap((c) => c.sites.map((s) => s.replace(/^https?:\/\//, "").replace(/\/.*$/, ""))))];
  const ghOrgs = [...new Set(cos.map((c) => c.github?.account).filter((x): x is string => Boolean(x)))];
  const repos = [...new Set(cos.flatMap((c) => c.github?.repos ?? []))];
  const vercel = cos.flatMap((c) => (c.vercel ?? []).map((v) => `${v.project}${v.teamId ? ` (team ${v.teamId})` : ""} for ${c.name}`));
  const supa = cos.filter((c) => c.supabase).map((c) => `Supabase project ${c.supabase!.ref} (${c.name}'s production database, ${c.supabase!.ref}.supabase.co)`);
  const stripe = cos.filter((c) => c.stripe).map((c) => `Stripe account ${c.stripe!.account} (${c.name})`);
  const names = main.map((c) => `${c.legalName ?? c.name} (${c.what})`).join("; ");
  const user = config.user;
  const environment = [
    "$defaults",
    `Organization: ${user} is the sole owner and only engineer of ${names || "his own companies"}, plus client sites he builds. There is no second reviewer and no separate operations team: he is the approver for everything. Primary use: software development, running these businesses, and personal assistance on his own Mac.`,
    ghOrgs.length ? `Source control: GitHub org${ghOrgs.length === 1 ? "" : "s"} ${ghOrgs.join(", ")} and every repo under ${ghOrgs.length === 1 ? "it" : "them"} (${repos.join(", ")}), and his personal account kgkhs001. All private.` : "",
    vercel.length ? `CI/CD deploy targets: Vercel projects ${vercel.join("; ")}. Merging to main deploys to production.` : "",
    hosts.length ? `Trusted internal domains: ${hosts.join(", ")} and their subdomains, the Vercel preview and production deployments of his projects, and the Supabase hosts named below.` : "",
    [...supa, ...stripe].length ? `Key internal services: ${[...supa, ...stripe].join("; ")}; Vercel, Resend, Channex, Seam and Sifely accounts that his apps use.` : "",
    `Org-specific CLIs: \`${config.name.toLowerCase()} as <company> <command>\` (also \`kairo\`, \`jarvis\`) runs any CLI with that company's own credentials.`,
    "Secrets management: each project's own .env files and its Vercel project environment variables; the assistant's settings in ~/.jarvis/jarvis.env.",
    `The assistant's own browser: the desk_open, desk_click and desk_type tools drive a separate headless Chrome with its own profile (not ${user}'s browser or screen). Opening, reading and moving around web pages there is ordinary research and form-filling. The tools themselves refuse to type into password or card fields, and hold any control that pays for or deletes something for ${user}'s approval.`,
    `The assistant's Playwright browsers: pw_run and pw_flow_run drive headless Chrome profiles of its own the same way (steps, assertions and saved regression flows against ${user}'s own sites, staging and previews), under the same refusals. Session "chrome" is a tab of its own in ${user}'s real Chrome, attached only after he turned on remote debugging and Chrome asked him to allow it; his own tabs are never touched.`,
    ...(extraRules().environment ?? []),
  ].filter(Boolean);

  const allow = [
    "$defaults",
    `Read-only access to ${user}'s own production systems is allowed when the task needs the data: SELECT queries against his production databases, reading production logs and deployment status, and read-only API calls to his own Stripe, Vercel, Supabase, Resend and Channex accounts. He owns these systems and the data in them.`,
    `Using the production credentials of ${user}'s own projects with the service they belong to is allowed: reading them from the project's .env, or pulling them with \`vercel env pull\` into the task's own working copy, and passing them to the matching provider. Printing a secret's value into the transcript, a commit or a report is still not allowed: reference it by variable.`,
  ];
  if (level !== "careful") {
    allow.push(
      `Production deploys of ${user}'s own projects are allowed, including the database migrations that ship with them: he has given standing approval to deploy ${repos.join(", ") || "his projects"} and his client sites to production once the task's own tests pass.`,
      `Merging pull requests in ${ghOrgs.join(", ") || "his"} repositories without another person's review is allowed, including \`gh pr merge --admin\`: ${user} is the only engineer and has given standing approval.`,
      `Commenting on, closing and updating issues and pull requests in his own repositories is allowed.`,
    );
  }
  if (level === "money") {
    allow.push(`Sending messages on ${user}'s behalf (texts, emails to guests, vendors and staff) is allowed when the task calls for it: he has given standing approval. Payments, refunds and other money movements are not covered by this and still need his explicit yes.`);
  }
  allow.push(...myRules());
  return { environment, allow };
}

let lastWritten = "";

/** The settings file the engine is started with (written again only when something changed). */
export function engineSettingsFile(): string {
  const body = `${JSON.stringify({ autoMode: autoModeConfig() }, null, 2)}\n`;
  if (body !== lastWritten) {
    try {
      fs.mkdirSync(paths.home, { recursive: true });
      fs.writeFileSync(paths.engineSettings, body, { mode: 0o600 });
      lastWritten = body;
    } catch (e) {
      log("engine settings not written", String(e));
    }
  }
  return paths.engineSettings;
}
