// Tidy-up: Kai clearing out after itself, once a day, so its history doesn't pile up until it confuses the answer or
// fills the disk. (November 2026: 12 GB of scratch folders, 1.3 GB of old conversation transcripts, a memory file that
// was mostly numbers, and nothing that ever removed any of it.)
//
// Two rules decide what happens to each thing:
//   - It can be made again, or it's only a recording of a conversation that's over (dependency folders, virtualenvs,
//     old logs and digests, engine transcripts past their use): deleted.
//   - It might be the only copy of something (a scratch folder's own files, an old backup, a note in memory, a tool Kai
//     built): never deleted. It goes to the Trash or to ~/.jarvis/archive, where he can get it back.
// And four things are never touched at all: anything a running task is using, a git copy with work that isn't on a
// remote, a conversation that something may still pick up (a parked step, the thread he's in), and a workspace folder
// a routine lives in (a skill, a saved tool or the agenda names it by path, or it holds a .keep file).
//
// Every path is checked to be inside the folder it's supposed to be in before anything is removed.

import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { allParked } from "./away.js";
import { cleanupCopies, judgeCopy } from "./cleanup.js";
import { log, paths } from "./config.js";
import { staleTools } from "./forge.js";
import { transcriptDir } from "./learn.js";
import { memory, type MemoryStore } from "./memory.js";
import { allTasks } from "./tasks.js";

const run = promisify(execFile);
const DAY = 86_400_000;

/** Folders that are rebuilt by one command and hold nothing of his. */
const REGENERABLE = new Set(["node_modules", ".next", ".turbo", ".venv", "venv", "__pycache__", ".pytest_cache", ".cache", ".parcel-cache"]);

export type TidyOptions = {
  dryRun?: boolean;
  /** Only these parts: memory, transcripts, workspace, servers, copies, logs, records, tools. */
  only?: string[];
  now?: number;
  // Where things are (tests point these at a temp folder).
  home?: string;
  workspace?: string;
  logsDir?: string;
  briefsDir?: string;
  archiveDir?: string;
  toolsDir?: string;
  trashDir?: string;
  /** Folders of engine transcripts: the conversation's, and one per task copy. */
  transcriptDirs?: string[];
  store?: MemoryStore;
  /** Conversations something may still resume, and folders something is working in right now. */
  keepSessions?: Set<string>;
  busyDirs?: string[];
  /** Text of what runs on its own (skills, saved tools, the agenda). A workspace entry named in it by path is never touched. */
  routineText?: string;
  // How long things are kept.
  transcriptDays?: number;
  stripAfterDays?: number;
  trashAfterDays?: number;
};

export type TidyPart = { part: string; did: string[]; freedKb: number; error?: string };
export type TidyReport = { at: string; dryRun: boolean; freedKb: number; parts: TidyPart[] };

// ---------------------------------------------------------------- small, careful file helpers

/** Is `p` really inside `root` (after resolving links on the way to it)? Nothing is removed without this. */
export function inside(root: string, p: string): boolean {
  try {
    const r = fs.realpathSync(root);
    const parent = fs.realpathSync(path.dirname(p));
    const full = path.join(parent, path.basename(p));
    return full !== r && full.startsWith(r + path.sep);
  } catch {
    return false;
  }
}

async function sizeKb(p: string): Promise<number> {
  try {
    const { stdout } = await run("du", ["-sk", p], { timeout: 120_000 });
    return Number(stdout.split(/\s+/)[0]) || 0;
  } catch {
    return 0;
  }
}

/** Newest change to a folder or anything directly in it (a folder's own date doesn't move when a file inside is edited). */
function touchedAt(p: string): number {
  const st = fs.lstatSync(p, { throwIfNoEntry: false });
  if (!st) return 0;
  let newest = st.mtimeMs;
  if (st.isDirectory()) {
    try {
      for (const name of fs.readdirSync(p).slice(0, 400)) {
        const c = fs.lstatSync(path.join(p, name), { throwIfNoEntry: false });
        if (c && c.mtimeMs > newest) newest = c.mtimeMs;
      }
    } catch {
      /* unreadable: its own date stands */
    }
  }
  return newest;
}

