// I9: help for a borrower in trouble. The engine cannot change the terms of a loan, so a new loan
// with the new terms pays off the old one. Interest and fees move between the loans, and any part
// forgiven goes to losses. The old loan is paid in full and the new loan takes its place.
import { addDays, addMonths, dayOfMonth, daysBetween, GL, openLoan, pay, payoff, RuleError, schedule, usd } from "@cb/engine";
import type { Cents, Day, LoanTerms } from "@cb/engine";
import { z } from "zod";
import { def, id, LENDERS, money, rate as rateSchema, text } from "../../define.ts";
import { addLetter } from "../../shared.ts";
import { many, one } from "../../db.ts";
import type { Q } from "../../db.ts";
import type { Ctx } from "../../ledger.ts";
import { post } from "../../ledger.ts";
import { activeLoan, addEvent, firstDueFor, LOAN, moveLoan } from "../../loans.ts";
import type { LoanRow } from "../../loans.ts";
import { aprOf, nextNo, no } from "../../work.ts";
import type { Report } from "../../reports.ts";

export interface TermChange { rate?: string; extendMonths?: number; skipPayments?: number; forgive?: Cents; note?: string }
export interface TermResult { loan: string; newLoan: string; principal: Cents; forgiven: Cents; rate: string; firstDue: Day; count: number; monthly: Cents }

const helpText = (before: string, after: string, extend: number, skip: number, forgive: Cents): string => {
  const parts: string[] = [];
  if (Number(before) !== Number(after)) parts.push(`rate from ${before}% to ${after}%`);
  if (extend > 0) parts.push(`${extend} more monthly payments`);
  if (skip > 0) parts.push(`${skip} skipped payments added at the end`);
  if (forgive > 0) parts.push(`${usd(forgive)} forgiven`);
  return parts.join(", ");
};

/**
 * The one step for new terms. If the engine later gets its own `terms` event, this function
 * is the only place that changes.
 */
export async function newTerms(c: Ctx, loan: string, change: TermChange): Promise<TermResult> {
  const l = await activeLoan(c, loan);
  if (l.status !== "active") throw new RuleError("Only an active loan can get new terms.");
  if (l.weights.length > 1) throw new RuleError("This loan has partner lenders. A change of terms needs each partner to agree first.");
  const s = l.state, oldPayoff = payoff(s);
  const rate = change.rate ?? s.rate, extend = change.extendMonths ?? 0, skip = change.skipPayments ?? 0, forgive = change.forgive ?? 0;
  if (change.rate !== undefined && Number(change.rate) >= Number(s.rate)) throw new RuleError("A lower rate must be less than the current rate.");
  if (change.rate !== undefined && !(Number(change.rate) >= 0 && Number(change.rate) < 100)) throw new RuleError("The rate must be from 0 to 100 percent.");
  if (!(extend > 0 || skip > 0 || forgive > 0 || Number(rate) !== Number(s.rate))) throw new RuleError("Choose at least one change: a lower rate, more time, skipped payments, or part forgiven.");
  if (forgive >= oldPayoff) throw new RuleError("You cannot forgive the whole loan here. Write it off instead.");
  if (extend > 120) throw new RuleError("A change can add at most 120 monthly payments.");
  if (skip > 12) throw new RuleError("A change can skip at most 12 payments.");
  const dueDay = l.terms.dueDay ?? dayOfMonth(l.terms.firstDue);
  const unpaid = s.owed.filter((o) => o.amount > o.paid);
  const remaining = Math.max(1, unpaid.length);
  const future = unpaid.find((o) => o.due >= c.day)?.due;
  const base = future && future > c.day ? future : firstDueFor(c.day, dueDay);
  const firstDue = skip > 0 ? addMonths(base, skip, dueDay) : base;
  const terms: LoanTerms = { ...l.terms, principal: oldPayoff - forgive, rate, start: c.day, firstDue, count: remaining + extend, dueDay };
  const newId = no(await nextNo(c, "loan_no"), "L", 4);
  const apr = aprOf(terms, 0);
  await c.q.query("insert into acct (id, gl) values ($1,$2)", [newId, GL.loans]);
  await c.q.query("insert into loan (id, customer, purpose, status, terms, apr, fee, autopay, asked_by, asked, own_part, weights, checks) values ($1,$2,$3,'approved',$4,$5,0,$6,$7,$8,$9,$10,$11)",
    [newId, l.customer, l.purpose, terms, apr, l.autopay, c.staff, c.day, terms.principal, JSON.stringify([terms.principal]), l.checks ? JSON.stringify(l.checks) : null]);
  const newRow: LoanRow = { id: newId, customer: l.customer, purpose: l.purpose, status: "approved", terms, state: null, apr, fee: 0, autopay: l.autopay, asked_by: c.staff, asked: c.day, own_part: terms.principal, weights: [terms.principal], checks: l.checks, borrower: l.borrower };
  // The new loan opens with our Fed account as the cash side; then the old loan is paid off from it.
  await moveLoan(c, newRow, openLoan(terms), GL.fed, { kind: "loan-help", memo: `New loan ${newId} with new terms pays off loan ${l.id}` });
  const paidState = pay(s, l.terms, oldPayoff);
  const entryOld = await moveLoan(c, l, paidState, GL.fed, { kind: "loan-help", memo: `Loan ${l.id} paid off by loan ${newId} with new terms` });
  await addEvent(c, l.id, { type: "pay", day: c.day, amount: oldPayoff }, GL.fed, entryOld);
  // An open escrow account follows the loan to its new number.
  await c.q.query("update escrow set loan = $2 where loan = $1 and status = 'open'", [l.id, newId]);
  // The Fed account now holds exactly the forgiven part. Move it to losses, so the Fed account is even again.
  if (forgive > 0) await post(c, { kind: "loan-help", memo: `Part forgiven on loan ${l.id} (new loan ${newId})`, customer: l.customer }, [[GL.coLoss, forgive], [GL.fed, -forgive]]);
  await c.q.query("insert into loan_help (old_loan, new_loan, customer, day, rate_before, rate_after, extend_months, skip_payments, forgiven, note, by) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)",
    [l.id, newId, l.customer, c.day, s.rate, rate, extend, skip, forgive, change.note ?? null, c.staff]);
  const monthly = schedule(terms).payment;
  const what = helpText(s.rate, rate, extend, skip, forgive);
  await addLetter(c, { customer: l.customer, about: newId, kind: "help", title: `New terms for loan ${l.id}, now loan ${newId}`, body: [
    `${c.bank.cfg.name}`,
    `We changed the terms of loan ${l.id} for ${l.borrower}. The new loan is ${newId}. On ${c.day}, ${newId} paid off all of loan ${l.id}.`,
    `Changes: ${what}.`,
    `New balance: ${usd(terms.principal)}. New rate: ${Number(rate).toFixed(2)}% a year. First payment of ${usd(monthly)} is due on ${firstDue}. There are ${terms.count} monthly payments.`,
    forgive > 0 ? `We forgave ${usd(forgive)} of what you owed.` : "No part of what you owed was forgiven.",
    "If you have questions, call us or write to us.",
  ] });
  return { loan: l.id, newLoan: newId, principal: terms.principal, forgiven: forgive, rate, firstDue, count: terms.count, monthly };
}

