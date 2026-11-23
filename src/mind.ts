// Keeps the remembering side running, so nobody has to: the local embedding model up, every note with a vector, and
// conversations gone over for things worth keeping once they go quiet. Started with the engine, then once a minute
// from the scheduler. The parts themselves are memory.ts (the store), recall.ts (what comes to mind) and filing.ts.

import { config, log } from "./config.js";
import { fileIfDue, filingState, FILING, type Asker } from "./filing.js";
import { memory } from "./memory.js";
import { ensureOllama, ollamaVersion } from "./ollama.js";
import { links, recallFor } from "./recall.js";

const real = () => config.brain !== "mock" && !process.env.JARVIS_EMBED;
let filledAt = 0;

/** Model server up, model loaded, notes that were saved without a vector given one. */
async function ready(): Promise<void> {
  if (!real() || !(await ensureOllama())) return;
  if (memory.bare() && Date.now() - filledAt > 20 * 60_000) {
    filledAt = Date.now();
    const n = await memory.fillVectors();
    if (n) log("memory", `${n} note${n === 1 ? "" : "s"} can now be found by meaning (saved while the local model was off)`);
  }
}

/** At engine start. Not awaited by anything: the engine answers meanwhile, matching memory on words until this is done. */
export async function mindStart(): Promise<void> {
  try {
    await ready();
    if (real() && (await ollamaVersion())) await memory.embedAsk("good morning");
  } catch (e) {
    log("memory warm-up failed", e instanceof Error ? e.message : String(e));
  }
}

/** Once a minute. `ask` is the small model (brain.ts), handed in so this file doesn't depend on the engine. */
export async function mindTick(o: { busy: boolean; ask: Asker }): Promise<void> {
  await ready();
  if (config.brain !== "mock") await fileIfDue({ busy: o.busy, ask: o.ask });
}

const ago = (iso: string) => {
  const m = Math.round((Date.now() - Date.parse(iso)) / 60_000);
  return m < 1 ? "just now" : m < 90 ? `${m} min ago` : m < 2880 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} days ago`;
};

/** `kai mind`: how memory stands. `kai mind <something he'd say>`: what would come to mind for it (nothing is learned from looking). */
export async function mindText(ask?: string): Promise<string> {
  const items = memory.load();
  const byId = new Map(items.map((m) => [m.id, m]));
  const head = (id: string) => (byId.get(id)?.text ?? "(a note that's gone)").replace(/\s+/g, " ").slice(0, 74);
  if (ask) {
    const r = await recallFor(ask, { learn: false, waitMs: 6000 });
    if (!r.notes.length) return `Nothing comes to mind for that (matched by ${r.mode === "words" ? "words only: the local model didn't answer" : "meaning"}, ${r.ms} ms).`;
    return [
      `What comes to mind (${r.mode === "meaning" ? "by meaning" : "by words only: the local model didn't answer"}, ${r.ms} ms):`,
      ...r.notes.map((n) => `  ${n.strength.toFixed(2)}  ${n.how === "direct" ? "matches " : `with ${n.via}`}  [${n.id}] ${n.text.replace(/\s+/g, " ").slice(0, 110)}`),
    ].join("\n");
  }
  const up = await ollamaVersion();
  const bare = memory.bare();
  const s = filingState();
  const strong = links.strongest(6);
  const out = [
    `Notes: ${items.length}${bare ? `, ${bare} without a vector yet (found by their words only)` : ", all findable by meaning"}.`,
    `Local model: ${up ? `up (Ollama ${up}); ${config.ollama.embedModel} stays loaded ${config.ollama.embedKeep} after each use` : "not answering; the engine starts it within ten minutes, and memory matches on words until then"}.`,
    `Links learned from use: ${links.size}.${strong.length ? " Strongest:" : " They form as notes come up together."}`,
    ...strong.map((l) => `  ${l.w.toFixed(2)} (${l.times}×)  ${head(l.a)}  ⇄  ${head(l.b)}`),
    `Filing: ${s.pending.length} exchange${s.pending.length === 1 ? "" : "s"} waiting to be gone over${s.last ? `, last pass ${ago(s.last)}` : ""} (a pass runs ${FILING.quietMinutes} min after a conversation goes quiet).`,
    ...(s.filed ?? []).slice(-5).reverse().map((f) => `  filed ${ago(f.at)}: ${f.text.replace(/\s+/g, " ").slice(0, 120)}`),
  ];
  return out.join("\n");
}
