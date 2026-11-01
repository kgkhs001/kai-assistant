// Canvas LMS (WPI) read-only client: courses, upcoming work, to-dos, grades, announcements.

import { config } from "./config.js";

type Fetch = typeof fetch;

export type Course = { id: number; name: string; code: string; score?: number | null; grade?: string | null };
export type Assignment = {
  course: string;
  name: string;
  dueAt: string | null;
  points: number | null;
  submitted: boolean;
  url: string;
};

export class CanvasClient {
  constructor(
    private baseUrl = config.canvas.baseUrl,
    private token = config.canvas.token,
    private fetchImpl: Fetch = fetch,
  ) {}

  get enabled(): boolean {
    return Boolean(this.token);
  }

  private async get<T>(path: string, params: Record<string, string | string[]> = {}): Promise<T> {
    const url = new URL(this.baseUrl + "/api/v1" + path);
    for (const [k, v] of Object.entries(params)) {
      if (Array.isArray(v)) v.forEach((x) => url.searchParams.append(k, x));
      else url.searchParams.set(k, v);
    }
    if (!url.searchParams.has("per_page")) url.searchParams.set("per_page", "50");
    const res = await this.fetchImpl(url, {
      headers: { Authorization: `Bearer ${this.token}` },
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) throw new Error(`Canvas ${path} → ${res.status}`);
    return (await res.json()) as T;
  }

  async courses(): Promise<Course[]> {
    type Raw = {
      id: number;
      name?: string;
      course_code?: string;
      enrollments?: { computed_current_score?: number | null; computed_current_grade?: string | null }[];
    };
    const raw = await this.get<Raw[]>("/courses", { enrollment_state: "active", "include[]": ["total_scores"] });
    return raw
      .filter((c) => c.name)
      .map((c) => ({
        id: c.id,
        name: c.name!,
        code: c.course_code ?? "",
        score: c.enrollments?.[0]?.computed_current_score ?? null,
        grade: c.enrollments?.[0]?.computed_current_grade ?? null,
      }));
  }

  async upcoming(days = 7): Promise<Assignment[]> {
    type Raw = {
      name: string;
      due_at: string | null;
      points_possible: number | null;
      html_url: string;
      has_submitted_submissions?: boolean;
      submission?: { workflow_state?: string } | null;
    };
    const courses = await this.courses();
    const until = Date.now() + days * 86_400_000;
    const out: Assignment[] = [];
    for (const c of courses) {
      const rows = await this.get<Raw[]>(`/courses/${c.id}/assignments`, {
        "bucket": "upcoming",
        "order_by": "due_at",
        "include[]": ["submission"],
      });
      for (const a of rows) {
        if (a.due_at && new Date(a.due_at).getTime() > until) continue;
        out.push({
          course: c.code || c.name,
          name: a.name,
          dueAt: a.due_at,
          points: a.points_possible,
          submitted: ["submitted", "graded"].includes(a.submission?.workflow_state ?? ""),
          url: a.html_url,
        });
      }
    }
    return out.sort((a, b) => (a.dueAt ?? "9").localeCompare(b.dueAt ?? "9"));
  }

  async todo(): Promise<{ type: string; title: string; course: string; dueAt: string | null; url: string }[]> {
    type Raw = {
      type: string;
      context_name?: string;
      html_url: string;
      assignment?: { name: string; due_at: string | null };
      quiz?: { title: string; due_at: string | null };
    };
    const raw = await this.get<Raw[]>("/users/self/todo");
    return raw.map((t) => ({
      type: t.type,
      title: t.assignment?.name ?? t.quiz?.title ?? "(untitled)",
      course: t.context_name ?? "",
      dueAt: t.assignment?.due_at ?? t.quiz?.due_at ?? null,
      url: t.html_url,
    }));
  }

  async announcements(days = 7): Promise<{ course: string; title: string; postedAt: string; text: string }[]> {
    type Raw = { title: string; posted_at: string; message?: string; context_code?: string };
    const courses = await this.courses();
    if (courses.length === 0) return [];
    const start = new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
    const raw = await this.get<Raw[]>("/announcements", {
      "context_codes[]": courses.map((c) => `course_${c.id}`),
      start_date: start,
    });
    const byCode = new Map(courses.map((c) => [`course_${c.id}`, c.code || c.name]));
    return raw.map((a) => ({
      course: byCode.get(a.context_code ?? "") ?? "",
      title: a.title,
      postedAt: a.posted_at,
      text: stripHtml(a.message ?? "").slice(0, 600),
    }));
  }
}

export function stripHtml(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>|<script[\s\S]*?<\/script>/gi, "")
    .replace(/<br\s*\/?>|<\/p>|<\/li>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export const canvas = new CanvasClient();
