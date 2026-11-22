// Tools Kai builds for itself. When it finds itself writing the same script twice (pull these three things, join
// them, print the short version), it saves the script as a named tool, and from then on that's one call: mine.<name>()
// inside run_code. Each one is a small JSON file in ~/.jarvis/tools: readable, editable, and deleted like any file.
// Use is counted, so tidy-up (housekeeping.ts) can retire the ones that never earned their keep.

import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { paths } from "./config.js";

export type OwnTool = {
  name: string;
  description: string;
  /** What it takes, as he'd read it: "{ days?: number, company?: string }". */
  args: string;
  /** The body of an async function (args, kai, mine, console). */
  code: string;
  createdAt: string;
  updatedAt: string;
  uses: number;
  lastUsed?: string;
};

const NAME = /^[a-z][a-z0-9_]{1,39}$/;

const file = (name: string, dir = paths.tools) => path.join(dir, `${name}.json`);

/** Does it parse? Compiled, never run: a tool with a typo is caught when it's saved, not when it's needed. */
export function syntaxError(code: string): string | null {
  try {
    new vm.Script(`(async (args, kai, mine, console) => {\n${code}\n})`, { filename: "tool.js", lineOffset: -1 });
    return null;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}

export function ownTools(dir = paths.tools): OwnTool[] {
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir).filter((f) => f.endsWith(".json"));
  } catch {
    return [];
  }
  const out: OwnTool[] = [];
  for (const f of names) {
    try {
      const t = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")) as OwnTool;
      if (NAME.test(t.name) && typeof t.code === "string" && !syntaxError(t.code)) out.push(t);
    } catch {
      /* unreadable: skipped */
    }
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

export function saveOwnTool(input: { name: string; description: string; args?: string; code: string }, dir = paths.tools): OwnTool {
  const name = input.name.trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (!NAME.test(name)) throw new Error("A tool name is 2-40 lowercase letters, digits or underscores, starting with a letter.");
  if (!input.description.trim()) throw new Error("Say what the tool does in one line.");
  const bad = syntaxError(input.code);
  if (bad) throw new Error(`The code doesn't parse: ${bad}`);
  const before = ownTools(dir).find((t) => t.name === name);
  const now = new Date().toISOString();
  const tool: OwnTool = {
    name,
    description: input.description.replace(/\s+/g, " ").trim().slice(0, 200),
    args: (input.args ?? "{}").replace(/\s+/g, " ").trim().slice(0, 200) || "{}",
    code: input.code.trim(),
    createdAt: before?.createdAt ?? now,
    updatedAt: now,
    uses: before?.uses ?? 0,
    lastUsed: before?.lastUsed,
  };
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(file(name, dir), `${JSON.stringify(tool, null, 2)}\n`, { mode: 0o600 });
  return tool;
}

/** A script used it: count it. */
export function noteUse(name: string, dir = paths.tools): void {
  try {
    const t = JSON.parse(fs.readFileSync(file(name, dir), "utf8")) as OwnTool;
    t.uses = (t.uses ?? 0) + 1;
    t.lastUsed = new Date().toISOString();
    fs.writeFileSync(file(name, dir), `${JSON.stringify(t, null, 2)}\n`, { mode: 0o600 });
  } catch {
    /* gone, or unreadable: nothing to count */
  }
}

export const signature = (t: Pick<OwnTool, "name" | "args" | "description">) => `mine.${t.name}(args: ${t.args}) // ${t.description}`;

/** For the prompt: what it has built, one line each. */
export function ownToolsPrompt(dir = paths.tools): string {
  const all = ownTools(dir);
  if (!all.length) return "";
  const shown = all.slice(0, 30);
  return `Tools you built (call them inside run_code):\n${shown.map((t) => `- ${signature(t)}`).join("\n")}${all.length > shown.length ? `\n- …and ${all.length - shown.length} more (tools_mine)` : ""}`;
}

/** Tools nothing has called in a long time. A tool that was never used gets a shorter leash. */
export function staleTools(now = Date.now(), dir = paths.tools): OwnTool[] {
  const day = 86_400_000;
  return ownTools(dir).filter((t) => {
    const last = Date.parse(t.lastUsed ?? t.updatedAt ?? t.createdAt);
    return Number.isFinite(last) && now - last > (t.uses > 0 ? 90 : 30) * day;
  });
}
