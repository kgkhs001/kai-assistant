// Local web server: the chat app, a streaming API, the approval endpoint,
// and a simple /api/ask for Quick Actions, Shortcuts and Siri. Binds to localhost only.

import { dismissPicture, notchState } from "./notch.js";
import { readImage } from "./shows.js";
import { clearRow, island } from "./island.js";
import { doIdea } from "./ideas.js";
import { appList, connectApp } from "./apps.js";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { answerApproval, pendingApprovals, waitForApproval } from "./approvals.js";
import { awayState, lookSeq, openParked } from "./away.js";
import { allowBlocked, askThread, asksNow, board, recentShows, threadDetail } from "./board.js";
import { renameThread, threadOfTask } from "./threads.js";
import { trailFor } from "./trail.js";
import { closeHud, getHud, hudNow, presentHud, recentHuds } from "./hud.js";
import { pauseWalkForHim, speechReady, speechStarted, steerWalk, walkState, wavMs, type WalkAction } from "./walk.js";
import { closeLiveSession, isBusy, mcpServerStatus, permissionModeInEffect, runJarvis, voiceNote, warmUp, type ApprovalAnswer } from "./brain.js";
import { controlStatus } from "./control.js";
import { coreSnapshot, coreStatus, coreText } from "./core.js";
import { ensureCompanies } from "./companies.js";
import { dashboard } from "./dashboard.js";
import { runMonitors } from "./monitors.js";
import { runSkill } from "./scheduler.js";
import { findSkill } from "./skills.js";
import { acceptedEncodings, Assets, dutyTtl, etagMatches, Hub, memo, represent, type Snapshot } from "./live.js";
import { canvas } from "./canvas.js";
import { config, log, paths, wakeWords, type Effort } from "./config.js";
import { devices } from "./devices.js";
import { ensurePersonalFiles, vocabulary } from "./personal.js";
import { ollamaVersion } from "./ollama.js";
import { presence } from "./presence.js";
import { route } from "./router.js";
import { prewarmTts, speculate, speech, ttsEnabled, VOICE_LIST } from "./tts.js";
import { clearSession, currentSession, getSession, recentSessions, touchSession } from "./sessions.js";
import { deskRoute } from "./deskRoutes.js";
import { ackNotice, allTasks, cancelTask, comeBack, goAway, initTasks, markFinishedSeen, pendingNotices, startTask, taskCounts, tasksForApi, watchForReturn } from "./tasks.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const UI_DIR = path.join(here, "..", "ui");

export { pendingApprovals, resolveApproval, waitForApproval } from "./approvals.js";


/**
 * Voice: carry on the spoken thread only if it was used in the last couple of hours (JARVIS_VOICE_THREAD_HOURS).
 * A thread that runs for days gets slow and costly and finally too long for the model; his memory and
 * ME.md / WORK.md carry what matters into the fresh one.
 */
const VOICE_THREAD_MS = Math.max(0.25, Number(process.env.JARVIS_VOICE_THREAD_HOURS) || 2) * 3600_000;
function voiceThread(channel: string, asked: string | undefined): { sessionId?: string; fresh: boolean } {
  const ref = getSession(channel);
  const id = asked || ref?.id;
  const recent = ref && id === ref.id && Date.now() - Date.parse(ref.updatedAt) < VOICE_THREAD_MS;
  return recent ? { sessionId: id, fresh: false } : { sessionId: undefined, fresh: true };
}

const effortOf = (v: unknown): Effort | undefined => (["low", "medium", "high"].includes(String(v)) ? (v as Effort) : undefined);

/**
 * Does this request change what the board shows? Anything that isn't a GET may, except the ones the voice app sends
 * many times a minute while he's talking (speak, warm) and the conversation itself: those must not make the board be
 * worked out again mid-reply, and a task one of them starts is noticed by the pulse within the second anyway.
 */
const touchesBoard = (req: http.IncomingMessage): boolean => req.method !== "GET" && !/^\/api\/(speak|warm|chat|ask)(\?|$)/.test(req.url ?? "");

function json(res: http.ServerResponse, status: number, body: unknown): void {
  // He just did something (approved a step, started a task): the page's very next question gets a fresh answer.
  if (touchesBoard(res.req)) changed();
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
}

// ---------------------------------------------------------------- live pages (live.ts)

