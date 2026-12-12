// When one way fails, try the next. A failed step used to come back as a bare error, and the model often stopped
// there or asked him. Now a failed step comes back with the next routes for that kind of job, in the order that
// usually works on this Mac: an app's API or connector, then a CLI, then his real Chrome (already signed in), then
// Kai's own browser, then the screen. A missing command means install it. Only a sign-in or a payment goes to him,
// as one card that takes him straight to the page.

/** Steps whose failures are ordinary editing (a stale string, a missing file): no advice needed. */
const QUIET = /^(?:Read|Write|Edit|MultiEdit|Glob|Grep|NotebookEdit|TodoWrite|ExitPlanMode|mcp__jarvis__(?:show|remember|recall|tasks_list|thread_history))$/;

type Cap = { name: string; test: (tool: string, text: string) => boolean; routes: string[] };

const CAPS: Cap[] = [
  {
    name: "a web page or web app",
    test: (t, x) => /^(?:WebFetch|mcp__jarvis__(?:desk_\w+|pw_\w+|browser))$/.test(t) || /\bcurl\b|\bwget\b/.test(x),
    routes: [
      "the site's API or a connected app for it (mcp__app_*), if there is one",
      "his real Chrome with pw_attach: it's already signed in where he is",
      "Kai's own browser (pw_run, then desk_*)",
      "WebFetch or curl with a browser user agent, or a cached or archived copy for reading",
      "the screen (desktop_*) as the last resort",
    ],
  },
  {
    name: "email",
    test: (t, x) => /^mcp__(?:jarvis__mail_\w+|app_(?:gmail|google|outlook|zoho)\w*__\w+)$/.test(t) || /\bMail\.app\b|tell application "Mail"/.test(x),
    routes: ["the mailbox's API (mail_* tools, or a connected Gmail/Outlook app)", "Mail.app through AppleScript", "the webmail in his real Chrome (pw_attach)"],
  },
  {
    name: "GitHub",
    test: (_t, x) => /\bgh\s|\bgit\s+(?:push|pull|fetch|clone)\b|github\.com/.test(x),
    routes: ["`kai as <company> gh …` with that company's account", "plain git over SSH", "the GitHub REST API with curl and the company token", "github.com in his real Chrome (pw_attach)"],
  },
  {
    name: "a deploy or hosting check",
    test: (t, x) => /project_deploy/.test(t) || /\bvercel\b|\bnetlify\b|\bsiteground\b|\brsync\b/.test(x),
    routes: ["`kai as <company> vercel …` (uses the company's token)", "the Vercel REST API with curl and the token", "the dashboard in his real Chrome (pw_attach)", "for a static site: build locally and rsync over SSH"],
  },
  {
    name: "the database",
    test: (_t, x) => /\bsupabase\b|\bpsql\b|\bprisma\b/.test(x),
    routes: ["`kai as <company> supabase …`", "psql with the connection string from the project's env", "the Supabase dashboard in his real Chrome (pw_attach)"],
  },
  {
    name: "Notion",
    test: (t, x) => /^mcp__app_notion\w*__/.test(t) || /notion\.so|api\.notion\.com/.test(x),
    routes: ["the connected Notion app (mcp__app_notion__*)", "the Notion REST API with curl and the token in ~/.jarvis/secrets", "notion.so in his real Chrome (pw_attach)"],
  },
  {
    name: "a Mac app",
    test: (t, x) => /^mcp__jarvis__(?:applescript|desktop_\w+|menu_click|press_element|set_text)$/.test(t) || /\bosascript\b|\bshortcuts run\b|\bopen -a\b/.test(x),
    routes: ["a CLI or URL scheme for the app", "AppleScript, or `shortcuts run`", "its menus by name (menu_click) or Accessibility (press_element, set_text)", "the mouse and keyboard on Kai's own desktop"],
  },
];

const MISSING = /command not found|not found: |No such file or directory.*\/bin\/|ENOENT.*spawn|ModuleNotFoundError|Cannot find module|is not installed|not recognized as/i;
const AUTH = /\b(?:401|403)\b|unauthori[sz]ed|forbidden|not (?:logged|signed) in|log ?in required|sign[- ]in (?:has )?expired|expired token|invalid (?:token|credentials|api key)|authentication (?:failed|required)/i;
const BLOCKED = /\b(?:429|captcha|cloudflare|access denied|bot detection|are you (?:a )?human|rate limit)/i;

/** What one conversation or task has failed at so far: the same route failing twice means move on. */
export class Fails {
  counts = new Map<string, number>();
  bump(key: string): number {
    const n = (this.counts.get(key) ?? 0) + 1;
    this.counts.set(key, n);
    return n;
  }
}

function text(input: unknown): string {
  if (!input || typeof input !== "object") return String(input ?? "");
  const i = input as Record<string, unknown>;
  return String(i.command ?? i.url ?? i.script ?? JSON.stringify(i)).slice(0, 2000);
}

/** The advice that goes back with a failed step, or "" when the failure is ordinary editing. */
export function nextRoutes(tool: string, input: unknown, error: string, fails: Fails, user = "Krishna"): string {
  if (QUIET.test(tool)) return "";
  const x = text(input);
  const cap = CAPS.find((c) => c.test(tool, x));
  const key = `${tool}:${cap?.name ?? "other"}`;
  const n = fails.bump(key);
  const lines: string[] = [];
  if (MISSING.test(error)) lines.push("A command or package is missing: install it (brew, npm, pipx/uv) and carry on. Don't stop over a missing tool.");
  if (AUTH.test(error))
    lines.push(
      `Signed out or not allowed: try another way in first (the company's token with \`kai as <company>\`, his real Chrome with pw_attach, which is signed in). If a sign-in really is the only way left, use pw_signin so ${user} gets one card that takes him to the page, and finish everything else meanwhile.`,
    );
  if (BLOCKED.test(error)) lines.push("The site is blocking automation: switch to his real Chrome (pw_attach), or slow down and come back to it.");
  if (cap) {
    lines.push(`Other ways to reach ${cap.name}, in order: ${cap.routes.map((r, i) => `${i + 1}. ${r}`).join("; ")}.`);
  }
  if (n >= 2) lines.push(`This way has now failed ${n} times. Don't retry it as is: take the next route.`);
  if (!lines.length) return "";
  return `That step failed. ${lines.join(" ")} Only money or a sign-in is a reason to stop and leave it for ${user}; otherwise find the way through.`;
}
