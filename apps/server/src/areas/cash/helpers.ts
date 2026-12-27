// Pieces that the cash area shares: bill and coin counts, receipts, branches and limits.
import { RuleError } from "@cb/engine";
import type { Cents, Day } from "@cb/engine";
import { z } from "zod";
import { one, many } from "../../db.ts";
import type { Q } from "../../db.ts";
import type { Ctx } from "../../ledger.ts";

/** Bill and coin sizes in cents. The screen shows them as dollars and cents. */
export const DENOMS = [10000, 5000, 2000, 1000, 500, 200, 100, 50, 25, 10, 5, 1] as const;
export const countsInput = z.record(z.string().regex(/^\d+$/, "A bill or coin size is a number of cents."), z.number().int().min(0).max(10_000_000));
export const holdRow = z.object({ on: z.string(), amount: z.number().int() });
export const holdsInput = z.array(holdRow).default([]);

export function countOf(counts: Record<string, number>): { total: Cents; counts: Record<string, number> } {
  let total = 0;
  const out: Record<string, number> = {};
  for (const [k, n] of Object.entries(counts)) {
    const d = Number(k);
    if (!(DENOMS as readonly number[]).includes(d)) throw new RuleError(`${k} is not a bill or coin size in cents.`);
    if (!Number.isInteger(n) || n < 0) throw new RuleError("Each count must be a whole number, zero or more.");
    if (n > 0) { out[String(d)] = n; total += d * n; }
  }
  return { total, counts: out };
}
/** The total alone, for checks that run before a command's savepoint. Bad counts give null there. */
export function totalOf(counts: Record<string, number>): Cents | null {
  try { return countOf(counts).total; } catch { return null; }
}
/** A count that adds up to an exact amount, using the largest bills and coins first. */
export function greedyCounts(cents: Cents): Record<string, number> {
  const out: Record<string, number> = {};
  let left = Math.max(0, cents);
  for (const d of DENOMS) { const n = Math.floor(left / d); if (n > 0) { out[String(d)] = n; left -= n * d; } }
  return out;
}

/** Who said yes to this command, if a second person did. */
export async function approver(c: Ctx): Promise<string | null> {
  if (!c.command) return null;
  return (await one<{ decided_by: string | null }>(c.q, "select decided_by from command where key = $1", [c.command]))?.decided_by ?? null;
}
/** A new customer belongs to the branch of the person who adds them, or to the first branch when that person has none. */
export const giveHome = (q: Q, customer: string, staff: string): Promise<unknown> => q.query("insert into customer_branch (customer, branch) select $1, b from coalesce((select branch from staff_branch where staff = $2), (select id from branch order by id limit 1)) b where b is not null on conflict (customer) do nothing", [customer, staff]);
export async function branchOf(c: Ctx, staff: string): Promise<string | null> {
  const own = await one<{ branch: string }>(c.q, "select branch from staff_branch where staff = $1", [staff]);
  if (own) return own.branch;
  return (await one<{ id: string }>(c.q, "select id from branch order by id limit 1"))?.id ?? null;
}
export async function setting(c: Ctx, name: string, fallback: Cents): Promise<Cents> {
  const r = await one<{ cents: Cents }>(c.q, "select cents from cash_setting where name = $1", [name]);
  return r?.cents ?? fallback;
}
export const last4Of = (number: string): string => number.slice(-4);
export async function accountNumber(q: Q, deposit: string): Promise<{ number: string; customer: string } | null> {
  return (await one<{ number: string; customer: string }>(q, "select number, customer from deposit where id = $1", [deposit])) ?? null;
}
export async function activeHolds(q: Q, deposits: string[], day: Day): Promise<{ on: Day; amount: Cents; last4?: string }[]> {
  if (!deposits.length) return [];
  return many<{ on: Day; amount: Cents; last4?: string }>(q, `select h.until as "on", sum(h.amount)::bigint amount, right(d.number, 4) last4
    from hold h join deposit d on d.id = h.deposit where h.deposit = any($1) and h.until > $2 group by h.until, right(d.number, 4) order by h.until, last4`, [deposits, day]);
}

export interface ReceiptInput {
  what: string;
  amount: Cents;
  kind?: string | null;
  deposit?: string | null;
  from?: string | null;
  loan?: string | null;
  customer?: string | null;
  holds?: { on: Day; amount: Cents }[] | null;
  lines?: object[] | null;
  /** Other accounts that the money went to. */
  also?: string[];
}
/** Writes the receipt that a customer gets after a window action. A visit makes its own single receipt. */
export async function windowReceipt(c: Ctx, r: ReceiptInput): Promise<number | null> {
  if (c.command) {
    const t = await one<{ type: string }>(c.q, "select type from command where key = $1", [c.command]);
    if (t?.type === "visit.do") return null;
  }
  let deposit = r.deposit ?? null, customer = r.customer ?? null, last4: string | null = null;
  if (!deposit && r.from && r.from.startsWith("A-")) deposit = r.from;
  if (deposit) {
    const a = await accountNumber(c.q, deposit);
    if (a) { last4 = last4Of(a.number); customer ??= a.customer; }
  }
  if (!customer && r.loan) customer = (await one<{ customer: string }>(c.q, "select customer from loan where id = $1", [r.loan]))?.customer ?? null;
  const holds = r.holds ?? (deposit ? await activeHolds(c.q, [deposit], c.day) : []);
  const branch = await branchOf(c, c.staff);
  const id = await one<{ id: number }>(c.q, "insert into receipt (day, branch, teller, customer, last4, amount, holds, what, kind, lines, command, accounts) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) returning id",
    [c.day, branch, c.staff, customer, last4, r.amount, JSON.stringify(holds.map((h) => ({ on: h.on, amount: h.amount }))), r.what, r.kind ?? null, r.lines ? JSON.stringify(r.lines) : null, c.command, [deposit, r.loan, ...(r.also ?? [])].filter((x) => !!x)]);
  return id?.id ?? null;
}

/** Writes one bank check for another area. The caller has posted `amount` to GL.bankChecks in `entry`. Every check must come through here, or the proof of the bank checks fails. */
export async function writeBankCheck(c: Ctx, x: { amount: Cents; payee: string; entry: number; about: string; customer?: string | null; payer?: string; from?: string | null }): Promise<string> {
  const number = String((await one<{ n: number }>(c.q, "select nextval('bank_check_no') n"))!.n), name = x.payer ?? (x.customer ? (await one<{ name: string }>(c.q, "select name from customer where id = $1", [x.customer]))?.name : null) ?? c.bank.cfg.name;
  await c.q.query("insert into bank_check (number, kind, day, branch, teller, amount, payee, buyer, buyer_name, from_account, sale_entry, made_for) values ($1,'bank_check',$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)",
    [number, c.day, await branchOf(c, c.staff), c.staff, x.amount, x.payee, x.customer ?? null, name, x.from ?? null, x.entry, x.about]);
  return number;
}