/** Move something to the Trash (a dated folder in it), so it can be put back. Returns where it went. */
export function toTrash(p: string, trashDir: string, now: number): string {
  const bin = path.join(trashDir, `Kai tidy-up ${new Date(now).toISOString().slice(0, 10)}`);
  fs.mkdirSync(bin, { recursive: true });
  let dest = path.join(bin, path.basename(p));
  for (let i = 2; fs.existsSync(dest); i++) dest = path.join(bin, `${path.basename(p)} ${i}`);
  try {
    fs.renameSync(p, dest);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EXDEV") throw e;
    // The Trash is on another disk: copy, then remove.
    fs.cpSync(p, dest, { recursive: true, verbatimSymlinks: true });
    fs.rmSync(p, { recursive: true, force: true });
  }
  return dest;
}

/**
 * Put something away where he can get it back. Small things (documents, notes, a safety copy) go to Kai's own archive,
 * which nothing empties. Bulky things go to the Trash, so the disk space is his to reclaim.
 */
export function putAway(p: string, kb: number, o: { archiveDir: string; trashDir: string; now: number }): "archive" | "trash" {
  if (kb > 20_000) {
    toTrash(p, o.trashDir, o.now);
    return "trash";
  }
  const bin = path.join(o.archiveDir, "workspace", new Date(o.now).toISOString().slice(0, 10));
  fs.mkdirSync(bin, { recursive: true, mode: 0o700 });
  let dest = path.join(bin, path.basename(p));
  for (let i = 2; fs.existsSync(dest); i++) dest = path.join(bin, `${path.basename(p)} ${i}`);
  fs.renameSync(p, dest);
  return "archive";
}

/** Regenerable folders inside `dir`, down a few levels (a monorepo keeps them in apps/web/). Never follows links. */
function regenerables(dir: string, depth = 3): string[] {
  const out: string[] = [];
  const walk = (d: string, left: number) => {
    let names: fs.Dirent[] = [];
    try {
      names = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const n of names) {
      if (!n.isDirectory() || n.isSymbolicLink()) continue;
      const full = path.join(d, n.name);
      if (REGENERABLE.has(n.name)) out.push(full);
      else if (left > 0 && n.name !== ".git") walk(full, left - 1);
    }
  };
  walk(dir, depth);
  return out;
}

/**
 * What runs on its own and may name a workspace folder as its home: every skill (a schedule's procedure), the tools Kai
 * built, and the agenda's follow-ups. December 2026: the options routine kept its engine, journal and profile in
 * ~/.jarvis/workspace/trading, and a sweep of "old scratch" took all of it while the schedule kept firing.
 */
async function routineText(): Promise<string> {
  const parts: string[] = [];
  try {
    const { skills } = await import("./skills.js");
    for (const s of skills()) parts.push(s.body, s.description, s.when);
  } catch {
    /* no skills */
  }
  try {
    for (const f of fs.readdirSync(paths.tools).filter((n) => n.endsWith(".json"))) parts.push(fs.readFileSync(path.join(paths.tools, f), "utf8"));
  } catch {
    /* no tools */
  }
  try {
    parts.push(fs.readFileSync(paths.agenda, "utf8"));
  } catch {
    /* no agenda */
  }
  return parts.join("\n");
}

/** Is this workspace entry somewhere a routine lives (named by path in `text`), or marked to keep (a .keep file in it)? */
export function heldByRoutine(root: string, name: string, text: string): boolean {
  if (fs.existsSync(path.join(root, name, ".keep"))) return true;
  if (!text) return false;
  const esc = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // "workspace/trading" where the name ends: trading/run.sh, "trading", trading) or a full stop, but not trading-old.
  return new RegExp(`${esc(path.basename(root))}/${esc(name)}(?![A-Za-z0-9_-])(?!\\.[A-Za-z0-9_-])`).test(text);
}

