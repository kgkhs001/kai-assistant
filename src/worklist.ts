// WORK.md: his open work, by project, in plain Markdown he can edit by hand.
//   ## Kanha
//   - [ ] Bug: /promos returns "invalid input"
//   - [x] Fix the tape chart (done 2026-10-02)
// Kairo reads it ("what's on my plate for Kanha?") and keeps it current ("the promos bug is fixed").

import fs from "node:fs";
import { config, paths } from "./config.js";

export type Item = { section: string; text: string; done: boolean; doneOn?: string; due?: string; line: number };

const today = (d = new Date()) => d.toLocaleDateString("en-CA", { timeZone: config.timezone });
const ITEM = /^(\s*)- \[( |x|X)\] (.*)$/;
const words = (s: string) =>
  s
    .toLowerCase()
    .replace(/\(done [^)]*\)|\(due [^)]*\)/g, "")
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 3 && !["the", "and", "for", "with", "that", "this", "from", "into", "fix", "fixed", "done"].includes(w));

function read(): string[] {
  try {
    return fs.readFileSync(paths.work, "utf8").split("\n");
  } catch {
    return ["# WORK.md — open work, by project", ""];
  }
}
function write(lines: string[]): void {
  fs.writeFileSync(paths.work, lines.join("\n").replace(/\n*$/, "\n"), { mode: 0o600 });
}

export function parse(lines = read()): Item[] {
  const items: Item[] = [];
  let section = "";
  lines.forEach((l, i) => {
    const h = /^##\s+(.+?)\s*$/.exec(l);
    if (h) {
      section = h[1];
      return;
    }
    const m = ITEM.exec(l);
    if (!m) return;
    const text = m[3].trim();
    items.push({
      section,
      text: text.replace(/\s*\(done [^)]*\)\s*$/, ""),
      done: m[2] !== " ",
      doneOn: /\(done (\d{4}-\d{2}-\d{2})\)/.exec(text)?.[1],
      due: /\(due (\d{4}-\d{2}-\d{2})\)/.exec(text)?.[1],
      line: i,
    });
  });
  return items;
}

/** The section he means ("kanha", "the stores", "jobs" → "Job search"). */
export function sectionFor(query: string, items = parse()): string | null {
  const q = query.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  if (!q) return null;
  const sections = [...new Set(items.map((i) => i.section).filter(Boolean)), ...read().filter((l) => /^##\s+/.test(l)).map((l) => l.replace(/^##\s+/, "").trim())];
  const synonyms: Record<string, string> = { job: "job search", jobs: "job search", resume: "job search", linkedin: "job search", store: "stores", "gas station": "stores", "gas stations": "stores", connor: "kanha", pms: "kanha", reservation: "kanha", website: "websites", site: "websites" };
  const want = synonyms[q] ?? q;
  return (
    sections.find((s) => s.toLowerCase() === want) ??
    sections.find((s) => s.toLowerCase().startsWith(want) || want.startsWith(s.toLowerCase())) ??
    sections.find((s) => s.toLowerCase().includes(want) || want.includes(s.toLowerCase())) ??
    null
  );
}

function best(candidates: Item[], query: string): Item {
  const q = words(query);
  if (!q.length) throw new Error("Say which item.");
  const scored = candidates
    .map((i) => {
      const w = new Set(words(i.text));
      const hit = q.filter((x) => w.has(x) || [...w].some((y) => y.startsWith(x) || x.startsWith(y))).length;
      return { i, score: hit / q.length };
    })
    .filter((x) => x.score >= 0.5)
    .sort((a, b) => b.score - a.score);
  if (!scored.length) throw new Error(`Nothing in WORK.md matches "${query}".`);
  if (scored.length > 1 && scored[1].score === scored[0].score) {
    throw new Error(`Which one? ${scored.slice(0, 4).map((s) => `"${s.i.text}"`).join(" or ")}`);
  }
  return scored[0].i;
}

export const worklist = {
  /** Open items (optionally one project's), with anything finished in the last week. */
  report(project?: string): string {
    const items = parse();
    const section = project ? sectionFor(project, items) : null;
    if (project && !section) return `No "${project}" section in WORK.md. Sections: ${[...new Set(items.map((i) => i.section))].join(", ")}.`;
    const mine = section ? items.filter((i) => i.section === section) : items;
    const open = mine.filter((i) => !i.done);
    const week = new Date(Date.now() - 7 * 86_400_000).toISOString().slice(0, 10);
    const recent = mine.filter((i) => i.done && i.doneOn && i.doneOn >= week);
    if (!open.length && !recent.length) return section ? `Nothing open for ${section}.` : "WORK.md is empty.";
    const bySection = new Map<string, Item[]>();
    for (const i of open) bySection.set(i.section, [...(bySection.get(i.section) ?? []), i]);
    const out = [...bySection.entries()].map(([s, list]) => `${s || "General"}:\n${list.map((i) => `- ${i.text}`).join("\n")}`);
    if (recent.length) out.push(`Done this week: ${recent.map((i) => i.text).join("; ")}`);
    return out.join("\n\n");
  },

  add(project: string, text: string): string {
    const lines = read();
    const items = parse(lines);
    const section = sectionFor(project, items) ?? project.trim().replace(/^\w/, (c) => c.toUpperCase());
    const clean = text.trim().replace(/^- \[.\]\s*/, "");
    if (items.some((i) => i.section === section && !i.done && i.text.toLowerCase() === clean.toLowerCase())) return `Already on the list under ${section}.`;
    const header = lines.findIndex((l) => l.replace(/^##\s+/, "").trim() === section && /^##\s+/.test(l));
    if (header === -1) {
      while (lines.length && lines[lines.length - 1].trim() === "") lines.pop();
      lines.push("", `## ${section}`, `- [ ] ${clean}`);
    } else {
      let at = header + 1;
      while (at < lines.length && !/^##\s+/.test(lines[at])) at++;
      while (at - 1 > header && lines[at - 1].trim() === "") at--;
      lines.splice(at, 0, `- [ ] ${clean}`);
    }
    write(lines);
    return `Added to ${section}: ${clean}`;
  },

  /** Mark the item that best matches what he said as done (or reopen / remove it). */
  change(action: "done" | "reopen" | "remove", query: string, project?: string): string {
    const lines = read();
    const items = parse(lines);
    const section = project ? sectionFor(project, items) : null;
    const pool = items.filter((i) => (!section || i.section === section) && (action === "reopen" ? i.done : action === "done" ? !i.done : true));
    const it = best(pool, query);
    if (action === "remove") {
      lines.splice(it.line, 1);
      write(lines);
      return `Removed from ${it.section}: ${it.text}`;
    }
    const indent = ITEM.exec(lines[it.line])?.[1] ?? "";
    lines[it.line] = action === "done" ? `${indent}- [x] ${it.text} (done ${today()})` : `${indent}- [ ] ${it.text}`;
    write(lines);
    return action === "done" ? `Marked done (${it.section}): ${it.text}` : `Reopened (${it.section}): ${it.text}`;
  },

  /** Open items with a due date in the next N days (or overdue). */
  dueSoon(days = 7): Item[] {
    const limit = new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
    return parse().filter((i) => !i.done && i.due && i.due <= limit);
  },

  doneOn(date = today()): Item[] {
    return parse().filter((i) => i.done && i.doneOn === date);
  },
};
