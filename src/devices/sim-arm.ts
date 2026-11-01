// A simulated 6-axis desk robot arm, served over MCP (stdio) the same way a real arm's driver is
// (e.g. robot_MCP for the SO-101). It lets the assistant practise on an arm before there is one.
// State lives in $JARVIS_HOME/devices/arm-state.json so the web view (http://localhost:4141/arm) can draw it.
//
// Angles in degrees. shoulder: 0 = upper arm straight up, + leans forward. elbow / wrist: bend relative
// to the previous segment, + bends forward. base: rotation seen from above. gripper: 0 closed … 100 open.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

export type Joints = { base: number; shoulder: number; elbow: number; wrist: number; roll: number; gripper: number };
export type Keyframe = { t: number; joints: Joints };
export type ArmState = { updatedAt: number; pose: string; keyframes: Keyframe[] };

const NAMES = ["base", "shoulder", "elbow", "wrist", "roll", "gripper"] as const;
export const LIMITS: Record<keyof Joints, [number, number]> = {
  base: [-150, 150],
  shoulder: [-90, 90],
  elbow: [-135, 135],
  wrist: [-110, 110],
  roll: [-180, 180],
  gripper: [0, 100],
};
const SPEED = 90; // degrees per second for the joint that moves furthest
const REST: Joints = { base: 0, shoulder: -10, elbow: 135, wrist: 45, roll: 0, gripper: 0 };

const POSES: Record<string, Partial<Joints>[]> = {
  rest: [REST],
  home: [{ base: 0, shoulder: 0, elbow: 90, wrist: 0, roll: 0, gripper: 0 }],
  ready: [{ base: 0, shoulder: 20, elbow: 70, wrist: 20, roll: 0, gripper: 60 }],
  point: [{ shoulder: 55, elbow: 25, wrist: 0, gripper: 0 }],
  wave: [
    { shoulder: 0, elbow: 10, wrist: 0, gripper: 100 },
    { wrist: 35 },
    { wrist: -35 },
    { wrist: 35 },
    { wrist: -35 },
    { wrist: 0 },
  ],
  nod: [{ shoulder: 20, elbow: 70, wrist: 35 }, { wrist: -15 }, { wrist: 35 }, { wrist: -15 }, { wrist: 10 }],
};

const home = process.env.JARVIS_HOME || path.join(os.homedir(), ".jarvis");
const STATE_FILE = path.join(home, "devices", "arm-state.json");

const clamp = (v: number, [lo, hi]: [number, number]) => Math.min(hi, Math.max(lo, v));

export function jointsAt(state: ArmState, now: number): Joints {
  const k = state.keyframes;
  if (!k.length) return { ...REST };
  if (now <= k[0].t) return { ...k[0].joints };
  for (let i = 1; i < k.length; i++) {
    if (now < k[i].t) {
      const a = k[i - 1];
      const b = k[i];
      const f = (now - a.t) / (b.t - a.t);
      const e = f < 0.5 ? 2 * f * f : 1 - Math.pow(-2 * f + 2, 2) / 2; // ease in-out
      const out = {} as Joints;
      for (const n of NAMES) out[n] = a.joints[n] + (b.joints[n] - a.joints[n]) * e;
      return out;
    }
  }
  return { ...k[k.length - 1].joints };
}

function load(): ArmState {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, "utf8")) as ArmState;
  } catch {
    return { updatedAt: 0, pose: "rest", keyframes: [{ t: 0, joints: { ...REST } }] };
  }
}

function save(s: ArmState): void {
  fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
  const tmp = STATE_FILE + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(s));
  fs.renameSync(tmp, STATE_FILE);
}

/** Plan a smooth move through targets, starting from wherever the arm is right now. */
function plan(targets: Partial<Joints>[], pose: string): { state: ArmState; seconds: number; clamped: string[] } {
  const now = Date.now();
  const start = jointsAt(load(), now);
  const keyframes: Keyframe[] = [{ t: now, joints: start }];
  const clamped: string[] = [];
  let t = now;
  let prev = start;
  for (const target of targets) {
    const next = { ...prev };
    for (const n of NAMES) {
      const v = target[n];
      if (typeof v !== "number" || !Number.isFinite(v)) continue;
      const c = clamp(v, LIMITS[n]);
      if (c !== v) clamped.push(`${n} ${Math.round(v)}° → ${c}° (limit)`);
      next[n] = c;
    }
    const furthest = Math.max(...NAMES.map((n) => Math.abs(next[n] - prev[n]) * (n === "gripper" ? 0.9 : 1)));
    t += Math.max(250, (furthest / SPEED) * 1000);
    keyframes.push({ t, joints: next });
    prev = next;
  }
  const state = { updatedAt: now, pose, keyframes };
  save(state);
  return { state, seconds: (t - now) / 1000, clamped };
}