const isVenv = (dir: string) => fs.existsSync(path.join(dir, "pyvenv.cfg"));
const gb = (kb: number) => (kb >= 1024 * 1024 ? `${(kb / 1024 / 1024).toFixed(1)} GB` : `${Math.max(1, Math.round(kb / 1024))} MB`);

// ---------------------------------------------------------------- the parts

async function tidyMemory(o: Required<Pick<TidyOptions, "dryRun">> & TidyOptions): Promise<TidyPart> {
  const store = o.store ?? memory;
  const r = await store.tidy({ dryRun: o.dryRun, now: o.now });
  const did: string[] = [];
  // The links between notes follow what happened to the notes (only for his real memory, not a store handed in).
  if (!o.dryRun && !o.store) {
    const { tidyLinks } = await import("./recall.js");
    const faded = tidyLinks(store, r.moved);
    if (faded) did.push(`${faded} link${faded === 1 ? "" : "s"} between notes dropped (faded, or the note is gone)`);
  }
  if (r.merged) did.push(`${r.merged} note${r.merged === 1 ? "" : "s"} that repeated a newer one folded in`);
  if (r.retired) did.push(`${r.retired} note${r.retired === 1 ? "" : "s"} nothing had recalled in two months moved to the archive`);
  if (r.embedded) did.push(`${r.embedded} note${r.embedded === 1 ? "" : "s"} made searchable by meaning (saved while the local model was off)`);
  const saved = Math.round((r.bytesBefore - r.bytesAfter) / 1024);
  if (saved > 8) did.push(`memory file ${Math.round(r.bytesBefore / 1024)} KB to ${Math.round(r.bytesAfter / 1024)} KB`);
  return { part: "memory", did, freedKb: Math.max(0, saved) };
}

/** Conversations that are still wanted: the ones each surface is on, and any a task or a parked step may pick up. */
function sessionsInUse(): Set<string> {
  const keep = new Set<string>();
  try {
    const s = JSON.parse(fs.readFileSync(paths.sessions, "utf8")) as { named?: Record<string, { id?: string }> };
    for (const ref of Object.values(s.named ?? {})) if (ref.id) keep.add(ref.id);
  } catch {
    /* none saved */
  }
  const tasks = allTasks();
  const parked = new Set(allParked().filter((p) => p.status === "open").map((p) => p.taskId));
  for (const t of tasks) {
    const live = t.status === "queued" || t.status === "running" || t.status === "waiting";
    if (live || parked.has(t.id)) for (const id of [t.sessionId, t.resume]) if (id) keep.add(id);
  }
  return keep;
}

/** The engine's transcript folders that are Kai's: the conversation's, and one per task copy. */
function ownTranscriptDirs(): string[] {
  const main = transcriptDir();
  const root = path.dirname(main);
  const prefix = path.basename(transcriptDir(paths.worktrees)) + "-";
  let copies: string[] = [];
  try {
    copies = fs.readdirSync(root).filter((n) => n.startsWith(prefix)).map((n) => path.join(root, n));
  } catch {
    /* no transcripts yet */
  }
  return [main, ...copies];
}

const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

async function tidyTranscripts(o: TidyOptions & { dryRun: boolean; now: number }): Promise<TidyPart> {
  const days = o.transcriptDays ?? 10;
  const keep = o.keepSessions ?? sessionsInUse();
  const dirs = o.transcriptDirs ?? ownTranscriptDirs();
  let files = 0;
  let kb = 0;
  let folders = 0;
  for (const dir of dirs) {
    let names: string[] = [];
    try {
      names = fs.readdirSync(dir);
    } catch {
      continue;
    }
    let left = 0;
    for (const name of names) {
      const full = path.join(dir, name);
      const st = fs.lstatSync(full, { throwIfNoEntry: false });
      if (!st) continue;
      // A conversation is <id>.jsonl, sometimes with a folder of the same name beside it. Anything else in there (the
      // engine's own notes folder, say) isn't a transcript and stays.
      const id = name.replace(/\.jsonl$/, "");
      const old = SESSION_ID.test(id) && o.now - st.mtimeMs > days * DAY;
      if (!old || keep.has(id) || !inside(dir, full)) {
        left++;
        continue;
      }
      files++;
      kb += st.isDirectory() ? await sizeKb(full) : Math.ceil(st.size / 1024);
      if (!o.dryRun) fs.rmSync(full, { recursive: true, force: true });
    }
    if (left === 0 && names.length && dir !== dirs[0]) {
      folders++;
      if (!o.dryRun) fs.rmSync(dir, { recursive: true, force: true });
    }
  }
  const did = files ? [`${files} conversation transcript${files === 1 ? "" : "s"} older than ${days} days deleted${folders ? ` (and ${folders} emptied folder${folders === 1 ? "" : "s"})` : ""}, ${gb(kb)}`] : [];
  return { part: "transcripts", did, freedKb: kb };
}

