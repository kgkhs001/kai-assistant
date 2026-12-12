// Picking the model for the job. Every request is sorted (instantly, by its words) into one of three lanes:
//   quick     Sonnet, low effort: lookups and one-step Mac actions ("what time is it", "pause the music", "add a reminder")
//   standard  Sonnet, medium effort: most things
//   deep      Opus, high effort: code, debugging, architecture, plans, decisions, analysis, writing that matters
// A deep-lane word isn't a deep job: "did the migration run" and "open the pull request" are a lookup and one step,
// so a short ask that starts like a lookup or a command and asks for no judgment stays out of the deep lane.
// He can always steer it: "think hard about…" / "use Opus" → deep; "quick," → quick.
// The live conversation switches model and effort per request without restarting (setModel / effortLevel).
// Lanes are only used with the Claude brain; the local and server brains have one model each.

import { config, type Effort } from "./config.js";

export type Lane = "quick" | "standard" | "deep";
export type Route = { lane: Lane; model: string; effort: Effort; why: string };

const DEEP_ASK = /\b(think (?:hard|it through|this through|carefully|deeply)|take your time|use opus|deep (?:dive|think)|ultrathink|really think)\b/i;
const QUICK_ASK = /^(?:quick(?:ly)?|real quick|just)\b|\buse haiku\b/i;
const STANDARD_ASK = /\buse sonnet\b/i;

/** Engineering and real reasoning: Opus. */
const DEEP = new RegExp(
  [
    // code and systems
    String.raw`\b(?:bug|debug|fix(?:es|ing)? (?:the|a|this|that|my)|refactor|implement|architect(?:ure)?|schema|migration|endpoint|api route|stack ?trace|exception|segfault|race condition|memory leak|type ?error|compile|build (?:is )?(?:failing|broken)|tests? (?:are |is )?(?:failing|broken|red)|pull request|code review|review (?:the|my|this) (?:code|pr|diff)|write (?:a |the )?(?:function|script|test|class|component|query|migration)|sql|regex|typescript|python|next\.?js|supabase|prisma|stripe connect|rls|deploy pipeline|ci\b|docker|kubernetes|webhooks?|security (?:review|audit)|billing|metered|call limits|production ship|ship (?:it )?to production|playwright)\b`,
    // planning, strategy, decisions, analysis
    String.raw`\b(?:plan (?:out|for|the|my)|strategy|roadmap|trade-?offs?|pros and cons|should (?:i|we)\b.{0,60}\b(?:or|vs\.?|versus)\b|compare|analy[sz]e|analysis|comparison|evaluate|audit|break ?even|pricing (?:model|strategy|tiers?)|business (?:plan|model)|forecast|projection|due diligence|system design|design (?:the|a) system|prd|spec(?:ification)?\b)`,
    // working something out
    String.raw`\b(?:root cause|figure out why|help me (?:decide|think (?:this|it) through)|what(?:'s| is) the best way to|what(?:'s| is) wrong with)\b`,
    // writing that matters
    String.raw`\b(?:contract|proposal|pitch(?: deck)?|cover letter|legal|terms of service|privacy policy|patent|negotiat\w*|investor|grant application)\b`,
  ].join("|"),
  "i",
);

/** One step, no judgment: Haiku. Must also be short (see route()). */
const QUICK = new RegExp(
  String.raw`^(?:(?:hey|ok(?:ay)?|so|um+|uh+|yo)\b[\s,]*)*(?:` +
    [
      String.raw`what(?:'s| is) (?:the )?(?:time|date|day|weather|temperature)`,
      String.raw`what time`,
      String.raw`what(?:'s| is) on my (?:calendar|schedule)`,
      String.raw`(?:do i have|any) (?:meetings|events|anything)`,
      String.raw`(?:open|launch|close|quit|hide|show|focus) \S+`,
      String.raw`(?:play|pause|resume|skip|next|previous|stop the music|mute|unmute)`,
      String.raw`(?:turn|set) (?:the )?(?:volume|brightness)`,
      String.raw`(?:volume|brightness) (?:up|down)`,
      String.raw`(?:turn (?:on|off)|toggle) (?:dark mode|do not disturb|wi-?fi|bluetooth|night shift)`,
      String.raw`(?:remind me|add (?:a )?reminder|set (?:a )?(?:timer|alarm|reminder))`,
      String.raw`(?:remember that|note that|log \d|log (?:my|a|the)|i weigh|i ate|i had)`,
      String.raw`(?:good (?:morning|night|evening))`,
      String.raw`(?:thanks|thank you|nice|cool|perfect|great|ok|okay|got it|never ?mind)`,
      String.raw`(?:how are you|you there|are you there)`,
      String.raw`(?:what(?:'s| is)|who(?:'s| is)) (?:the )?(?:capital|population|spelling|definition|meaning) of`,
      String.raw`how do you spell`,
      String.raw`(?:copy|paste) `,
      String.raw`(?:take a )?screenshot`,
      String.raw`(?:lock|sleep) (?:the |my )?(?:screen|mac|computer)`,
    ].join("|") +
    `)`,
  "i",
);

