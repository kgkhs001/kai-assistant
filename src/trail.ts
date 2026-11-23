// What a running task is doing, step by step, so the HUD on Kai's desktop can show research as it happens: every
// search it runs, every page it reads, every step. Kept in memory only, for running tasks and a few minutes after.

export type TrailItem = { at: string; kind: "search" | "read" | "step" | "draw"; text: string; url?: string; host?: string };

const trails = new Map<number, { items: TrailItem[]; endedAt?: number }>();
const MAX = 80;

const host = (u: string) => {
  try {
    return new URL(u).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
};
const clip = (s: unknown, n: number) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, n);

/** One tool call by a task. */
export function noteTool(taskId: number, name: string, input: Record<string, unknown> | undefined, summary: string): void {
  let t = trails.get(taskId);
  if (!t) trails.set(taskId, (t = { items: [] }));
  const tool = name.replace(/^mcp__[^_]+__/, "");
  const at = new Date().toISOString();
  const i = input ?? {};
  let item: TrailItem;
  if (tool === "WebSearch" && i.query) item = { at, kind: "search", text: clip(i.query, 160) };
  else if ((tool === "WebFetch" || tool === "desk_open") && typeof i.url === "string") item = { at, kind: "read", text: clip(i.url, 300), url: clip(i.url, 600), host: host(i.url) };
  else if (tool === "desktop_open" && typeof i.target === "string" && /^https?:/i.test(i.target)) item = { at, kind: "read", text: clip(i.target, 300), url: clip(i.target, 600), host: host(i.target) };
  else if (tool === "hud_present" || tool === "show") item = { at, kind: "draw", text: tool === "hud_present" ? `Laying out the report: ${clip(i.title, 80)}` : `Drawing: ${clip(i.title, 80)}` };
  else item = { at, kind: "step", text: clip(summary.replace(/…$/, ""), 160) };
  // The same page twice in a row is one read.
  const last = t.items[t.items.length - 1];
  if (last && last.kind === item.kind && last.text === item.text) return;
  t.items.push(item);
  if (t.items.length > MAX) t.items.splice(0, t.items.length - MAX);
}

export function endTrail(taskId: number): void {
  const t = trails.get(taskId);
  if (t) t.endedAt = Date.now();
  // Forget finished ones after a while.
  for (const [id, x] of trails) if (x.endedAt && Date.now() - x.endedAt > 10 * 60_000) trails.delete(id);
}

export function trailFor(taskId: number): TrailItem[] {
  return trails.get(taskId)?.items ?? [];
}

export function resetTrails(): void {
  trails.clear();
}
