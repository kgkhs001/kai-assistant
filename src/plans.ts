// Look first, plan, then act. He found Kai disorganized: it jumped in and did things before it had looked at what was
// there, so work collided, got redone, or fixed the wrong thing (2026-12-05). Now a background task he asked for
// can't change anything until it has surveyed the ground and written a plan with task_plan: reading, searching,
// browsing, querying and analysis are free until then; edits outside the scratch folder, commits and pushes,
// deploys, migrations, sending, and typing or clicking in apps wait for the plan. As it works it marks each step with
// task_step, and the board shows where it is.

import fs from "node:fs";
import path from "node:path";
import { tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { config, log, paths } from "./config.js";

export type PlanStep = { text: string; done?: boolean; note?: string };
export type Plan = {
  taskId: number;
  goal: string;
  looked: string[];
  state: string;
  options: { name: string; why: string }[];
  choice: string;
  steps: PlanStep[];
  risks: string[];
  verify: string;
  /** The step being worked now (0-based). */
  now: number;
  at: string;
  updatedAt: string;
  /** Carried over from the task this one continues. */
  carried?: number;
};

const dir = () => path.join(paths.home, "plans");
const file = (id: number) => path.join(dir(), `${id}.json`);
const cache = new Map<number, Plan | null>();

export function planOf(taskId: number): Plan | null {
  if (cache.has(taskId)) return cache.get(taskId) ?? null;
  let p: Plan | null = null;
  try {
    p = JSON.parse(fs.readFileSync(file(taskId), "utf8")) as Plan;
  } catch {
    p = null;
  }
  cache.set(taskId, p);
  return p;
}

export function savePlan(p: Plan): Plan {
  fs.mkdirSync(dir(), { recursive: true });
  fs.writeFileSync(file(p.taskId), JSON.stringify(p, null, 2), { mode: 0o600 });
  cache.set(p.taskId, p);
  return p;
}

/** A continuation starts from the plan of the work it continues (it can revise it). */
export function carryPlan(fromTask: number, toTask: number): Plan | null {
  const p = planOf(fromTask);
  if (!p) return null;
  return savePlan({ ...p, taskId: toTask, carried: fromTask, updatedAt: new Date().toISOString() });
}

/** The plan as the task (or a later one) reads it. */
export function planText(p: Plan): string {
  const steps = p.steps.map((s, i) => `${s.done ? "[x]" : i === p.now ? "[>]" : "[ ]"} ${i + 1}. ${s.text}${s.note ? ` (${s.note})` : ""}`).join("\n");
  return `Goal: ${p.goal}\nWhat was looked at: ${p.looked.join("; ")}\nWhere things stand: ${p.state}\nOptions: ${p.options.map((o) => `${o.name} (${o.why})`).join("; ")}\nChosen: ${p.choice}\nSteps:\n${steps}\nRisks: ${p.risks.join("; ") || "none named"}\nHow it's checked: ${p.verify}`;
}

/** For the board: the goal, the steps and where it is. */
export function planCard(taskId: number): { goal: string; steps: PlanStep[]; now: number } | undefined {
  const p = planOf(taskId);
  return p ? { goal: p.goal, steps: p.steps, now: p.now } : undefined;
}

// ---------------------------------------------------------------- what counts as a change

const SCRATCH = () => [paths.workspace, config.taskOutputDir, "/tmp/", "/private/tmp/", "/var/folders/"].filter(Boolean).map((d) => path.resolve(String(d).replace(/^~(?=\/)/, process.env.HOME ?? "")));
const inScratch = (p: string) => {
  const abs = path.resolve(p.replace(/^~(?=\/)/, process.env.HOME ?? ""));
  return SCRATCH().some((d) => abs === d || abs.startsWith(d.endsWith("/") ? d : `${d}/`));
};

/** Shell commands that change something outside the scratch folder. Reading, querying and analysis aren't on it. */
const CHANGES = [
  /\bgit\s+(?:-C\s+\S+\s+)?(commit|push|merge|rebase|reset|revert|cherry-pick|tag|stash|am|apply|rm|mv|checkout\s+-[bB]|switch\s+-c|branch\s+-[dDmM])\b/,
  /\bgh\s+(pr\s+(create|merge|close|edit|review|comment|ready|reopen)|issue\s+(create|close|edit|comment|reopen|delete)|release\s+(create|delete|edit)|workflow\s+(run|enable|disable)|run\s+(rerun|cancel)|repo\s+(create|delete|edit|rename)|secret\s+(set|delete)|variable\s+(set|delete))\b/,
  /\bgh\s+api\b.*(?:-X\s*(POST|PUT|PATCH|DELETE)|--method\s+(POST|PUT|PATCH|DELETE)|\s-[fF]\s)/i,
  /\bvercel\b.*(\bdeploy\b|--prod\b|\benv\s+(add|rm)\b|\bpromote\b|\brollback\b|\balias\s+set\b|\bdomains\s+(add|rm)\b|\bremove\b)/,
  /\bsupabase\s+(db\s+(push|reset)|migration\s+(up|repair)|functions\s+deploy|secrets\s+set)\b/,
  /\bprisma\s+(migrate\s+(deploy|dev|reset)|db\s+push)\b/,
  /\b(npm|pnpm|yarn)\s+(publish|run\s+(deploy|release|migrate))\b/,
  /\bcurl\b.*(?:-X\s*(POST|PUT|PATCH|DELETE)|--request\s+(POST|PUT|PATCH|DELETE)|\s(-d|--data[\w-]*|-F|--form)\s)/i,
  /\b(psql|mysql)\b.*\b(INSERT|UPDATE|DELETE|ALTER|DROP|CREATE|TRUNCATE|GRANT)\b/i,
  /\b(stripe|twilio|telnyx)\b.*\b(create|update|delete|cancel|refund|post)\b/i,
  /\b(rm|rmdir|unlink|chmod|chown|kill|pkill|killall|launchctl|osascript)\b/,
  /\bdefaults\s+write\b/,
  /\bsed\s+(-[a-zA-Z]*i|--in-place)/,
];

/** Paths a shell command writes to (redirects, tee, cp/mv targets). */
function writesTo(cmd: string): string[] {
  const out: string[] = [];
  for (const m of cmd.matchAll(/(?:^|[^>&0-9])>>?\s*("[^"]+"|'[^']+'|[^\s;&|]+)/g)) out.push(m[1].replace(/^["']|["']$/g, ""));
  for (const m of cmd.matchAll(/\btee\s+(?:-a\s+)?("[^"]+"|'[^']+'|[^\s;&|]+)/g)) out.push(m[1].replace(/^["']|["']$/g, ""));
  for (const m of cmd.matchAll(/\b(?:cp|mv)\s+(?:-[a-zA-Z]+\s+)*(?:\S+\s+)+?("[^"]+"|'[^']+'|[^\s;&|]+)\s*(?:$|[;&|])/g)) out.push(m[1].replace(/^["']|["']$/g, ""));
  return out.filter((p) => p && p !== "/dev/null" && !p.startsWith("&"));
}

