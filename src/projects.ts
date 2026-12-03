// Krishna's code projects: a curated list (projects.json) plus whatever a scan of ~/Developer finds.
// Kairo opens them, reports git status across all of them, runs their dev servers and tests, deploys
// (always after asking), and hands coding jobs to Claude Code in a Terminal window he can watch.

import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { envFileKeys, log, paths } from "./config.js";
import { applescript } from "./control.js";
import { fileURLToPath } from "node:url";
import { isWindows, killTree, openThing, psq, runCmd, spawnCmd, toolPath, which, windowsConsole } from "./platform.js";

const run = promisify(execFile);
const HOME = os.homedir();

export const expandHome = (p: string): string => p.replace(/^~(?=$|[\\/])/, HOME);
export const tildify = (p: string): string => (p === HOME || p.startsWith(HOME + "/") || p.startsWith(HOME + path.sep) ? "~" + p.slice(HOME.length) : p);
const norm = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, "");

export type Project = {
  key: string;
  name: string;
  aliases: string[];
  /** Absolute path, if known. */
  path?: string;
  description?: string;
  url?: string;
  prod?: string;
  deploy?: string;
  afterDeploy?: string;
  docs?: string[];
  /** Found by the scan rather than listed in projects.json. */
  discovered?: boolean;
  remote?: string;
};

type Repo = { path: string; name: string; pkg?: string; remote?: string };
type Cache = { scannedAt: string; roots: string[]; repos: Repo[] };

// ---------------------------------------------------------------- finding projects

// archive/ holds old clones and dead copies (his rule: safe to delete), data/ holds datasets: neither is a project.
const SKIP = new Set(["node_modules", ".git", "dist", "build", ".next", "out", "vendor", "venv", ".venv", "__pycache__", "Library", ".cache", "target", "coverage", ".turbo", ".vercel", "archive", "data"]);

export function projectRoots(): string[] {
  const extra = (process.env.JARVIS_PROJECT_ROOTS ?? "").split(",").map((s) => s.trim()).filter(Boolean).map(expandHome);
  return [...new Set([path.join(HOME, "Developer"), ...extra])].filter((r) => fs.existsSync(r));
}

/** Walk the roots for git repos (and package/pyproject folders outside any repo). Doesn't descend into a found project. */
export async function scanRepos(roots = projectRoots(), maxDepth = 4): Promise<Repo[]> {
  const found: Repo[] = [];
  const walk = (dir: string, depth: number) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    const names = new Set(entries.map((e) => e.name));
    if (depth > 0 && (names.has(".git") || names.has("package.json") || names.has("pyproject.toml"))) {
      let pkg: string | undefined;
      try {
        pkg = (JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")) as { name?: string }).name;
      } catch {
        /* no package.json */
      }
      found.push({ path: dir, name: path.basename(dir), pkg });
      return;
    }
    if (depth >= maxDepth) return;
    for (const e of entries) {
      if (!e.isDirectory() || e.name.startsWith(".") || SKIP.has(e.name)) continue;
      walk(path.join(dir, e.name), depth + 1);
    }
  };
  for (const r of roots) walk(r, 0);
  await Promise.all(
    found.map(async (r) => {
      try {
        const { stdout } = await run("git", ["-C", r.path, "config", "--get", "remote.origin.url"], { timeout: 5000 });
        r.remote = stdout.trim() || undefined;
      } catch {
        /* not a git repo, or no remote */
      }
    }),
  );
  return found;
}

function readCache(): Cache | null {
  try {
    return JSON.parse(fs.readFileSync(paths.projectsCache, "utf8")) as Cache;
  } catch {
    return null;
  }
}

/** Rescan if the cache is missing, older than a day, or forced. */
export async function refreshScan(force = false): Promise<Cache> {
  const cached = readCache();
  if (!force && cached && Date.now() - Date.parse(cached.scannedAt) < 24 * 3600_000) return cached;
  const roots = projectRoots();
  const cache: Cache = { scannedAt: new Date().toISOString(), roots: roots.map(tildify), repos: await scanRepos(roots) };
  try {
    fs.writeFileSync(paths.projectsCache, JSON.stringify(cache, null, 2));
  } catch {
    /* read-only home: fine */
  }
  return cache;
}

