// Optional Telegram bridge so Jarvis is on Krishna's phone. Long-polling, no library.
// Only the configured chat id is answered; approvals come through as inline buttons.

import fs from "node:fs";
import path from "node:path";
import { runJarvis, type ApprovalRequest } from "./brain.js";
import { config, log, paths, setEnvValue } from "./config.js";
import { answerApproval, waitForApproval } from "./approvals.js";
import { clearSession, currentSession, touchSession } from "./sessions.js";

const api = (method: string) => `https://api.telegram.org/bot${config.telegram.token}/${method}`;

async function call<T>(method: string, body: Record<string, unknown>, timeoutMs = 65_000): Promise<T> {
  const res = await fetch(api(method), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const data = (await res.json()) as { ok: boolean; result: T; description?: string };
  if (!data.ok) throw new Error(`Telegram ${method}: ${data.description ?? res.status}`);
  return data.result;
}

export async function sendTelegram(text: string, chatId = config.telegram.chatId, extra: Record<string, unknown> = {}): Promise<void> {
  if (!config.telegram.token || !chatId) return;
  for (let i = 0; i < text.length; i += 3900) {
    await call("sendMessage", { chat_id: chatId, text: text.slice(i, i + 3900), ...extra }, 20_000);
  }
}

export async function sendApproval(req: Pick<ApprovalRequest, "id" | "summary" | "detail">, chatId = config.telegram.chatId, lead = ""): Promise<void> {
  if (!config.telegram.token || !chatId) return;
  // A parked step ("parked:<id>") is yes or no: "always" isn't offered for money or deleting data.
  const parked = req.id.startsWith("parked:");
  await sendTelegram(`${lead}Okay to ${req.summary}?${req.detail && req.detail !== req.summary ? `\n\n${req.detail.slice(0, 1500)}` : ""}`, chatId, {
    reply_markup: {
      inline_keyboard: [[
        { text: "✅ Yes", callback_data: `ok:${req.id}` },
        ...(parked ? [] : [{ text: "♾ Always", callback_data: `al:${req.id}` }]),
        { text: "❌ No", callback_data: `no:${req.id}` },
      ]],
    },
  });
}

type Update = {
  update_id: number;
  message?: { chat: { id: number }; text?: string; from?: { first_name?: string } };
  callback_query?: { id: string; data?: string; message?: { chat: { id: number }; message_id: number } };
};

export async function startTelegram(): Promise<void> {
  if (!config.telegram.token) return;
  log("telegram: polling");
  let offset = 0;
  // eslint-disable-next-line no-constant-condition
  while (true) {
    let updates: Update[] = [];
    try {
      updates = await call<Update[]>("getUpdates", { offset, timeout: 50, allowed_updates: ["message", "callback_query"] });
    } catch (e) {
      log("telegram poll error", e instanceof Error ? e.message : String(e));
      await new Promise((r) => setTimeout(r, 5000));
      continue;
    }
    for (const u of updates) {
      offset = u.update_id + 1;
      try {
        await handle(u);
      } catch (e) {
        log("telegram handle error", e instanceof Error ? e.message : String(e));
      }
    }
  }
}

async function handle(u: Update): Promise<void> {
  const chatId = String(u.message?.chat.id ?? u.callback_query?.message?.chat.id ?? "");
  if (!chatId) return;
  if (!config.telegram.chatId) {
    // Pairing: the first chat to send the code `jarvis phone <token>` printed becomes his. Nobody else gets answered.
    const codeFile = path.join(paths.home, "telegram.pairing");
    const code = fs.existsSync(codeFile) ? fs.readFileSync(codeFile, "utf8").trim() : "";
    if (code && (u.message?.text ?? "").trim() === code) {
      setEnvValue("TELEGRAM_CHAT_ID", chatId);
      config.telegram.chatId = chatId;
      fs.rmSync(codeFile, { force: true });
      await sendTelegram("Paired. This chat is the only one I answer.", chatId);
      log("telegram: paired");
    } else {
      log("telegram: ignored a message while waiting for the pairing code");
    }
    return;
  }
  if (chatId !== config.telegram.chatId) {
    log(`telegram: ignored message from unknown chat ${chatId}`);
    return;
  }

  if (u.callback_query) {
    const [verb, ...rest] = (u.callback_query.data ?? "").split(":");
    const id = rest.join(":");
    const ok = await answerApproval(id, verb === "al" ? "always" : verb === "ok");
    await call("answerCallbackQuery", { callback_query_id: u.callback_query.id, text: ok ? (verb === "no" ? "Denied" : verb === "al" ? "Approved, won't ask again" : "Approved") : "Expired" }, 10_000);
    return;
  }

  const text = (u.message?.text ?? "").trim();
  if (!text) return;
  if (text === "/new" || text === "/start") {
    clearSession("telegram");
    await sendTelegram(`New thread. What do you need, ${config.address}?`, chatId);
    return;
  }
  await call("sendChatAction", { chat_id: chatId, action: "typing" }, 10_000);
  const prev = currentSession("telegram");
  const result = await runJarvis(text, {
    channel: "telegram",
    sessionId: prev?.id,
    approver: (req, signal) => waitForApproval(req, signal, (r) => void sendApproval(r, chatId)),
  });
  if (result.sessionId) touchSession("telegram", result.sessionId, text);
  await sendTelegram(result.text || "(no reply)", chatId);
}
