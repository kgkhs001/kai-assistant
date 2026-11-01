// Thin client for the local Ollama server (embeddings, OCR, private summaries).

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

export async function embed(texts: string[], model = config.ollama.embedModel): Promise<number[][]> {
  const data = await post<{ embeddings: number[][] }>("/api/embed", { model, input: texts }, 120_000);
  return data.embeddings;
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
