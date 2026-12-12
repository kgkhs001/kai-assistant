// What the scout found worth doing. Kai doesn't wait to be told: on a schedule it looks over his work (what he's
// committed, what's broken, what's sitting in the inbox, how the products are doing) and researches what would help.
// What's safe and clear it just does (a fix on a branch, a drafted reply, a listing written up) and records here as
// done. What costs money, speaks for him in a new way, or is a real bet comes to the island as an idea with one line
// of why and its evidence: Do it starts the work, ✕ sets it aside, and it isn't suggested again.

import { tool } from "@anthropic-ai/claude-agent-sdk";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { config, log, paths } from "./config.js";

export type IdeaArea = "code" | "email" | "growth" | "money" | "ops" | "school" | "other";
export type Idea = {
  id: string;
  at: string;
  area: IdeaArea;
  project?: string;
  title: string;
  why: string;
  /** Links or facts it rests on. */
  evidence: string[];
  /** What Do it starts: a brief for a background task. */
  plan: string;
  /** suggested: waiting for him · doing: started · done: Kai did it itself · dismissed: he cleared it */
  status: "suggested" | "doing" | "done" | "dismissed";
  taskId?: number;
};

const FILE = () => path.join(paths.home, "ideas.json");

function load(): Idea[] {
  try {
    return JSON.parse(fs.readFileSync(FILE(), "utf8")) as Idea[];
  } catch {
    return [];
  }
}

function save(list: Idea[]): void {
  fs.mkdirSync(path.dirname(FILE()), { recursive: true });
  // Keep the last 300: old dismissed ideas are still worth knowing so they aren't suggested again.
  fs.writeFileSync(FILE(), JSON.stringify(list.slice(0, 300), null, 2));
}

export function listIdeas(): Idea[] {
  return load();
}

const words = (s: string) => new Set(s.toLowerCase().replace(/[^a-z0-9 ]/g, " ").split(/\s+/).filter((w) => w.length > 3));
/** Two titles saying the same thing (most of their words shared). */
export function sameIdea(a: string, b: string): boolean {
  const x = words(a);
  const y = words(b);
  if (!x.size || !y.size) return false;
  let both = 0;
  for (const w of x) if (y.has(w)) both++;
  return both / Math.min(x.size, y.size) >= 0.6;
}

export function addIdea(input: Omit<Idea, "id" | "at" | "status"> & { status?: Idea["status"] }): { idea?: Idea; duplicate?: Idea } {
  const list = load();
  const dup = list.find((i) => sameIdea(i.title, input.title) && Date.now() - Date.parse(i.at) < 60 * 86_400_000);
  if (dup) return { duplicate: dup };
  const idea: Idea = { ...input, id: crypto.randomBytes(4).toString("hex"), at: new Date().toISOString(), status: input.status ?? "suggested" };
  list.unshift(idea);
  save(list);
  log("idea", idea.status, idea.area, idea.title);
  return { idea };
}

export function setIdea(id: string, status: Idea["status"], taskId?: number): Idea | undefined {
  const list = load();
  const i = list.find((x) => x.id === id);
  if (!i) return undefined;
  i.status = status;
  if (taskId !== undefined) i.taskId = taskId;
  save(list);
  return i;
}

/** Do it: start the idea's plan as a background task. */
export async function doIdea(id: string): Promise<string> {
  const i = load().find((x) => x.id === id);
  if (!i) return "That idea is gone.";
  if (i.status === "doing" || i.status === "done") return `Already ${i.status === "doing" ? "on it" : "done"}.`;
  const { startTask } = await import("./tasks.js");
  const t = await startTask({
    title: i.title,
    instructions: `${config.user} said do it, from Kai's ideas. ${i.plan}\n\nWhy it came up: ${i.why}${i.evidence.length ? `\nEvidence: ${i.evidence.join("; ")}` : ""}`,
    project: i.project,
  });
  setIdea(id, "doing", t.id);
  return `Started: ${i.title}.`;
}

export function ideasText(): string {
  const list = load();
  const open = list.filter((i) => i.status === "suggested");
  const recent = list.filter((i) => i.status !== "suggested").slice(0, 10);
  const line = (i: Idea) => `- [${i.area}${i.project ? `/${i.project}` : ""}] ${i.title}: ${i.why}`;
  return [
    open.length ? `Waiting for him:\n${open.map(line).join("\n")}` : "Nothing waiting for him.",
    recent.length ? `Lately:\n${recent.map((i) => `${line(i)} (${i.status})`).join("\n")}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}

export function ideaTools() {
  return [
    tool(
      "idea_add",
      `Record something worth doing that you found while scouting. status "done" for what you did yourself (it shows on the island as done); "suggested" for what needs ${config.user}'s yes (money, a bet, speaking for him in a new way): it goes on the island with Do it and ✕. One line of why, with the number or fact that makes it worth it. Duplicates of recent ideas are refused.`,
      {
        area: z.enum(["code", "email", "growth", "money", "ops", "school", "other"]),
        project: z.string().optional().describe("Project key, for code work"),
        title: z.string().min(4).max(90).describe("What to do, as an action: 'List Kanha on Capterra'"),
        why: z.string().min(4).max(200).describe("One line: what it gets him, with the evidence's number"),
        evidence: z.array(z.string()).max(5).default([]).describe("Links or facts"),
        plan: z.string().min(10).describe("The brief a background task gets when he says Do it"),
        status: z.enum(["suggested", "done"]).default("suggested"),
      },
      async (a) => {
        const r = addIdea(a);
        const text = r.duplicate ? `Already on the list (${r.duplicate.status}): ${r.duplicate.title}. Skip it.` : `Added: ${r.idea!.title} (${r.idea!.status}).`;
        return { content: [{ type: "text" as const, text }] };
      },
    ),
    tool("ideas_list", "The ideas so far: what's waiting for him, and what was done, started or set aside lately. Check it before scouting so you don't repeat yourself.", {}, async () => ({
      content: [{ type: "text" as const, text: ideasText() }],
    })),
  ];
}