/**
 * What moves fast on the board, as one cheap string (everything here is already in memory): which tasks are going
 * and what each is doing this moment, what's waiting on him, whether he's away, the newest picture. While this
 * hasn't changed there's no need to work the whole board out again.
 */
function pulse(): string {
  let s = `${lookSeq()}|${awayState().on}|${pendingApprovals().map((a) => a.id).join(",")}|${openParked().length}|${recentShows(1)[0]?.id ?? ""}`;
  const tasks = allTasks();
  for (const t of tasks) if (t.status === "running" || t.status === "waiting" || t.status === "queued") s += `|${t.id}:${t.status}:${t.activity ?? ""}`;
  return `${s}|${tasks.length}`;
}

// The board and the dashboard are worked out once for everyone who asks: at most about once a second, and then only
// when something on them moved (pulse, above); every five seconds regardless, for the slow things; and less often
// still if working them out is slow. This is the event loop that streams his replies, so it isn't spent redoing the
// board for every open page every few seconds.
const boardSnap = memo(board, { ttl: (s) => dutyTtl(1000, s.cost), idle: 5000, pulse });
// The dashboard's mood also says "working" while a conversation is going (the voice app colours its edge by it), so
// its pulse includes that. It's the cheap one of the two: no thread records are read for it.
const dashSnap = memo(dashboard, { ttl: (s) => dutyTtl(1000, s.cost), idle: 5000, pulse: () => `${isBusy()}|${pulse()}` });

/** What a page can listen for on /api/events. The loop behind it runs only while a page is connected. */
const hub = new Hub([
  { event: "board", read: () => boardSnap.get() },
  { event: "dashboard", read: () => dashSnap.get() },
  {
    event: "look",
    read: () => {
      const seq = lookSeq();
      return { hash: String(seq), body: JSON.stringify({ seq }) };
    },
  },
]);

let telling = false;
/** Something was changed through this server: forget the snapshots and tell the open pages now, not at the next round. */
function changed(): void {
  boardSnap.stale();
  dashSnap.stale();
  if (telling || !hub.size) return;
  telling = true;
  setImmediate(() => {
    telling = false;
    hub.check();
  });
}

/** A snapshot as JSON: "you already have it" (304) when the page names the version it holds. */
function sendSnapshot(req: http.IncomingMessage, res: http.ServerResponse, snap: Snapshot<unknown>): void {
  const head = { ETag: snap.etag, "Cache-Control": "no-store" };
  if (etagMatches(req.headers["if-none-match"], snap.etag)) {
    res.writeHead(304, head);
    res.end();
    return;
  }
  res.writeHead(200, { ...head, "Content-Type": "application/json; charset=utf-8" });
  res.end(snap.body);
}

/** GET /api/events: the board (and "look at this") pushed as they change. `?feeds=dashboard` for the second page. */
function events(req: http.IncomingMessage, res: http.ServerResponse, url: URL): void {
  const feeds = (url.searchParams.get("feeds") ?? "board,look").split(",").filter(Boolean);
  res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store", Connection: "keep-alive", "X-Accel-Buffering": "no" });
  res.write("retry: 2000\n\n");
  const leave = hub.join((chunk) => {
    if (res.writableEnded || res.destroyed) throw new Error("gone");
    // A page that stopped reading (asleep, stuck) doesn't get to pile boards up in memory: hang up, it reconnects.
    if (res.writableLength > 2_000_000) {
      res.destroy();
      throw new Error("not reading");
    }
    res.write(chunk);
  }, feeds);
  res.on("close", leave);
}

const assets = new Assets();
const squeezes = (type: string) => /^text\/|json|svg/.test(type);

/** A file from ui/: from memory, compressed once per version, and "you already have it" (304) when that's so. */
async function sendFile(req: http.IncomingMessage, res: http.ServerResponse, name: string, type: string, cache = "no-cache"): Promise<void> {
  const squeeze = squeezes(type) && acceptedEncodings(req.headers["accept-encoding"]).length > 0;
  const asset = await assets.get(path.join(UI_DIR, name), { compress: squeeze });
  const head = { ETag: asset.etag, "Cache-Control": cache, Vary: "Accept-Encoding" };
  if (etagMatches(req.headers["if-none-match"], asset.etag)) {
    res.writeHead(304, head);
    res.end();
    return;
  }
  const { body, encoding } = squeeze ? represent(asset, req.headers["accept-encoding"]) : { body: asset.raw, encoding: undefined };
  res.writeHead(200, { ...head, "Content-Type": type, "Content-Length": body.length, ...(encoding ? { "Content-Encoding": encoding } : {}) });
  res.end(body);
}

