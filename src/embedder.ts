// Which model turns text into vectors for memory.
//
// Two can: the small one the native core reads straight from its file (core/src/embed.rs: about 90 MB on disk, a few
// milliseconds a text, nothing held in memory that the system can't take back), and the one Ollama serves (the model
// memory started with: about 1 GB while loaded). The core's is used whenever it's there; Ollama's otherwise, or when
// JARVIS_EMBED=ollama says so.
//
// Vectors from different models can't be compared, so each model has a name, memory remembers which one its notes
// were embedded with (memory.ts), and when the name changes it re-embeds every note once and sets the two models
// side by side on his notes (vectors.ts, which also has what was measured before the small one was trusted).

import { config } from "./config.js";
import { coreEmbed, coreEmbedInfo } from "./core.js";
import { embed as ollamaEmbed } from "./ollama.js";

export type EmbedKind = "ask" | "note";
/** `kind`: something he said ("ask") or a note. Some models want the two put to them differently. */
export type Embedder = (texts: string[], kind?: EmbedKind) => Promise<number[][]>;
export type Active = { id: string; where: "core" | "ollama"; embed: Embedder };

/**
 * What goes ahead of something he said before Ollama's model embeds it. That model is trained to take the task this
 * way for the question side only (notes are embedded as they are), and it ranks his notes noticeably better with it.
 * (The core's model takes its own from its manifest, if it has any.)
 */
const ASK_PREFIX = "Instruct: Given something the user just said to his assistant, retrieve the assistant's saved notes that bear on it\nQuery: ";

const viaOllama = (): Active => ({
  id: `ollama:${config.ollama.embedModel}`,
  where: "ollama",
  embed: (texts, kind) => ollamaEmbed(kind === "ask" && /qwen3-embedding/i.test(config.ollama.embedModel) ? texts.map((t) => ASK_PREFIX + t) : texts),
});

/** The model in use right now. JARVIS_EMBED: unset or "auto" (the core's when it's installed), "core", "ollama". */
export function activeEmbedder(want = (process.env.JARVIS_EMBED ?? "auto").toLowerCase()): Active {
  if (want === "ollama") return viaOllama();
  const core = coreEmbedInfo();
  if (core) return { id: `core:${core.id}`, where: "core", embed: (texts, kind) => coreEmbed(texts, kind ?? "note") };
  // Asked for the core's and it isn't there: Ollama's rather than nothing (memory only switches once that answers).
  return viaOllama();
}