/** Starts like a lookup or a one-step command (after "hey", "can you", "please"). */
const LOOKUP = new RegExp(
  String.raw`^(?:(?:hey|ok(?:ay)?|so|um+|uh+|yo|and|also|kai|can you|could you|would you|please)\b[\s,]*)*(?:` +
    [
      String.raw`what(?:'s| is| are| was| were)?\b`,
      String.raw`(?:did|is|are|was|were|has|have|does|do|when|where|who|which)\b`,
      String.raw`how (?:many|much|long|far|old|often)\b`,
      String.raw`(?:open|show|pull up|bring up|list|check|read|find|search|look up|go to|send|text|email|call|run|start|stop|restart|re-?run|merge|approve|close)\b`,
      String.raw`tell me (?:the|when|where|who|how (?:many|much))\b`,
    ].join("|") +
    `)`,
  "i",
);

/** A lookup in form that still asks for judgment: "is this schema right", "what's the best pricing model", "how does the webhook work". */
const JUDGMENT =
  /\b(?:best|better|worse|worth|safe|risk\w*|right(?! (?:now|away|here|there|after|before))|wrong|correct|make sense|should|would you|do you think|what do you think|recommend\w*|trade-?offs?|pros and cons|options|difference between|compar\w+|versus|vs\.?|why|root cause|explain|how (?:does|do|did|would|should|could|can))\b/i;

const words = (s: string) => s.trim().split(/\s+/).filter(Boolean).length;

/** Strip what the engine adds around a spoken request ("[Voice. …]") before judging it. */
function core(prompt: string): string {
  return prompt.replace(/^\[[^\]]*\]\s*/g, "").replace(/^\[[^\]]*\]\s*/g, "").trim();
}

function modelFor(lane: Lane): string {
  return lane === "quick" ? config.models.quick : lane === "deep" ? config.models.deep : config.models.standard;
}

function effortFor(lane: Lane, voice: boolean): Effort {
  if (lane === "quick") return "low";
  if (lane === "deep") return "high";
  return voice ? config.voiceEffort : config.effort;
}

/** The lane for a request in the conversation (voice, web, CLI, Telegram). */
export function route(prompt: string, opts: { voice?: boolean } = {}): Route {
  const voice = Boolean(opts.voice);
  const text = core(prompt);
  const make = (lane: Lane, why: string): Route => ({ lane, model: modelFor(lane), effort: effortFor(lane, voice), why });
  if (!config.routing) return { lane: "standard", model: config.model, effort: voice ? config.voiceEffort : config.effort, why: "routing off" };
  if (DEEP_ASK.test(text)) return make("deep", "he asked for it");
  if (STANDARD_ASK.test(text)) return make("standard", "he asked for it");
  if (/\buse haiku\b/i.test(text)) return make("quick", "he asked for it");
  const n = words(text);
  const lookup = n <= 14 && LOOKUP.test(text) && !JUDGMENT.test(text);
  if (DEEP.test(text) && !lookup) return make("deep", "engineering or a real decision");
  if (n <= 14 && (QUICK.test(text) || QUICK_ASK.test(text))) return make("quick", "one quick step");
  if (n <= 4) return make("quick", "short");
  return make("standard", lookup && DEEP.test(text) ? "a lookup, not a decision" : "default");
}

/**
 * Background tasks: code work and anything that needs judgment gets Opus; research and drafts get Sonnet. Judged by the
 * title and the opening of the brief, which say what the job is: the rest is context, and a long brief nearly always
 * mentions Supabase, CI or "fix the" somewhere. Judged on the whole brief, a disk cleanup, a crawl status check and
 * a run of outreach emails all went to Opus (39 of 90 such tasks, Nov 20 to Dec 4).
 */
export function routeTask(t: { instructions: string; title?: string; project?: string; origin?: "auto" }): Route {
  const text = `${t.title ?? ""}\n${t.instructions.slice(0, 400)}`;
  const make = (lane: Lane, why: string): Route => ({ lane, model: modelFor(lane), effort: lane === "deep" ? "high" : "medium", why });
  if (!config.routing) return { lane: "standard", model: config.model, effort: config.effort, why: "routing off" };
  if (t.project) return make("deep", "code in one of his projects");
  // Routine work Kai started by itself: skill text is full of words that look like engineering, and his plan pays for it.
  if (t.origin) return make("standard", "routine work it started itself");
  if (DEEP_ASK.test(text) || DEEP.test(text)) return make("deep", "engineering or a real decision");
  return make("standard", "research or drafting");
}