async function readBody(req: http.IncomingMessage, limit = 2_000_000): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > limit) throw new Error("Request too large");
    chunks.push(c as Buffer);
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  if (!raw.trim()) return {};
  return JSON.parse(raw) as Record<string, unknown>;
}

function isLocal(req: http.IncomingMessage): boolean {
  const host = (req.headers.host ?? "").replace(/:\d+$/, "");
  const origin = req.headers.origin;
  const okHost = ["localhost", "127.0.0.1", "[::1]"].includes(host);
  const okOrigin = !origin || /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(origin);
  return okHost && okOrigin;
}

export async function status() {
  const servers = mcpServerStatus();
  return {
    ok: true,
    name: config.name,
    address: config.address,
    wakeWords: wakeWords(),
    vocabulary: vocabulary(),
    brain: config.brain,
    model: config.brain === "server" ? config.server.model : config.brain === "local" ? config.localBrainModel : config.model,
    auth: config.brain === "claude" ? config.auth : null,
    voiceEffort: config.voiceEffort,
    voicePause: config.voicePause,
    routing: config.brain === "claude" && config.routing ? config.models : null,
    presence: await presence().catch(() => null),
    busy: isBusy(),
    anthropicKey: config.hasAnthropicKey,
    ollama: await ollamaVersion(),
    canvas: canvas.enabled,
    telegram: Boolean(config.telegram.token),
    voice: ttsEnabled() ? config.tts.voice : "system",
    hands: await controlStatus(),
    permissions: config.brain === "claude" ? config.permissions : "smart",
    autonomy: config.autonomy,
    away: awayState().on,
    permissionModeInEffect: permissionModeInEffect() || null,
    pending: pendingApprovals().length,
    tasks: taskCounts(),
    core: coreStatus(),
    devices: devices().map((d) => ({
      name: d.name,
      description: d.description ?? "",
      physical: Boolean(d.physical),
      trusted: Boolean(d.trusted),
      status: servers[d.server] ?? "not started yet",
    })),
  };
}

/** The simulated arm's motion plan, for the /arm view. */
function armState(): unknown {
  try {
    return JSON.parse(fs.readFileSync(path.join(paths.deviceState, "arm-state.json"), "utf8"));
  } catch {
    return null;
  }
}

