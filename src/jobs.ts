// The job hunt: a small tracker in ~/.jarvis/jobs.jsonl (one JSON object per line, easy to read and
// edit by hand). Kairo logs roles he finds or applies to, sets follow-ups, and reports the pipeline.

import crypto from "node:crypto";
import fs from "node:fs";
import { config, paths } from "./config.js";

export const JOB_STATUSES = ["found", "applied", "interviewing", "offer", "rejected", "skipped"] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];

export type Job = {
  id: string;
  company: string;
  role: string;
  url?: string;
  location?: string;
  salary?: string;
  source?: string;
  status: JobStatus;
  notes?: string;
  createdAt: string;
  updatedAt: string;
  appliedAt?: string;
  /** YYYY-MM-DD */
  followUp?: string;
};

const day = (d = new Date()) => d.toLocaleDateString("en-CA", { timeZone: config.timezone });
const addDays = (n: number, from = new Date()) => day(new Date(from.getTime() + n * 86_400_000));
const key = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "");
const normUrl = (u: string) => u.trim().replace(/[?#].*$/, "").replace(/\/$/, "").toLowerCase();

function loadAll(): Job[] {
  try {
    return fs
      .readFileSync(paths.jobs, "utf8")
      .split("\n")
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l) as Job);
  } catch {
    return [];
  }
}

function saveAll(all: Job[]): void {
  fs.writeFileSync(paths.jobs, all.map((j) => JSON.stringify(j)).join("\n") + (all.length ? "\n" : ""), { mode: 0o600 });
}

/** The same role twice (same link, or same company and title) is one entry. */
function findJob(all: Job[], q: { id?: string; url?: string; company?: string; role?: string }): Job | undefined {
  if (q.id) return all.find((j) => j.id === q.id);
  if (q.url) {
    const u = normUrl(q.url);
    const hit = all.find((j) => j.url && normUrl(j.url) === u);
    if (hit) return hit;
  }
  if (q.company) {
    const c = key(q.company);
    const matches = all.filter((j) => key(j.company) === c || key(j.company).includes(c) || c.includes(key(j.company)));
    if (q.role) {
      const r = key(q.role);
      return matches.find((j) => key(j.role) === r) ?? matches.find((j) => key(j.role).includes(r) || r.includes(key(j.role)));
    }
    return matches.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
  }
  return undefined;
}

export const jobs = {
  load: loadAll,
  save: saveAll,
  find: findJob,

  add(input: Omit<Job, "id" | "createdAt" | "updatedAt" | "status"> & { status?: JobStatus }): { job: Job; duplicate: boolean } {
    const all = loadAll();
    const u = input.url ? normUrl(input.url) : "";
    const existing = all.find(
      (j) => (u && j.url && normUrl(j.url) === u) || (key(j.company) === key(input.company) && key(j.role) === key(input.role)),
    );
    if (existing) return { job: existing, duplicate: true };
    const now = new Date().toISOString();
    const job: Job = { ...input, id: crypto.randomBytes(3).toString("hex"), status: input.status ?? "found", createdAt: now, updatedAt: now };
    if (job.status === "applied") {
      job.appliedAt ??= day();
      job.followUp ??= addDays(7);
    }
    all.push(job);
    saveAll(all);
    return { job, duplicate: false };
  },

  update(q: { id?: string; company?: string; role?: string }, change: { status?: JobStatus; notes?: string; followUp?: string; url?: string }): Job {
    const all = loadAll();
    const job = findJob(all, q);
    if (!job) throw new Error(`No job in the tracker matching ${q.id ?? [q.company, q.role].filter(Boolean).join(" / ")}.`);
    if (change.status && change.status !== job.status) {
      job.status = change.status;
      if (change.status === "applied") {
        job.appliedAt = day();
        job.followUp ??= addDays(7);
      }
      if (change.status === "interviewing") job.followUp = change.followUp ?? job.followUp;
      if (["offer", "rejected", "skipped"].includes(change.status)) job.followUp = undefined;
    }
    if (change.notes) job.notes = job.notes ? `${job.notes}\n${day()}: ${change.notes}` : `${day()}: ${change.notes}`;
    if (change.followUp) job.followUp = change.followUp;
    if (change.url) job.url = change.url;
    job.updatedAt = new Date().toISOString();
    saveAll(all);
    return job;
  },

  /** Follow-ups due today or earlier, on roles still in play. */
  due(all: Job[] = loadAll(), today = day()): Job[] {
    return all.filter((j) => j.followUp && j.followUp <= today && ["applied", "interviewing"].includes(j.status));
  },

  summary(status?: JobStatus, limit = 15): string {
    const all = loadAll();
    if (!all.length) return "The job tracker is empty.";
    const counts = JOB_STATUSES.map((s) => [s, all.filter((j) => j.status === s).length] as const).filter(([, n]) => n);
    const head = counts.map(([s, n]) => `${n} ${s}`).join(", ");
    const pick = (status ? all.filter((j) => j.status === status) : all.filter((j) => !["rejected", "skipped"].includes(j.status)))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, limit);
    const due = all.filter((j) => j.followUp && j.followUp <= day() && ["applied", "interviewing"].includes(j.status));
    const line = (j: Job) =>
      `[${j.id}] ${j.company} — ${j.role} (${j.status}${j.appliedAt ? `, applied ${j.appliedAt}` : ""}${j.followUp ? `, follow up ${j.followUp}` : ""})${j.url ? " " + j.url : ""}`;
    return [
      `Pipeline: ${head}.`,
      due.length ? `Follow-ups due: ${due.map((j) => `${j.company} (${j.role})`).join("; ")}.` : "",
      ...pick.map(line),
    ]
      .filter(Boolean)
      .join("\n");
  },
};
