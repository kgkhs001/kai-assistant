// Actions waiting for his okay: from a chat in the web app, the voice app, Telegram, or a background task.
// Whoever asked waits here; /api/approve (or the Telegram button, or a voice answer) resolves it.

import type { ApprovalAnswer, ApprovalRequest } from "./brain.js";
import { config } from "./config.js";

type Pending = { req: ApprovalRequest; resolve: (answer: ApprovalAnswer) => void; timer: NodeJS.Timeout };
const pending = new Map<string, Pending>();

/** Register an approval and wait for an answer (or the timeout, or the request being cancelled: both mean no). */
export function waitForApproval(
  req: ApprovalRequest,
  signal: AbortSignal,
  notify?: (req: ApprovalRequest) => void,
  timeoutMs = config.approvalTimeoutMs,
): Promise<ApprovalAnswer> {
  return new Promise((resolve) => {
    const finish = (answer: ApprovalAnswer) => {
      const p = pending.get(req.id);
      if (!p) return;
      clearTimeout(p.timer);
      pending.delete(req.id);
      resolve(answer);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    pending.set(req.id, { req, resolve: finish, timer });
    signal.addEventListener("abort", () => finish(false), { once: true });
    notify?.(req);
  });
}

export function resolveApproval(id: string, answer: ApprovalAnswer): boolean {
  const p = pending.get(id);
  if (!p) return false;
  p.resolve(answer);
  return true;
}

export function pendingApprovals(): ApprovalRequest[] {
  return [...pending.values()].map((p) => p.req);
}