type Curated = { projects?: Record<string, Partial<Project>> };

function readCurated(): Record<string, Partial<Project>> {
  try {
    return (JSON.parse(fs.readFileSync(paths.projects, "utf8")) as Curated).projects ?? {};
  } catch {
    return {};
  }
}

/** All projects: the curated ones (paths filled in from the scan when missing), then the rest of the scan. */
export function listProjects(cache: Cache | null = readCache()): Project[] {
  const repos = cache?.repos ?? [];
  const used = new Set<string>();
  const out: Project[] = [];
  for (const [key, c] of Object.entries(readCurated())) {
    const aliases = [...new Set([key, ...(c.aliases ?? []), c.name ?? key])];
    let p = c.path ? expandHome(c.path) : undefined;
    if (!p) {
      const want = new Set(aliases.map(norm));
      p = repos.find((r) => want.has(norm(r.name)) || (r.pkg && want.has(norm(r.pkg))))?.path;
    }
    const repo = p ? repos.find((r) => r.path === p) : undefined;
    if (p) used.add(p);
    out.push({ ...c, key, name: c.name ?? key, aliases, path: p, remote: repo?.remote } as Project);
  }
  for (const r of repos) {
    if (used.has(r.path)) continue;
    out.push({ key: r.name, name: r.name, aliases: [r.name, ...(r.pkg ? [r.pkg] : [])], path: r.path, remote: r.remote, discovered: true });
  }
  return out;
}

/** Find a project by what he called it ("the Merrill site", "kanha", "reservation"). */
export function findProject(query: string, projects = listProjects()): Project | null {
  const q = norm(query.replace(/\b(the|project|repo|site|website|app)\b/gi, ""));
  if (!q) return null;
  const keys = (p: Project) => [p.key, p.name, ...p.aliases, p.path ? path.basename(p.path) : ""].map(norm).filter(Boolean);
  return (
    projects.find((p) => keys(p).includes(q)) ??
    projects.find((p) => keys(p).some((k) => k.startsWith(q) || q.startsWith(k))) ??
    projects.find((p) => keys(p).some((k) => k.includes(q) || q.includes(k))) ??
    null
  );
}

export function requireProject(query: string): Project & { path: string } {
  const p = findProject(query);
  if (!p) throw new Error(`I don't know a project called "${query}". Known: ${listProjects().map((x) => x.name).join(", ") || "none yet (jarvis projects scan)"}.`);
  if (!p.path || !fs.existsSync(p.path)) {
    throw new Error(`I don't know where ${p.name} lives on this Mac. Add its "path" in ~/.jarvis/projects.json.`);
  }
  return p as Project & { path: string };
}

// ---------------------------------------------------------------- git

export type GitInfo = { branch: string; ahead: number; behind: number; changed: number; last: string; today: string[] };

/**
 * Branch, changes and recent commits. With everyBranch, commits on any branch by anyone count (his cloud
 * Claude Code sessions push to claude/… branches under their own name); otherwise his own, on this checkout.
 */
export async function gitInfo(dir: string, since = "midnight", everyBranch = false): Promise<GitInfo | null> {
  try {
    const { stdout } = await run("git", ["-C", dir, "status", "--porcelain=v1", "--branch"], { timeout: 15_000 });
    const lines = stdout.split("\n").filter(Boolean);
    const head = lines[0] ?? "";
    const branch = /^## (?:No commits yet on )?([^.\s]+)/.exec(head)?.[1] ?? "?";
    const ahead = Number(/ahead (\d+)/.exec(head)?.[1] ?? 0);
    const behind = Number(/behind (\d+)/.exec(head)?.[1] ?? 0);
    let last = "";
    let today: string[] = [];
    try {
      last = (await run("git", ["-C", dir, "log", "-1", "--format=%cr: %s"], { timeout: 10_000 })).stdout.trim();
      let email = "";
      try {
        email = (await run("git", ["-C", dir, "config", "user.email"], { timeout: 5000 })).stdout.trim();
      } catch {
        /* no identity */
      }
      const args = ["-C", dir, "log", `--since=${since}`, "--no-merges", "--format=%s"];
      if (everyBranch) args.push("--all");
      else if (email) args.push(`--author=${email}`);
      today = (await run("git", args, { timeout: 10_000 })).stdout.split("\n").filter(Boolean);
    } catch {
      /* empty repo */
    }
    return { branch, ahead, behind, changed: lines.length - 1, last, today };
  } catch {
    return null;
  }
}

