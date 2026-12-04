import assert from "node:assert/strict";
import { test } from "node:test";

process.env.JARVIS_HOME ??= "/tmp/jarvis-reaper-test";
const { judgeReap } = await import("../reaper.js");

const MIN = 60_000;
const now = 10_000_000_000;
const H = "/Users/k/.jarvis";
const R = "/Users/k/Developer/jarvis";
const W = `${H}/worktrees`;
let next = 200;
const proc = (o: { ppid?: number; mins: number; command: string; cwd?: string; tty?: string; rssKb?: number; pid?: number }) => ({ pid: o.pid ?? next++, ppid: o.ppid ?? 1, rssKb: o.rssKb ?? 100_000, startedMs: now - o.mins * MIN, tty: o.tty ?? "??", command: o.command, cwd: o.cwd });

test("what's dead weight is stopped; what's live, his, or Kai's own core is left alone", () => {
  const engine = proc({ pid: 100, mins: 600, command: `node ${R}/dist/index.js serve`, cwd: R });
  const deadChrome = proc({ pid: 300, mins: 20, command: `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --headless --user-data-dir=${H}/pw/profiles/twilio --remote-debugging-pipe`, rssKb: 300_000 });
  const deadHelper = proc({ pid: 301, ppid: 300, mins: 20, command: "Google Chrome Helper (Renderer) --type=renderer", rssKb: 500_000 });
  const liveChrome = proc({ ppid: 100, mins: 20, command: `Google Chrome --headless --user-data-dir=${H}/pw/profiles/main` });
  const staleChrome = proc({ pid: 310, ppid: 100, mins: 20, command: `Google Chrome --headless --user-data-dir=${H}/pw/profiles/research-gl` });
  const hisChrome = proc({ mins: 900, command: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --user-data-dir=/Users/k/Library/Application Support/Google/Chrome" });
  const signIn = proc({ mins: 30, command: `Google Chrome --user-data-dir=${H}/pw/profiles/signin --remote-debugging-port=0` });
  const watcher = proc({ pid: 400, mins: 30, command: "node node_modules/.bin/vitest --watch", cwd: `${W}/kanha-12` });
  const watcherChild = proc({ ppid: 400, mins: 30, command: "esbuild --service", cwd: `${W}/kanha-12` });
  const busy = proc({ mins: 30, command: "node node_modules/.bin/vitest --watch", cwd: `${W}/kanha-13` });
  const freshServer = proc({ pid: 500, mins: 60, command: "node next dev -p 3001", cwd: `${W}/site-1` });
  const oldServer = proc({ pid: 510, mins: 180, command: "node next dev -p 3002", cwd: `${W}/site-2` });
  const watchedServer = proc({ pid: 520, mins: 180, command: "node next dev -p 3003", cwd: `${W}/site-3` });
  const ancientServer = proc({ pid: 530, mins: 26 * 60, command: "node next dev -p 3004", cwd: `${W}/site-4` });
  const hisShell = proc({ mins: 60, command: "-zsh", cwd: `${W}/kanha-12`, tty: "ttys002" });
  const agent = proc({ pid: 600, mins: 10, command: `${R}/node_modules/@anthropic-ai/claude-agent-sdk/vendor/claude --output-format stream-json`, cwd: `${H}/workspace` });
  const mcp = proc({ mins: 10, command: "node /opt/homebrew/lib/node_modules/some-mcp/index.js", cwd: `${H}/workspace` });
  const hisDev = proc({ mins: 10, command: "npm run dev", cwd: R });
  const update = proc({ mins: 1, command: `bash mac/self-update.sh abc label ${H}/selfheal-result.json 4141`, cwd: R });
  const procs = [engine, deadChrome, deadHelper, liveChrome, staleChrome, hisChrome, signIn, watcher, watcherChild, busy, freshServer, oldServer, watchedServer, ancientServer, hisShell, agent, mcp, hisDev, update];
  const socks = [
    { pid: 500, port: 3001, listening: true },
    { pid: 510, port: 3002, listening: true },
    { pid: 520, port: 3003, listening: true },
    { pid: 520, port: 3003, listening: false },
    { pid: 530, port: 3004, listening: true },
    { pid: 530, port: 3004, listening: false },
  ];
  const t = judgeReap(procs, { enginePid: 100, home: H, repo: R, worktrees: W, activeCopies: new Set(["kanha-13"]), liveProfiles: new Set([`${H}/pw/profiles/main`]), socks, now });
  const ids = new Set(t.map((x) => x.pid));
  // Stopped
  for (const p of [deadChrome, staleChrome, watcher, oldServer, ancientServer, agent, mcp]) assert.ok(ids.has(p.pid), `should stop ${p.command}`);
  // Left alone
  for (const p of [engine, liveChrome, hisChrome, signIn, busy, freshServer, watchedServer, hisShell, hisDev, update, deadHelper, watcherChild]) assert.ok(!ids.has(p.pid), `should keep ${p.command}`);
  const chrome = t.find((x) => x.pid === 300)!;
  assert.deepEqual(chrome.pids.sort(), [300, 301]);
  assert.equal(chrome.rssKb, 800_000, "a browser counts its helpers' memory");
  assert.equal(t.find((x) => x.pid === 600)!.kind, "agent");
  assert.equal(t[0].pid, 300, "the biggest first");
  // With memory tight, a server nobody is looking at gets thirty minutes, not two hours.
  const tight = judgeReap(procs, { enginePid: 100, home: H, repo: R, worktrees: W, activeCopies: new Set(["kanha-13"]), liveProfiles: new Set([`${H}/pw/profiles/main`]), socks, now, serverGraceMs: 30 * MIN });
  assert.ok(tight.some((x) => x.pid === 500));
});
