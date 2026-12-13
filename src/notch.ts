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

export type NotchState = {
  /** Changes whenever anything that should redraw the notch changes. */
  sig: string;
  /** A sign-in or a yes Kai is waiting on: the notch opens for it and stays until it's answered. */
  ask: Ask | null;
  /** A report up right now (what used to take over the whole screen), and where the walkthrough is. */
  hud: Pick<Hud, "id" | "title" | "note" | "blocks" | "at"> & { sources: number } | null;
  walk: WalkState | null;
  /** A picture a background task drew lately (one from the conversation comes up as hud). */
  picture: Show | null;
  island: Island;
};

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
  const sig = crypto
    .createHash("sha1")
    .update(JSON.stringify([ask?.id, hud?.id, walk?.index, walk?.done, picture?.id, isl.rows.map((r) => [r.id, r.text, r.sub])]))
    .digest("hex")
    .slice(0, 12);
  return { sig, ask, hud, walk, picture, island: isl };
}