export function scriptsOf(dir: string): Record<string, string> {
  try {
    return (JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")) as { scripts?: Record<string, string> }).scripts ?? {};
  } catch {
    return {};
  }
}

/** Bring remote branches up to date (his work often happens in cloud sessions that push to GitHub). */
async function fetchAll(dirs: string[]): Promise<void> {
  const queue = [...dirs];
  const worker = async () => {
    for (let d = queue.shift(); d; d = queue.shift()) {
      await run("git", ["-C", d, "fetch", "--all", "--prune", "--quiet"], { timeout: 30_000, env: { ...projectEnv(), GIT_TERMINAL_PROMPT: "0" } }).catch(() => {});
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]);
}

/** One line per project with something to say, or the details of one project. fetch: include what was pushed from elsewhere. */
export async function statusReport(query?: string, since = "midnight", fetch = false): Promise<string> {
  if (query) {
    const p = requireProject(query);
    if (fetch) await fetchAll([p.path]);
    const g = await gitInfo(p.path, since, fetch);
    const server = devServer(p.key);
    const scripts = Object.keys(scriptsOf(p.path));
    return [
      `${p.name} (${tildify(p.path)})${p.description ? " — " + p.description : ""}`,
      g
        ? `git: ${g.branch}${g.changed ? `, ${g.changed} uncommitted change${g.changed === 1 ? "" : "s"}` : ", clean"}${g.ahead ? `, ${g.ahead} unpushed` : ""}${g.behind ? `, ${g.behind} behind` : ""}; last commit ${g.last || "none"}`
        : "not a git repo",
      g?.today.length ? `today: ${g.today.slice(0, 8).join(" · ")}` : "",
      server ? `dev server running (${server.script}${server.url ? " at " + server.url : ""})` : "",
      scripts.length ? `scripts: ${scripts.join(", ")}` : "",
      p.prod ? `live: ${p.prod}` : "",
    ]
      .filter(Boolean)
      .join("\n");
  }
  const cache = await refreshScan();
  const projects = listProjects(cache).filter((p) => p.path && fs.existsSync(p.path));
  if (fetch) await fetchAll(projects.filter((p) => !p.discovered && p.remote).map((p) => p.path!));
  const rows = await Promise.all(projects.map(async (p) => ({ p, g: await gitInfo(p.path!, since, fetch && !p.discovered) })));
  const lines: string[] = [];
  for (const { p, g } of rows) {
    if (!g) continue;
    const bits = [
      g.today.length ? `${g.today.length} commit${g.today.length === 1 ? "" : "s"} (${g.today.slice(0, 3).join("; ")})` : "",
      g.changed ? `${g.changed} uncommitted` : "",
      g.ahead ? `${g.ahead} unpushed` : "",
    ].filter(Boolean);
    if (bits.length) lines.push(`${p.name}: ${bits.join(", ")}`);
  }
  return lines.length ? lines.join("\n") : `Nothing uncommitted or unpushed, and no commits ${since === "midnight" ? "today" : "since " + since}, across ${rows.length} projects.`;
}

// ---------------------------------------------------------------- opening things

function appInstalled(app: string): boolean {
  return [`/Applications/${app}.app`, path.join(HOME, "Applications", `${app}.app`)].some((p) => fs.existsSync(p));
}

/** His editor: JARVIS_EDITOR, else VS Code, Cursor, Zed, in that order. */
export function editorApp(): string | null {
  const want = process.env.JARVIS_EDITOR?.trim();
  if (want) return want;
  // Windows: the editors' own command-line launchers (code, cursor…) are how they open a folder.
  if (isWindows) return ["code", "cursor", "windsurf", "zed"].find((c) => which(c)) ?? null;
  return ["Visual Studio Code", "Cursor", "Zed", "Windsurf"].find(appInstalled) ?? null;
}

const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
const asq = (s: string) => '"' + s.replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';

/**
 * Run a command in a new Terminal window (his shell, his PATH and SSH keys), as Kairo. `command` is POSIX shell for
 * macOS; on Windows pass `windows`, the same thing as PowerShell (it opens in a new PowerShell window).
 */
export async function inTerminal(command: string, windows?: { script: string; vars?: Record<string, string> }): Promise<void> {
  if (isWindows) {
    if (!windows) throw new Error("No Windows version of this command.");
    await windowsConsole(windows.script, windows.vars);
    return;
  }
  await applescript(`tell application "Terminal"
  activate
  do script ${asq(command)}
end tell`);
}

export async function openProject(query: string, what: "editor" | "terminal" | "browser" | "all" = "editor"): Promise<string> {
  const p = requireProject(query);
  const done: string[] = [];
  if (what === "editor" || what === "all") {
    const app = editorApp();
    if (isWindows && app) spawnCmd(app, [p.path], { stdio: "ignore", detached: true }).unref();
    else await openThing(p.path, app ?? undefined);
    done.push(app ? `in ${app}` : isWindows ? "in Explorer" : "in Finder");
  }
  if (what === "terminal" || what === "all") {
    await inTerminal(`cd ${shq(p.path)}`, { script: `Set-Location -LiteralPath ${psq(p.path)}` });
    done.push("a Terminal there");
  }
  if (what === "browser" || what === "all") {
    const url = devServer(p.key)?.url ?? p.prod ?? p.url;
    if (url) {
      await openThing(url);
      done.push(url.includes("localhost") ? "the local site" : "the live site");
    }
  }
  return `Opened ${p.name} ${done.join(", ")}.`;
}

// ---------------------------------------------------------------- running scripts

type DevServer = { pid: number; script: string; log: string; url?: string; startedAt: string; path: string };

function readServers(): Record<string, DevServer> {
  try {
    return JSON.parse(fs.readFileSync(paths.devServers, "utf8")) as Record<string, DevServer>;
  } catch {
    return {};
  }
}
function writeServers(s: Record<string, DevServer>): void {
  fs.writeFileSync(paths.devServers, JSON.stringify(s, null, 2));
}
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

export function devServer(key: string): DevServer | null {
  const s = readServers()[key];
  return s && alive(s.pid) ? s : null;
}

/** Scripts Kairo runs on its own: servers, tests, checks, builds. Deploys, migrations, seeds and pushes are not on the list. */
const BACKGROUND = /^(dev|start|serve|preview|storybook)(:.*)?$/;
const FOREGROUND = /^(test|tests|lint|typecheck|type-check|types|check|build|e2e|format:check|prettier:check|test:.*|lint:.*|check:.*|e2e:.*|build:.*)$/;
const NEVER = /deploy|release|publish|migrat|seed|push|prod|reset|drop|destroy|db:|integration/i;

export function packageManager(dir: string): string {
  if (fs.existsSync(path.join(dir, "pnpm-lock.yaml"))) return "pnpm";
  if (fs.existsSync(path.join(dir, "yarn.lock"))) return "yarn";
  if (fs.existsSync(path.join(dir, "bun.lockb")) || fs.existsSync(path.join(dir, "bun.lock"))) return "bun";
  return "npm";
}

/** The environment for his projects: Kairo's own keys and settings stay out of them. */
export function projectEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (envFileKeys.has(k) || /^(ANTHROPIC_|CLAUDE|JARVIS_|CCR_|TELEGRAM_|CANVAS_|OLLAMA_)/.test(k)) continue;
    env[k] = v;
  }
  env.PATH = toolPath(process.env.PATH ?? env.Path ?? "");
  if (isWindows) delete env.Path; // Windows env names ignore case: keep one PATH, or the child sees two
  env.FORCE_COLOR = "0";
  env.NO_COLOR = "1";
  return env;
}

