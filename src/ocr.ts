// Documents → text/JSON with the local OCR model. PDFs are rasterized (first page) with sips on macOS.

import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { config } from "./config.js";
import { chat } from "./ollama.js";

const run = promisify(execFile);

async function toPngBase64(file: string): Promise<string> {
  const ext = path.extname(file).toLowerCase();
  if ([".png", ".jpg", ".jpeg", ".gif", ".webp"].includes(ext)) {
    return fs.readFileSync(file).toString("base64");
  }
  if ([".pdf", ".heic", ".tiff", ".tif", ".bmp"].includes(ext)) {
    if (process.platform !== "darwin") throw new Error("Converting this format needs macOS (sips).");
    const out = path.join(os.tmpdir(), `jarvis-ocr-${Date.now()}.png`);
    await run("sips", ["-s", "format", "png", "--resampleWidth", "1600", file, "--out", out], { timeout: 60_000 });
    try {
      return fs.readFileSync(out).toString("base64");
    } finally {
      fs.rm(out, { force: true }, () => {});
    }
  }
  throw new Error(`Unsupported file type: ${ext || "(none)"}`);
}

export type OcrMode = "text" | "table" | "json";

export async function ocrDocument(file: string, mode: OcrMode = "text", schema?: Record<string, unknown>): Promise<string> {
  if (!fs.existsSync(file)) throw new Error(`File not found: ${file}`);
  const image = await toPngBase64(file);
  let prompt = "Text Recognition:";
  if (mode === "table") prompt = "Table Recognition:";
  if (mode === "json") {
    prompt =
      "Extract the information in this document as JSON" +
      (schema ? ` matching this schema exactly: ${JSON.stringify(schema)}` : ": include vendor, date, document number, line items (description, qty, unit price, amount) and total") +
      ". Output only JSON.";
  }
  const out = await chat({
    model: config.ollama.ocrModel,
    messages: [{ role: "user", content: prompt, images: [image] }],
    format: mode === "json" ? (schema ?? "json") : undefined,
    temperature: 0.1,
    maxTokens: 4096,
  });
  return out.trim();
}

/** Run a prompt through the small local model: private, offline, free. */
export async function localLlm(prompt: string, system?: string): Promise<string> {
  const messages: { role: "system" | "user"; content: string }[] = [];
  if (system) messages.push({ role: "system", content: system });
  messages.push({ role: "user", content: prompt });
  return (await chat({ model: config.ollama.localModel, messages, temperature: 0.3, maxTokens: 1500 })).trim();
}
