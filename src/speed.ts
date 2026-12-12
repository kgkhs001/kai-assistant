// How fast Kai answers, from its own log: `kai speed`.
//
// Every turn in a live conversation leaves one line of numbers (brain.ts): the lane it was sent down and why, how
// long before the ask reached the model (routing, recall, what's on screen), how long until the first words of the
// answer, how long until it was done, how many tools it used, and whether the conversation's process had to start
// first. Recall and the voice model leave their own. This file reads them back, so tuning (which asks go to which
// model, at what effort) is done on what actually happened, not on a guess.

export type TurnLine = {
  at: number;
  channel: string;
  lane: string;
  model: string;
  effort: string;
  prep: number;
  /** Milliseconds to the first words of the answer; -1: it never said anything. */
  first: number;
  total: number;
  tools: number;
  cold: boolean;
  words: number;
  end: "ok" | "stopped" | "error";
  why: string;
};

const TURN = /^(\S+) turn (\S+) (\S+) (\S+) (\S+) prep=(-?\d+) first=(-?\d+) total=(-?\d+) tools=(\d+) cold=([01]) words=(\d+) end=(\w+) why=(\S*)/;

export function parseTurn(line: string): TurnLine | null {
  const m = TURN.exec(line);
  if (!m) return null;
  const at = Date.parse(m[1]);
  if (!Number.isFinite(at)) return null;
  const end = m[12] === "stopped" || m[12] === "error" ? m[12] : "ok";
  return { at, channel: m[2], lane: m[3], model: m[4], effort: m[5], prep: +m[6], first: +m[7], total: +m[8], tools: +m[9], cold: m[10] === "1", words: +m[11], end, why: m[13].replace(/_/g, " ") };
}

const at = (xs: number[], p: number) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.min(s.length - 1, Math.floor(p * (s.length - 1) + 0.5))] : NaN;
};
const sec = (ms: number) => (Number.isFinite(ms) ? (ms < 950 ? `${Math.round(ms / 10) * 10} ms` : `${(ms / 1000).toFixed(1)} s`) : "-");
const times = (n: number) => (n === 1 ? "once" : `${n} times`);
const mid = (xs: number[]) => sec(at(xs, 0.5));
const slow = (xs: number[]) => sec(at(xs, 0.9));

/** The report for `kai speed`, from the log's lines. `days`: how far back to look. */
export function speedText(lines: string[], o: { days?: number; now?: number } = {}): string {
  const days = o.days ?? 7;
  const since = (o.now ?? Date.now()) - days * 86_400_000;
  const stamp = (l: string) => Date.parse(l.slice(0, 24));
  const turns = lines.map(parseTurn).filter((t): t is TurnLine => Boolean(t) && (t as TurnLine).at >= since);
  const recent = lines.filter((l) => stamp(l) >= since);
  const out: string[] = [];

  const answered = turns.filter((t) => t.end === "ok" && t.first >= 0);
  if (!turns.length) out.push(`No turns timed in the last ${days} days. Timing started with the Dec 10 update: ask it a few things and look again.`);
  else {
    out.push(`${turns.length} turn${turns.length === 1 ? "" : "s"} in the last ${days} days. Until the first words: ${mid(answered.map((t) => t.first))} usually, ${slow(answered.map((t) => t.first))} for the slow one in ten. Until done: ${mid(answered.map((t) => t.total))}, ${slow(answered.map((t) => t.total))}.`);
    const lanes = [...new Set(turns.map((t) => `${t.lane} (${t.model}, ${t.effort})`))].sort();
    for (const name of lanes) {
      const a = answered.filter((t) => `${t.lane} (${t.model}, ${t.effort})` === name);
      const all = turns.filter((t) => `${t.lane} (${t.model}, ${t.effort})` === name).length;
      out.push(`  ${name}: ${all} (${Math.round((all / turns.length) * 100)}%)${a.length ? `, first words ${mid(a.map((t) => t.first))} / ${slow(a.map((t) => t.first))}, done ${mid(a.map((t) => t.total))} / ${slow(a.map((t) => t.total))}` : ""}`);
    }
    const cold = answered.filter((t) => t.cold);
    const warm = answered.filter((t) => !t.cold);
    if (cold.length && warm.length) out.push(`A conversation that had to start first (${cold.length} of ${answered.length}): first words ${mid(cold.map((t) => t.first))}, against ${mid(warm.map((t) => t.first))} when it was already running.`);
    const bare = answered.filter((t) => t.tools === 0);
    const tooled = answered.filter((t) => t.tools > 0);
    if (bare.length && tooled.length) out.push(`With no tools: done in ${mid(bare.map((t) => t.total))}. With tools (${tooled.length}, ${at(tooled.map((t) => t.tools), 0.5)} each usually): ${mid(tooled.map((t) => t.total))}.`);
    out.push(`Before the ask reaches the model (routing, recall, what's on screen): ${mid(turns.map((t) => t.prep))}, ${slow(turns.map((t) => t.prep))} for the slow one in ten.`);
    const why = new Map<string, number>();
    for (const t of turns) why.set(`${t.lane}: ${t.why}`, (why.get(`${t.lane}: ${t.why}`) ?? 0) + 1);
    out.push(`Why each lane: ${[...why.entries()].sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} (${n})`).join("; ")}.`);
    const bad = turns.filter((t) => t.end !== "ok");
    if (bad.length) out.push(`Ended in an error: ${turns.filter((t) => t.end === "error").length}. Cut off by him: ${turns.filter((t) => t.end === "stopped").length}.`);
    // The asks most worth a look: short ones that went deep, and the slowest to say anything.
    const shortDeep = turns.filter((t) => t.lane === "deep" && t.words <= 8).length;
    if (shortDeep) out.push(`${shortDeep} deep turn${shortDeep === 1 ? " was" : "s were"} eight words or fewer: worth checking whether they needed it.`);
  }

  const recalls = recent.map((l) => / recalled .*?(\d+)ms/.exec(l)?.[1]).filter(Boolean).map(Number);
  if (recalls.length) out.push(`Recall (${recalls.length}): ${mid(recalls)} usually, ${slow(recalls)} for the slow one in ten.`);
  const loads = recent.map((l) => / tts: worker ready load=(\d+)ms/.exec(l)?.[1]).filter(Boolean).map(Number);
  const stops = (re: RegExp) => recent.filter((l) => re.test(l)).length;
  const voice = [
    loads.length ? `loaded ${times(loads.length)}, ${mid(loads)} usually, ${sec(Math.max(...loads))} at worst` : "",
    stops(/ tts: stopping worker hung/) ? `stopped ${times(stops(/ tts: stopping worker hung/))} for hanging on a sentence` : "",
    stops(/ tts: stopping worker memory is tight/) ? `let go ${times(stops(/ tts: stopping worker memory is tight/))} because memory was tight` : "",
  ].filter(Boolean);
  if (voice.length) out.push(`The voice model: ${voice.join("; ")}.`);
  const errors = stops(/ turn error /);
  if (errors) out.push(`Turn errors in the log: ${errors} (${stops(/ turn error .*Can't reach the API/)} couldn't reach the API).`);
  return out.join("\n");
}