const stripAnsi = (s: string) => s.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "");
const tail = (s: string, n: number) => stripAnsi(s).split("\n").filter((l) => l.trim()).slice(-n).join("\n");

export async function runScript(query: string, script: string, openBrowser = true): Promise<string> {
  const p = requireProject(query);
  const scripts = scriptsOf(p.path);
  if (!scripts[script]) {
    const list = Object.keys(scripts);
    throw new Error(list.length ? `${p.name} has no "${script}" script. It has: ${list.join(", ")}.` : `${p.name} has no package.json scripts.`);
  }
  if (NEVER.test(script) || (!BACKGROUND.test(script) && !FOREGROUND.test(script))) {
    throw new Error(`I don't run "${script}" on my own${NEVER.test(script) ? " (it changes something outside this Mac)" : ""}. Use project_deploy for deploys, or ask ${"Krishna"} to run it.`);
  }
  const pm = packageManager(p.path);
  if (BACKGROUND.test(script)) return startServer(p, script, pm, openBrowser);
  try {
    const { stdout, stderr } = await runCmd(pm, ["run", script], { cwd: p.path, env: projectEnv(), timeout: 15 * 60_000, maxBuffer: 32 * 1024 * 1024 });
    return `${p.name}: ${script} passed.\n${tail(stdout + "\n" + stderr, 15)}`;
  } catch (e) {
    const err = e as { stdout?: string; stderr?: string; code?: number | string; killed?: boolean };
    if (err.killed) return `${p.name}: ${script} took over 15 minutes, so I stopped it.`;
    return `${p.name}: ${script} failed (exit ${err.code ?? "?"}).\n${tail((err.stdout ?? "") + "\n" + (err.stderr ?? ""), 40)}`;
  }
}