async function tidyWorkspace(o: TidyOptions & { dryRun: boolean; now: number }): Promise<TidyPart> {
  const root = o.workspace ?? paths.workspace;
  const trash = o.trashDir ?? path.join(os.homedir(), ".Trash");
  const away = { archiveDir: o.archiveDir ?? paths.archive, trashDir: trash, now: o.now };
  let archived = 0;
  const archivedNames: string[] = [];
  const stripAfter = (o.stripAfterDays ?? 3) * DAY;
  const trashAfter = (o.trashAfterDays ?? 21) * DAY;
  const busy = o.busyDirs ?? allTasks().filter((t) => ["queued", "running", "waiting"].includes(t.status) && t.cwd).map((t) => t.cwd as string);
  const routines = o.routineText ?? (o.home ? "" : await routineText());
  const did: string[] = [];
  let freed = 0;
  let stripped = 0;
  let strippedKb = 0;
  let trashed = 0;
  let trashedKb = 0;
  let logsGone = 0;
  const kept: string[] = [];
  const trashedNames: string[] = [];
  const strippedNames: string[] = [];
  let names: string[] = [];
  try {
    names = fs.readdirSync(root);
  } catch {
    return { part: "workspace", did, freedKb: 0 };
  }
  for (const name of names) {
    const full = path.join(root, name);
    if (!inside(root, full)) continue;
    const st = fs.lstatSync(full, { throwIfNoEntry: false });
    if (!st || st.isSymbolicLink()) continue;
    if (busy.some((b) => b === full || b.startsWith(full + path.sep))) continue;
    // A routine's home (its code, its journal): not scratch, however old, and not even its dependencies.
    if (heldByRoutine(root, name, routines)) continue;
    const age = o.now - touchedAt(full);

    if (!st.isDirectory()) {
      // Yesterday's digests and build logs are read once.
      const disposable = /^digest-\d{4}-\d{2}-\d{2}\.md$/.test(name) ? 14 * DAY : /\.log$/.test(name) ? 7 * DAY : 0;
      if (disposable && age > disposable) {
        logsGone++;
        freed += Math.ceil(st.size / 1024);
        if (!o.dryRun) fs.rmSync(full, { force: true });
      } else if (age > trashAfter) {
        const kb = Math.ceil(st.size / 1024);
        if (kb > 20_000) {
          trashed++;
          trashedNames.push(name);
          trashedKb += kb;
        } else {
          archived++;
          archivedNames.push(name);
        }
        if (!o.dryRun) putAway(full, kb, away);
      }
      continue;
    }

    if (age < stripAfter) continue;

    // A virtualenv is one command away from existing again.
    if (isVenv(full)) {
      const kb = await sizeKb(full);
      stripped++;
      strippedNames.push(name);
      strippedKb += kb;
      if (!o.dryRun) fs.rmSync(full, { recursive: true, force: true });
      continue;
    }

    // A copy of one of his repos: the same judgment as task copies (cleanup.ts). Work that isn't merged is never touched.
    if (fs.existsSync(path.join(full, ".git"))) {
      const v = await judgeCopy(full, { active: false, ageDays: age / DAY, stripAfterDays: o.stripAfterDays ?? 3 });
      if (v.action === "remove" && age > stripAfter) {
        const kb = await sizeKb(full);
        const linked = fs.lstatSync(path.join(full, ".git")).isFile();
        if (!o.dryRun) {
          if (linked && v.repo) {
            await run("git", ["-C", v.repo, "worktree", "remove", "--force", full], { timeout: 60_000 });
            if (v.branch && v.branch !== "HEAD") await run("git", ["-C", v.repo, "branch", "-D", v.branch], { timeout: 20_000 }).catch(() => undefined);
          } else toTrash(full, trash, o.now);
        }
        if (linked) {
          stripped++;
          strippedNames.push(`${name} (merged copy)`);
          strippedKb += kb;
        } else {
          trashed++;
          trashedNames.push(name);
          trashedKb += kb;
        }
        continue;
      }
      if (age > trashAfter) kept.push(`${name} (${v.why || "a git copy"})`);
    }

    const git = fs.existsSync(path.join(full, ".git"));
    for (const target of regenerables(full)) {
      if (!inside(root, target)) continue;
      // In a git copy, only what git ignores: a repo that commits such a folder keeps it.
      if (git && !(await run("git", ["-C", full, "check-ignore", "-q", path.relative(full, target)], { timeout: 20_000 }).then(() => true, () => false))) continue;
      const kb = await sizeKb(target);
      stripped++;
      strippedNames.push(path.relative(root, target));
      strippedKb += kb;
      if (!o.dryRun) fs.rmSync(target, { recursive: true, force: true });
    }

    // Old scratch folders that aren't git copies: to the Trash, whole.
    if (age > trashAfter && !fs.existsSync(path.join(full, ".git"))) {
      const kb = await sizeKb(full);
      if (kb > 20_000) {
        trashed++;
        trashedNames.push(name);
        trashedKb += kb;
      } else {
        archived++;
        archivedNames.push(name);
      }
      if (!o.dryRun) putAway(full, kb, away);
    }
  }
  freed += strippedKb;
  const some = (xs: string[]) => `${xs.slice(0, 10).join(", ")}${xs.length > 10 ? ` and ${xs.length - 10} more` : ""}`;
  if (stripped) did.push(`${stripped} dependency folder${stripped === 1 ? "" : "s"}, virtualenv${stripped === 1 ? "" : "s"} or merged cop${stripped === 1 ? "y" : "ies"} in the scratch workspace deleted, ${gb(strippedKb)} (they rebuild with one command): ${some(strippedNames)}`);
  if (archived) did.push(`${archived} scratch file${archived === 1 ? "" : "s"} untouched for ${o.trashAfterDays ?? 21} days moved out of the workspace into the archive (~/.jarvis/archive/workspace): ${some(archivedNames)}`);
  if (trashed) did.push(`${trashed} bulky scratch folder${trashed === 1 ? "" : "s"} untouched for ${o.trashAfterDays ?? 21} days moved to the Trash, ${gb(trashedKb)} (space comes back when the Trash is emptied): ${some(trashedNames)}`);
  if (logsGone) did.push(`${logsGone} old digest${logsGone === 1 ? "" : "s"} and build log${logsGone === 1 ? "" : "s"} deleted`);
  if (kept.length) did.push(`left alone, has work that isn't merged: ${kept.slice(0, 6).join(", ")}${kept.length > 6 ? ` and ${kept.length - 6} more` : ""}`);
  return { part: "workspace", did, freedKb: freed };
}