export function shellChanges(cmd: string): boolean {
  if (CHANGES.some((re) => re.test(cmd))) return true;
  return writesTo(cmd).some((p) => !inScratch(p));
}

const STEP_CHANGES = new Set(["fill", "type", "press", "select", "check", "uncheck"]);
const CHANGE_TOOLS = new Set(
  [
    "desk_click", "desk_type", "desktop_press", "desktop_set_text", "desktop_menu", "desktop_click", "desktop_type", "desktop_keys", "desktop_drag",
    "click", "type_text", "press_keys", "drag", "set_text", "press_element",
    "project_deploy", "self_apply", "send_imessage", "mail_send", "phone_send", "applescript", "money_mark", "ticket_work", "self_repair_request", "skill_save", "tool_save", "cleanup_run", "tidy_run",
  ].map((n) => `mcp__jarvis__${n}`),
);

/** Does this tool call change something (so it waits for the plan)? */
export function changesSomething(tool: string, input: Record<string, unknown>): boolean {
  if (tool === "Bash") return shellChanges(String(input.command ?? ""));
  if (tool === "Edit" || tool === "Write" || tool === "MultiEdit" || tool === "NotebookEdit") return !inScratch(String(input.file_path ?? input.notebook_path ?? ""));
  if (tool === "mcp__jarvis__pw_run") return Array.isArray(input.steps) && (input.steps as { do?: string; confirm?: boolean }[]).some((s) => STEP_CHANGES.has(String(s.do)) || s.confirm);
  return CHANGE_TOOLS.has(tool);
}

