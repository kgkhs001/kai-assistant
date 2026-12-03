// The things around him: the TV (Roku), speakers and headphones (through the voice app, which owns CoreAudio and
// Bluetooth), what's on the network, and his phone.

import { execFile } from "node:child_process";
import dgram from "node:dgram";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { paths } from "./config.js";
import { control } from "./control.js";

/** Only ever talk to the local network: these addresses come from the network, not from him. */
export const isPrivateIp = (ip: string) => /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.)/.test(ip);

const ROKU_CACHE = () => path.join(paths.deviceState, "roku.json");

/** SSDP search. Returns the raw responses. */
function ssdp(target: string, waitMs = 2500): Promise<{ ip: string; headers: Record<string, string> }[]> {
  return new Promise((resolve) => {
    const socket = dgram.createSocket({ type: "udp4", reuseAddr: true });
    const found = new Map<string, { ip: string; headers: Record<string, string> }>();
    const done = () => {
      try {
        socket.close();
      } catch {
        /* already closed */
      }
      resolve([...found.values()]);
    };
    socket.on("error", done);
    socket.on("message", (msg, from) => {
      const headers: Record<string, string> = {};
      for (const line of msg.toString().split("\r\n")) {
        const i = line.indexOf(":");
        if (i > 0) headers[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
      }
      found.set(`${from.address}|${headers.st ?? headers.usn ?? ""}`, { ip: from.address, headers });
    });
    const req = `M-SEARCH * HTTP/1.1\r\nHOST: 239.255.255.250:1900\r\nMAN: "ssdp:discover"\r\nMX: 2\r\nST: ${target}\r\n\r\n`;
    socket.send(req, 1900, "239.255.255.250", (err) => {
      if (err) done();
    });
    setTimeout(done, waitMs);
  });
}

/** Addresses to try on this Mac's local network: everything in the ARP table, then the rest of the /24. */
export async function neighbours(): Promise<string[]> {
  const ifaces = Object.values(os.networkInterfaces()).flat().filter((i) => i && i.family === "IPv4" && !i.internal && isPrivateIp(i.address));
  const prefixes = [...new Set(ifaces.map((i) => (i as { address: string }).address.split(".").slice(0, 3).join(".")))];
  const all = new Set<string>();
  for (const p of prefixes) for (let n = 1; n < 255; n++) all.add(`${p}.${n}`);
  return [...all].filter(isPrivateIp);
}

export type Roku = { base: string; name: string };

async function rokuInfo(base: string): Promise<Roku | null> {
  try {
    const res = await fetch(`${base}/query/device-info`, { signal: AbortSignal.timeout(2500) });
    const xml = await res.text();
    const name = /<friendly-device-name>([^<]*)</.exec(xml)?.[1] ?? /<user-device-name>([^<]*)</.exec(xml)?.[1] ?? "Roku";
    return { base, name };
  } catch {
    return null;
  }
}

/** Every Roku answering on the network. The last known address is tried first, so it's instant. */
export async function findRokus(): Promise<Roku[]> {
  try {
    const cached = JSON.parse(fs.readFileSync(ROKU_CACHE(), "utf8")) as Roku[];
    const alive = (await Promise.all(cached.map((r) => rokuInfo(r.base)))).filter(Boolean) as Roku[];
    if (alive.length) return alive;
  } catch {
    /* nothing cached */
  }
  // An address it learned earlier: the TV can sit on another subnet behind a mesh router, where nothing below reaches.
  const known = (await Promise.all(rememberedRokus().map((ip) => rokuInfo(`http://${ip}:8060`)))).filter(Boolean) as Roku[];
  if (known.length) {
    saveRokus(known);
    return known;
  }
  const replies = await ssdp("roku:ecp");
  let bases = [...new Set(replies.map((r) => r.headers.location?.replace(/\/$/, "")).filter((l): l is string => Boolean(l)))].filter((l) => isPrivateIp(new URL(l).hostname));
  // Multicast doesn't always get through (macOS, some routers). Asking the neighbours directly does.
  if (!bases.length) bases = (await neighbours()).map((ip) => `http://${ip}:8060`);
  const found = (await Promise.all(bases.map(rokuInfo))).filter(Boolean) as Roku[];
  if (found.length) saveRokus(found);
  return found;
}

function saveRokus(found: Roku[]): void {
  fs.mkdirSync(paths.deviceState, { recursive: true });
  fs.writeFileSync(ROKU_CACHE(), JSON.stringify(found, null, 2));
}

/** Roku addresses (port 8060) written down in memory or anywhere else Kai has noted them. */
export function rememberedRokus(file = paths.memory): string[] {
  try {
    const hits = [...fs.readFileSync(file, "utf8").matchAll(/\b((?:\d{1,3}\.){3}\d{1,3}):8060\b/g)].map((m) => m[1]);
    return [...new Set(hits)].filter(isPrivateIp);
  } catch {
    return [];
  }
}

const APPS: Record<string, string> = { netflix: "12", hulu: "2285", youtube: "837", prime: "13", "prime video": "13", disney: "291097", "disney+": "291097", max: "61322", spotify: "22297", plex: "13535", "apple tv": "551012" };

/** Do something on the TV: status, a remote button, an app, a title in an app, or a search. */
export async function tv(input: { action: "status" | "key" | "launch" | "search" | "apps"; target?: string; key?: string; app?: string; contentId?: string; mediaType?: string; query?: string }): Promise<string> {
  const all = await findRokus();
  if (!all.length) throw new Error("No Roku answered anywhere on this network, even asked directly. Check the Mac is on the home Wi-Fi.");
  const q = input.target?.toLowerCase();
  const r = (q && all.find((x) => x.name.toLowerCase().includes(q))) || all[0];
  const post = async (p: string) => {
    const res = await fetch(`${r.base}${p}`, { method: "POST", signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw new Error(`The TV answered ${res.status}`);
  };
  const get = async (p: string) => (await fetch(`${r.base}${p}`, { signal: AbortSignal.timeout(5000) })).text();
  switch (input.action) {
    case "status": {
      const info = await get("/query/device-info");
      const app = await get("/query/active-app");
      const power = /<power-mode>([^<]*)</.exec(info)?.[1] ?? "?";
      return `${r.name}: ${power}, on ${/<app[^>]*>([^<]*)</.exec(app)?.[1] ?? "home"}. ${all.length} TV${all.length === 1 ? "" : "s"} on the network.`;
    }
    case "apps": {
      const xml = await get("/query/apps");
      return [...xml.matchAll(/<app id="(\d+)"[^>]*>([^<]*)</g)].map((m) => `${m[2]} (${m[1]})`).join(", ");
    }
    case "key":
      if (!input.key) throw new Error("Which button? (Home, Play, Select, Up, Down, Left, Right, Back, VolumeUp, VolumeDown, VolumeMute, PowerOn, PowerOff)");
      await post(`/keypress/${encodeURIComponent(input.key)}`);
      return `Pressed ${input.key}.`;
    case "launch": {
      const raw = input.app?.trim() ?? "";
      let id = APPS[raw.toLowerCase()] ?? (/^\d+$/.test(raw) ? raw : "");
      if (!id && raw) {
        const xml = await get("/query/apps");
        id = [...xml.matchAll(/<app id="(\d+)"[^>]*>([^<]*)</g)].find((m) => m[2].toLowerCase().includes(raw.toLowerCase()))?.[1] ?? "";
      }
      if (!id) throw new Error(`No app called "${raw}" on ${r.name}.`);
      const params = new URLSearchParams();
      if (input.contentId) params.set("contentId", input.contentId);
      if (input.mediaType) params.set("mediaType", input.mediaType);
      await post(`/launch/${id}${params.size ? `?${params}` : ""}`);
      return `Opened ${raw} on ${r.name}.`;
    }
    case "search":
      await post(`/search/browse?${new URLSearchParams({ keyword: input.query ?? "" })}`);
      return `Searching for ${input.query}.`;
  }
}

function dnsSd(type: string, waitMs = 2500): Promise<string[]> {
  return new Promise((resolve) => {
    const child = execFile("dns-sd", ["-B", type, "local."], { timeout: waitMs + 1000, windowsHide: true }, () => {});
    child.on("error", () => resolve([])); // not installed (Linux, Windows without Bonjour): the SSDP part of the scan still runs
    let out = "";
    child.stdout?.on("data", (d) => (out += String(d)));
    setTimeout(() => {
      child.kill();
      const names = out
        .split("\n")
        .filter((l) => /\sAdd\s/.test(l))
        .map((l) => l.trim().split(/\s+/).slice(6).join(" "));
      resolve([...new Set(names)]);
    }, waitMs);
  });
}

const KINDS: Record<string, string> = { "_airplay._tcp": "AirPlay", "_googlecast._tcp": "Chromecast", "_hap._tcp": "HomeKit", "_spotify-connect._tcp": "Spotify Connect", "_sonos._tcp": "Sonos", "_ipp._tcp": "Printer", "_hue._tcp": "Philips Hue", "_home-assistant._tcp": "Home Assistant" };

/** What's on the network that could be useful. */
export async function scanDevices(): Promise<string> {
  const [rokus, ...lists] = await Promise.all([findRokus().catch(() => []), ...Object.keys(KINDS).map((t) => dnsSd(t).then((names) => ({ kind: KINDS[t], names })))]);
  const rows = [...rokus.map((r) => `Roku: ${r.name}`), ...lists.flatMap((l) => l.names.map((n) => `${l.kind}: ${n}`))];
  return rows.length ? rows.join("\n") : "Nothing found on this network.";
}

export type AudioDevice = { id: number; uid: string; name: string; transport: string; inputChannels: number; outputChannels: number; sampleRate: number; isDefaultInput: boolean; isDefaultOutput: boolean; inUse: boolean };
export type AudioState = { inputs: AudioDevice[]; outputs: AudioDevice[]; defaultInput?: string; defaultOutput?: string; micPolicy?: string; micInUse?: string };

export const audioDevices = () => control<AudioState>("audioDevices", {}, 10_000);

/** Short enough to say: what's playing where, and what else there is. */
export function audioText(a: AudioState): string {
  const names = (rows: AudioDevice[]) => rows.map((d) => d.name).join(", ") || "none";
  return `Output: ${a.defaultOutput ?? "?"} (also: ${names(a.outputs.filter((d) => !d.isDefaultOutput))}). Mic: ${a.micInUse ?? a.defaultInput ?? "?"} (also: ${names(a.inputs.filter((d) => !d.isDefaultInput))}).`;
}

/** Fuzzy names are fine ("airpods", "speakers"); the app matches them. */
export async function audioRoute(args: { output?: string; input?: string }): Promise<string> {
  if (!args.output && !args.input) throw new Error("Say which output or input.");
  const done: string[] = [];
  if (args.output) done.push(`Output: ${(await control<{ name: string }>("audioSetOutput", { name: args.output }, 10_000)).name}.`);
  if (args.input) done.push(`Mic: ${(await control<{ name: string }>("audioSetInput", { name: args.input }, 10_000)).name}.`);
  return done.join(" ");
}

type BluetoothDevice = { name: string; address: string; connected: boolean; kind?: string };

export async function bluetoothText(): Promise<string> {
  const r = await control<{ authorization?: string; poweredOn?: boolean; devices?: BluetoothDevice[] }>("bluetoothDevices", {}, 10_000);
  if (r.poweredOn === false) return "Bluetooth is off.";
  const rows = (r.devices ?? []).map((d) => `${d.name}${d.connected ? " (connected)" : ""}`);
  return rows.length ? `Paired: ${rows.join(", ")}.` : "Nothing paired.";
}

/** Connecting a headset can take most of 20 seconds. Connecting also makes it the output. */
export async function bluetoothConnect(name: string, connect = true): Promise<string> {
  if (!connect) {
    const r = await control<{ name: string }>("bluetoothDisconnect", { name }, 15_000);
    return `Disconnected ${r.name}.`;
  }
  const r = await control<{ name: string; connected: boolean; defaultOutput?: string }>("bluetoothConnect", { name, setDefault: true }, 30_000);
  return r.connected ? `Connected ${r.name}. Output: ${r.defaultOutput ?? r.name}.` : `${r.name} didn't connect. Is it on and in range?`;
}