async function startServer(p: Project & { path: string }, script: string, pm: string, openBrowser: boolean): Promise<string> {
  const existing = devServer(p.key);
  if (existing) {
    if (openBrowser && existing.url) await openThing(existing.url).catch(() => {});
    return `${p.name}'s ${existing.script} server is already running${existing.url ? " at " + existing.url : ""}.`;
  }
  fs.mkdirSync(paths.logs, { recursive: true });
  const logFile = path.join(paths.logs, `dev-${p.key}.log`);
  const out = fs.openSync(logFile, "w");
  const child = spawnCmd(pm, ["run", script], { cwd: p.path, env: projectEnv(), detached: true, stdio: ["ignore", out, out] });
  child.unref();
  fs.closeSync(out);
  if (!child.pid) throw new Error(`Couldn't start ${pm} run ${script}.`);
  const servers = readServers();
  servers[p.key] = { pid: child.pid, script, log: logFile, startedAt: new Date().toISOString(), path: p.path };
  writeServers(servers);
  log("dev server", p.key, script, child.pid);
  // Wait for it to print its address (Next, Vite, Astro… all do), or to die.
  let url: string | undefined;
  for (let i = 0; i < 40 && !url; i++) {
    await new Promise((r) => setTimeout(r, 500));
    const text = fs.readFileSync(logFile, "utf8");
    const m = /(https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]):\d+)/.exec(stripAnsi(text));
    if (m) url = m[1].replace("0.0.0.0", "localhost").replace("127.0.0.1", "localhost");
    if (!alive(child.pid)) {
      delete servers[p.key];
      writeServers(servers);
      return `${p.name}'s ${script} server stopped right away:\n${tail(text, 25)}`;
    }
  }
  url ??= p.url;
  servers[p.key].url = url;
  writeServers(servers);
  if (url && openBrowser) await openThing(url).catch(() => {});
  return `${p.name} is running${url ? " at " + url : ""} (${pm} run ${script}).`;
}

export function stopServer(query: string): string {
  const p = requireProject(query);
  const servers = readServers();
  const s = servers[p.key];
  if (!s || !alive(s.pid)) {
    delete servers[p.key];
    writeServers(servers);
    return `${p.name} has no dev server running.`;
  }
  killTree(s.pid); // the whole process group (npm + next + workers); taskkill /T on Windows
  delete servers[p.key];
  writeServers(servers);
  return `Stopped ${p.name}'s ${s.script} server.`;
}

export function serverLogs(query: string, lines = 40): string {
  const p = requireProject(query);
  const file = [path.join(paths.logs, `deploy-${p.key}.log`), path.join(paths.logs, `dev-${p.key}.log`)]
    .filter((f) => fs.existsSync(f))
    .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0];
  if (!file) return `No logs for ${p.name} yet.`;
  return `${path.basename(file)}:\n${tail(fs.readFileSync(file, "utf8"), lines)}`;
}

// ---------------------------------------------------------------- deploying and delegating

