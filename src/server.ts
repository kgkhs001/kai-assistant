// Local web server: the chat app, a streaming API, the approval endpoint,
// and a simple /api/ask for Quick Actions, Shortcuts and Siri. Binds to localhost only.

import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { answerApproval, pendingApprovals, waitForApproval } from "./approvals.js";
import { awayState, lookSeq } from "./away.js";
import { allowBlocked, askThread, board, recentShows, threadDetail } from "./board.js";
import { renameThread } from "./threads.js";
import { closeLiveSession, isBusy, mcpServerStatus, permissionModeInEffect, runJarvis, voiceNote, warmUp, type ApprovalAnswer } from "./brain.js";
import { controlStatus } from "./control.js";
import { ensureCompanies } from "./companies.js";
import { dashboard } from "./dashboard.js";
import { runMonitors } from "./monitors.js";
import { runSkill } from "./scheduler.js";
import { findSkill } from "./skills.js";
import { canvas } from "./canvas.js";
import { config, log, paths, wakeWords, type Effort } from "./config.js";
import { devices } from "./devices.js";
import { ensurePersonalFiles, vocabulary } from "./personal.js";
import { ollamaVersion } from "./ollama.js";
import { presence } from "./presence.js";
import { route } from "./router.js";
import { prewarmTts, speculate, speech, ttsEnabled, VOICE_LIST } from "./tts.js";
import { clearSession, getSession, recentSessions, touchSession } from "./sessions.js";
import { ackNotice, cancelTask, comeBack, goAway, initTasks, pendingNotices, startTask, taskCounts, tasksForApi, watchForReturn } from "./tasks.js";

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

function json(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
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

      if (req.method === "GET" && (p === "/" || p === "/index.html")) {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
        return res.end(fs.readFileSync(path.join(UI_DIR, "index.html")));
      }
      // The board: threads side by side. (/dash is the old address; the voice app and bookmarks still use it.)
      if (req.method === "GET" && (p === "/board" || p === "/dash" || p === "/dash.html")) {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
        return res.end(fs.readFileSync(path.join(UI_DIR, "board.html")));
      }
      // Everything else that used to be on the dashboard: every company's tickets, Kai's own health, what it learned.
      if (req.method === "GET" && p === "/more") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
        return res.end(fs.readFileSync(path.join(UI_DIR, "dash.html")));
      }
      if (req.method === "GET" && p === "/api/dashboard") return json(res, 200, dashboard());
      if (req.method === "GET" && p === "/api/board") return json(res, 200, board());
      if (req.method === "GET" && p === "/api/look") return json(res, 200, { seq: lookSeq() });
      if (req.method === "GET" && p === "/api/shows") return json(res, 200, recentShows(20));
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
        return json(res, 200, { taskId: await runSkill(skill, undefined) });
      }
      if (req.method === "GET" && (p === "/arm" || p === "/arm.html")) {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
        return res.end(fs.readFileSync(path.join(UI_DIR, "arm.html")));
      }
      if (req.method === "GET" && p === "/api/devices/arm") return json(res, 200, { now: Date.now(), state: armState() });
      if (req.method === "GET" && p === "/manifest.json") {
        res.writeHead(200, { "Content-Type": "application/manifest+json" });
        return res.end(fs.readFileSync(path.join(UI_DIR, "manifest.json")));
      }
      if (req.method === "GET" && p === "/icon.png") {
        res.writeHead(200, { "Content-Type": "image/png", "Cache-Control": "max-age=86400" });
        return res.end(fs.readFileSync(path.join(UI_DIR, "icon.png")));
      }
      if (req.method === "GET" && p === "/icon.svg") {
        res.writeHead(200, { "Content-Type": "image/svg+xml", "Cache-Control": "max-age=86400" });
        return res.end(fs.readFileSync(path.join(UI_DIR, "icon.svg")));
      }
      if (req.method === "GET" && p === "/api/status") return json(res, 200, await status());
      if (req.method === "GET" && p === "/api/sessions") return json(res, 200, recentSessions());
      if (req.method === "GET" && p === "/api/approvals") return json(res, 200, pendingApprovals());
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
        const wav = await speech(text.slice(0, 2000), voice, speed);
        res.writeHead(200, { "Content-Type": "audio/wav", "Content-Length": wav.length, "Cache-Control": "no-store" });
        return res.end(wav);
      }

      if (req.method === "POST" && p === "/api/warm") {
        // The voice app heard the wake word: get the engine (and the voice) ready while he finishes talking.
        const body = await readBody(req);
        const channel = typeof body.channel === "string" && body.channel ? body.channel : "voice";
        let sessionId = typeof body.sessionId === "string" && body.sessionId ? body.sessionId : undefined;
        if (!sessionId && body.resumeChannel === true) sessionId = getSession(channel)?.id;
        const voice = body.voice === true;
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
        if (!sessionId && body.resumeChannel === true) sessionId = getSession(channel)?.id;
        const voice = body.voice === true;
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
        const prev = getSession(channel);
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
  return server;
}

export const requestId = () => crypto.randomBytes(4).toString("hex");
