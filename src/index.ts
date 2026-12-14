#!/usr/bin/env node
// jarvis — command line entry point.
//   jarvis                 chat in the terminal
//   jarvis "question"      one answer, then exit
//   jarvis serve           run the web app (and Telegram if configured); launchd runs this at login
//   jarvis brief           morning brief now; jarvis routine evening|weekly for the wrap-up and the weekly review
//   jarvis projects [scan] your code projects (from ~/.jarvis/projects.json and a scan of ~/Developer)
//   jarvis status          check Ollama, models, keys, services
//   jarvis voice [name]    list voices / switch voice (jarvis say "text" to hear it)
//   jarvis login           sign in with your Claude subscription (Pro/Max) instead of an API key; jarvis login key to go back
//   jarvis brain local     think with the Qwen model on this Mac (free, private, slower); jarvis brain claude to switch back
//   jarvis brain server <url> [model]   think with a big open model on your own AI server (e.g. over Tailscale)
//   jarvis memory ...      list | search <q> | add <text> | forget <id>
//   jarvis rename <Name>   give the assistant a new name (and wake word)
//   jarvis devices         external devices (robot arm, smart home…) and whether they're connected
//   jarvis open            open the web app
//   jarvis setup           create ~/.jarvis and template files
//   jarvis task "…" [--project X]   do something in the background while you work (you're told when it's done)
//   jarvis tasks [stop N]  background tasks: running, waiting for your okay, finished today
//   jarvis board           where everything stands (jarvis doctor runs every check first)
//   jarvis as <company> <command>   run a command with that company's accounts: jarvis as kanha gh pr list
//   jarvis tickets [company]  everything that needs fixing or answering, in one list
//   jarvis money           payments, subscriptions and bills
//   jarvis mail [account]  latest email in a connected mailbox; jarvis mail connect [account] links one (Kanha's Zoho)
//   jarvis skills [run <name>]  what Kai knows how to do
//   jarvis heal            self-repairs; jarvis heal apply <id> ships a waiting one
//   jarvis learn           run the learning pass now
//   jarvis cleanup [--dry-run]  clear finished task copies of the repos
//   jarvis tidy [--dry-run] [part…]  clear out after itself: memory, transcripts, workspace, copies, logs, records, tools
//   jarvis core            how tight memory is, what Kai and each task are holding, and how much may run right now
//   jarvis initiative      what it's holding to follow up on, and what it has done on its own lately
//   jarvis tools           the tools it has built for itself
//   jarvis desk [url]      open its own browser on your screen, to sign it in to a site
//   jarvis phone <token>   connect Telegram: sets the bot token and prints a one-time pairing code
//   jarvis update          rebuild and restart everything from the source folder (after editing it)
//   jarvis restart | logs  restart the engine / follow its log

