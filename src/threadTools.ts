// Tools for keeping him oriented: the threads of everything he's asked for, pictures on the board, away mode, and the
// list of steps parked for his yes.

import { tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { takeGrant } from "./approvals.js";
import { askToLook, awayState, findParked, openParked } from "./away.js";
import { config } from "./config.js";
import { addShow, type ShowSpec } from "./shows.js";
import { digest, findThread, recordOnThread, renameThread, threadOfTask, threadsText } from "./threads.js";

/** Who's calling: the conversation he's in, or a background task (its number). */
export type ToolContext = { taskId?: number; background?: boolean };

type Result = { content: { type: "text"; text: string }[]; isError?: boolean };
const text = (t: string): Result => ({ content: [{ type: "text", text: t }] });
const guard = async (fn: () => Promise<string> | string): Promise<Result> => {
  try {
    return text(await fn());
  } catch (e) {
    return { content: [{ type: "text", text: `Error: ${e instanceof Error ? e.message : String(e)}` }], isError: true };
  }
};

const tone = z.enum(["done", "now", "ask", "blocked", "failed", "todo"]).optional().describe("done (finished), now (happening), ask (waiting on him), blocked, failed, todo (not started)");

export function threadTools(ctx: ToolContext = {}) {
  return [
    tool(
      "threads_list",
      "The threads of work he's asked for lately: each one's number, name, state, its tasks, the latest outcome and what it's related to. Use for \"what's going on\", \"what are we working on\", \"what did I ask for today\".",
      { days: z.number().int().min(1).max(60).optional().describe("How far back (default 2)") },
      async ({ days }) => guard(() => threadsText({ days: days ?? 2 })),
    ),
    tool(
      "thread_history",
      "The whole story of one thread, however old: what he asked each time (word for word), what was blocked or parked, every result, its branches and pull requests, what it's linked to, and what he's asked about it since. Use for \"what happened with X\", \"where are we on X\", \"how does X relate to Y\" (call it once per thread).",
      { thread: z.string().min(1).describe("Its number (\"12\"), a task number (\"task 340\"), or words from its name") },
      async ({ thread }) =>
        guard(() => {
          const t = findThread(thread);
          if (!t) throw new Error(`No thread matches "${thread}". threads_list shows the recent ones.`);
          return digest(t.id);
        }),
    ),
    tool(
      "thread_rename",
      "Give a thread a better name (short, plain words, what he'd call it).",
      { thread: z.string().min(1), name: z.string().min(2).max(60) },
      async ({ thread, name }) =>
        guard(() => {
          const t = findThread(thread);
          if (!t) throw new Error(`No thread matches "${thread}".`);
          renameThread(t.id, name);
          return `Thread ${t.id} is now "${name}".`;
        }),
    ),
    tool(
      "show",
      `Draw something on the board for ${config.user} instead of saying it. He's a visual person: use this whenever the answer has a shape. Kinds: steps (what happened or will happen, in order), timeline (when things happened), flow (how things connect: nodes and arrows), compare (before/after or option A/B, as columns of short lines), numbers (a few big figures), table (rows of facts). Keep labels short; the picture is the detail, and you say one line out loud.`,
      {
        title: z.string().min(2).max(80).describe("What this picture is, in a few words"),
        note: z.string().max(200).optional().describe("The takeaway, one line"),
        kind: z.enum(["steps", "timeline", "flow", "compare", "numbers", "table"]),
        items: z
          .array(z.object({ label: z.string().max(90), sub: z.string().max(160).optional(), when: z.string().max(24).optional(), value: z.string().max(18).optional(), state: tone }))
          .max(20)
          .optional()
          .describe("steps: label, sub, state. timeline: when, label, sub, state. numbers: label, value, sub"),
        nodes: z.array(z.object({ id: z.string().max(40), label: z.string().max(60), sub: z.string().max(110).optional(), state: tone })).max(24).optional().describe("flow: the boxes"),
        edges: z.array(z.array(z.string().max(40)).min(2).max(3)).max(40).optional().describe("flow: [from id, to id] or [from id, to id, label]"),
        columns: z.array(z.object({ title: z.string().max(40), items: z.array(z.string().max(140)).max(10), tone: z.enum(["before", "after", "good", "bad"]).optional() })).max(3).optional().describe("compare: two or three columns"),
        headers: z.array(z.string().max(30)).max(6).optional().describe("table: column names"),
        rows: z.array(z.array(z.string().max(90)).max(6)).max(20).optional().describe("table: the rows"),
        thread: z.string().optional().describe("The thread this belongs to (number or name), so it's kept with it"),
      },
      async (a) =>
        guard(async () => {
          let spec: ShowSpec;
          const items = a.items ?? [];
          switch (a.kind) {
            case "steps":
              if (!items.length) throw new Error("steps needs items.");
              spec = { kind: "steps", items: items.map((i) => ({ label: i.label, sub: i.sub, state: i.state })) };
              break;
            case "timeline":
              if (!items.length) throw new Error("timeline needs items.");
              spec = { kind: "timeline", items: items.map((i) => ({ when: i.when ?? "", label: i.label, sub: i.sub, state: i.state })) };
              break;
            case "numbers":
              if (!items.length) throw new Error("numbers needs items.");
              spec = { kind: "numbers", items: items.map((i) => ({ label: i.label, value: i.value ?? "", sub: i.sub })) };
              break;
            case "flow":
              if (!a.nodes?.length) throw new Error("flow needs nodes.");
              spec = { kind: "flow", nodes: a.nodes, edges: (a.edges ?? []).map((e) => [e[0], e[1], e[2]] as [string, string, string?]) };
              break;
            case "compare":
              if (!a.columns?.length) throw new Error("compare needs columns.");
              spec = { kind: "compare", columns: a.columns };
              break;
            case "table":
              if (!a.headers?.length || !a.rows?.length) throw new Error("table needs headers and rows.");
              spec = { kind: "table", columns: a.headers, rows: a.rows };
              break;
          }
          const th = (a.thread ? findThread(a.thread) : undefined) ?? (ctx.taskId !== undefined ? threadOfTask(ctx.taskId) : undefined);
          const s = addShow({ title: a.title, note: a.note, spec, thread: th?.id, task: ctx.taskId });
          if (th) recordOnThread(th.id, "show", a.title, { ref: s.id, detail: a.note });
          // From the conversation he's in, the board slides out. A background task's picture waits with its thread.
          if (!ctx.background) await askToLook();
          return ctx.background ? `Drawn and kept with ${th ? `thread ${th.id}` : "the task"}.` : `It's on the board${th ? ` (thread ${th.id})` : ""}. Say the headline in one line; don't read the picture out.`;
        }),
    ),
    tool(
      "away_mode",
      `Turn away mode on when ${config.user} says he's leaving and wants things done by the time he's back, and off when he's back. On: steps that need his yes are parked at once instead of waiting, and nothing is announced. Off: returns the debrief (what finished, what didn't, what's parked for him).`,
      { on: z.boolean(), note: z.string().max(200).optional().describe("How long he said he'd be, or what he wants done by then") },
      async ({ on, note }) =>
        guard(async () => {
          const tasks = await import("./tasks.js");
          if (on) return `${tasks.goAway(note)} Start everything he asked for now; nothing will wait on him.`;
          const d = tasks.comeBack();
          if (!d) return "He wasn't marked as away.";
          const lines = [d.text];
          for (const t of d.done) lines.push(`Done: thread ${t.thread ?? "?"}, ${t.title}${t.major ? ` (major change: ${t.major})` : ""}.`);
          for (const t of d.failed) lines.push(`Didn't finish: thread ${t.thread ?? "?"}, ${t.title}: ${t.error ?? "error"}.`);
          for (const p of d.parked) lines.push(`Parked for his yes: ${p.summary} (thread ${p.thread ?? "?"}, ${p.title}). The app asks him.`);
          if (d.blocked) lines.push(`${d.blocked} step${d.blocked === 1 ? " was" : "s were"} blocked by the safety check: listed on the board.`);
          lines.push("Say the first line only, plus anything that didn't finish. The board has the rest.");
          return lines.join("\n");
        }),
    ),
    tool("parked_list", `Steps that are waiting for ${config.user}'s yes (money, deleting data) because he wasn't there when a task reached them.`, {}, async () =>
      guard(() => {
        const open = openParked();
        const away = awayState().on ? " (He's marked as away.)" : "";
        return open.length ? open.map((p) => `${p.id}: ${p.summary}. From task ${p.taskId}${p.thread !== undefined ? `, thread ${p.thread}` : ""} (${p.title}).`).join("\n") + away : `Nothing is parked.${away}`;
      }),
    ),
    tool(
      "parked_answer",
      `Pass on ${config.user}'s answer to a parked step when he gives it in conversation ("yes, do the refund", "no, leave the folder"). Yes: the app confirms it with him once, then the work picks up from that step. Only call this with his actual words behind it.`,
      { which: z.string().min(1).describe("The step: its id from parked_list, a task or thread number, or words from it"), yes: z.boolean() },
      async ({ which, yes }) =>
        guard(async () => {
          const p = findParked(which);
          if (!p || p.status !== "open") throw new Error("Nothing parked matches that. parked_list shows what's waiting.");
          // A yes has to have come from him, through the app's own question.
          if (yes && !takeGrant(`parked:${p.id}`)) throw new Error(`${config.user} has to confirm that one himself: it's on the board, and the app will ask him.`);
          const tasks = await import("./tasks.js");
          return tasks.answerParked(p.id, yes);
        }),
    ),
  ];
}
