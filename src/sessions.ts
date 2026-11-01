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