/** Dev servers that finished tasks left running in their copies (leftovers.ts). Before the copies themselves are looked at. */
async function tidyServers(o: TidyOptions & { dryRun: boolean }): Promise<TidyPart> {
  if (o.home) return { part: "servers", did: [], freedKb: 0 }; // a test's folder has no processes of ours
  const { leftoversLine, stopLeftovers } = await import("./leftovers.js");
  const line = leftoversLine(await stopLeftovers({ dryRun: o.dryRun, now: o.now }));
  return { part: "servers", did: line ? [line] : [], freedKb: 0 };
}

async function tidyCopies(o: { dryRun: boolean }): Promise<TidyPart> {
  const r = await cleanupCopies({ dryRun: o.dryRun });
  const did: string[] = [];
  if (r.removed.length) did.push(`${r.removed.length} finished task cop${r.removed.length === 1 ? "y" : "ies"} whose work is already merged removed`);
  if (r.stripped.length) did.push(`${r.stripped.length} task cop${r.stripped.length === 1 ? "y" : "ies"} with unmerged work kept, dependencies cleared`);
  return { part: "copies", did, freedKb: r.freedKb };
}

/**
 * Keep the end of a file that only grows. Cuts on a line break, and rewrites the same file in place (not a new file
 * moved over it), so a program that has the log open for appending keeps writing to it.
 */
