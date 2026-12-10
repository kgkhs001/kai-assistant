// Thin client for the local Ollama server (embeddings, OCR, private summaries).

import { spawn } from "node:child_process";
import fs from "node:fs";
import { config } from "./config.js";

const base = () => config.ollama.host;

async function post<T>(path: string, body: unknown, timeoutMs = 300_000): Promise<T> {
  const res = await fetch(base() + path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`Ollama ${path} → ${res.status} ${await res.text().catch(() => "")}`);
  return (await res.json()) as T;
}

export async function ollamaVersion(): Promise<string | null> {
  try {
    const res = await fetch(base() + "/api/version", { signal: AbortSignal.timeout(2000) });
    if (!res.ok) return null;
    return ((await res.json()) as { version: string }).version;
  } catch {
    return null;
  }
}

export async function ollamaModels(): Promise<string[]> {
  try {
    const res = await fetch(base() + "/api/tags", { signal: AbortSignal.timeout(3000) });
    if (!res.ok) return [];
    const data = (await res.json()) as { models?: { name: string }[] };
    return (data.models ?? []).map((m) => m.name);
  } catch {
    return [];
  }
}

/**
 * The embedding model's context window. Nothing embedded here is long (something he said; a note, which is capped at
 * 2,000 characters, about 500 tokens), and the window is what the model's memory use hangs on: 2.4 GB loaded at
 * Ollama's default, 1.3 GB at 1024, just under 1 GB at this size, for vectors that come out identical (measured on
 * his longest notes). Every embedding call uses the same size, because changing it reloads the model.
 */
const EMBED_CTX = 512;

let lastEmbedAt = 0;

export async function embed(texts: string[], model = config.ollama.embedModel, timeoutMs = 120_000): Promise<number[][]> {
  lastEmbedAt = Date.now();
  const data = await post<{ embeddings: number[][] }>("/api/embed", { model, input: texts, keep_alive: config.ollama.embedKeep, options: { num_ctx: EMBED_CTX } }, timeoutMs);
  return data.embeddings;
}

/**
 * Memory has run out (core.ts): let the embedding model go now instead of when its keep-alive runs out (about 1 GB
 * on his Mac). Only when it's actually loaded and hasn't been used in the last little while. The next ask loads it
 * again (about two seconds, and recall goes by words alone for that one ask if it takes longer).
 */
export async function unloadEmbed(minIdleMs = 30_000, model = config.ollama.embedModel): Promise<boolean> {
  if (Date.now() - lastEmbedAt < minIdleMs) return false;
  try {
    const res = await fetch(base() + "/api/ps", { signal: AbortSignal.timeout(1500) });
    if (!res.ok) return false;
    const data = (await res.json()) as { models?: { name?: string; model?: string }[] };
    const names = (data.models ?? []).flatMap((m) => [m.name, m.model]).filter(Boolean) as string[];
    if (!names.some((n) => n === model || n === `${model}:latest` || n.split(":")[0] === model)) return false;
    // keep_alive 0 on a request is how Ollama is told to unload: one tiny embedding, and the model goes with it.
    await post("/api/embed", { model, input: ["."], keep_alive: 0, options: { num_ctx: EMBED_CTX } }, 8000);
    return true;
  } catch {
    return false;
  }
}

let lastStart = 0;

/**
 * Is the local model server answering? If it isn't, start it and wait a moment: memory can only be searched by
 * meaning while it's up, and nothing else on this Mac starts it. The app when it's installed (it then also keeps
 * itself updated), otherwise the bare server. Tried at most once every ten minutes; JARVIS_OLLAMA_START=off never.
 */
export async function ensureOllama(waitMs = 8000): Promise<boolean> {
  if (await ollamaVersion()) return true;
  if (process.env.JARVIS_OLLAMA_START === "off" || config.brain === "mock") return false;
  if (!/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:|$)/.test(base())) return false; // someone else's machine: not ours to start
  if (Date.now() - lastStart < 10 * 60_000) return false;
  lastStart = Date.now();
  try {
    if (process.platform === "darwin" && fs.existsSync("/Applications/Ollama.app")) {
      spawn("/usr/bin/open", ["-gj", "-a", "Ollama"], { stdio: "ignore", detached: true }).unref();
    } else {
      const bin = ["/usr/local/bin/ollama", "/opt/homebrew/bin/ollama", "/usr/bin/ollama"].find((b) => fs.existsSync(b));
      if (!bin) return false;
      spawn(bin, ["serve"], { stdio: "ignore", detached: true }).unref();
    }
  } catch {
    return false;
  }
  const until = Date.now() + waitMs;
  while (Date.now() < until) {
    await new Promise((r) => setTimeout(r, 400));
    if (await ollamaVersion()) return true;
  }
  return false;
}

export type ChatMessage = { role: "system" | "user" | "assistant"; content: string; images?: string[] };

export async function chat(opts: {
  model: string;
  messages: ChatMessage[];
  format?: "json" | Record<string, unknown>;
  temperature?: number;
  maxTokens?: number;
  think?: boolean;
}): Promise<string> {
  // Nothing else keeps the server up any more once memory's vectors come from the native core: start it when asked.
  await ensureOllama();
  const data = await post<{ message: { content: string } }>("/api/chat", {
    model: opts.model,
    messages: opts.messages,
    stream: false,
    think: opts.think ?? false,
    format: opts.format,
    keep_alive: "3m",
    options: {
      temperature: opts.temperature ?? 0.2,
      num_predict: opts.maxTokens ?? 2048,
    },
  });
  return data.message.content;
}