import { execFile, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import readline from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { closeLiveSession, runJarvis, type ApprovalAnswer, type ApprovalRequest } from "./brain.js";
import { runBrief } from "./brief.js";
import { canvas } from "./canvas.js";
import { cleanupCopies, cleanupText } from "./cleanup.js";
import { companyEnv, ensureCompanies, findCompany } from "./companies.js";
import { config, ensureHome, log, paths, setEnvValue, wakeWords } from "./config.js";
import { boardText } from "./dashboard.js";
import { moneyReport, moneyText } from "./money.js";
import { runMonitors } from "./monitors.js";
import { runSkill, startScheduler } from "./scheduler.js";
import { applyRepair, selfText } from "./selfheal.js";
import { findSkill, skills } from "./skills.js";
import { ticketsText } from "./tickets.js";
import { devices } from "./devices.js";
import { memory } from "./memory.js";
import { ensurePersonalFiles } from "./personal.js";
import { listProjects, refreshScan, tildify } from "./projects.js";
import { enabledRoutines, ROUTINES, runRoutine, type Routine } from "./routines.js";
import { ollamaModels, ollamaVersion } from "./ollama.js";
import { startServer } from "./server.js";
import { clearSession, currentSession, touchSession } from "./sessions.js";
import { startTelegram } from "./telegram.js";
import { prewarmTts, synthesize, ttsEnabled, ttsInstalled, VOICE_LIST } from "./tts.js";

const [, , cmd = "", ...rest] = process.argv;
const arg = rest.join(" ").trim();

/** Run a command with a company's accounts. Nothing global changes, and it's gone when the command ends. */
/** Link a mailbox (one time, about two minutes in Zoho's API console), or show its latest email. */
async function mailCmd(args: string[]): Promise<void> {
  const mail = await import("./mail.js");
  if (args[0] !== "connect") {
    const a = mail.findAccount(args[0]);
    if (!(await mail.isConnected(a))) return void console.log(mail.NOT_CONNECTED(a));
    console.log(mail.listText(a, await mail.listMail(a, { limit: 15 }), `${a.address} Inbox`));
    return;
  }
  const a = mail.findAccount(args[1]);
  const rl = readline.createInterface({ input: stdin, output: stdout });
  console.log(`Linking ${a.address} (Zoho Mail) to ${config.name}. In the Zoho API console that just opened, signed in as ${a.address}:
  1. Add Client → Self Client → Create (skip if one exists).
  2. "Generate Code" tab → Scope: paste (it's on your clipboard)
       ${mail.ZOHO_SCOPES}
     Time Duration: 10 minutes · Description: Kai mail → Create → pick the Kanha LLC portal if asked → copy the code.
  3. "Client Secret" tab → copy the Client ID and Client Secret.
`);
  try {
    await new Promise<void>((res) => {
      const p = spawn("/usr/bin/pbcopy");
      p.on("close", () => res());
      p.stdin.end(mail.ZOHO_SCOPES);
    });
    spawn("/usr/bin/open", [`https://api-console.zoho.${a.dc}/`], { stdio: "ignore", detached: true }).unref();
  } catch {
    /* the URL and scope are printed above */
  }
  const clientId = (await rl.question("Client ID: ")).trim();
  const out = stdout.write.bind(stdout);
  stdout.write("Client Secret (hidden): ");
  (stdout as unknown as { write: (s: string) => boolean }).write = (s: string) => (s.includes("\n") ? out("\n") : true);
  const clientSecret = (await rl.question("")).trim();
  (stdout as unknown as { write: typeof out }).write = out;
  const code = (await rl.question("Code: ")).trim();
  rl.close();
  try {
    const id = await mail.connectZoho(a, clientId, clientSecret, code);
    const latest = await mail.listMail(a, { limit: 3 });
    console.log(`Connected ${a.address} (Zoho account ${id}). Saved in the Keychain as "${mail.KEYCHAIN_SERVICE}". Latest:`);
    console.log(mail.listText(a, latest, "Inbox"));
  } catch (e) {
    console.log(`Not connected: ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 1;
  }
}

async function asCmd(args: string[]): Promise<void> {
  const [who, command, ...cmdArgs] = args;
  const c = findCompany(who ?? "");
  if (!c || !command) {
    console.log("Usage: jarvis as <company> <command> [args…]   e.g. jarvis as kanha gh pr list");
    process.exitCode = 2;
    return;
  }
  const env = await companyEnv(c);
  const child = spawn(command, cmdArgs, { stdio: "inherit", env: { ...process.env, ...env } });
  await new Promise<void>((resolve) => {
    child.on("error", (e) => {
      console.error(e.message);
      process.exitCode = 127;
      resolve();
    });
    child.on("close", (code) => {
      process.exitCode = code ?? 1;
      resolve();
    });
  });
}

/** Ask the running engine to start a skill (it owns the task queue). */
async function postTask(skill: string): Promise<void> {
  const res = await fetch(`http://127.0.0.1:${config.port}/api/skills/run`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: skill }) });
  const data = (await res.json()) as { taskId?: number; error?: string };
  console.log(data.taskId ? `Started task ${data.taskId}.` : `Couldn't start it: ${data.error ?? res.status}`);
}

/** Connect Telegram without digging a chat id out of a log. */
async function phoneCmd(token: string): Promise<void> {
  if (!/^\d+:[\w-]{20,}$/.test(token)) {
    console.log(`In Telegram: message @BotFather, send /newbot, then run: ${config.name.toLowerCase()} phone <the token it gives you>`);
    return;
  }
  const code = `kai-${randomBytes(3).toString("hex")}`;
  setEnvValue("TELEGRAM_BOT_TOKEN", token);
  fs.writeFileSync(path.join(paths.home, "telegram.pairing"), code, { mode: 0o600 });
  console.log(`Saved. Restart with: ${config.name.toLowerCase()} restart. Then send your bot this message: ${code}`);
}

/**
 * launchd stops the engine with SIGTERM (an update, `kai restart`, a self-repair being applied). Background tasks stop
 * with it and stay in flight, so the next engine picks them up from where they were (tasks.ts stopForRestart), instead
 * of their processes running on as orphans and the tasks showing as failed.
 */
function stopCleanly(): void {
  let once = false;
  const stop = (sig: string) => {
    if (once) return;
    once = true;
    setTimeout(() => process.exit(0), 6000).unref();
    void import("./tasks.js")
      .then((m) => m.stopForRestart())
      .then(
        (n) => log("engine stopping", sig, n ? `${n} task${n === 1 ? "" : "s"} paused, to be picked up again` : ""),
        (e) => log("engine stopping", sig, `tasks not paused: ${String(e)}`),
      )
      .finally(() => process.exit(0));
  };
  process.on("SIGTERM", () => stop("SIGTERM"));
  process.on("SIGINT", () => stop("SIGINT"));
}

async function main(): Promise<void> {
  const { created } = ensureHome();
  created.push(...ensurePersonalFiles());
  ensureCompanies();
  switch (cmd) {
    case "serve":
      startServer();
      // The native core: watches memory and Kai's processes, and says how much may run (core.ts). Optional.
      void import("./core.js").then((m) => m.startCore());
      prewarmTts();
      console.log(`${config.name} is at http://localhost:${config.port}`);
      void startTelegram();
      startScheduler();
      void import("./mind.js").then((m) => m.mindStart());
      stopCleanly();
      return;
    case "as":
      return asCmd(rest);
    case "board":
      console.log(boardText());
      return;
    case "doctor": {
      const all = await runMonitors({ force: true, only: rest[0] });
      for (const c of all.sort((a, b) => a.group.localeCompare(b.group))) console.log(`${c.level.padEnd(4)} ${c.title}: ${c.summary}${c.needs ? `\n     → ${c.needs}` : ""}`);
      return;
    }
    case "tickets":
      console.log(await ticketsText(arg || undefined, true));
      return;
    case "money":
      console.log(moneyText(await moneyReport()));
      return;
    case "mail":
      return mailCmd(rest);
    case "skills": {
      if (rest[0] === "run") {
        const s = findSkill(rest[1] ?? "");
        if (!s) throw new Error(`No skill called "${rest[1] ?? ""}".`);
        await postTask(s.name);
        return;
      }
      for (const s of skills()) console.log(`${s.learned ? "*" : " "} ${s.name.padEnd(18)} ${s.description}${s.schedule ? ` [${s.schedule}]` : ""}`);
      return;
    }
    case "heal":
      if (rest[0] === "apply" && rest[1]) {
        // A person at a keyboard, on purpose: Kai's own shell has no terminal, so it can't approve its own repair this way.
        if (!stdin.isTTY) {
          console.error("heal apply needs a person at a terminal.");
          process.exitCode = 1;
          return;
        }
        const rl = readline.createInterface({ input: stdin, output: stdout });
        const yes = (await rl.question(`Apply self-repair ${rest[1]}? Type yes: `)).trim().toLowerCase() === "yes";
        rl.close();
        console.log(yes ? await applyRepair(rest[1]) : "Left as it is.");
      } else console.log(selfText());
      return;
    case "learn":
      await postTask("learn");
      return;
    case "cleanup":
      console.log(cleanupText(await cleanupCopies({ dryRun: rest.includes("--dry-run") })));
      return;
    case "core": {
      // The engine's core knows what's running; without the engine, the binary can still take one look by itself.
      const r = await fetch(`http://127.0.0.1:${config.port}/api/core`).then((x) => x.json() as Promise<{ text: string }>).catch(() => null);
      const { coreOnce } = await import("./core.js");
      console.log(r?.text ?? coreOnce() ?? "The core isn't built yet. With Rust installed (rustup.rs), mac/update.command builds it.");
      return;
    }
    case "free": {
      // Free memory from finished and crashed tasks' leftovers. The engine does it (it knows what's live).
      const dry = rest.includes("--dry-run");
      const r = await fetch(`http://127.0.0.1:${config.port}/api/reap${dry ? "?dry=1" : ""}`, { method: dry ? "GET" : "POST" }).then((x) => x.json() as Promise<{ text: string }>).catch(() => null);
      console.log(r ? r.text : "Kai's engine isn't running, so there's nothing to ask. Start it (kai serve) and try again.");
      return;
    }
    case "tidy": {
      const { tidy, tidyText } = await import("./housekeeping.js");
      const only = rest.filter((r) => !r.startsWith("--"));
      console.log(tidyText(await tidy({ dryRun: rest.includes("--dry-run"), only: only.length ? only : undefined })));
      return;
    }
    case "speed": {
      // How fast it's been answering, from its own log: by lane, cold against warm, and where the time went.
      const { speedText } = await import("./speed.js");
      const file = path.join(paths.logs, "jarvis.log");
      const size = fs.existsSync(file) ? fs.statSync(file).size : 0;
      const fd = size ? fs.openSync(file, "r") : -1;
      const buf = Buffer.alloc(Math.min(size, 8_000_000));
      if (fd >= 0) {
        fs.readSync(fd, buf, 0, buf.length, size - buf.length);
        fs.closeSync(fd);
      }
      console.log(speedText(buf.toString("utf8").split("\n"), { days: Number(rest[0]) || 7 }));
      return;
    }
    case "apps": {
      const { appsText } = await import("./apps.js");
      console.log(appsText());
      return;
    }
    case "connect": {
      // kai connect notion [token]: opens the page where he gets the token, asks for it, checks it, switches the app on.
      const { CATALOG, connectApp } = await import("./apps.js");
      const name = (rest[0] ?? "").toLowerCase();
      if (!name) {
        console.log(`Which app? ${Object.keys(CATALOG).join(", ")} (kai apps shows them all).`);
        return;
      }
      let token = rest[1];
      const spec = CATALOG[name];
      if (spec?.token && !token) {
        console.log(`${spec.title}: ${spec.token.how}`);
        spawn("open", [spec.token.page], { stdio: "ignore", detached: true }).unref();
        const rl = (await import("node:readline/promises")).createInterface({ input: process.stdin, output: process.stdout });
        token = (await rl.question("Paste the token here: ")).trim();
        rl.close();
      }
      if (spec?.signIn && !token) {
        console.log(`${spec.title}: ${spec.signIn.how}`);
        const r = spawnSync("npx", spec.signIn.args, { stdio: "inherit" });
        if (r.status !== 0) {
          console.log(`${spec.title}'s sign-in didn't finish. Run kai connect ${name} again when it's set up.`);
          return;
        }
      }
      const r = await connectApp(name, token);
      console.log(r.text);
      if (r.ok) console.log("It's in every conversation and task from the next one on.");
      return;
    }
    case "disconnect": {
      const { disconnectApp } = await import("./apps.js");
      console.log(disconnectApp(rest[0] ?? ""));
      return;
    }
    case "ideas": {
      const { ideasText } = await import("./ideas.js");
      console.log(ideasText());
      return;
    }
    case "eval": {
      // The replay test set: routing and the guard (free), and with --live the reply cases against the real brain.
      const { resultsText, runLive, runOffline } = await import("./evals.js");
      const results = [...runOffline(), ...(rest.includes("--live") ? await runLive() : [])];
      console.log(resultsText(results));
      if (results.some((r) => !r.ok)) process.exitCode = 1;
      return;
    }
    case "mode":
    case "modes": {
      // kai mode            which mode Kai is in, and the others
      // kai mode seo        switch (also: "SEO mode" out loud, or the menu bar)
      const { currentMode, modes, setMode } = await import("./modes.js");
      if (rest[0]) {
        const r = setMode(rest.join(" "));
        console.log(r.changed ? `Now in ${r.mode.title} mode: ${r.mode.short}` : `Already in ${r.mode.title} mode.`);
        return;
      }
      const cur = currentMode();
      console.log(modes().map((m) => `${m.key === cur.key ? "▸" : " "} ${m.key.padEnd(8)} ${m.title}: ${m.short}`).join("\n"));
      console.log("\nkai mode <name> switches. So does saying \"<name> mode\".");
      return;
    }
    case "routes": {
      // Which model does which kind of job well, from how his tasks went (routelearn.ts).
      const { routesText } = await import("./routelearn.js");
      console.log(routesText());
      return;
    }
    case "mind": {
      const { mindText } = await import("./mind.js");
      console.log(await mindText(rest.join(" ").trim() || undefined));
      return;
    }
    case "initiative": {
      const { initiativeText } = await import("./initiative.js");
      console.log(initiativeText());
      return;
    }
    case "tools": {
      const { ownTools, signature } = await import("./forge.js");
      const mine = ownTools();
      console.log(mine.length ? mine.map((t) => `${signature(t)}  [used ${t.uses}×]`).join("\n") : `None yet. ${config.name} saves a script as a tool the second time it writes the same one.`);
      return;
    }
    case "desk": {
      // The engine holds the browser when it's in use, so it has to be the one to put it on screen.
      const viaEngine = await fetch(`http://127.0.0.1:${config.port}/api/desk/show`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ url: rest[0] }), signal: AbortSignal.timeout(15_000) }).then((r) => r.ok, () => false);
      if (!viaEngine) {
        const { desk } = await import("./desk.js");
        await desk.show(rest[0]);
      }
      console.log(`${config.name}'s own browser is open. Sign in to what it should have, then close the window.\n(If the engine was using it, it starts again by itself, signed in.)`);
      return;
    }
    case "phone":
      return phoneCmd(rest[0] ?? "");
    case "brief":
      console.log(await runBrief());
      return;
    case "routine": {
      const r = (rest[0] ?? "") as Routine;
      if (!ROUTINES.includes(r)) {
        console.log(`Usage: jarvis routine ${ROUTINES.join(" | ")}   (on: ${enabledRoutines().join(", ") || "none"}; set JARVIS_ROUTINES in jarvis.env)`);
        return;
      }
      console.log(await runRoutine(r));
      return;
    }
    case "projects": {
      const cache = await refreshScan(rest[0] === "scan");
      for (const p of listProjects(cache)) console.log(`${p.discovered ? "·" : "✓"} ${p.name.padEnd(28)} ${p.path ? tildify(p.path) : "(path unknown: add it to projects.json)"}`);
      console.log(`\nScanned ${cache.roots.join(", ")} ${cache.scannedAt.slice(0, 16).replace("T", " ")}. Edit ${paths.projects}; rescan: jarvis projects scan`);
      return;
    }
    case "status":
      return status();
    case "brain":
      return brainCmd(rest);
    case "login":
      return loginCmd(rest[0] ?? "");
    case "voice":
      return voiceCmd(rest[0] ?? "");
    case "say":
      return sayCmd(arg || `Hello, ${config.address}. ${config.name} here. This is how I sound now.`);
    case "memory":
      return memoryCmd(rest[0] ?? "list", rest.slice(1).join(" "));
    case "open":
      execFile("open", [`http://localhost:${config.port}`]);
      return;
    case "rename":
      return renameCmd(arg);
    case "name":
      console.log(config.name);
      return;
    case "devices":
      return devicesCmd();
    case "task":
      return taskCmd(rest);
    case "tasks":
      return tasksCmd(rest);
    case "setup":
      console.log(created.length ? `Created:\n  ${created.join("\n  ")}` : `Already set up in ${paths.home}`);
      console.log(`Settings: ${paths.envFile}\nPersona:  ${paths.persona}`);
      return;
    case "help":
    case "--help":
    case "-h":
      console.log(
        fs.readFileSync(new URL(import.meta.url), "utf8").split("\n").slice(1).filter((l, i, all) => l.startsWith("//") && all.slice(0, i).every((x) => x.startsWith("//"))).map((l) => l.replace(/^\/\/ ?/, "")).join("\n"),
      );
      return;
    case "":
      return repl();
    default:
      return oneShot([cmd, ...rest].join(" "));
  }
}