const round = (j: Joints) => Object.fromEntries(NAMES.map((n) => [n, Math.round(j[n])])) as Joints;
/** Like a real arm driver: a move call returns when the move is done (a newer plan or stop ends the wait early). */
async function finish(state: ArmState): Promise<boolean> {
  const end = state.keyframes[state.keyframes.length - 1].t;
  while (Date.now() < end) {
    await new Promise((r) => setTimeout(r, Math.min(100, end - Date.now())));
    if (load().updatedAt !== state.updatedAt) return false; // interrupted
  }
  return true;
}
const reply = (text: string) => ({ content: [{ type: "text" as const, text }] });

export function createArmServer(): McpServer {
  const server = new McpServer({ name: "sim-arm", version: "1.0.0" });

  server.registerTool(
    "status",
    {
      description: "Where the arm is right now: joint angles (degrees; gripper 0 closed to 100 open), whether it's moving, the last pose, and joint limits.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () => {
      const s = load();
      const now = Date.now();
      const last = s.keyframes[s.keyframes.length - 1];
      const moving = Boolean(last && now < last.t);
      return reply(
        JSON.stringify({
          joints: round(jointsAt(s, now)),
          moving,
          pose: s.pose,
          limits: LIMITS,
          poses: Object.keys(POSES),
        }),
      );
    },
  );

  server.registerTool(
    "move_to",
    {
      description: `Move smoothly to a named pose: ${Object.keys(POSES).join(", ")}. "wave" and "nod" are short gestures.`,
      inputSchema: { pose: z.enum(Object.keys(POSES) as [string, ...string[]]) },
    },
    async ({ pose }) => {
      const r = plan(POSES[pose], pose);
      const done = await finish(r.state);
      return reply(done ? `Done: ${pose} (${r.seconds.toFixed(1)} s).` : `Interrupted on the way to ${pose}.`);
    },
  );

  server.registerTool(
    "move_joints",
    {
      description: "Move one or more joints to angles in degrees (or by that much with relative: true). Values beyond the limits are clamped.",
      inputSchema: {
        base: z.number().optional(),
        shoulder: z.number().optional(),
        elbow: z.number().optional(),
        wrist: z.number().optional(),
        roll: z.number().optional(),
        gripper: z.number().optional().describe("0 closed … 100 open"),
        relative: z.boolean().optional(),
      },
    },
    async (args) => {
      const now = jointsAt(load(), Date.now());
      const target: Partial<Joints> = {};
      for (const n of NAMES) {
        const v = args[n];
        if (typeof v === "number") target[n] = args.relative ? now[n] + v : v;
      }
      if (!Object.keys(target).length) return reply("No joints given.");
      const r = plan([target], "custom");
      const end = round(r.state.keyframes[r.state.keyframes.length - 1].joints);
      const done = await finish(r.state);
      return reply(`${done ? "Done" : "Interrupted"} (${r.seconds.toFixed(1)} s): ${JSON.stringify(end)}.${r.clamped.length ? " Clamped: " + r.clamped.join("; ") + "." : ""}`);
    },
  );

  server.registerTool(
    "gripper",
    {
      description: "Open or close the gripper (or set percent open).",
      inputSchema: { action: z.enum(["open", "close"]), percent: z.number().min(0).max(100).optional() },
    },
    async ({ action, percent }) => {
      const value = percent ?? (action === "open" ? 100 : 0);
      const r = plan([{ gripper: value }], action === "open" ? "gripper open" : "gripper closed");
      const done = await finish(r.state);
      return reply(done ? `Gripper ${value}% open.` : "Interrupted.");
    },
  );

  server.registerTool(
    "stop",
    { description: "Stop moving immediately and hold the current position.", inputSchema: {} },
    async () => {
      const now = Date.now();
      const j = jointsAt(load(), now);
      save({ updatedAt: now, pose: "stopped", keyframes: [{ t: now, joints: j }] });
      return reply(`Stopped at ${JSON.stringify(round(j))}.`);
    },
  );

  return server;
}

// Run as a stdio server when launched directly (node dist/devices/sim-arm.js).
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const server = createArmServer();
  await server.connect(new StdioServerTransport());
}
