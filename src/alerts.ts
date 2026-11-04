// Telling him. Only what changed, and only as loud as it deserves: broken things reach the Mac, the phone and the
// voice app; things to watch reach the Mac and the phone; everything else stays on the dashboard. Quiet hours let only
// the broken ones through, and even those aren't spoken.

import { config, log } from "./config.js";
import { notify } from "./mac.js";
import { sendTelegram } from "./telegram.js";
import { pushAlert } from "./tasks.js";

export function isQuiet(now = new Date()): boolean {
  const h = Number(now.toLocaleString("en-US", { timeZone: config.timezone, hour: "numeric", hour12: false })) % 24;
  const { quietFrom: a, quietTo: b } = config;
  return a > b ? h >= a || h < b : h >= a && h < b;
}

export async function alert(level: "bad" | "warn", text: string, now = new Date()): Promise<void> {
  if (!config.alerts) return;
  const quiet = isQuiet(now);
  if (quiet && level !== "bad") {
    log("alert held for quiet hours", text);
    return;
  }
  log("alert", level, text);
  await notify(config.name, text.slice(0, 220)).catch(() => {});
  await sendTelegram(text).catch((e) => log("alert telegram", String(e)));
  if (level === "bad" && !quiet) pushAlert(text);
}