export function keepTail(file: string, keepBytes: number): number {
  const st = fs.statSync(file, { throwIfNoEntry: false });
  if (!st || st.size <= keepBytes * 4) return 0;
  const fd = fs.openSync(file, "r");
  let tail: Buffer;
  try {
    const buf = Buffer.alloc(keepBytes);
    fs.readSync(fd, buf, 0, keepBytes, st.size - keepBytes);
    const nl = buf.indexOf(0x0a);
    tail = nl >= 0 ? buf.subarray(nl + 1) : buf;
  } finally {
    fs.closeSync(fd);
  }
  fs.writeFileSync(file, tail);
  return st.size - tail.length;
}

/** Logs that look after themselves (the voice app rotates its own, and keeps it open at a position of its own). */
const SELF_ROTATING = /^voice-events\.jsonl/;

function tidyLogs(o: TidyOptions & { dryRun: boolean }): TidyPart {
  const dir = o.logsDir ?? paths.logs;
  const keep = 1024 * 1024;
  let cut = 0;
  let files = 0;
  try {
    for (const name of fs.readdirSync(dir)) {
      const full = path.join(dir, name);
      const st = fs.lstatSync(full, { throwIfNoEntry: false });
      if (!st?.isFile() || !/\.(log|jsonl)$/.test(name) || SELF_ROTATING.test(name) || !inside(dir, full)) continue;
      if (st.size <= keep * 4) continue;
      files++;
      cut += o.dryRun ? st.size - keep : keepTail(full, keep);
    }
  } catch {
    /* no logs folder */
  }
  return { part: "logs", did: files ? [`${files} log${files === 1 ? "" : "s"} over 4 MB cut down to the most recent megabyte`] : [], freedKb: Math.round(cut / 1024) };
}

function tidyRecords(o: TidyOptions & { dryRun: boolean; now: number }): TidyPart {
  const home = o.home ?? paths.home;
  const briefs = o.briefsDir ?? paths.briefs;
  const trash = o.trashDir ?? path.join(os.homedir(), ".Trash");
  const did: string[] = [];
  let kb = 0;
  let old = 0;
  try {
    for (const name of fs.readdirSync(briefs)) {
      const full = path.join(briefs, name);
      const st = fs.lstatSync(full, { throwIfNoEntry: false });
      if (!st?.isFile() || o.now - st.mtimeMs < 60 * DAY || !inside(briefs, full)) continue;
      old++;
      kb += Math.ceil(st.size / 1024);
      if (!o.dryRun) fs.rmSync(full, { force: true });
    }
  } catch {
    /* none */
  }
  if (old) did.push(`${old} brief${old === 1 ? "" : "s"} older than two months deleted`);
  // Safety copies made before a change ("X.before-2026-11-16", ".backup-2026-11-04"), once the change has stood a while.
  let backups = 0;
  try {
    for (const name of fs.readdirSync(home)) {
      if (!/\.before-\d{4}-\d{2}-\d{2}$|^\.backup-\d{4}-\d{2}-\d{2}$/.test(name)) continue;
      const full = path.join(home, name);
      const st = fs.lstatSync(full, { throwIfNoEntry: false });
      if (!st || o.now - st.mtimeMs < 14 * DAY || !inside(home, full)) continue;
      backups++;
      if (!o.dryRun) putAway(full, 0, { archiveDir: o.archiveDir ?? paths.archive, trashDir: trash, now: o.now });
    }
  } catch {
    /* none */
  }
  if (backups) did.push(`${backups} safety cop${backups === 1 ? "y" : "ies"} from changes over two weeks old moved to the archive`);
  return { part: "records", did, freedKb: kb };
}

