// What the parts of the transfers area share.
import { addBusinessDays, GL, isBusinessDay, RuleError, ruleOn, routing } from "@cb/engine";
import type { Cents, Day } from "@cb/engine";
import { loadRules, one } from "../../db.ts";
import { available, getDeposit, mustHave, post } from "../../ledger.ts";
import type { Ctx } from "../../ledger.ts";
import { guard } from "../../registry.ts";
import { coverFromLine } from "../plans/lines.ts";

/** A legal number as it is today. */
export async function rule(c: Ctx, id: string): Promise<number> { return Number(ruleOn(await loadRules(c.q, c.bank.cfg.kind), id, c.bank.cfg.kind, c.day)!.value); }
export const traceOf = (bank: string, n: number): string => bank.slice(0, 8) + String(n % 10_000_000).padStart(7, "0");
/** The full routing number of the bank that made a trace number. */
export const senderOf = (trace: string): string => routing(trace.slice(0, 8));
/** The same day, or the next one that banks work. */
export const runDay = (d: Day): Day => (isBusinessDay(d) ? d : addBusinessDays(d, 1));

/** Does one piece of work, or none of it. A refusal by a rule comes back as text, so that one bad item never stops the others. */
export async function attempt<T>(c: Ctx, work: () => Promise<T>): Promise<{ ok: true; value: T } | { ok: false; why: string }> {
  await c.q.query("savepoint one_item");
  try { const value = await work(); await c.q.query("release savepoint one_item"); return { ok: true, value }; }
  catch (e) { if (!(e instanceof RuleError)) throw e; await c.q.query("rollback to savepoint one_item"); return { ok: false, why: e.message }; }
}

export interface Send { deposit: string; name: string; routing: string; account: string; code: number; amount: Cents; sameDay?: boolean; secc?: string; company?: string; companyId?: string; source?: "person" | "repeat" | "payroll"; ref?: number }
/** Takes the money from the account and puts the transfer in line for the next file. */
export async function makeTransfer(c: Ctx, x: Send): Promise<{ entry: number; transfer: number }> {
  let d = await getDeposit(c, x.deposit);
  // A repeat payment or a pay list that runs at night is covered by the overdraft line first.
  const fromLine = (x.source === "repeat" || x.source === "payroll") && available(d) < x.amount ? await coverFromLine(c, d.id, x.amount) : 0;
  if (fromLine) d = await getDeposit(c, x.deposit);
  mustHave(d, x.amount);
  await guard(c, { what: "payee", name: x.name, amount: x.amount, kind: "transfer-out", customer: d.customer, routing: x.routing, account: x.account });
  const entry = await post(c, { kind: "transfer-out", memo: `Transfer to ${x.name}`, customer: d.customer }, [[d.id, x.amount], [GL.transfersOut, -x.amount]]);
  const t = await one<{ id: number }>(c.q, "insert into transfer (deposit, name, routing, account, code, amount, same_day, secc, company, company_id, source, ref, from_line) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) returning id",
    [d.id, x.name, x.routing, x.account, x.code, x.amount, x.sameDay ?? false, x.secc ?? "PPD", x.company ?? null, x.companyId ?? null, x.source ?? "person", x.ref ?? null, fromLine]);
  return { entry, transfer: t!.id };
}
