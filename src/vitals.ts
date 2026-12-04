// The Mac's vital signs: processor, memory (counted the way Activity Monitor does), battery, disk. The memory cleaner
// (reaper.ts) uses them to tell when memory is tight.

import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import { promisify } from "node:util";

const run = promisify(execFile);

// ---------------------------------------------------------------- vital signs

export type Sys = { at: string; cpu: number; mem: number; memUsedGb: number; memTotalGb: number; battery: number | null; charging: boolean | null; disk: number | null; diskFreeGb: number | null; uptimeH: number; load: number; host: string };

let lastCpu: { idle: number; total: number } | null = null;
let cached: { at: number; sys: Sys } | null = null;

function cpuNow(): { idle: number; total: number } {
  let idle = 0;
  let total = 0;
  for (const c of os.cpus()) {
    const t = c.times;
    idle += t.idle;
    total += t.user + t.nice + t.sys + t.idle + t.irq;
  }
  return { idle, total };
}

/** Processor busy share since the last reading (0–100). */
export function cpuPercent(prev: { idle: number; total: number } | null, now: { idle: number; total: number }): number {
  if (!prev || now.total <= prev.total) return 0;
  const busy = 1 - (now.idle - prev.idle) / (now.total - prev.total);
  return Math.round(Math.max(0, Math.min(1, busy)) * 100);
}

/** Memory in use on macOS, the way Activity Monitor counts it: app + wired + compressed (vm_stat pages). */
export function memFromVmStat(text: string, totalBytes: number): number | null {
  const page = Number(/page size of (\d+) bytes/.exec(text)?.[1] ?? 16384);
  const n = (label: string) => Number(new RegExp(`${label}:\\s+(\\d+)`).exec(text)?.[1] ?? NaN);
  const active = n("Pages active");
  const wired = n("Pages wired down");
  const compressed = n("Pages occupied by compressor");
  const purgeable = n("Pages purgeable");
  if ([active, wired, compressed].some((x) => Number.isNaN(x))) return null;
  const used = (active - (Number.isNaN(purgeable) ? 0 : purgeable) + wired + compressed) * page;
  return Math.max(0, Math.min(totalBytes, used));
}

/** Battery from `pmset -g batt`: "…\t87%; charging; …" (null on a Mac without one). */
export function batteryFromPmset(text: string): { pct: number; charging: boolean } | null {
  const m = /(\d{1,3})%;\s*([a-z ]+);/i.exec(text);
  if (!m) return null;
  return { pct: Number(m[1]), charging: /^(charging|charged|finishing charge)/i.test(m[2].trim()) || /AC Power/.test(text) };
}

export async function sysStats(): Promise<Sys> {
  if (cached && Date.now() - cached.at < 2500) return cached.sys;
  const now = cpuNow();
  const cpu = cpuPercent(lastCpu, now);
  lastCpu = now;
  const total = os.totalmem();
  let used = total - os.freemem();
  let battery: number | null = null;
  let charging: boolean | null = null;
  if (process.platform === "darwin") {
    const [vm, batt] = await Promise.all([run("vm_stat", [], { timeout: 2000 }).catch(() => null), run("pmset", ["-g", "batt"], { timeout: 2000 }).catch(() => null)]);
    const m = vm ? memFromVmStat(vm.stdout, total) : null;
    if (m !== null) used = m;
    const b = batt ? batteryFromPmset(batt.stdout) : null;
    if (b) {
      battery = b.pct;
      charging = b.charging;
    }
  }
  let disk: number | null = null;
  let diskFreeGb: number | null = null;
  try {
    const st = fs.statfsSync(os.homedir());
    const size = st.blocks * st.bsize;
    const free = st.bavail * st.bsize;
    disk = Math.round((1 - free / size) * 100);
    diskFreeGb = Math.round(free / 1e9);
  } catch {
    /* no statfs */
  }
  const sys: Sys = {
    at: new Date().toISOString(),
    cpu,
    mem: Math.round((used / total) * 100),
    memUsedGb: Math.round((used / 1e9) * 10) / 10,
    memTotalGb: Math.round(total / 1e9),
    battery,
    charging,
    disk,
    diskFreeGb,
    uptimeH: Math.round(os.uptime() / 3600),
    load: Math.round(os.loadavg()[0] * 100) / 100,
    host: os.hostname().replace(/\.local$/, ""),
  };
  cached = { at: Date.now(), sys };
  return sys;
}