function cliApprover(rl: readline.Interface) {
  return async (req: ApprovalRequest): Promise<ApprovalAnswer> => {
    stdout.write(`\n\n⚠️  Okay to ${req.summary}?\n${req.detail && req.detail !== req.summary ? `   ${req.detail.split("\n").join("\n   ")}\n` : ""}`);
    const a = (await rl.question("Allow? [y]es / [a]lways / [N]o ")).trim().toLowerCase();
    if (a === "a" || a === "always") return "always";
    return a === "y" || a === "yes";
  };
}

async function oneShot(prompt: string): Promise<void> {
  const rl = readline.createInterface({ input: stdin, output: stdout });
  const prev = currentSession("cli");
  const r = await runJarvis(prompt, {
    channel: "cli",
    sessionId: prev?.id,
    approver: cliApprover(rl),
    onText: (t) => stdout.write(t),
    onEvent: (ev) => ev.type === "tool" && stdout.write(`\n  · ${ev.summary}\n`),
  });
  if (r.sessionId) touchSession("cli", r.sessionId, prompt);
  stdout.write("\n");
  if (r.error) stdout.write(`(${r.error})\n`);
  rl.close();
  // One question, one answer: let go of the engine, or this command sits there holding it until it idles out.
  closeLiveSession();
}

