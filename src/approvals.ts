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
  /** Called when nobody answered in time (as opposed to him saying no). */
  onTimeout?: () => void,
): Promise<ApprovalAnswer> {
  return new Promise((resolve) => {
    const finish = (answer: ApprovalAnswer) => {
      const p = pending.get(req.id);
      if (!p) return;
      clearTimeout(p.timer);
      pending.delete(req.id);
      resolve(answer);
    };
    const timer = setTimeout(() => {
      onTimeout?.();
      finish(false);
    }, timeoutMs);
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

// ---------------------------------------------------------------- parked steps, and yeses only he can give

let parkedHandler: ((id: string, yes: boolean) => Promise<string>) | null = null;
/** tasks.ts answers parked steps; it registers here so the web app, the phone and the voice app can all reach it. */
export function onParkedAnswer(fn: (id: string, yes: boolean) => Promise<string>): void {
  parkedHandler = fn;
}

/** An answer from a person (a button on the board or the phone, a spoken yes): for a live approval, or a parked step ("parked:<id>"). */
export async function answerApproval(id: string, answer: ApprovalAnswer): Promise<boolean> {
  if (id.startsWith("parked:")) {
    if (!parkedHandler) return false;
    try {
      await parkedHandler(id.slice(7), Boolean(answer));
      return true;
    } catch {
      return false;
    }
  }
  return resolveApproval(id, answer);
}

/**
 * A yes that came from him through the approver, for a tool that checks again before it acts (applying a self-repair
 * that changes permission code, okaying a parked money step). One use, and it expires in two minutes.
 */
const yeses = new Map<string, number>();
export function grantOnce(key: string): void {
  yeses.set(key, Date.now() + 120_000);
}
export function takeGrant(key: string): boolean {
  const until = yeses.get(key);
  yeses.delete(key);
  return Boolean(until && until > Date.now());
}