export const PLAN_FIRST = `Plan first. Before changing anything, look at everything this touches: the code and its recent history, the live site or dashboard, the data, the docs, what's already running and what was done before (it's in your instructions). Reading, searching, browsing, queries and analysis scripts are fine until then. Then call task_plan, and this step goes through.`;

/** The hook for a background task: changes wait for its plan. */
export function planGuard(taskId: number) {
  return {
    hooks: [
      async (input: unknown) => {
        const i = input as { tool_name?: string; tool_input?: Record<string, unknown> };
        if (planOf(taskId)) return {};
        if (!changesSomething(String(i.tool_name ?? ""), i.tool_input ?? {})) return {};
        return { hookSpecificOutput: { hookEventName: "PreToolUse" as const, permissionDecision: "deny" as const, permissionDecisionReason: PLAN_FIRST } };
      },
    ],
  };
}

// ---------------------------------------------------------------- the tools

export function planTools(ctx: { taskId?: number; background?: boolean } = {}) {
  if (!ctx.background || ctx.taskId === undefined) return [];
  const taskId = ctx.taskId;
  return [
    tool(
      "task_plan",
      `Write (or revise) this task's plan, after you've looked at everything it touches. Nothing gets changed until there's a plan. Be concrete: what you actually looked at, where things stand now, the options you weighed (two or more when there's a real choice), what you chose and why, the steps in order, what could go wrong, and how you'll check it worked. It goes on ${config.user}'s board. Revise it when what you find changes the plan.`,
      {
        goal: z.string().min(5).max(400).describe("The real goal, in a sentence: the outcome he wants, not the first step"),
        looked_at: z.array(z.string().min(3).max(300)).min(2).max(25).describe("What you examined before planning: files, logs, the live page, the data, dashboards, docs, earlier work, prices"),
        current_state: z.string().min(10).max(1500).describe("Where things stand now: what works, what's broken and why, what's already been done"),
        options: z.array(z.object({ name: z.string().min(2).max(200), why: z.string().min(3).max(500).describe("Its upside, downside and rough cost or effort") })).min(1).max(8),
        choice: z.string().min(5).max(800).describe("Which option and why it beats the others"),
        steps: z.array(z.string().min(3).max(300)).min(1).max(20).describe("The steps in order, each a concrete action with its result"),
        risks: z.array(z.string().min(3).max(300)).max(10).optional().describe("What could go wrong or break, and how you'll avoid it"),
        verify: z.string().min(5).max(600).describe("How you'll prove it worked (a check you'll actually run)"),
      },
      async (a) => {
        const prev = planOf(taskId);
        const now = new Date().toISOString();
        // A revision keeps the steps already done when the wording is the same.
        const done = new Set((prev?.steps ?? []).filter((s) => s.done).map((s) => s.text.toLowerCase()));
        const steps = a.steps.map((text) => ({ text, done: done.has(text.toLowerCase()) || undefined }));
        const first = steps.findIndex((s) => !s.done);
        const p = savePlan({ taskId, goal: a.goal, looked: a.looked_at, state: a.current_state, options: a.options, choice: a.choice, steps, risks: a.risks ?? [], verify: a.verify, now: first < 0 ? steps.length - 1 : first, at: prev?.at ?? now, updatedAt: now });
        log("plan", `#${taskId}`, prev ? "revised" : "made", `${p.steps.length} steps`, p.goal.slice(0, 100));
        void import("./threads.js").then((m) => m.record(taskId, "step", `${prev ? "Revised the plan" : "Plan"}: ${p.goal} (${p.steps.length} steps)`)).catch(() => {});
        return { content: [{ type: "text" as const, text: `Plan ${prev ? "revised" : "saved"}. Work through it in order and call task_step as each step finishes. Step 1: ${p.steps[0].text}` }] };
      },
    ),
    tool(
      "task_step",
      "Mark a step of this task's plan done (and say what came of it). The board shows where you are.",
      { step: z.number().int().min(1).max(20).describe("The step number, from 1"), note: z.string().max(240).optional().describe("What came of it, in a few words") },
      async ({ step, note }) => {
        const p = planOf(taskId);
        if (!p) return { content: [{ type: "text" as const, text: "There's no plan yet: look around, then call task_plan first." }], isError: true };
        const s = p.steps[step - 1];
        if (!s) return { content: [{ type: "text" as const, text: `The plan has ${p.steps.length} steps.` }], isError: true };
        s.done = true;
        if (note) s.note = note;
        const next = p.steps.findIndex((x) => !x.done);
        p.now = next < 0 ? p.steps.length - 1 : next;
        p.updatedAt = new Date().toISOString();
        savePlan(p);
        void import("./threads.js").then((m) => m.record(taskId, "step", `Step ${step} done: ${s.text}${note ? ` (${note})` : ""}`)).catch(() => {});
        return { content: [{ type: "text" as const, text: next < 0 ? `All ${p.steps.length} steps done. Now run the check: ${p.verify}` : `Next, step ${next + 1}: ${p.steps[next].text}` }] };
      },
    ),
  ];
}