export function startServer(port = config.port): http.Server {
  ensurePersonalFiles();
  ensureCompanies();
  initTasks();
  watchForReturn();
  const server = http.createServer(async (req, res) => {
    try {
      if (!isLocal(req)) return json(res, 403, { error: `${config.name} only answers to this Mac.` });
      const url = new URL(req.url ?? "/", "http://localhost");
      const p = url.pathname;

      // Kai's own browser: the page that shows it, and the picture behind that page (deskRoutes.ts).
      if (p === "/desk" || p === "/desk.html" || p.startsWith("/api/desk")) {
        if (await deskRoute(req, res, p, UI_DIR, readBody)) return;
      }
      // Whatever this request changed is on the board the moment it's done, not at the next round.
      if (touchesBoard(req)) res.once("close", changed);

      const html = "text/html; charset=utf-8";
      if (req.method === "GET" && (p === "/" || p === "/index.html")) return await sendFile(req, res, "index.html", html);
      // The board: threads side by side. (/dash is the old address; the voice app and bookmarks still use it.)
      if (req.method === "GET" && (p === "/board" || p === "/dash" || p === "/dash.html")) return await sendFile(req, res, "board.html", html);
      // Everything else that used to be on the dashboard: every company's tickets, Kai's own health, what it learned.
      if (req.method === "GET" && p === "/more") return await sendFile(req, res, "dash.html", html);
      if (req.method === "GET" && p === "/api/events") return events(req, res, url);
      if (req.method === "GET" && p === "/api/dashboard") return sendSnapshot(req, res, dashSnap.get());
      if (req.method === "GET" && p === "/api/board") return sendSnapshot(req, res, boardSnap.get());
      if (req.method === "GET" && p === "/api/look") return json(res, 200, { seq: lookSeq() });
      if (req.method === "GET" && p === "/api/shows") return json(res, 200, recentShows(20));
      // The big screen (hud.ts): the page, what's on it now (the voice app asks every second or so), and the reports.
      if (req.method === "GET" && (p === "/hud" || p === "/hud.html")) return await sendFile(req, res, "hud.html", html);
      if (req.method === "GET" && (p === "/notch" || p === "/notch.html")) return await sendFile(req, res, "notch.html", html);
      // Kai's desktop: the HUD that's always up on its own Space, around its live screen (KaiSpace.swift).
      if (req.method === "GET" && (p === "/space" || p === "/space.html")) return await sendFile(req, res, "space.html", html);
      // Freeing memory from finished and crashed tasks' leftovers (reaper.ts). GET ?dry=1 says what it would stop.
      if ((req.method === "POST" || req.method === "GET") && p === "/api/reap") {
        const { reap, reapText } = await import("./reaper.js");
        const r = await reap({ dryRun: req.method === "GET" || url.searchParams.get("dry") === "1", tight: true });
        return json(res, 200, { ...r, text: reapText(r) });
      }
      // The native core's picture: memory, what Kai and each task hold, how much may run (core.ts, `kai core`).
      if (req.method === "GET" && p === "/api/core") {
        const snap = await coreSnapshot();
        if (!snap) return json(res, 200, { ...coreStatus(), text: `The core isn't running (${String(coreStatus().why ?? "starting")}), so the old rules apply: up to ${config.tasksMax} background tasks at once.` });
        const titles = new Map(allTasks().map((t) => [t.id, t.title] as [number, string]));
        return json(res, 200, { running: true, ...snap, text: coreText(snap, { max: config.tasksMax, titles }) });
      }
      if (req.method === "GET" && p === "/api/hud/now") return json(res, 200, await hudNow());
      // Research as it happens, for the HUD on Kai's desktop: each running task's searches, pages read and steps.
      if (req.method === "GET" && p === "/api/live") {
        const live = allTasks()
          .filter((t) => t.status === "running" || t.status === "waiting")
          .map((t) => {
            const trail = trailFor(t.id);
            const th = threadOfTask(t.id);
            return {
              id: t.id,
              title: t.title,
              thread: th ? { id: th.id, name: th.name } : undefined,
              status: t.status,
              startedAt: t.startedAt,
              activity: t.activity?.replace(/…$/, ""),
              searches: trail.filter((x) => x.kind === "search").length,
              sources: trail.filter((x) => x.kind === "read").length,
              steps: trail.length,
              research: trail.some((x) => x.kind === "search" || x.kind === "read"),
              trail: trail.slice(-40),
            };
          });
        return json(res, 200, live);
      }
      if (req.method === "GET" && p === "/api/huds") return json(res, 200, recentHuds(20).map((h) => ({ id: h.id, title: h.title, note: h.note, at: h.at, blocks: h.blocks.length, sources: h.sources.length })));
      if (req.method === "POST" && p === "/api/hud/close") return json(res, 200, { closed: closeHud() });
      // The walkthrough (walk.ts): the big screen follows it, and its arrows and space bar steer it.
      if (req.method === "GET" && p === "/api/hud/walk") return json(res, 200, walkState());
      if (req.method === "POST" && p === "/api/hud/walk") {
        const body = await readBody(req);
        const action = String(body.action ?? "");
        if (!["next", "back", "again", "pause", "resume", "toggle", "stop", "restart"].includes(action)) return json(res, 400, { error: "action: next, back, again, pause, resume, toggle, stop or restart" });
        return json(res, 200, steerWalk(action as WalkAction));
      }
      if (req.method === "POST" && p === "/api/hud/open") {
        const body = await readBody(req);
        const h = getHud(String(body.id ?? ""));
        return h ? json(res, 200, { now: await presentHud(h.id, { now: true }) }) : json(res, 404, { error: "no such report" });
      }
      const hud = /^\/api\/hud\/([0-9a-f]{8})$/.exec(p);
      if (hud && req.method === "GET") {
        const h = getHud(hud[1]);
        return h ? json(res, 200, h) : json(res, 404, { error: "no such report" });
      }
      const th = /^\/api\/threads\/(\d+)(\/ask|\/rename)?$/.exec(p);
      if (th && req.method === "GET" && !th[2]) {
        const d = threadDetail(Number(th[1]));
        return d ? json(res, 200, d) : json(res, 404, { error: "no such thread" });
      }
      if (th && req.method === "POST" && th[2] === "/ask") {
        const body = await readBody(req);
        return json(res, 200, { answer: await askThread(Number(th[1]), String(body.question ?? "")) });
      }
      if (th && req.method === "POST" && th[2] === "/rename") {
        const body = await readBody(req);
        const t = renameThread(Number(th[1]), String(body.name ?? ""));
        return t ? json(res, 200, { ok: true, name: t.name }) : json(res, 400, { error: "couldn't rename it" });
      }
      if (req.method === "POST" && p === "/api/blocked/allow") {
        const body = await readBody(req);
        return json(res, 200, { rule: allowBlocked(String(body.id ?? ""), typeof body.sentence === "string" ? body.sentence : undefined) });
      }
      if (req.method === "POST" && p === "/api/away") {
        const body = await readBody(req);
        if (body.on === true) return json(res, 200, { text: goAway(typeof body.note === "string" ? body.note : undefined), away: true });
        const d = comeBack();
        return json(res, 200, { text: d?.text ?? "You weren't marked as away.", away: false });
      }
      if (req.method === "POST" && p === "/api/checks/run") {
        const body = await readBody(req);
        await runMonitors({ force: true, only: typeof body.only === "string" ? body.only : undefined });
        return json(res, 200, dashboard());
      }
      if (req.method === "POST" && p === "/api/skills/run") {
        const body = await readBody(req);
        const skill = findSkill(String(body.name ?? ""));
        if (!skill) return json(res, 404, { error: "no such skill" });
        return json(res, 200, { taskId: await runSkill(skill, null) });
      }
      if (req.method === "GET" && (p === "/arm" || p === "/arm.html")) return await sendFile(req, res, "arm.html", html);
      if (req.method === "GET" && p === "/api/devices/arm") return json(res, 200, { now: Date.now(), state: armState() });
      if (req.method === "GET" && p === "/manifest.json") return await sendFile(req, res, "manifest.json", "application/manifest+json");
      if (req.method === "GET" && p === "/icon.png") return await sendFile(req, res, "icon.png", "image/png", "max-age=86400");
      if (req.method === "GET" && p === "/icon.svg") return await sendFile(req, res, "icon.svg", "image/svg+xml", "max-age=86400");
      if (req.method === "GET" && p === "/api/status") return json(res, 200, await status());
      if (req.method === "GET" && p === "/api/sessions") return json(res, 200, recentSessions());
      if (req.method === "GET" && p === "/api/approvals") return json(res, 200, pendingApprovals());
      if (req.method === "GET" && p === "/api/asks") return json(res, 200, asksNow());
      if (req.method === "GET" && p === "/api/tasks") return json(res, 200, tasksForApi());
      if (req.method === "GET" && p === "/api/notices") return json(res, 200, pendingNotices());

      if (req.method === "POST" && p === "/api/tasks") {
        // Start a background task (web app, `kairo task "…"`, Shortcuts). The voice app goes through /api/chat.
        const body = await readBody(req);
        const task = await startTask({
          title: typeof body.title === "string" ? body.title : undefined,
          instructions: String(body.instructions ?? body.prompt ?? ""),
          project: typeof body.project === "string" && body.project ? body.project : undefined,
        });
        return json(res, 200, { task });
      }
      if (req.method === "POST" && p === "/api/tasks/cancel") {
        const body = await readBody(req);
        return json(res, 200, { text: cancelTask(String(body.id ?? body.task ?? "")) });
      }
      if (req.method === "POST" && p === "/api/finished/seen") {
        // The board's "Done" card: he's seen it (all of it, or the ids given).
        const body = await readBody(req);
        const ids = Array.isArray(body.ids) ? body.ids.map(Number).filter(Number.isFinite) : undefined;
        const n = markFinishedSeen(ids);
        changed();
        return json(res, 200, { ok: true, cleared: n });
      }
      if (req.method === "GET" && p === "/api/notch") return json(res, 200, await notchState());
      if (req.method === "POST" && p === "/api/notch/dismiss") {
        const body = await readBody(req);
        return json(res, 200, { ok: dismissPicture(String(body.id ?? "")) });
      }
      if (req.method === "GET" && p.startsWith("/api/shows/img/")) {
        const img = readImage(p.slice("/api/shows/img/".length));
        if (!img) return json(res, 404, { error: "no such image" });
        res.writeHead(200, { "Content-Type": img.type, "Cache-Control": "max-age=86400" });
        res.end(img.bytes);
        return;
      }
      if (req.method === "GET" && p === "/api/island") return json(res, 200, island());
      if (req.method === "POST" && p === "/api/island/clear") {
        const body = await readBody(req);
        const ok = clearRow(String(body.id ?? ""));
        changed();
        return json(res, ok ? 200 : 404, { ok });
      }
      if (req.method === "POST" && p === "/api/island/do") {
        // An idea's Do it: start the work.
        const body = await readBody(req);
        const text = await doIdea(String(body.id ?? "").replace(/^idea:/, ""));
        changed();
        return json(res, 200, { ok: true, text });
      }
      if (req.method === "GET" && p === "/api/mode") {
        const { currentMode, modeSince, modes } = await import("./modes.js");
        const cur = currentMode();
        return json(res, 200, { mode: cur.key, title: cur.title, since: modeSince(), modes: modes().map((m) => ({ key: m.key, title: m.title, short: m.short })) });
      }
      if (req.method === "POST" && p === "/api/mode") {
        const body = await readBody(req);
        const { setMode } = await import("./modes.js");
        try {
          const r = setMode(String(body.mode ?? ""));
          return json(res, 200, { ok: true, mode: r.mode.key, title: r.mode.title, changed: r.changed });
        } catch (e) {
          return json(res, 400, { error: String((e as Error).message) });
        }
      }
      if (req.method === "GET" && p === "/api/apps") return json(res, 200, appList().map((a) => ({ name: a.name, title: a.spec.title, does: a.spec.does, ready: a.ready, enabled: a.enabled, missing: a.missing ?? null, page: a.spec.token?.page ?? null, how: a.spec.token?.how ?? a.spec.signIn?.how ?? null })));
      if (req.method === "POST" && p === "/api/apps/connect") {
        const body = await readBody(req);
        const r = await connectApp(String(body.app ?? ""), body.token ? String(body.token) : undefined);
        changed();
        return json(res, r.ok ? 200 : 400, r);
      }
      if (req.method === "POST" && p === "/api/notices/ack") {
        const body = await readBody(req);
        return json(res, 200, { ok: ackNotice(String(body.id ?? "")) });
      }
      if (req.method === "GET" && p === "/api/voices") return json(res, 200, { current: config.tts.voice, enabled: ttsEnabled(), voices: VOICE_LIST });

      if (req.method === "POST" && p === "/api/speak") {
        const body = await readBody(req);
        const text = String(body.text ?? "").trim();
        if (!text) return json(res, 400, { error: "text is required" });
        if (!ttsEnabled()) return json(res, 503, { error: "neural voice not installed or disabled" });
        const voice = typeof body.voice === "string" && body.voice ? body.voice : undefined;
        const speed = typeof body.speed === "number" ? body.speed : undefined;
        // A walkthrough waits until Kai has said this: from now while it's made, then for as long as it plays.
        speechStarted(text);
        let wav: Buffer;
        try {
          wav = await speech(text.slice(0, 2000), voice, speed);
        } catch (e) {
          speechReady(0);
          throw e;
        }
        speechReady(wavMs(wav));
        res.writeHead(200, { "Content-Type": "audio/wav", "Content-Length": wav.length, "Cache-Control": "no-store" });
        return res.end(wav);
      }

      if (req.method === "POST" && p === "/api/warm") {
        // The voice app heard the wake word: get the engine (and the voice) ready while he finishes talking.
        const body = await readBody(req);
        const channel = typeof body.channel === "string" && body.channel ? body.channel : "voice";
        let sessionId = typeof body.sessionId === "string" && body.sessionId ? body.sessionId : undefined;
        if (!sessionId && body.resumeChannel === true) sessionId = (body.voice === true ? getSession(channel) : currentSession(channel))?.id;
        const voice = body.voice === true;
        // He's talking to Kai: a walkthrough holds where it is ("go on" picks it up).
        if (voice) pauseWalkForHim();
        const thread = voice ? voiceThread(channel, sessionId) : { sessionId, fresh: false };
        const engine = warmUp({ channel, sessionId: thread.sessionId, fresh: thread.fresh, effort: effortOf(body.effort) ?? (voice ? config.voiceEffort : undefined) });
        if (voice) prewarmTts();
        return json(res, 200, { ok: true, engine });
      }

      if (req.method === "POST" && p === "/api/approve") {
        const body = await readBody(req);
        const answer: ApprovalAnswer = body.approve === true ? (body.always === true ? "always" : true) : false;
        // A live question, or a parked step ("parked:<id>"): the same buttons answer both.
        const ok = await answerApproval(String(body.id ?? ""), answer);
        return json(res, ok ? 200 : 404, { ok });
      }

      if (req.method === "POST" && p === "/api/chat") {
        const body = await readBody(req);
        const prompt = String(body.prompt ?? "").trim();
        if (!prompt) return json(res, 400, { error: "prompt is required" });
        const channel = typeof body.channel === "string" && body.channel ? body.channel : "web";
        let sessionId = typeof body.sessionId === "string" && body.sessionId ? body.sessionId : undefined;
        if (!sessionId && body.resumeChannel === true) sessionId = (body.voice === true ? getSession(channel) : currentSession(channel))?.id;
        const voice = body.voice === true;
        // He's talking to Kai: a walkthrough holds where it is ("go on" picks it up).
        if (voice) pauseWalkForHim();
        const thread = voice ? voiceThread(channel, sessionId) : { sessionId, fresh: false };
        if (thread.fresh && sessionId) log("voice thread", "starting fresh (idle over", VOICE_THREAD_MS / 3600_000, "h)");
        sessionId = thread.sessionId;
        // The model and effort come from what he asked (router.ts); an explicit effort from the client wins.
        const r = route(prompt, { voice });
        const asked = effortOf(body.effort);
        const effort = asked ?? r.effort;
        const fullPrompt = voice ? `${voiceNote()}\n\n${prompt}` : prompt;

        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-store",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no",
        });
        const send = (event: string, data: unknown) => {
          if (!res.writableEnded) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        };
        const heartbeat = setInterval(() => !res.writableEnded && res.write(": ping\n\n"), 15_000);
        const abort = new AbortController();
        // The app hung up mid-answer (he said "stop", or asked for something else): stop the turn too.
        // (The response's "close" is the one that fires on a disconnect; the request's has already fired.)
        res.on("close", () => {
          if (!res.writableEnded) abort.abort();
        });

        const result = await runJarvis(fullPrompt, {
          channel,
          sessionId,
          effort,
          route: config.brain === "claude" ? { ...r, effort } : undefined,
          fresh: thread.fresh,
          abort,
          voice,
          approver: (r, signal) => waitForApproval(r, signal, (a) => send("approval", a)),
          onText: (delta) => send("text", { delta }),
          onEvent: (ev) => send(ev.type, ev),
          onDraft: voice ? speculate : undefined,
        });
        clearInterval(heartbeat);
        if (result.sessionId) touchSession(channel, result.sessionId, prompt);
        send("done", result);
        return res.end();
      }

      if (req.method === "POST" && p === "/api/ask") {
        // Synchronous helper for Quick Actions / Shortcuts / Siri. Never approves anything.
        const body = await readBody(req);
        const prompt = String(body.prompt ?? "").trim();
        if (!prompt) return json(res, 400, { error: "prompt is required" });
        const channel = typeof body.channel === "string" && body.channel ? body.channel : "quick";
        if (body.fresh === true) clearSession(channel);
        // Carried on only while it's recent: a quick-action thread that ran for weeks was re-read on every ask.
        const prev = currentSession(channel);
        const result = await runJarvis(prompt, { channel, sessionId: prev?.id, approver: async () => false });
        if (result.sessionId) touchSession(channel, result.sessionId, prompt);
        return json(res, 200, { text: result.text, sessionId: result.sessionId, error: result.error ?? null });
      }

      if (req.method === "POST" && p === "/api/sessions/clear") {
        const body = await readBody(req);
        clearSession(String(body.channel ?? "web"));
        closeLiveSession();
        return json(res, 200, { ok: true });
      }

      json(res, 404, { error: "not found" });
    } catch (e) {
      log("http error", e instanceof Error ? e.message : String(e));
      if (!res.headersSent) json(res, 500, { error: e instanceof Error ? e.message : String(e) });
      else res.end();
    }
  });
  server.listen(port, "127.0.0.1", () => log(`listening on http://127.0.0.1:${port}`));
  void import("./reaper.js").then((m) => m.startReaper()).catch((e) => log("reaper didn't start", String(e)));
  return server;
}

export const requestId = () => crypto.randomBytes(4).toString("hex");
