// The notch: the one place on his screen where Kai shows things. A black notch at the top centre that grows with
// what's going on: wider while he talks and Kai answers, and down into a panel for a question that needs him, a
// picture or a sketch, a research report walked through item by item, or the lists of what needs him, what's
// running, what's done and what's worth doing. It replaces the side panel, the full-screen report and the card in
// the corner (Dec 12: "it can just show on the notch").
//
// The voice app draws the notch and its voice strip (Notch.swift); what drops down is a page, ui/notch.html, fed by
// GET /api/notch. POST /api/notch/dismiss puts a picture away.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { asksNow, type Ask } from "./board.js";
import { paths } from "./config.js";
import { getHud, hudNow, type Hud } from "./hud.js";
import { island, type Island } from "./island.js";
import { latestShow, type Show } from "./shows.js";
import { walkState, type WalkState } from "./walk.js";
import { boardRows, currentMode, modes, type BoardRow } from "./modes.js";

export type NotchState = {
  /** Changes whenever anything that should redraw the notch changes. */
  sig: string;
  /** A sign-in or a yes Kai is waiting on: it comes down for a while, then waits in the notch until it's answered. */
  ask: Ask | null;
  /** A report up right now (what used to take over the whole screen), and where the walkthrough is. */
  hud: Pick<Hud, "id" | "title" | "note" | "blocks" | "at"> & { sources: number } | null;
  walk: WalkState | null;
  /** A picture a background task drew lately (one from the conversation comes up as hud). */
  picture: Show | null;
  island: Island;
  /** The mode Kai is in, the others (tap to switch), and that mode's board: where its work stands. */
  mode: { key: string; title: string; modes: { key: string; title: string }[]; rows: BoardRow[] };
  /** What comes down on its own right now. Each comes down once, then folds up and is there when he hovers. */
  down: { ask: boolean; hud: boolean; picture: boolean };
  /** Any of them: the notch opens without him asking. */
  open: boolean;
};

/**
 * How long things stay down on their own (Dec 12: "once it shows me the plan it should only show me the notch when
 * I hover over the notch"). A report stays down while Kai walks him through it and a moment after; without a
 * walkthrough, a little while. A question, long enough to see. A picture, 15 s.
 */
export const DROP = { ask: 45_000, picture: 15_000, hud: 20_000, afterWalk: 3_000, hudMax: 4 * 60_000 };

/** When each thing was first seen (in memory: after a restart, what's up comes down once more). */
const firstSeen = new Map<string, number>();
function seenAt(key: string, now: number, madeAt?: string): number {
  let t = firstSeen.get(key);
  if (t === undefined) {
    // Something made a while ago (before a restart) counts from when it was made, so it doesn't come down again.
    const made = madeAt ? Date.parse(madeAt) : NaN;
    t = Number.isFinite(made) && made <= now ? made : now;
    firstSeen.set(key, t);
    if (firstSeen.size > 300) firstSeen.delete(firstSeen.keys().next().value as string);
  }
  return t;
}

/** Is the report still coming down on its own? */
export function hudDown(hudId: string, walk: WalkState | null, first: number, now: number): boolean {
  if (now - first > DROP.hudMax) return false;
  const mine = walk && walk.id === hudId;
  if (mine && !walk.done) return true; // being walked through (or held on "hold on")
  if (mine && walk.endedAt) return now - walk.endedAt < DROP.afterWalk;
  return now - first < DROP.hud; // no walkthrough (the voice is off), or it hasn't started yet
}

const FILE = () => path.join(paths.home, "notch.json");

function readDismissed(): string[] {
  try {
    return (JSON.parse(fs.readFileSync(FILE(), "utf8")).dismissed ?? []) as string[];
  } catch {
    return [];
  }
}

export function dismissPicture(id: string): boolean {
  if (!/^[0-9a-f]{8}$/.test(id)) return false;
  const d = [id, ...readDismissed().filter((x) => x !== id)].slice(0, 200);
  fs.mkdirSync(path.dirname(FILE()), { recursive: true });
  fs.writeFileSync(FILE(), JSON.stringify({ dismissed: d }));
  return true;
}

export async function notchState(): Promise<NotchState> {
  const ask = asksNow()[0] ?? null;
  const now = await hudNow().catch(() => ({ seq: 0, open: null as string | null }));
  const h = now.open ? getHud(now.open) : undefined;
  const hud = h ? { id: h.id, title: h.title, note: h.note, blocks: h.blocks, at: h.at, sources: h.sources.length } : null;
  const shown = latestShow(30 * 60_000);
  const picture = !hud && shown && !readDismissed().includes(shown.id) ? shown : null;
  const isl = island();
  const walk = hud ? walkState() : null;
  const t = Date.now();
  const down = {
    ask: ask ? t - seenAt(`ask:${ask.id}`, t) < DROP.ask : false,
    hud: hud ? hudDown(hud.id, walk, seenAt(`hud:${hud.id}`, t, hud.at), t) : false,
    picture: picture ? t - seenAt(`pic:${picture.id}`, t, picture.at) < DROP.picture : false,
  };
  const cur = currentMode();
  const mode = { key: cur.key, title: cur.title, modes: modes().map((m) => ({ key: m.key, title: m.title })), rows: cur.key === "auto" ? [] : boardRows(cur.key) };
  const sig = crypto
    .createHash("sha1")
    .update(JSON.stringify([ask?.id, hud?.id, walk?.index, walk?.done, picture?.id, down, isl.rows.map((r) => [r.id, r.text, r.sub]), mode.key, mode.rows.map((r) => [r.key, r.text, r.sub])]))
    .digest("hex")
    .slice(0, 12);
  return { sig, ask, hud, walk, picture, island: isl, mode, down, open: down.ask || down.hud || down.picture };
}
