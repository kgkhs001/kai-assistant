// Code mode. The usual way an agent uses tools is one model round trip per call: ask for the calendar, wait, ask for
// the reminders, wait, read both results in full, then answer. Here the model writes one short script instead; the
// script calls Kai's tools as plain async functions, does the joining and filtering itself, and only what it prints
// goes back to the model. Five lookups cost one round trip, and a 300-line tool result that was only needed for one
// number never enters the conversation. (The idea is Cloudflare's "Code Mode" and Anthropic's "code execution with
// MCP"; this is the local version.)
//
// Where the script runs: a separate node process started with --permission (no file system, no child processes, no
// workers), inside a macOS sandbox that denies the network, with an empty environment (so no keys), and inside that a
// bare vm context with no require, process or fetch. It can do exactly one thing besides compute: ask this process to
// run a tool, by name. Which tools it may ask for is decided here, outside the sandbox (CODE_CALLABLE): lookups and
// bookkeeping only. Anything that sends, spends, deploys, moves the mouse or needs his yes is not on the list, so a
// script can't be a way around a gate; the model calls those directly, where the usual checks see them.

import { spawn, spawnSync } from "node:child_process";
import { tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { log } from "./config.js";
import { noteUse, ownTools, saveOwnTool, signature, type OwnTool } from "./forge.js";

/** What a script may call. All of these already run without review (permissions.ts ALWAYS_ALLOW); none acts on the world. */
export const CODE_CALLABLE: string[] = [
  // lookups
  "memory_search", "memory_list", "calendar_events", "reminders_list", "find_contact", "list_shortcuts",
  "canvas_courses", "canvas_upcoming", "canvas_todo", "canvas_grades", "canvas_announcements",
  "projects_list", "project_status", "project_logs", "find_files", "worklist", "jobs_list", "fitness_today",
  "study_next", "brief_today", "tasks_list", "tasks_result", "threads_list", "thread_history", "parked_list",
  "status_board", "company_info", "tickets_list", "ticket_read", "money_status", "marketing_ga4_report", "marketing_ga4_properties", "skills_list", "skill_read",
  "self_status", "devices_scan", "audio_devices", "bluetooth_devices", "agenda_list", "desk_read", "pw_read", "pw_sessions",
  "mail_accounts", "mail_inbox", "mail_search", "mail_read",
  // local models (private, on this Mac)
  "ocr_document", "local_llm",
  // bookkeeping in his own files
  "memory_save", "reminders_add", "notes_create", "worklist_update", "jobs_add", "jobs_update", "fitness_log",
  "study_log", "money_expect", "money_mark", "thread_rename", "agenda_add", "agenda_done",
];

/** As much of a tool as code mode needs: its name, what it takes, and the function that runs it. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyTool = { name: string; description: string; inputSchema: object; handler: (args: any, extra: unknown) => Promise<{ content?: unknown[]; isError?: boolean }> };
const shape = (t: AnyTool) => z.object(t.inputSchema as z.ZodRawShape);

// ---------------------------------------------------------------- the API the model reads

type Json = { type?: string | string[]; properties?: Record<string, Json>; required?: string[]; items?: Json; enum?: unknown[]; anyOf?: Json[]; description?: string; additionalProperties?: unknown };

/** A JSON Schema as the TypeScript type a person would write for it. */
export function tsType(s: Json | undefined): string {
  if (!s) return "unknown";
  if (s.enum) return s.enum.map((v) => JSON.stringify(v)).join(" | ");
  if (s.anyOf) return [...new Set(s.anyOf.map(tsType))].join(" | ");
  const t = Array.isArray(s.type) ? s.type[0] : s.type;
  if (t === "string") return "string";
  if (t === "number" || t === "integer") return "number";
  if (t === "boolean") return "boolean";
  if (t === "array") {
    const inner = tsType(s.items);
    return /[ |]/.test(inner) ? `(${inner})[]` : `${inner}[]`;
  }
  if (t === "object") {
    const props = Object.entries(s.properties ?? {});
    if (!props.length) return "object";
    const req = new Set(s.required ?? []);
    return `{ ${props.map(([k, v]) => `${k}${req.has(k) ? "" : "?"}: ${tsType(v)}`).join("; ")} }`;
  }
  return "unknown";
}

const firstSentence = (s: string) => (/^(.+?[.!?])(\s|$)/.exec(s.replace(/\s+/g, " ").trim())?.[1] ?? s).slice(0, 110);

/** One line per tool: `kai.calendar_events(a?: { days?: number }) // Events from the Mac Calendar app…` */
export function apiLine(t: AnyTool): string {
  let schema: Json = {};
  try {
    schema = z.toJSONSchema(shape(t)) as Json;
  } catch {
    /* a schema that can't be described still gets a line */
  }
  const props = Object.keys(schema.properties ?? {});
  const arg = props.length ? `a${(schema.required ?? []).length ? "" : "?"}: ${tsType(schema)}` : "";
  return `kai.${t.name}(${arg}) // ${firstSentence(t.description)}`;
}

export function apiListing(tools: AnyTool[]): string {
  return tools.map(apiLine).join("\n");
}

// ---------------------------------------------------------------- the sandbox

/** Runs inside the child process. Plain JavaScript on purpose: it's handed to `node -e`, so nothing is read from disk. */
const RUNNER = String.raw`
const vm = require("node:vm");
const send = (m) => process.stdout.write(JSON.stringify(m) + "\n");
const pending = new Map();
let nextId = 1;
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => {
  buf += c;
  for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    const m = JSON.parse(line);
    if (m.type === "start") start(m);
    else if (m.type === "result") {
      const cb = pending.get(m.id);
      pending.delete(m.id);
      if (cb) cb(Boolean(m.ok), String(m.text));
    }
  }
});
function start(m) {
  const logs = [];
  // Only strings and booleans cross between here and the script's world.
  const hostCall = (name, json, cb) => {
    const id = nextId++;
    pending.set(id, cb);
    send({ type: "call", id, tool: String(name), args: String(json) });
  };
  const hostLog = (s) => { logs.push(String(s)); };
  const hostUse = (name) => send({ type: "use", name: String(name) });
  const ctx = vm.createContext(Object.create(null), { codeGeneration: { strings: false, wasm: false } });
  const boot = vm.runInContext('(function (hostCall, hostLog, hostUse, names) {' +
    ' const fmt = (v) => { if (typeof v === "string") return v; try { const s = JSON.stringify(v, null, 1); return s === undefined ? String(v) : s; } catch (e) { return String(v); } };' +
    ' const call = (name, args) => new Promise((resolve, reject) => { let json; try { json = JSON.stringify(args === undefined ? {} : args); } catch (e) { reject(new Error("Arguments must be plain data.")); return; } hostCall(name, json, (ok, text) => { if (ok) resolve(text); else reject(new Error(text)); }); });' +
    ' const kai = {}; for (const n of names) kai[n] = (args) => call(n, args);' +
    ' const console = { log: (...a) => hostLog(a.map(fmt).join(" ")) }; console.info = console.warn = console.error = console.debug = console.log;' +
    ' const mine = {};' +
    ' const addMine = (name, fn) => { mine[name] = (args) => { hostUse(name); return fn(args === undefined ? {} : args, kai, mine, console); }; };' +
    ' return { kai: Object.freeze(kai), console: Object.freeze(console), mine, addMine, fmt };' +
    '})', ctx)(hostCall, hostLog, hostUse, m.tools);
  for (const t of m.mine || []) {
    try {
      boot.addMine(t.name, vm.runInContext("(async (args, kai, mine, console) => {\n" + t.code + "\n})", ctx, { filename: "mine." + t.name, lineOffset: -1 }));
    } catch (e) {
      logs.push("(mine." + t.name + " doesn't parse and was skipped: " + String(e && e.message) + ")");
    }
  }
  const done = (ok, value, error) => { send({ type: "done", ok, value, error, logs }); };
  let fn;
  try {
    fn = vm.runInContext("(async (kai, mine, console, fmt) => { const v = await (async () => {\n" + m.code + "\n})(); return v === undefined ? '' : fmt(v); })", ctx, { filename: "script.js", lineOffset: -1 });
  } catch (e) {
    done(false, "", "The script doesn't parse: " + String(e && e.message));
    return;
  }
  Promise.resolve()
    .then(() => fn(boot.kai, boot.mine, boot.console, boot.fmt))
    .then((v) => done(true, String(v), ""), (e) => {
      const where = /script\.js:(\d+)/.exec(String(e && e.stack) || "");
      done(false, "", String((e && e.message) || e) + (where ? " (line " + where[1] + ")" : ""));
    });
}
`;

/** No network at all; the file system and child processes are already off (node --permission). */
const SEATBELT = "(version 1)(allow default)(deny network*)";
let seatbelt: boolean | null = null;
function hasSeatbelt(): boolean {
  if (seatbelt !== null) return seatbelt;
  try {
    seatbelt = process.platform === "darwin" && spawnSync("/usr/bin/sandbox-exec", ["-p", SEATBELT, "/usr/bin/true"], { timeout: 5000 }).status === 0;
  } catch {
    seatbelt = false;
  }
  if (!seatbelt) log("code mode: no macOS sandbox here; scripts run with node --permission only (no files, no child processes, no keys; the vm context has no fetch)");
  return seatbelt;
}

export type ScriptOptions = {
  /** Run one tool for the script. Throwing is the tool failing (the script sees an Error). */
  call: (tool: string, args: unknown) => Promise<string>;
  /** The tool names the script gets as kai.<name>. */
  tools: string[];
  mine?: Pick<OwnTool, "name" | "code">[];
  onUse?: (name: string) => void;
  timeoutMs?: number;
  maxCalls?: number;
  /** The most that goes back to the model. */
  maxOutput?: number;
};
export type ScriptResult = { ok: boolean; output: string; calls: number; ms: number };

/** The middle is what goes: the start says what it is and the end is usually the answer. */
export function clipOutput(s: string, max: number): string {
  if (s.length <= max) return s;
  const head = Math.floor(max * 0.6);
  const tail = max - head;
  return `${s.slice(0, head)}\n[… ${s.length - max} characters left out. Print less: filter, count or summarize in the script.]\n${s.slice(-tail)}`;
}

export function runScript(code: string, o: ScriptOptions): Promise<ScriptResult> {
  const started = Date.now();
  const timeoutMs = o.timeoutMs ?? 90_000;
  const maxCalls = o.maxCalls ?? 60;
  const maxOutput = o.maxOutput ?? 12_000;
  // Node 22 and later call it --permission; before that it was --experimental-permission.
  const permission = Number(process.versions.node.split(".")[0]) >= 22 ? "--permission" : "--experimental-permission";
  const nodeArgs = [permission, "--max-old-space-size=160", "--disable-warning=ExperimentalWarning", "-e", RUNNER];
  const [cmd, args] = hasSeatbelt() ? ["/usr/bin/sandbox-exec", ["-p", SEATBELT, process.execPath, ...nodeArgs]] : [process.execPath, nodeArgs];
  return new Promise((resolve) => {
    // No keys reach the script. Windows needs SystemRoot for a process to start at all (its system DLLs); it's a path, not a secret.
    const env: NodeJS.ProcessEnv = process.platform === "win32" ? { SystemRoot: process.env.SystemRoot ?? "C:\\Windows" } : {};
    const child = spawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"], env, windowsHide: true });
    let calls = 0;
    let settled = false;
    let buf = "";
    let stderr = "";
    const finish = (ok: boolean, output: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill("SIGKILL");
      resolve({ ok, output: clipOutput(output.trim() || (ok ? "(the script printed nothing)" : "The script failed."), maxOutput), calls, ms: Date.now() - started });
    };
    const timer = setTimeout(() => finish(false, `The script ran over ${Math.round(timeoutMs / 1000)} seconds and was stopped.`), timeoutMs);
    const reply = (m: unknown) => {
      if (!settled && child.stdin.writable) child.stdin.write(`${JSON.stringify(m)}\n`);
    };
    const onMessage = (m: { type?: string; id?: number; tool?: string; args?: string; name?: string; ok?: boolean; value?: string; error?: string; logs?: string[] }) => {
      if (m.type === "use" && m.name) {
        try {
          o.onUse?.(m.name);
        } catch {
          /* counting only */
        }
      } else if (m.type === "call" && typeof m.id === "number") {
        const id = m.id;
        const name = String(m.tool ?? "");
        if (!o.tools.includes(name)) return reply({ type: "result", id, ok: false, text: `kai.${name} can't be called from a script.` });
        if (++calls > maxCalls) return reply({ type: "result", id, ok: false, text: `A script gets ${maxCalls} tool calls. Narrow it down, or split the work.` });
        let parsed: unknown = {};
        try {
          parsed = JSON.parse(m.args ?? "{}");
        } catch {
          return reply({ type: "result", id, ok: false, text: "Arguments must be plain data." });
        }
        o.call(name, parsed).then(
          (text) => reply({ type: "result", id, ok: true, text }),
          (e) => reply({ type: "result", id, ok: false, text: e instanceof Error ? e.message : String(e) }),
        );
      } else if (m.type === "done") {
        const printed = (m.logs ?? []).join("\n");
        if (m.ok) finish(true, [printed, m.value].filter(Boolean).join("\n"));
        else finish(false, [printed, `Error: ${m.error ?? "the script failed"}`].filter(Boolean).join("\n"));
      }
    };
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (c: string) => {
      buf += c;
      for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (!line.trim()) continue;
        try {
          onMessage(JSON.parse(line));
        } catch {
          /* not ours */
        }
      }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (c: string) => (stderr = (stderr + c).slice(-600)));
    child.on("error", (e) => finish(false, `Couldn't start the script: ${e.message}`));
    child.on("exit", (status) => finish(false, `The script stopped unexpectedly${status ? ` (exit ${status})` : ""}.${stderr ? ` ${stderr.trim().split("\n").pop()}` : ""}`));
    child.stdin.on("error", () => {});
    child.stdin.write(`${JSON.stringify({ type: "start", code, tools: o.tools, mine: o.mine ?? [] })}\n`);
  });
}

