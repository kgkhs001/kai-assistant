// Tools for keeping him oriented: the threads of everything he's asked for, pictures on the board, away mode, and the
// list of steps parked for his yes.

import { tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { takeGrant } from "./approvals.js";
import { askToLook, awayState, findParked, openParked } from "./away.js";
import { config } from "./config.js";
import { addHud, closeHud, findHud, pendingHud, presentHud, recentHuds, walkedThrough, type HudBlock, type HudBody } from "./hud.js";
import { addShow, keepImage, type ShowSpec } from "./shows.js";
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

const hudKinds = ["numbers", "bars", "compare", "table", "steps", "timeline", "flow", "text", "quote", "media"] as const;

const hudBlock = z.object({
  title: z.string().min(1).max(70).describe("What this block is, in a few words"),
  note: z.string().max(180).optional().describe("Its takeaway, one line"),
  kind: z.enum(hudKinds),
  size: z.enum(["s", "m", "l", "xl"]).optional().describe("How much of the screen: s (a quarter), m (a third, the default), l (half), xl (two thirds)"),
  cites: z.array(z.number().int().min(1)).max(12).optional().describe("Which sources it came from: their numbers in the sources list, from 1"),
  items: z
    .array(
      z.object({
        label: z.string().max(90).optional(),
        sub: z.string().max(160).optional(),
        when: z.string().max(24).optional(),
        value: z.union([z.string().max(18), z.number()]).optional(),
        display: z.string().max(18).optional(),
        state: tone,
        tone: z.enum(["good", "bad", "warn"]).optional(),
        title: z.string().max(90).optional(),
        url: z.string().max(600).optional(),
        image: z.string().max(600).optional(),
      }),
    )
    .max(20)
    .optional()
    .describe("numbers: label, value (a short string, e.g. \"20M\"), sub, tone. bars: label, value (a NUMBER), display (how to print it, e.g. \"$499\"), tone. steps: label, sub, state. timeline: when, label, sub, state. media: title, url (a video or page), image (optional; YouTube links get their own thumbnail), sub"),
  unit: z.string().max(16).optional().describe("bars: the unit, e.g. \"M units\""),
  nodes: z.array(z.object({ id: z.string().max(40), label: z.string().max(60), sub: z.string().max(110).optional(), state: tone })).max(24).optional().describe("flow: the boxes"),
  edges: z.array(z.array(z.string().max(40)).min(2).max(3)).max(40).optional().describe("flow: [from id, to id] or [from id, to id, label]"),
  columns: z.array(z.object({ title: z.string().max(40), items: z.array(z.string().max(140)).max(10), tone: z.enum(["before", "after", "good", "bad"]).optional() })).max(3).optional().describe("compare: two or three columns"),
  headers: z.array(z.string().max(30)).max(6).optional().describe("table: column names"),
  rows: z.array(z.array(z.string().max(90)).max(6)).max(20).optional().describe("table: the rows"),
  text: z.string().max(700).optional().describe("text: a short paragraph. quote: the quote itself"),
  points: z.array(z.string().max(200)).max(8).optional().describe("text: short bullet points"),
  who: z.string().max(60).optional().describe("quote: who said it"),
  say: z.string().max(700).optional().describe("What you say while this block is up front, walking him through it: what to look at and what it means for him, in a sentence or two, as you'd say it pointing at the screen. Not the label read out"),
  says: z.array(z.string().max(320)).max(20).optional().describe("Optional: one spoken line per item, in the same order (each step, bar, figure, column, row or box), said while that item is lit up. Use it when the items each deserve a word"),
});

/** One block as the tool takes it (flat fields) into the spec the page draws. */
function hudBody(b: z.infer<typeof hudBlock>): HudBody {
  const items = b.items ?? [];
  const need = (ok: unknown, what: string) => {
    if (!ok) throw new Error(`Block "${b.title}": ${b.kind} needs ${what}.`);
  };
  switch (b.kind) {
    case "numbers":
      need(items.length, "items");
      return { kind: "numbers", items: items.map((i) => ({ label: i.label ?? "", value: String(i.value ?? i.display ?? ""), sub: i.sub, tone: i.tone })) };
    case "bars":
      need(items.length, "items with a number for value");
      return { kind: "bars", unit: b.unit, items: items.map((i) => ({ label: i.label ?? "", value: typeof i.value === "number" ? i.value : Number(String(i.value ?? "").replace(/[^\d.-]/g, "")), display: i.display, sub: i.sub, tone: i.tone })) };
    case "steps":
      need(items.length, "items");
      return { kind: "steps", items: items.map((i) => ({ label: i.label ?? "", sub: i.sub, state: i.state })) };
    case "timeline":
      need(items.length, "items");
      return { kind: "timeline", items: items.map((i) => ({ when: i.when ?? "", label: i.label ?? "", sub: i.sub, state: i.state })) };
    case "flow":
      need(b.nodes?.length, "nodes");
      return { kind: "flow", nodes: b.nodes!, edges: (b.edges ?? []).map((e) => [e[0], e[1], e[2]] as [string, string, string?]) };
    case "compare":
      need(b.columns?.length, "columns");
      return { kind: "compare", columns: b.columns! };
    case "table":
      need(b.headers?.length && b.rows?.length, "headers and rows");
      return { kind: "table", columns: b.headers!, rows: b.rows! };
    case "text":
      need(b.text || b.points?.length, "text or points");
      return { kind: "text", text: b.text, points: b.points };
    case "quote":
      need(b.text, "text");
      return { kind: "quote", text: b.text!, who: b.who };
    case "media":
      need(items.some((i) => i.url), "items with a url");
      return { kind: "media", items: items.filter((i) => i.url).map((i) => ({ title: i.title ?? i.label ?? "", url: i.url!, image: i.image, sub: i.sub })) };
  }
}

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
      `Put something up in the notch at the top of ${config.user}'s screen instead of saying it. He's a visual person: use this whenever the answer has a shape or a look. Kinds: steps (what happened or will happen, in order), timeline (when things happened), flow (how things connect: nodes and arrows), compare (before/after or option A/B, as columns of short lines), numbers (a few big figures), table (rows of facts), image (a picture: a screenshot, a product photo, a chart image, a page you captured), sketch (your own SVG drawing: a mock-up, a layout, anything the other kinds can't draw). Keep labels short; the picture is the detail, and you say one line out loud. Only for something to look at: never for a status ("on it", "drafted, not posted yet"), a confirmation, or anything one sentence says. Say those.`,
      {
        title: z.string().min(2).max(80).describe("What this picture is, in a few words"),
        note: z.string().max(200).optional().describe("The takeaway, one line"),
        kind: z.enum(["steps", "timeline", "flow", "compare", "numbers", "table", "image", "sketch"]),
        image: z.string().max(2_000_000).optional().describe("image: a web image URL, a file path on this Mac (a screenshot, a downloaded picture) or a data: URL"),
        svg: z.string().max(80_000).optional().describe("sketch: your own drawing as one <svg> element (a mock-up, a layout, a diagram flow can't do). Dark background, light strokes, readable at 600 px wide"),
        caption: z.string().max(140).optional().describe("image or sketch: one line under it"),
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
        say: z.string().max(600).optional().describe("Your opening line as it comes up on his screen: what this shows and the one thing to notice"),
        says: z.array(z.string().max(320)).max(20).optional().describe("One spoken line per item, in order (each step, event, figure, column, row, or box in the flow), said while that item lights up. Explain, don't just read the label"),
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
            case "image":
              if (!a.image) throw new Error("image needs image (a URL, a file path or a data: URL).");
              spec = { kind: "image", src: keepImage(a.image), caption: a.caption };
              break;
            case "sketch":
              if (!a.svg || !/<svg[\s>]/i.test(a.svg)) throw new Error("sketch needs svg: one <svg> element.");
              spec = { kind: "sketch", svg: a.svg, caption: a.caption };
              break;
          }
          const th = (a.thread ? findThread(a.thread) : undefined) ?? (ctx.taskId !== undefined ? threadOfTask(ctx.taskId) : undefined);
          const s = addShow({ title: a.title, note: a.note, spec, thread: th?.id, task: ctx.taskId });
          if (th) recordOnThread(th.id, "show", a.title, { ref: s.id, detail: a.note });
          // A background task's picture waits with its thread. From the conversation he's in, it goes up on his screen
          // and he's walked through it (walk.ts), item by item: he wants it shown and explained, not "it's on the board".
          if (ctx.background) return `Drawn and kept with ${th ? `thread ${th.id}` : "the task"}.`;
          const h = addHud({ title: a.title, note: a.note, say: a.say ?? `${a.title}.${a.note ? ` ${a.note}` : ""}`, blocks: [{ title: a.title, note: a.note, size: "xl", body: spec, says: a.says }], thread: th?.id });
          if (h.again) {
            // The same picture again (a fix or a reformat): it changes in place; he's already been walked through it.
            await presentHud(h.id, { now: true, walk: false });
            return `Updated the picture that's already up (same title), in place. It isn't walked through again, so don't repeat what it says: one short line at most, or nothing.`;
          }
          const how = await presentHud(h.id, { now: true });
          if (how === "call") {
            await askToLook();
            return `He's on a call: it's on the board for now and goes up on his screen after. Say the headline in one line.`;
          }
          return `It's up on his screen, and the walkthrough starts as soon as you finish your reply: your opening line, then each item lit up with its line said out loud and captioned. So reply with one short line at most ("Here's how it fits together."), and don't say what the walkthrough will say. "Go on", "back up", "say that again", "hold on": hud_walk. "Close it": hud_close.`;
        }),
    ),
    tool(
      "hud_present",
      `Put a finished piece of research up in the notch at the top of ${config.user}'s screen: blocks of figures, bars, comparisons, timelines, pictures and notes, with the sources behind a Full report button, walked through item by item. Use it at the end of research, comparisons, market or competitor looks, "what's the state of X", anything with several findings. 6 to 13 blocks: lead with the headline numbers (size l or xl), then the comparisons and trends, then what it means for him. Every figure is from a source you actually read: list the sources, and give each block its cites. Short labels; the screen is the detail. For one simple picture use show instead. Present a report once: asked about work that already has a report (a task's research), hud_open it rather than drawing it again.`,
      {
        title: z.string().min(2).max(80).describe("What the report is, e.g. \"State of VR, late 2026\""),
        note: z.string().max(240).optional().describe("The whole report in one sentence"),
        say: z.string().max(500).optional().describe("The opening line of the walkthrough: what this is and the headline, the way you'd start explaining it"),
        blocks: z.array(hudBlock).min(1).max(16),
        sources: z.array(z.object({ title: z.string().max(120), url: z.string().max(600), site: z.string().max(40).optional() })).max(80).optional().describe("Everything you drew on, numbered from 1 in this order"),
        thread: z.string().optional().describe("The thread this belongs to (number or name)"),
      },
      async (a) =>
        guard(async () => {
          const blocks: HudBlock[] = a.blocks.map((b) => ({ title: b.title, note: b.note, size: b.size, cites: b.cites, body: hudBody(b), say: b.say, says: b.says }));
          const th = (a.thread ? findThread(a.thread) : undefined) ?? (ctx.taskId !== undefined ? threadOfTask(ctx.taskId) : undefined);
          const h = addHud({ title: a.title, note: a.note, say: a.say, blocks, sources: a.sources, thread: th?.id, task: ctx.taskId });
          if (h.again) {
            // Already up once (or waiting to go up): it's updated in place, and it isn't walked through a second time.
            if (await walkedThrough(h.id)) return `That report is already up and he's been walked through it; it's updated in place. Don't present it again. In your report, say the headline in one line.`;
            const how = await presentHud(h.id, { now: !ctx.background });
            return how === "shown" ? `It's up, updated in place. In your report, say the headline in one line.` : `Updated; it goes up when he's free. In your report, say the headline in one line.`;
          }
          if (th) recordOnThread(th.id, "note", `Big-screen report: ${h.title}`, { ref: `hud:${h.id}`, detail: h.note });
          const how = await presentHud(h.id, { now: !ctx.background });
          const size = `${h.blocks.length} block${h.blocks.length === 1 ? "" : "s"}, ${h.sources.length} source${h.sources.length === 1 ? "" : "s"}`;
          if (ctx.background) {
            if (how === "shown") return `It's up on his screen (${size}) and Kai is walking him through it out loud. In your report, say the headline; the screen and the walkthrough have the rest.`;
            return `Ready (${size}). It goes up on his screen ${awayState().on ? "when he's back" : how === "call" ? "after his call" : "the moment he pauses"}, and Kai walks him through it. In your report, say the headline and that it's ready to look at.`;
          }
          if (how === "call") return `Saved (${size}): he's on a call, so it goes up after. Say it's ready when he is.`;
          return `It's on his screen now (${size}), and the walkthrough starts as soon as you finish your reply: each block comes up front in turn with its line said out loud and captioned. So reply with one short line at most ("Here it is. I'll walk you through it."), and don't repeat what the walkthrough will say. "Go on", "back up", "say that again", "hold on": hud_walk. "Close it": hud_close.`;
        }),
    ),
    tool(
      "hud_open",
      `Put a big-screen report back up: "show it", "show me the VR report again", "pull that up". Without which: the newest one.`,
      { which: z.string().max(80).optional().describe("Words from its title, a thread number, or its id") },
      async ({ which }) =>
        guard(async () => {
          const h = (which ? findHud(which) : pendingHud()) ?? findHud(which);
          if (!h) {
            const some = recentHuds(5);
            throw new Error(some.length ? `No report matches "${which}". Recent ones: ${some.map((x) => `"${x.title}"`).join(", ")}.` : "There aren't any big-screen reports yet.");
          }
          const how = await presentHud(h.id, { now: true });
          return how === "call" ? `"${h.title}" goes up after his call.` : `"${h.title}" is on his screen. Say nothing more than "There it is" or so.`;
        }),
    ),
    tool(
      "free_memory",
      `Free memory from work that's over: headless Chrome windows no session is using, Claude agent processes whose task died, test watchers and dev servers left in finished tasks' copies, orphaned MCP servers. Only Kai's own leftovers: never his apps, his Chrome, his projects or anything a running task uses. It also runs by itself every ten minutes. "Free up memory", "my Mac is slow", "kill the dead stuff". dry_run: say what it would stop.`,
      { dry_run: z.boolean().optional() },
      async ({ dry_run }) =>
        guard(async () => {
          const { reap, reapText } = await import("./reaper.js");
          return reapText(await reap({ dryRun: dry_run === true, tight: true }));
        }),
    ),
    tool("hud_close", `Take the big-screen report down and give ${config.user} his desktop back: "close it", "put it away", "I'm done".`, {}, async () =>
      guard(() => (closeHud() ? "Closed." : "Nothing was up.")),
    ),
    tool(
      "hud_walk",
      `Steer the walkthrough of what's on his screen: "go on"/"keep going" (resume), "next"/"skip" (next), "back up"/"what was that" (back), "say that again" (again), "hold on"/"wait" (pause), "start over" (restart), "that's enough" (stop: the picture stays up, the talking stops). It pauses by itself when he talks to you.`,
      { action: z.enum(["resume", "next", "back", "again", "pause", "restart", "stop"]) },
      async ({ action }) =>
        guard(async () => {
          const { steerWalk } = await import("./walk.js");
          const w = steerWalk(action);
          if (!w.id) return "Nothing is being walked through.";
          return w.done ? (action === "stop" ? "Stopped talking; it's still on his screen." : "That was the end of it.") : `${w.paused ? "Paused" : "Going"} at ${w.index + 1} of ${w.total}. Reply with nothing more than a word ("Sure.") so you don't talk over it.`;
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
          const ready = pendingHud();
          if (ready) lines.push(`A big-screen report is ready: "${ready.title}". Mention it in a few words; it goes up on its own when he pauses, or straight away if he says "show it" (hud_open).`);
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