/** Deploy in a Terminal window (his SSH keys and shell) and wait for it to finish. Only after he said yes. */
export async function deployProject(query: string, waitMs = 10 * 60_000): Promise<string> {
  const p = requireProject(query);
  if (!p.deploy) {
    throw new Error(`${p.name} has no deploy command. Add "deploy" to its entry in ~/.jarvis/projects.json (e.g. "npm run deploy" or "vercel --prod").`);
  }
  fs.mkdirSync(paths.logs, { recursive: true });
  const logFile = path.join(paths.logs, `deploy-${p.key}.log`);
  fs.writeFileSync(logFile, "");
  const marker = "KAIRO-DEPLOY-EXIT";
  // zsh keeps the pipeline's statuses in $pipestatus, bash in $PIPESTATUS; either way it's the deploy's own exit code.
  await inTerminal(`cd ${shq(p.path)} && (${p.deploy}) 2>&1 | tee ${shq(logFile)}; echo "${marker} \${pipestatus[1]:-\${PIPESTATUS[0]}}" >> ${shq(logFile)}`, {
    // cmd runs the deploy (it's written for a shell); each line is shown and appended to the log as UTF-8.
    script: [
      `Set-Location -LiteralPath ${psq(p.path)}`,
      `$log = ${psq(logFile)}`,
      `& cmd.exe /d /c "$env:KAI_DEPLOY 2>&1" | ForEach-Object { $_; [System.IO.File]::AppendAllText($log, "$_\`n") }`,
      `[System.IO.File]::AppendAllText($log, "${marker} $LASTEXITCODE\`n")`,
    ].join("\n"),
    vars: { KAI_DEPLOY: p.deploy },
  });
  log("deploy", p.key, p.deploy);
  const t0 = Date.now();
  while (Date.now() - t0 < waitMs) {
    await new Promise((r) => setTimeout(r, 2000));
    const text = fs.readFileSync(logFile, "utf8");
    const m = new RegExp(`${marker} (\\d+)`).exec(text);
    if (m) {
      const ok = m[1] === "0";
      const body = text.replace(new RegExp(`${marker}.*`), "");
      return ok
        ? `Deployed ${p.name}${p.prod ? " to " + p.prod : ""}.${p.afterDeploy ? " " + p.afterDeploy : ""}`
        : `${p.name}'s deploy failed (exit ${m[1]}):\n${tail(body, 30)}`;
    }
  }
  return `${p.name}'s deploy is still running in Terminal; ask me for its logs in a bit.`;
}

/** Find his Claude Code: his own install first (his login shell's PATH), else the one that ships with Kairo. */
async function claudeCommand(): Promise<string> {
  try {
    if (isWindows) {
      if (which("claude")) return "claude";
      throw new Error("not on PATH");
    }
    const { stdout } = await run("/bin/zsh", ["-lc", "command -v claude"], { timeout: 10_000 });
    if (stdout.trim()) return "claude";
  } catch {
    /* not on his PATH */
  }
  const bundled = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "node_modules", "@anthropic-ai", `claude-agent-sdk-${process.platform}-${process.arch}`, isWindows ? "claude.exe" : "claude");
  return fs.existsSync(bundled) ? (isWindows ? `& ${psq(bundled)}` : shq(bundled)) : "claude";
}

/** Hand a coding job to Claude Code in the project, in a Terminal window he can watch and steer. */
export async function codeTask(query: string, task: string, plan = false): Promise<string> {
  const p = requireProject(query);
  const dir = path.join(paths.workspace, "tasks");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${new Date().toISOString().replace(/[:.]/g, "-")}-${p.key}.md`);
  fs.writeFileSync(file, task.trim() + "\n");
  const claude = await claudeCommand();
  await inTerminal(`cd ${shq(p.path)} && ${claude}${plan ? " --permission-mode plan" : ""} "$(cat ${shq(file)})"`, {
    script: `Set-Location -LiteralPath ${psq(p.path)}\n${claude}${plan ? " --permission-mode plan" : ""} (Get-Content -Raw -LiteralPath ${psq(file)})`,
  });
  return `Claude Code is on it in ${p.name}${plan ? " (planning first)" : ""}, in a Terminal window.`;
}