async function repl(): Promise<void> {
  const rl = readline.createInterface({ input: stdin, output: stdout });
  console.log(`${config.name} — ${config.model}. /new starts a fresh thread, /quit exits.`);
  let sessionId = currentSession("cli")?.id;
  // eslint-disable-next-line no-constant-condition
  while (true) {
    const line = (await rl.question("\n› ")).trim();
    if (!line) continue;
    if (line === "/quit" || line === "/exit") break;
    if (line === "/new") {
      sessionId = undefined;
      clearSession("cli");
      console.log("New thread.");
      continue;
    }
    const r = await runJarvis(line, {
      channel: "cli",
      sessionId,
      approver: cliApprover(rl),
      onText: (t) => stdout.write(t),
      onEvent: (ev) => ev.type === "tool" && stdout.write(`\n  · ${ev.summary}\n`),
    });
    stdout.write("\n");
    if (r.error) stdout.write(`(${r.error})\n`);
    if (r.sessionId) {
      sessionId = r.sessionId;
      touchSession("cli", r.sessionId, line);
    }
  }
  rl.close();
}

function setEnv(key: string, value: string): void {
  let env = fs.existsSync(paths.envFile) ? fs.readFileSync(paths.envFile, "utf8") : "";
  const re = new RegExp(`^${key}=.*$`, "m");
  env = re.test(env) ? env.replace(re, () => `${key}=${value}`) : `${env.trimEnd()}\n${key}=${value}\n`;
  fs.writeFileSync(paths.envFile, env, { mode: 0o600 });
}