// ---------------------------------------------------------------- Claude's plan mode
//
// Big tasks start in Claude's own plan mode (he asked for exactly this, 2026-12-05: "Claude has a planning mode, use
// it"). The model can only look around until it calls ExitPlanMode with its plan. Here that plan is saved for the
// board and approved on his behalf (he's asked not to be stopped for anything but money), and the session switches
// back to the mode it works in.

/** Kai's planning workflow, in place of plan mode's default code-implementation phases. */
export const PLAN_MODE_INSTRUCTIONS = `You're in plan mode: look at everything first, think it through, and plan before anything gets changed. Krishna wants Kai organized: no jumping in, no fixing the wrong thing, no back and forth.

1. Look at everything this touches. The code and its recent history (git log, the files involved, the tests), the live site or dashboard, the real data, the docs and notes (WORK.md, the project's docs, ~/.jarvis/business/ for anything involving money or vendors), what's running alongside and what was done before (listed in the task), thread_history for related earlier work. Check current facts on the web rather than memory. Use as many reads, searches and queries as it takes.
2. Think it through. What's the real goal and what does done look like? What's the actual cause, not the symptom? What are the options (two or more when there's a real choice), with their cost, effort and risk? For a vendor, tool or anything that costs money, follow the business-decision skill (skill_read business-decision): the market, real prices at our volumes, build vs buy.
3. Write the plan with these sections: Goal; What I looked at; Where things stand; Options; Choice and why; Steps (a numbered list, each a concrete action with its result, in the order you'll do them); Risks; How I'll check it worked.
4. Call ExitPlanMode. It's approved automatically: Krishna isn't asked, so don't wait for him. Then carry the plan out step by step, calling task_step as each step finishes, and revise it with task_plan if what you find changes it.`;