function tidyTools(o: TidyOptions & { dryRun: boolean; now: number }): TidyPart {
  const dir = o.toolsDir ?? paths.tools;
  const archive = path.join(o.archiveDir ?? paths.archive, "tools");
  const stale = staleTools(o.now, dir);
  if (!o.dryRun && stale.length) {
    fs.mkdirSync(archive, { recursive: true, mode: 0o700 });
    for (const t of stale) fs.renameSync(path.join(dir, `${t.name}.json`), path.join(archive, `${t.name}.json`));
  }
  return { part: "tools", did: stale.length ? [`${stale.length} tool${stale.length === 1 ? "" : "s"} it built and stopped using moved to the archive: ${stale.map((t) => t.name).join(", ")}`] : [], freedKb: 0 };
}

// ---------------------------------------------------------------- the whole pass

export async function tidy(opts: TidyOptions = {}): Promise<TidyReport> {
  const o = { ...opts, dryRun: Boolean(opts.dryRun), now: opts.now ?? Date.now() };
  const want = (p: string) => !o.only?.length || o.only.includes(p);
  const parts: TidyPart[] = [];
  const step = async (part: string, fn: () => Promise<TidyPart> | TidyPart) => {
    if (!want(part)) return;
    try {
      parts.push(await fn());
    } catch (e) {
      // One part failing never stops the rest.
      parts.push({ part, did: [], freedKb: 0, error: e instanceof Error ? e.message : String(e) });
      log("tidy-up", part, "failed", String(e));
    }
  };
  await step("memory", () => tidyMemory(o));
  await step("transcripts", () => tidyTranscripts(o));
  await step("workspace", () => tidyWorkspace(o));
  await step("servers", () => tidyServers(o));
  await step("copies", () => tidyCopies(o));
  await step("logs", () => tidyLogs(o));
  await step("records", () => tidyRecords(o));
  await step("tools", () => tidyTools(o));
  const report: TidyReport = { at: new Date(o.now).toISOString(), dryRun: o.dryRun, freedKb: parts.reduce((n, p) => n + p.freedKb, 0), parts };
  if (!o.dryRun && !opts.home) {
    try {
      fs.writeFileSync(paths.tidy, JSON.stringify(report, null, 2), { mode: 0o600 });
    } catch {
      /* the report is a nicety */
    }
    log("tidy-up", `freed ${gb(report.freedKb)}`, parts.flatMap((p) => p.did).join("; ").slice(0, 400));
  }
  return report;
}

export function tidyText(r: TidyReport): string {
  const lines = r.parts.flatMap((p) => [...p.did.map((d) => `- ${d}`), ...(p.error ? [`- ${p.part}: couldn't finish (${p.error})`] : [])]);
  if (!lines.length) return r.dryRun ? "Nothing to tidy." : "Nothing needed tidying.";
  return [`${r.dryRun ? "Would free" : "Freed"} about ${gb(r.freedKb)}.`, ...lines].join("\n");
}

export function lastTidy(): TidyReport | null {
  try {
    return JSON.parse(fs.readFileSync(paths.tidy, "utf8")) as TidyReport;
  } catch {
    return null;
  }
}

/** Once a day, and not in the middle of his work: the heartbeat calls this every minute. */
export async function tidyIfDue(idle: boolean, now = Date.now()): Promise<TidyReport | null> {
  const last = Date.parse(lastTidy()?.at ?? "") || 0;
  const since = now - last;
  if (since < 20 * 3600_000) return null;
  // Wait for a quiet moment, but not for ever.
  if (!idle && since < 44 * 3600_000 && last) return null;
  return tidy({ now });
}