// ---------------------------------------------------------------- the tools

type Result = { content: { type: "text"; text: string }[]; isError?: boolean };
const text = (t: string, isError = false): Result => ({ content: [{ type: "text", text: t }], ...(isError ? { isError: true } : {}) });

/** A tool's handler, as a function a script can call: arguments checked against its schema, text back, errors thrown. */
function caller(all: AnyTool[]): (name: string, args: unknown) => Promise<string> {
  const byName = new Map(all.map((t) => [t.name, t]));
  return async (name, args) => {
    const t = byName.get(name);
    if (!t) throw new Error(`There's no tool called ${name}.`);
    const parsed = shape(t).safeParse(args ?? {});
    if (!parsed.success) throw new Error(`${name}: ${parsed.error.issues.map((i) => `${i.path.join(".") || "arguments"} ${i.message}`).join("; ")}`);
    const res = await t.handler(parsed.data, {});
    const out = ((res.content ?? []) as { type?: string; text?: string }[]).map((c) => (c.type === "text" ? (c.text ?? "") : "")).join("\n").trim();
    if (res.isError) throw new Error(out.replace(/^Error:\s*/, "") || `${name} failed`);
    return out;
  };
}

/**
 * run_code and the tools for building tools. `all` is every other tool on the server; the ones on CODE_CALLABLE (and
 * not in `without`) become kai.<name> inside scripts.
 */
