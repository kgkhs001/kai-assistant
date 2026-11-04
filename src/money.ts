// Money watch: is the money arriving, and is anything about to bounce? Three sources, none of which can move a cent:
//   - Stripe, through a restricted read-only key: balance, payouts, failed subscriptions, overdue invoices, disputes.
//   - Kanha's own tables: subscriptions and invoices as the app sees them (works without the Stripe key).
//   - A small ledger (money.json) for what doesn't live in Stripe: client retainers, bills, anything he tells Kai about.

import crypto from "node:crypto";
import fs from "node:fs";
import { companies } from "./companies.js";
import { config, paths } from "./config.js";
import { stripeGet, supabaseSelect } from "./sources.js";

export type Finding = { level: "ok" | "warn" | "bad"; text: string };

export type LedgerItem = {
  id: string;
  label: string;
  kind: "income" | "bill";
  amountCents?: number;
  cadence: "once" | "weekly" | "monthly" | "yearly";
  /** Next due date, YYYY-MM-DD. */
  nextDue: string;
  company?: string;
  lastPaidOn?: string;
};
type Ledger = { items: LedgerItem[] };

export const usd = (cents: number, currency = "usd") => new Intl.NumberFormat("en-US", { style: "currency", currency: currency.toUpperCase() }).format(cents / 100);
const today = (d = new Date()) => d.toLocaleDateString("en-CA", { timeZone: config.timezone });
const dayDiff = (from: string, to: string) => Math.round((Date.parse(`${to}T12:00:00Z`) - Date.parse(`${from}T12:00:00Z`)) / 86_400_000);

export function readLedger(): Ledger {
  try {
    return JSON.parse(fs.readFileSync(paths.money, "utf8")) as Ledger;
  } catch {
    return { items: [] };
  }
}

function writeLedger(l: Ledger): void {
  fs.writeFileSync(paths.money, JSON.stringify(l, null, 2), { mode: 0o600 });
}

export function addExpected(item: Omit<LedgerItem, "id">): LedgerItem {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(item.nextDue)) throw new Error("The due date has to be YYYY-MM-DD.");
  const l = readLedger();
  const saved = { ...item, id: crypto.randomBytes(3).toString("hex") };
  l.items.push(saved);
  writeLedger(l);
  return saved;
}

