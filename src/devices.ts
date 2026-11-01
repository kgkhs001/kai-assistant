// External devices: anything with an MCP server (a robot arm, Home Assistant, a Flipper Zero, an ESP32
// gadget, a ROS robot) plugs in through ~/.jarvis/devices.json and shows up as tools named
// mcp__dev_<device>__<tool>.
//
// Safety: a device marked "physical" moves or switches something in the real world. Every action on it
// asks first (spoken: "Okay to move to wave on the arm, sir?"), unless the device is "trusted", the tool
// is in its "safeTools" (status, camera…), or he answered "always" for that tool before. The auto-mode
// reviewer can't see the room, so it isn't relied on here.

import type { McpServerConfig } from "@anthropic-ai/claude-agent-sdk";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { log, paths } from "./config.js";

export type DeviceConfig = {
  description?: string;
  /** stdio server */
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  /** remote server */
  url?: string;
  transport?: "http" | "sse";
  headers?: Record<string, string>;
  physical?: boolean;
  trusted?: boolean;
  safeTools?: string[];
  enabled?: boolean;
};

export type Device = DeviceConfig & { name: string; server: string };

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const NAME_RE = /^[a-z][a-z0-9_]{0,30}$/;

/** "${HA_TOKEN}" → value from jarvis.env / the environment; "${JARVIS_ROOT}" → the app folder. */
function interpolate(v: string): string {
  return v.replace(/\$\{([A-Z0-9_]+)\}/g, (_, k: string) => (k === "JARVIS_ROOT" ? ROOT : (process.env[k] ?? "")));
}

let cache: { mtime: number; devices: Device[] } | null = null;

/** The enabled devices from devices.json (re-read when the file changes). */
export function devices(): Device[] {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(paths.devices);
  } catch {
    return [];
  }
  if (cache && cache.mtime === stat.mtimeMs) return cache.devices;
  const out: Device[] = [];
  try {
    const raw = JSON.parse(fs.readFileSync(paths.devices, "utf8")) as { devices?: Record<string, DeviceConfig> };
    for (const [name, cfg] of Object.entries(raw.devices ?? {})) {
      if (!cfg || cfg.enabled === false) continue;
      if (!NAME_RE.test(name)) {
        log(`devices: skipped "${name}" (use lowercase letters, digits and _)`);
        continue;
      }
      if (!cfg.command && !cfg.url) {
        log(`devices: skipped "${name}" (needs a command or a url)`);
        continue;
      }
      out.push({ ...cfg, name, server: `dev_${name}` });
    }
  } catch (e) {
    log("devices: couldn't read devices.json:", e instanceof Error ? e.message : String(e));
  }
  cache = { mtime: stat.mtimeMs, devices: out };
  return out;
}

/** MCP server entries for the engine. */
export function deviceServers(): Record<string, McpServerConfig> {
  const servers: Record<string, McpServerConfig> = {};
  for (const d of devices()) {
    if (d.url) {
      servers[d.server] = {
        type: d.transport === "sse" ? "sse" : "http",
        url: interpolate(d.url),
        headers: Object.fromEntries(Object.entries(d.headers ?? {}).map(([k, v]) => [k, interpolate(v)])),
        alwaysLoad: true,
      };
    } else if (d.command) {
      const command = d.command === "node" ? process.execPath : interpolate(d.command);
      servers[d.server] = {
        type: "stdio",
        command,
        args: (d.args ?? []).map(interpolate),
        env: {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          HOME: process.env.HOME ?? "",
          JARVIS_HOME: paths.home,
          ...Object.fromEntries(Object.entries(d.env ?? {}).map(([k, v]) => [k, interpolate(v)])),
        },
        alwaysLoad: true,
      };
    }
  }
  return servers;
}

/** Which device (and which of its tools) a tool name belongs to. */
export function deviceForTool(toolName: string): { device: Device; tool: string } | null {
  const m = toolName.match(/^mcp__dev_([a-z0-9_]+?)__(.+)$/);
  if (!m) return null;
  const device = devices().find((d) => d.name === m[1]);
  return device ? { device, tool: m[2] } : null;
}

/** Tools that never need a yes: everything on non-physical or trusted devices, plus each device's safeTools. */
export function safeDeviceTools(): string[] {
  const out: string[] = [];
  for (const d of devices()) {
    if (!d.physical || d.trusted) out.push(`mcp__${d.server}`);
    else for (const t of d.safeTools ?? []) out.push(`mcp__${d.server}__${t}`);
  }
  return out;
}

/** True when this call moves or switches something real and he hasn't pre-approved it. */
export function needsConfirmation(toolName: string, remembered: string[]): boolean {
  const hit = deviceForTool(toolName);
  if (!hit || !hit.device.physical || hit.device.trusted) return false;
  if ((hit.device.safeTools ?? []).includes(hit.tool)) return false;
  return !remembered.includes(toolName);
}

/** The devices section of the system prompt. */
export function devicesPrompt(): string {
  const ds = devices();
  if (!ds.length) return "";
  const lines = ds.map((d) => `- ${d.name}${d.description ? `: ${d.description}` : ""} (tools: mcp__${d.server}__*)${d.physical ? " — physical" : ""}`);
  return `## Devices
${lines.join("\n")}
- Physical devices move real things. Work in small, deliberate steps, check status before and after, never go beyond what he asked, and stop if anything looks off. Each physical action is confirmed with him by the system, so just call the tool.`;
}