export function codeTools(all: AnyTool[], opts: { without?: string[] } = {}) {
  const off = new Set((opts.without ?? []).map((n) => n.replace(/^mcp__jarvis__/, "")));
  const callable = all.filter((t) => CODE_CALLABLE.includes(t.name) && !off.has(t.name));
  const names = callable.map((t) => t.name);
  const call = caller(callable);
  const run = (code: string, timeoutMs?: number) => runScript(code, { call, tools: names, mine: ownTools(), onUse: noteUse, timeoutMs });

  return [
    tool(
      "run_code",
      `Run a short JavaScript script that calls your tools as functions and returns only what it prints. Use it whenever a request needs two or more lookups, or a lookup whose result you'd only skim: one script instead of one round trip per tool, and the raw results never enter the conversation. Join, filter, count and sort in the script; print just what you need to answer.

The script is the body of an async function: use await, console.log(...) what you need, or return a value. Every call returns the tool's text (a string): parse it with split/regex/JSON.parse as needed. A failed call throws. Run independent calls together with Promise.all. No imports, files, network or timers: only these functions.

${apiListing(callable)}
mine.<name>(args) // tools you built with tool_save (tools_mine lists them)

Not here on purpose: anything that sends, spends, deploys, drives the screen or needs his yes. Call those tools directly.`,
      {
        code: z.string().min(1).max(20_000).describe("The script: the body of an async function"),
        timeout_seconds: z.number().int().min(5).max(300).optional().describe("Default 90"),
      },
      async ({ code, timeout_seconds }) => {
        const r = await run(code, timeout_seconds ? timeout_seconds * 1000 : undefined);
        log("run_code", r.ok ? "ok" : "failed", `${r.calls} calls`, `${r.ms}ms`, `${r.output.length} chars back`);
        return text(r.output, !r.ok);
      },
      { alwaysLoad: true },
    ),
    tool(
      "tool_save",
      "Save a script as a tool of your own, so next time it's one call: mine.<name>(args) inside run_code. Do this, unasked, the second time you write the same kind of script (the same lookups joined the same way). The code is the body of an async function (args, kai, mine, console): it can call kai.* and your other tools, and should return a short string or plain data. Pass test_args to run it once before it's kept; a tool that fails its test isn't saved. Saving under an existing name replaces it.",
      {
        name: z.string().min(2).max(40).describe("lowercase_with_underscores, a verb phrase: due_this_week"),
        description: z.string().min(5).max(200).describe("What it returns, in one line"),
        args: z.string().max(200).optional().describe('What it takes, as a type: "{ days?: number }"'),
        code: z.string().min(1).max(12_000),
        test_args: z.string().max(2000).optional().describe("JSON arguments to try it with before saving"),
      },
      async ({ name, description, args, code, test_args }) => {
        try {
          let tried = "";
          if (test_args !== undefined) {
            let parsed: unknown;
            try {
              parsed = JSON.parse(test_args || "{}");
            } catch {
              return text("test_args isn't valid JSON.", true);
            }
            const r = await runScript(`const args = ${JSON.stringify(parsed)};\n${code}`, { call, tools: names, mine: ownTools(), timeoutMs: 60_000, maxOutput: 1500 });
            if (!r.ok) return text(`Not saved: the test run failed.\n${r.output}`, true);
            tried = `\nTest run (${r.ms} ms, ${r.calls} calls):\n${r.output}`;
          }
          const saved = saveOwnTool({ name, description, args, code });
          log("tool saved", saved.name);
          return text(`Saved. ${signature(saved)}${tried}`);
        } catch (e) {
          return text(`Error: ${e instanceof Error ? e.message : String(e)}`, true);
        }
      },
    ),
    tool("tools_mine", "The tools you've built for yourself (tool_save), with how often each has been used.", {}, async () => {
      const mine = ownTools();
      return text(mine.length ? mine.map((t) => `${signature(t)}  [used ${t.uses}×${t.lastUsed ? `, last ${t.lastUsed.slice(0, 10)}` : ""}]`).join("\n") : "None yet. tool_save keeps a script as a tool.");
    }),
  ];
}