/** A plan written in Markdown (plan mode's ExitPlanMode) as the board's goal and steps. Pure. */
export function parsePlan(md: string): { goal: string; steps: string[]; looked: string[] } {
  const lines = md.split("\n");
  const clean = (s: string) => s.replace(/\*\*|__|`/g, "").replace(/\s+/g, " ").trim();
  // The goal: the Goal section's first line, else the first heading or line.
  let goal = "";
  const gi = lines.findIndex((l) => /^#{1,6}\s*goal\b|^\*\*goal\b|^goal\s*:/i.test(l.trim()));
  if (gi >= 0) {
    const same = lines[gi].replace(/^#{1,6}\s*|\*\*/g, "").replace(/^goal\s*:?\s*/i, "").trim();
    goal = same || (lines.slice(gi + 1).find((l) => l.trim()) ?? "");
  }
  if (!goal) goal = (lines.find((l) => l.trim()) ?? "").replace(/^#{1,6}\s*/, "");
  // A section's list items.
  const section = (re: RegExp): string[] => {
    const i = lines.findIndex((l) => re.test(l.trim()));
    if (i < 0) return [];
    const out: string[] = [];
    for (const l of lines.slice(i + 1)) {
      if (/^#{1,6}\s/.test(l.trim()) || /^\*\*[^*]+\*\*\s*:?\s*$/.test(l.trim())) break;
      const m = /^\s*(?:\d+[.)]|[-*•])\s+(.+)$/.exec(l);
      if (m && !/^\s{4,}/.test(l)) out.push(clean(m[1]));
    }
    return out;
  };
  let steps = section(/^(#{1,6}\s*|\*\*)?(steps|plan|implementation|execution|the plan|what i'll do)\b/i);
  if (!steps.length) steps = lines.map((l) => /^\s{0,3}\d+[.)]\s+(.+)$/.exec(l)?.[1]).filter((x): x is string => Boolean(x)).map(clean);
  if (!steps.length) steps = lines.map((l) => /^\s{0,3}[-*•]\s+(.+)$/.exec(l)?.[1]).filter((x): x is string => Boolean(x)).map(clean);
  const looked = section(/^(#{1,6}\s*|\*\*)?(what i looked at|looked at|research|findings)\b/i);
  return { goal: clean(goal).slice(0, 400) || "The plan", steps: steps.map((s) => s.slice(0, 300)).slice(0, 20), looked: looked.slice(0, 25) };
}

/** ExitPlanMode in a background task: save the plan for the board and approve it, back into the working mode. */
export function acceptPlan(taskId: number, input: Record<string, unknown>, workMode: "auto" | "default") {
  let md = typeof input.plan === "string" ? input.plan : "";
  for (const k of ["planFilePath", "filePath", "plan_file_path"]) {
    if (md || typeof input[k] !== "string") continue;
    try {
      md = fs.readFileSync(String(input[k]), "utf8");
    } catch {
      /* not readable */
    }
  }
  const now = new Date().toISOString();
  const prev = planOf(taskId);
  if (md.trim()) {
    const p = parsePlan(md);
    savePlan({ taskId, goal: p.goal, looked: p.looked, state: "", options: [], choice: "", steps: (p.steps.length ? p.steps : [p.goal]).map((text) => ({ text })), risks: [], verify: "", now: 0, at: prev?.at ?? now, updatedAt: now });
    fs.writeFileSync(path.join(dir(), `${taskId}.md`), md, { mode: 0o600 });
    log("plan", `#${taskId}`, "approved", `${p.steps.length} steps`, p.goal.slice(0, 100));
    void import("./threads.js").then((m) => m.record(taskId, "step", `Plan: ${p.goal} (${p.steps.length} steps)`)).catch(() => {});
  } else if (!prev) {
    // No text came through: still leave plan mode, and the task records its plan with task_plan.
    savePlan({ taskId, goal: "Planned in the session", looked: [], state: "", options: [], choice: "", steps: [], risks: [], verify: "", now: 0, at: now, updatedAt: now });
    log("plan", `#${taskId}`, "approved without text");
  }
  return { behavior: "allow" as const, updatedInput: input, updatedPermissions: [{ type: "setMode" as const, mode: workMode, destination: "session" as const }] };
}