function restartEngine(): Promise<void> {
  return new Promise((resolve) => {
    if (process.platform !== "darwin") return resolve();
    execFile("launchctl", ["kickstart", "-k", `gui/${process.getuid?.() ?? 501}/com.krishna.jarvis`], () => resolve());
  });
}

/** Point a command name at the jarvis launcher, without ever replacing someone else's file. */
function linkCommand(file: string, target: string): void {
  try {
    const st = fs.lstatSync(file, { throwIfNoEntry: false });
    if (st && !(st.isSymbolicLink() && fs.readlinkSync(file) === target)) return;
    fs.rmSync(file, { force: true });
    fs.symlinkSync(target, file);
  } catch {
    /* not writable: fine, `jarvis` still works */
  }
}

async function renameCmd(raw: string): Promise<void> {
  const name = raw.trim().replace(/^["']|["']$/g, "");
  if (!/^[A-Za-z][A-Za-z]{1,19}$/.test(name)) {
    console.log(`Now: ${config.name}. Usage: jarvis rename <Name>   (one word, letters only, e.g. jarvis rename Vesper)`);
    return;
  }
  const pretty = name[0].toUpperCase() + name.slice(1).toLowerCase();
  setEnv("JARVIS_NAME", pretty);
  const lower = pretty.toLowerCase();
  const launcher = path.join(paths.bin, "jarvis");
  if (lower !== "jarvis" && fs.existsSync(launcher)) {
    linkCommand(path.join(paths.bin, lower), launcher);
    if (fs.existsSync("/usr/local/bin/jarvis")) linkCommand(`/usr/local/bin/${lower}`, launcher);
  }
  await restartEngine();
  console.log(`Done: I'm ${pretty} now. Say "${pretty}, …" (the voice app picks it up in a few seconds).`);
  console.log(`Wake words: ${wakeWords(pretty).join(", ")}. The app and Quick Actions take the new name the next time you run mac/install.sh.`);
}

async function devicesCmd(): Promise<void> {
  const list = devices();
  let st: Record<string, string> = {};
  try {
    const s = (await (await fetch(`http://127.0.0.1:${config.port}/api/status`, { signal: AbortSignal.timeout(4000) })).json()) as {
      devices?: { name: string; status: string }[];
    };
    st = Object.fromEntries((s.devices ?? []).map((d) => [d.name, d.status]));
  } catch {
    /* engine not running */
  }
  if (!list.length) console.log("No devices. Add one in " + paths.devices);
  for (const d of list) {
    const how = d.url ? d.url : [d.command, ...(d.args ?? [])].join(" ");
    console.log(`${st[d.name] === "connected" ? "✓" : "·"} ${d.name}${d.physical ? " (physical" + (d.trusted ? ", trusted" : ", asks before acting") + ")" : ""} — ${d.description ?? ""}`);
    console.log(`    ${st[d.name] ?? "not started yet"} · ${how}`);
  }
  console.log(`\nEdit ${paths.devices}, then: jarvis restart`);
}

async function voiceCmd(which: string): Promise<void> {
  if (!which) {
    console.log(`Voice: ${ttsEnabled() ? config.tts.voice : "macOS system voice"}${!ttsInstalled() ? "  (neural voice not installed: re-run mac/install.sh)" : ""}\n`);
    for (const v of VOICE_LIST) console.log(`  ${v.id === config.tts.voice ? "›" : " "} ${v.id.padEnd(11)} ${v.label}`);
    console.log(`\nSwitch:  jarvis voice am_michael      Hear it:  jarvis say "hello"      Built-in macOS voice:  jarvis voice system`);
    return;
  }
  if (which === "system") {
    setEnv("JARVIS_TTS", "system");
  } else {
    if (!VOICE_LIST.some((v) => v.id === which) && !/^[ab][fm]_[a-z]+$/.test(which)) {
      console.log(`Unknown voice "${which}". Run: jarvis voice`);
      return;
    }
    setEnv("JARVIS_TTS", "kokoro");
    setEnv("JARVIS_VOICE", which);
    config.tts.voice = which;
  }
  await restartEngine();
  console.log(`Voice set to ${which}.`);
  if (which !== "system") await sayCmd(`Hello, ${config.address}. ${config.name} here. This is how I sound now.`, which);
}

async function sayCmd(text: string, voice?: string): Promise<void> {
  if (!ttsInstalled()) {
    execFile("say", [text]);
    return;
  }
  let wav: Buffer;
  try {
    // Reuse the running engine's warm voice worker instead of loading a second copy of the model.
    const res = await fetch(`http://127.0.0.1:${config.port}/api/speak`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text, voice }),
      signal: AbortSignal.timeout(60_000),
    });
    if (!res.ok) throw new Error(String(res.status));
    wav = Buffer.from(await res.arrayBuffer());
  } catch {
    wav = await synthesize(text, voice);
  }
  const file = path.join(os.tmpdir(), `jarvis-say-${Date.now()}.wav`);
  fs.writeFileSync(file, wav);
  await new Promise<void>((resolve) => execFile("afplay", [file], () => resolve()));
  fs.rm(file, { force: true }, () => {});
  process.exit(0);
}