/** One month, week or year later, keeping the day of the month where the month has one. */
export function advance(date: string, cadence: LedgerItem["cadence"]): string {
  const [y, m, d] = date.split("-").map(Number);
  if (cadence === "weekly") return new Date(Date.UTC(y, m - 1, d + 7)).toISOString().slice(0, 10);
  if (cadence === "yearly") return `${y + 1}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
  const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m, Math.min(d, last))).toISOString().slice(0, 10);
}

/** It arrived, or he paid it. Recurring items roll to their next date; a one-off is removed. */
export function markPaid(query: string, on = today()): string {
  const l = readLedger();
  const q = query.trim().toLowerCase();
  const item = l.items.find((x) => x.id === q) ?? l.items.find((x) => x.label.toLowerCase().includes(q));
  if (!item) throw new Error(`Nothing on the ledger matches "${query}".`);
  item.lastPaidOn = on;
  if (item.cadence === "once") l.items = l.items.filter((x) => x !== item);
  else item.nextDue = advance(item.nextDue, item.cadence);
  writeLedger(l);
  return item.cadence === "once" ? `${item.label}: closed.` : `${item.label}: next due ${item.nextDue}.`;
}

/** What's late or coming due. Income gets three days' grace before it counts as late. */
export function ledgerFindings(items: LedgerItem[], now = today()): Finding[] {
  const out: Finding[] = [];
  for (const i of items) {
    const days = dayDiff(now, i.nextDue);
    const amount = i.amountCents ? `${usd(i.amountCents)} ` : "";
    if (i.kind === "income") {
      if (days < -3) out.push({ level: "bad", text: `${amount}from ${i.label} is ${-days} days late` });
      else if (days < 0) out.push({ level: "warn", text: `${amount}from ${i.label} was due ${-days}d ago` });
    } else if (days < 0) out.push({ level: "bad", text: `${amount}bill ${i.label} is ${-days} days overdue` });
    else if (days <= 5) out.push({ level: "warn", text: `${amount}bill ${i.label} due in ${days}d` });
  }
  return out;
}

type Payout = { id: string; amount: number; currency: string; status: string; arrival_date: number; failure_message?: string | null };
type StripeSub = { id: string; status: string; customer: string; latest_invoice?: string };
type StripeInvoice = { id: string; amount_due: number; currency: string; due_date?: number | null; attempt_count: number; customer_name?: string | null; customer_email?: string | null; created: number };
type Dispute = { id: string; amount: number; currency: string; status: string; reason?: string; evidence_details?: { due_by?: number } };
type Balance = { available: { amount: number; currency: string }[]; pending: { amount: number; currency: string }[] };

/** Payouts: anything failed, or still not paid a full day after the date it was supposed to land. */
export function payoutFindings(payouts: Payout[], nowMs = Date.now()): Finding[] {
  const out: Finding[] = [];
  for (const p of payouts) {
    if (p.status === "failed") out.push({ level: "bad", text: `Payout of ${usd(p.amount, p.currency)} failed${p.failure_message ? `: ${p.failure_message}` : ""}` });
    else if (["pending", "in_transit"].includes(p.status) && p.arrival_date * 1000 + 86_400_000 < nowMs) {
      out.push({ level: "bad", text: `Payout of ${usd(p.amount, p.currency)} is late, was due ${new Date(p.arrival_date * 1000).toISOString().slice(0, 10)}` });
    }
  }
  return out;
}

export type MoneyReport = { at: string; lines: string[]; findings: Finding[]; connected: { stripe: boolean; kanha: boolean } };

export async function moneyReport(): Promise<MoneyReport> {
  const findings: Finding[] = [];
  const lines: string[] = [];
  const connected = { stripe: false, kanha: false };

  if (config.stripeReadKey) {
    try {
      const bal = await stripeGet<Balance>("balance");
      connected.stripe = true;
      const sum = (rows: { amount: number; currency: string }[]) => rows.map((r) => usd(r.amount, r.currency)).join(" + ") || "$0.00";
      lines.push(`Stripe: ${sum(bal.available)} available, ${sum(bal.pending)} pending.`);
      const payouts = (await stripeGet<{ data: Payout[] }>("payouts", { limit: "10" })).data;
      findings.push(...payoutFindings(payouts));
      const next = payouts.find((p) => ["pending", "in_transit"].includes(p.status));
      const last = payouts.find((p) => p.status === "paid");
      if (next) lines.push(`Next payout ${usd(next.amount, next.currency)}, ${new Date(next.arrival_date * 1000).toISOString().slice(0, 10)}.`);
      else if (last) lines.push(`Last payout ${usd(last.amount, last.currency)}, ${new Date(last.arrival_date * 1000).toISOString().slice(0, 10)}.`);
      for (const status of ["past_due", "unpaid"]) {
        const subs = (await stripeGet<{ data: StripeSub[] }>("subscriptions", { status, limit: "50" })).data;
        if (subs.length) findings.push({ level: "bad", text: `${subs.length} subscription${subs.length > 1 ? "s" : ""} ${status.replace("_", " ")}` });
      }
      const open = (await stripeGet<{ data: StripeInvoice[] }>("invoices", { status: "open", limit: "50" })).data;
      const overdue = open.filter((i) => i.attempt_count > 0 || (i.due_date && i.due_date * 1000 < Date.now()));
      if (overdue.length) findings.push({ level: "warn", text: `${overdue.length} invoice${overdue.length > 1 ? "s" : ""} overdue, ${usd(overdue.reduce((n, i) => n + i.amount_due, 0))}` });
      const disputes = (await stripeGet<{ data: Dispute[] }>("disputes", { limit: "20" })).data.filter((d) => /needs_response|warning_needs_response/.test(d.status));
      for (const d of disputes) {
        const due = d.evidence_details?.due_by ? new Date(d.evidence_details.due_by * 1000).toISOString().slice(0, 10) : "soon";
        findings.push({ level: "bad", text: `Dispute for ${usd(d.amount, d.currency)} needs a response by ${due}` });
      }
    } catch (e) {
      findings.push({ level: "warn", text: `Couldn't read Stripe: ${e instanceof Error ? e.message : String(e)}` });
    }
  }

  const kanha = companies().find((c) => c.supabase?.supportTables);
  if (kanha) {
    try {
      const subs = await supabaseSelect<{ status: string; plan: string; currentPeriodEnd?: string; organization?: { name?: string } }>(kanha, "Subscription", "select=status,plan,currentPeriodEnd,organization:Organization(name)");
      connected.kanha = true;
      const paying = subs.filter((s) => s.status === "ACTIVE").length;
      lines.push(`Kanha: ${paying} active subscription${paying === 1 ? "" : "s"} of ${subs.length}.`);
      for (const s of subs) {
        if (["PAST_DUE", "UNPAID", "INCOMPLETE"].includes(s.status)) findings.push({ level: "bad", text: `${s.organization?.name ?? "A hotel"} is ${s.status.toLowerCase().replace("_", " ")} on Kanha` });
      }
      const invoices = await supabaseSelect<{ amountDueCents: number; attemptCount: number; organization?: { name?: string } }>(kanha, "SubscriptionInvoice", "select=amountDueCents,attemptCount,organization:Organization(name)&status=eq.open&attemptCount=gt.0");
      for (const i of invoices) findings.push({ level: "warn", text: `${i.organization?.name ?? "A hotel"} owes ${usd(i.amountDueCents)} on Kanha, ${i.attemptCount} failed attempt${i.attemptCount === 1 ? "" : "s"}` });
    } catch (e) {
      findings.push({ level: "warn", text: `Couldn't read Kanha's billing: ${e instanceof Error ? e.message : String(e)}` });
    }
  }

  findings.push(...ledgerFindings(readLedger().items));
  return { at: new Date().toISOString(), lines, findings, connected };
}

export function moneyText(r: MoneyReport): string {
  const parts = [...r.lines, ...r.findings.map((f) => `${f.level === "bad" ? "LATE/BAD" : "Watch"}: ${f.text}`)];
  const items = readLedger().items;
  if (items.length) parts.push(`Ledger: ${items.map((i) => `${i.label} (${i.kind}${i.amountCents ? `, ${usd(i.amountCents)}` : ""}, due ${i.nextDue})`).join("; ")}`);
  if (!r.connected.stripe) parts.push("Stripe live data isn't connected yet (STRIPE_READ_KEY).");
  return parts.join("\n") || "Nothing to report.";
}
