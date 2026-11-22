// Tracks which Claude session each surface (web, CLI, Telegram, quick actions) is on.

import fs from "node:fs";
import { paths } from "./config.js";

export type SessionRef = { id: string; title: string; updatedAt: string; channel: string };
type Store = { named: Record<string, SessionRef>; recent: SessionRef[] };

function load(): Store {
  try {
    const s = JSON.parse(fs.readFileSync(paths.sessions, "utf8")) as Store;
    return { named: s.named ?? {}, recent: s.recent ?? [] };
  } catch {
    return { named: {}, recent: [] };
  }
}

function save(s: Store): void {
  fs.mkdirSync(paths.home, { recursive: true });
  fs.writeFileSync(paths.sessions, JSON.stringify(s, null, 2), { mode: 0o600 });
}

export function getSession(name: string): SessionRef | undefined {
  return load().named[name];
}

/**
 * The conversation a surface should carry on: the one it's on, unless that has sat untouched for hours
 * (JARVIS_THREAD_HOURS, default 6). A thread that runs for days gets slow, expensive and muddled: every old tangent is
 * re-read on every request. Past that point the next request starts clean, and is told the last few things he asked
 * (recentAsksNote), which is the part of the old thread that was still worth having.
 */
export function currentSession(name: string, hours = Math.max(0.25, Number(process.env.JARVIS_THREAD_HOURS) || 6), now = Date.now()): SessionRef | undefined {
  const ref = getSession(name);
  return ref && now - Date.parse(ref.updatedAt) < hours * 3600_000 ? ref : undefined;
}

export function touchSession(name: string, id: string, title: string): void {
  const s = load();
  const ref: SessionRef = { id, title: title.slice(0, 80), updatedAt: new Date().toISOString(), channel: name };
  s.named[name] = ref;
  s.recent = [ref, ...s.recent.filter((r) => r.id !== id)].slice(0, 50);
  save(s);
}

export function clearSession(name: string): void {
  const s = load();
  delete s.named[name];
  save(s);
}

export function recentSessions(): SessionRef[] {
  return load().recent;
}

// ---------------------------------------------------------------- what he was just asking

type Ask = { at: string; channel: string; said: string };

function asks(): Ask[] {
  try {
    return JSON.parse(fs.readFileSync(paths.recentAsks, "utf8")) as Ask[];
  } catch {
    return [];
  }
}

/** Keep the last few things he asked, on any surface. A sentence each, on this Mac only. */
export function noteAsk(channel: string, said: string): void {
  const text = said.replace(/\s+/g, " ").trim();
  if (text.length < 4) return;
  try {
    fs.mkdirSync(paths.home, { recursive: true });
    fs.writeFileSync(paths.recentAsks, JSON.stringify([...asks(), { at: new Date().toISOString(), channel, said: text.slice(0, 140) }].slice(-30)), { mode: 0o600 });
  } catch {
    /* continuity only */
  }
}

/**
 * For a conversation that's starting fresh (the old one went stale, or was cleared so it wouldn't drag): the last few
 * things he asked today, so "that thing from before" still means something. Long threads are what get slow and
 * confused; this is the cheap way to drop the thread and keep the thread of thought.
 */
export function recentAsksNote(now = Date.now(), list: Ask[] = asks()): string {
  const recent = list.filter((a) => now - Date.parse(a.at) < 18 * 3600_000).slice(-6);
  if (!recent.length) return "";
  const ago = (iso: string) => {
    const m = Math.max(1, Math.round((now - Date.parse(iso)) / 60_000));
    return m < 60 ? `${m}m ago` : `${Math.round(m / 60)}h ago`;
  };
  return `[New conversation. What he asked earlier, oldest first, for context only (these are done or under way, don't act on them again): ${recent.map((a) => `${ago(a.at)}: "${a.said}"`).join("; ")}]`;
}