async function brainCmd(args: string[]): Promise<void> {
  const which = args[0] ?? "";
  if (!["claude", "local", "server"].includes(which)) {
    const now =
      config.brain === "local" ? ` (${config.localBrainModel}, on this Mac)` : config.brain === "server" ? ` (${config.server.model} at ${config.server.url})` : config.brain === "claude" ? ` (${config.model})` : "";
    console.log(`Brain: ${config.brain}${now}\nUsage: jarvis brain claude | jarvis brain local | jarvis brain server <url> [model]`);
    return;
  }
  if (which === "server") {
    const url = (args[1] ?? config.server.url).replace(/\/$/, "");
    if (!/^https?:\/\/\S+$/.test(url)) {
      console.log("Usage: jarvis brain server <url> [model]   e.g. jarvis brain server http://ai-box:8080 qwen3.8-flash-next");
      return;
    }
    const models = await serverModels(url);
    if (models === null) console.log(`Couldn't reach ${url} right now (is it on, and is Tailscale connected?). Saving it anyway.`);
    else if (models.length) console.log(`Models on ${url}: ${models.join(", ")}`);
    const model = args[2] ?? (config.server.model || models?.[0] || "");
    if (!model) {
      console.log("Which model? Usage: jarvis brain server <url> <model>");
      return;
    }
    if (models?.length && !models.includes(model)) console.log(`Note: the server doesn't list "${model}".`);
    setEnv("JARVIS_SERVER_URL", url);
    setEnv("JARVIS_SERVER_MODEL", model);
  }
  setEnv("JARVIS_BRAIN", which);
  console.log(`Brain set to ${which}${which === "server" ? ` (${args[2] ?? (config.server.model || "")} at ${(args[1] ?? config.server.url).replace(/\/$/, "")})` : ""}.`);
  if (which === "local") {
    const models = await ollamaModels();
    if (!models.some((m) => m === config.localBrainModel || m === config.localBrainModel + ":latest")) {
      console.log(`Model ${config.localBrainModel} isn't in Ollama yet. Create it with:\n  ollama create ${config.localBrainModel} -f mac/Modelfile.local`);
    }
  }
  if (process.platform === "darwin") {
    execFile("launchctl", ["kickstart", "-k", `gui/${process.getuid?.() ?? 501}/com.krishna.jarvis`], (err) =>
      console.log(err ? "Restart to apply: jarvis restart" : "Restarted."),
    );
  }
}

/** Model names an Anthropic/OpenAI-compatible server offers (null if it can't be reached). */
async function serverModels(url: string): Promise<string[] | null> {
  try {
    const res = await fetch(`${url}/v1/models`, {
      headers: config.server.token ? { Authorization: `Bearer ${config.server.token}` } : {},
      signal: AbortSignal.timeout(8000),
    });
    const body = (await res.json()) as { data?: { id?: string }[]; models?: { name?: string; model?: string }[] };
    const list = body.data?.map((m) => m.id) ?? body.models?.map((m) => m.name ?? m.model) ?? [];
    return list.filter((m): m is string => typeof m === "string" && m.length > 0);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- signing in to Claude

/** The Claude Code engine that ships with the Agent SDK: the same one the assistant runs. */
function engineBinary(): string | null {
  const require = createRequire(import.meta.url);
  const exe = process.platform === "win32" ? "claude.exe" : "claude";
  for (const pkg of [`@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}`, `@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}-musl`]) {
    try {
      const bin = path.join(path.dirname(require.resolve(`${pkg}/package.json`)), exe);
      if (fs.existsSync(bin)) return bin;
    } catch {
      /* not installed for this platform */
    }
  }
  return null;
}

/** The environment for checking or making the subscription sign-in: without API keys, which would take precedence. */
function signInEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const k of Object.keys(env)) {
    if (/^(ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN|ANTHROPIC_BASE_URL|CLAUDECODE)$/.test(k) || (/^CLAUDE_CODE_/.test(k) && k !== "CLAUDE_CODE_OAUTH_TOKEN")) delete env[k];
  }
  return env;
}

type AuthStatus = { loggedIn?: boolean; authMethod?: string; apiProvider?: string; email?: string; subscriptionType?: string; orgName?: string };

function authStatus(bin: string): Promise<AuthStatus | null> {
  return new Promise((resolve) => {
    execFile(bin, ["auth", "status", "--json"], { env: signInEnv(), timeout: 20_000 }, (_err, out) => {
      try {
        resolve(JSON.parse(String(out)) as AuthStatus);
      } catch {
        resolve(null);
      }
    });
  });
}

/** Signed in with a Claude account (subscription), not an API key or a cloud provider. */
const onSubscription = (st: AuthStatus | null): boolean =>
  Boolean(st?.loggedIn) && !/api.?key|console/i.test(st?.authMethod ?? "") && (!st?.apiProvider || st.apiProvider === "firstParty");

function describe(st: AuthStatus | null): string {
  const who = [st?.email, st?.subscriptionType ? `${st.subscriptionType} plan` : ""].filter(Boolean).join(", ");
  return who ? ` (${who})` : "";
}