export const helpCommands = {
  "help.terms": def({
    title: "Give a borrower in trouble new terms", who: LENDERS,
    input: z.strictObject({ loan: id, rate: rateSchema.optional(), extendMonths: z.number().int().min(0).max(120).optional(), skipPayments: z.number().int().min(0).max(12).optional(), forgive: money.optional(), note: text.optional() }),
    second: () => "A change of loan terms needs a second person.",
    run: async (c, x) => newTerms(c, x.loan, x),
  }),
};

/** The examiner report: each change of terms since 2023 (ASU 2022-02) and how the loan paid for 12 months. */
export async function helpWatch(q: Q, _bank: unknown, from: Day, to: Day): Promise<Report> {
  const day = (await one<{ day: Day }>(q, "select day from bank_day"))!.day;
  const rows = await many<{ old_loan: string; new_loan: string; borrower: string; day: Day; rate_before: string; rate_after: string; extend_months: number; skip_payments: number; forgiven: Cents }>(q, `select h.old_loan, h.new_loan, c.name borrower, h.day, h.rate_before, h.rate_after, h.extend_months, h.skip_payments, h.forgiven
    from loan_help h join customer c on c.id = h.customer where h.day between $1 and $2 order by h.day, h.id`, [from, to]);
  const heads = ["Old loan", "New loan", "Borrower", "Day", "Change", "$Forgiven", "M1", "M2", "M3", "M4", "M5", "M6", "M7", "M8", "M9", "M10", "M11", "M12"];
  const out: Report["rows"] = [];
  for (const h of rows) {
    const l = await one<LoanRow>(q, `${LOAN} where l.id = $1`, [h.new_loan]);
    const statuses: string[] = [];
    for (let m = 0; m < 12; m++) {
      const start = addMonths(h.day, m), end = addDays(addMonths(h.day, m + 1), -1);
      const bills = l?.state ? l.state.owed.filter((o) => o.due >= start && o.due <= end) : [];
      if (!bills.length) { statuses.push("-"); continue; }
      if (l!.status === "lost") { statuses.push("Written off"); continue; }
      if (bills.every((o) => o.paid >= o.amount)) { statuses.push("Paid"); continue; }
      const first = bills.filter((o) => o.paid < o.amount).sort((a, b) => a.due.localeCompare(b.due))[0]!;
      statuses.push(day <= first.due ? "Due" : `Late ${daysBetween(first.due, day)}d`);
    }
    out.push([h.old_loan, h.new_loan, h.borrower, h.day, helpText(h.rate_before, h.rate_after, h.extend_months, h.skip_payments, h.forgiven), h.forgiven, ...statuses]);
  }
  return { title: "Modifications to borrowers in financial trouble", note: "ASU 2022-02 (since 2023): a loan changed for a borrower in financial trouble keeps this mark. M1 is the month of the change. Each month shows Paid, Due, Late with days, or Written off. The full terms are in the change letter.", heads, rows: out };
}

export { helpText };