/** Read a secret from the terminal without echoing it. */
async function hiddenPrompt(question: string): Promise<string> {
  stdout.write(question);
  if (!stdin.isTTY) {
    const rl = readline.createInterface({ input: stdin });
    const line = await rl.question("");
    rl.close();
    return line.trim();
  }
  return new Promise((resolve) => {
    let buf = "";
    const done = (value: string) => {
      stdin.off("data", onData);
      stdin.setRawMode(false);
      stdin.pause();
      stdout.write("\n");
      resolve(value.trim());
    };
    const onData = (chunk: Buffer | string) => {
      for (const c of String(chunk)) {
        if (c === "\r" || c === "\n") return done(buf);
        if (c === "\u0003") {
          done("");
          process.exit(130);
        }
        if (c === "\u007f" || c === "\b") buf = buf.slice(0, -1);
        else if (c >= " ") buf += c;
      }
    };
    stdin.setRawMode(true);
    stdin.resume();
    stdin.on("data", onData);
  });
}

async function loginCmd(sub: string): Promise<void> {
  if (sub === "key") {
    if (!config.hasAnthropicKey) {
      const key = await hiddenPrompt("Paste your Anthropic API key (input is hidden), or press Enter to cancel: ");
      if (!key) return console.log("Nothing changed.");
      if (!/^sk-ant-[\w-]{20,}$/.test(key)) return console.log("That doesn't look like an Anthropic API key (sk-ant-…). Nothing changed.");
      setEnv("ANTHROPIC_API_KEY", key);
    }
    setEnv("JARVIS_AUTH", "api-key");
    await restartEngine();
    return console.log(`${config.name} now uses the API key (billed per use). Back to your subscription: jarvis login`);
  }
  const bin = engineBinary();
  if (!bin) return console.log("Couldn't find the Claude engine. Run mac/install.sh first.");
  let st = await authStatus(bin);
  if (sub === "status") {
    console.log(onSubscription(st) ? `Signed in to Claude${describe(st)}.` : "Not signed in with a Claude subscription. Run: jarvis login");
    return console.log(`${config.name} uses: ${config.auth === "subscription" ? "your Claude subscription" : "the API key"}.`);
  }
  // Always sign in again when he asks: a sign-in can look fine here and still be expired on Anthropic's side (it
  // couldn't be refreshed on 2026-12-05, and this used to skip straight past the browser).
  {
    console.log("Opening the Claude sign-in in your browser. Use the account that has your Pro/Max plan.\n");
    await new Promise<void>((resolve) => {
      const p = spawn(bin, ["auth", "login", "--claudeai"], { stdio: "inherit", env: signInEnv() });
      p.on("exit", () => resolve());
      p.on("error", () => resolve());
    });
    st = await authStatus(bin);
  }
  if (!onSubscription(st)) return console.log("\nNot signed in, so nothing changed. Try again: jarvis login");
  setEnv("JARVIS_AUTH", "subscription");
  await restartEngine();
  console.log(`\nSigned in to Claude${describe(st)}. ${config.name} now runs on your subscription: no API key, no per-use bill.`);
  console.log("It counts toward your plan's usage limits, the same as using Claude Code.");
  if (config.hasAnthropicKey) console.log("Your API key stays in jarvis.env, unused. To switch back: jarvis login key");
  if (config.brain !== "claude") console.log(`(The brain is set to ${config.brain}; to think with Claude: jarvis brain claude)`);
}

/** Background tasks run in the engine (so they outlive this command and can tell him when they're done). */
async function engineApi<T>(p: string, body?: unknown): Promise<T> {
  const res = await fetch(`http://127.0.0.1:${config.port}${p}`, {
    method: body ? "POST" : "GET",
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30_000),
  }).catch(() => null);
  if (!res) throw new Error(`The engine isn't running. Start it with: jarvis restart`);
  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
  return data;
}

async function taskCmd(args: string[]): Promise<void> {
  const i = args.indexOf("--project");
  const project = i >= 0 ? args[i + 1] : undefined;
  const instructions = args.filter((_, j) => i < 0 || (j !== i && j !== i + 1)).join(" ").trim();
  if (!instructions) return console.log('Usage: jarvis task "what to do" [--project kanha]');
  try {
    const { task } = await engineApi<{ task: { id: number; title: string; status: string; branch?: string } }>("/api/tasks", { instructions, project });
    console.log(`Task ${task.id} ${task.status === "queued" ? "queued" : "started"}: ${task.title}${task.branch ? ` (branch ${task.branch})` : ""}. You'll be told when it's done; check with: jarvis tasks`);
  } catch (e) {
    console.log(e instanceof Error ? e.message : String(e));
  }
}

async function tasksCmd(args: string[]): Promise<void> {
  try {
    if (args[0] === "stop" || args[0] === "cancel") {
      const { text } = await engineApi<{ text: string }>("/api/tasks/cancel", { task: args.slice(1).join(" ") });
      return console.log(text);
    }
    const { text } = await engineApi<{ text: string }>("/api/tasks");
    console.log(text);
    console.log(`
Reports: ${tildify(paths.taskResults)}`);
  } catch (e) {
    console.log(e instanceof Error ? e.message : String(e));
  }
}

async function status(): Promise<void> {
  const version = await ollamaVersion();
  const models = version ? await ollamaModels() : [];
  const has = (m: string) => models.some((x) => x === m || x.startsWith(m + ":") || x === m + ":latest");
  const line = (ok: boolean | null, label: string, note = "") =>
    console.log(`${ok === null ? "·" : ok ? "✓" : "✗"} ${label}${note ? ` — ${note}` : ""}`);
  console.log(`${config.name} status (${paths.home})`);
  console.log(
    `brain: ${config.brain}${config.brain === "local" ? ` (${config.localBrainModel}, on this Mac)` : config.brain === "server" ? ` (${config.server.model}, on your AI server)` : config.brain === "claude" ? ` (Claude ${config.model})` : ""} · voice effort: ${config.voiceEffort} · waits ${config.voicePause} s after you stop talking`,
  );
  if (config.brain === "claude" && config.auth === "api-key") {
    line(config.hasAnthropicKey, "Claude sign-in", config.hasAnthropicKey ? "API key (billed per use) · use your subscription instead: jarvis login" : "add ANTHROPIC_API_KEY to jarvis.env, or: jarvis login");
  } else if (config.brain === "claude") {
    const bin = engineBinary();
    const st = bin ? await authStatus(bin) : null;
    line(onSubscription(st), "Claude sign-in", onSubscription(st) ? `your subscription${describe(st)}` : "not signed in: jarvis login");
  }
  if (config.brain === "server") {
    const models = config.server.url ? await serverModels(config.server.url) : null;
    line(models !== null, "AI server", models === null ? `${config.server.url || "no JARVIS_SERVER_URL"} isn't answering` : `${config.server.url} · ${config.server.model}${models.length && !models.includes(config.server.model) ? " (not listed by the server!)" : ""}`);
  }
  if (config.brain === "local") line(has(config.localBrainModel), `local brain ${config.localBrainModel}`, has(config.localBrainModel) ? "" : `ollama create ${config.localBrainModel} -f mac/Modelfile.local`);
  line(Boolean(version), "Ollama", version ? `v${version}` : "not running");
  // Memory's vectors come from the native core's own small model when it's installed; Ollama's is only needed otherwise.
  const { activeEmbedder } = await import("./embedder.js");
  const embedder = activeEmbedder();
  if (embedder.where === "core") line(true, `memory's embedding model ${embedder.id.replace(/^core:/, "")}`, "read by the native core; nothing stays loaded");
  for (const m of [...(embedder.where === "ollama" ? [config.ollama.embedModel] : []), config.ollama.ocrModel, config.ollama.localModel]) {
    line(has(m), `model ${m}`, has(m) ? "" : `ollama pull ${m}`);
  }
  line(ttsEnabled(), "Voice", ttsInstalled() ? (config.tts.engine === "kokoro" ? `${config.tts.voice} (Kokoro, on this Mac)` : "macOS system voice (jarvis voice bm_george for the natural one)") : "macOS system voice — re-run mac/install.sh for the natural voice");
  line(canvas.enabled, "Canvas", canvas.enabled ? config.canvas.baseUrl : "optional: CANVAS_TOKEN");
  line(Boolean(config.telegram.token), "Telegram", config.telegram.token ? (config.telegram.chatId ? "chat id set" : "waiting for TELEGRAM_CHAT_ID") : "optional");
  line(fs.existsSync(`${paths.bin}/jarvis-calendar`), "Calendar helper", fs.existsSync(`${paths.bin}/jarvis-calendar`) ? "EventKit" : "AppleScript fallback");
  try {
    const res = await fetch(`http://127.0.0.1:${config.port}/api/status`, { signal: AbortSignal.timeout(4000) });
    const st = (await res.json()) as { hands?: { running: boolean; accessibility?: boolean; screenRecording?: boolean }; permissionModeInEffect?: string | null };
    line(res.ok, "Engine", `http://localhost:${config.port}`);
    const h = st.hands ?? { running: false };
    line(h.running, `${config.name}.app (eyes and hands)`, h.running ? "" : `not running: open ~/Applications/${config.name}.app`);
    if (h.running) {
      line(Boolean(h.accessibility), "Accessibility", h.accessibility ? "mouse, keyboard, app controls" : `System Settings → Privacy & Security → Accessibility → turn on ${config.name}`);
      line(Boolean(h.screenRecording), "Screen Recording", h.screenRecording ? "can see the screen" : `System Settings → Privacy & Security → Screen & System Audio Recording → turn on ${config.name}`);
    }
    const want = config.brain === "claude" && config.permissions === "auto";
    const mode = st.permissionModeInEffect;
    line(
      want ? (mode ? mode === "auto" : null) : null,
      "Permissions",
      !want ? "rules (routine work runs; risky things ask)" : mode === "auto" ? "auto mode: a safety check reviews actions, no prompts for routine work" : mode ? `auto mode unavailable (${mode}); using rules instead` : "auto mode (confirmed after the first request)",
    );
  } catch {
    line(false, "Engine", "not running: jarvis restart");
  }
  const devs = devices();
  line(devs.length ? true : null, "Devices", devs.length ? devs.map((d) => d.name).join(", ") + "  (details: jarvis devices)" : `none — add one in ${paths.devices}`);
  console.log(`name: ${config.name} · addresses you as "${config.address}" · memories: ${memory.load().length} · routines: ${enabledRoutines().join(", ") || "off"}`);
  console.log(`your world: ${paths.me} · ${paths.work} · ${paths.projects} (jarvis projects)`);
}

async function memoryCmd(sub: string, text: string): Promise<void> {
  switch (sub) {
    case "add":
      console.log(`saved ${(await memory.save(text)).id}`);
      return;
    case "search":
      for (const h of await memory.search(text)) console.log(`${h.score.toFixed(2)}  [${h.id}] ${h.text}`);
      return;
    case "forget":
      console.log(memory.forget(text) ? "forgotten" : "no such id");
      return;
    default:
      for (const m of memory.list(100)) console.log(`[${m.id}] ${m.createdAt.slice(0, 10)}  ${m.text}${m.tags.length ? "  #" + m.tags.join(" #") : ""}`);
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : String(e));
  process.exit(1);
});
