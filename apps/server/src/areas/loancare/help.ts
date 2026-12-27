// I9: help for a borrower in trouble. The engine cannot change the terms of a loan in place, so a new loan
// with the new terms pays off the old one. The payoff is a `new-terms` event (not a cash payment), so it
// cannot be undone by half, it is not reported as interest paid, and it does not count as income on a
// stopped loan. The new loan keeps the stopped mark until the bank calls loan.resume.
import { addDays, addMonths, advance, apply, dayOfMonth, daysBetween, GL, interestDue, openLoan, payoff, RuleError, schedule, usd } from "@cb/engine";
import type { Cents, Day, LoanEvent, LoanTerms } from "@cb/engine";
import { z } from "zod";
import { def, id, LENDERS, money, rate as rateSchema, text } from "../../define.ts";
import { addTask } from "../../shared.ts";
import { langOf, write } from "../letters/core.ts";
import { many, one } from "../../db.ts";
import type { Q } from "../../db.ts";
import type { Ctx } from "../../ledger.ts";
import { post } from "../../ledger.ts";
import { activeLoan, addEvent, firstDueFor, LOAN, moveLoan } from "../../loans.ts";
import type { LoanRow } from "../../loans.ts";
import { aprOf, nextNo, no } from "../../work.ts";
import type { Report } from "../../reports.ts";
import { borrower, capRate, mustKeepCap } from "../origination/core.ts";
import { writeNote } from "../origination/papers.ts";
import { loanEvents } from "./bills.ts";

export interface TermChange { rate?: string; extendMonths?: number; skipPayments?: number; forgive?: Cents; note?: string }
export interface TermResult { loan: string; newLoan: string; principal: Cents; forgiven: Cents; rate: string; firstDue: Day; count: number; monthly: Cents }

/** The same changes in Spanish, for the letter. */
const helpTextEs = (before: string, after: string, extend: number, skip: number, forgive: Cents): string => {
  const parts: string[] = [];
  if (Number(before) !== Number(after)) parts.push(`tasa de ${before}% a ${after}%`);
  if (extend > 0) parts.push(`${extend} pagos mensuales más`);
  if (skip > 0) parts.push(`${skip} pagos saltados añadidos al final`);
  if (forgive > 0) parts.push(`${usd(forgive)} perdonados`);
  return parts.join(", ");
};

const helpText = (before: string, after: string, extend: number, skip: number, forgive: Cents): string => {
  const parts: string[] = [];
  if (Number(before) !== Number(after)) parts.push(`rate from ${before}% to ${after}%`);
  if (extend > 0) parts.push(`${extend} more monthly payments`);
  if (skip > 0) parts.push(`${skip} skipped payments added at the end`);
  if (forgive > 0) parts.push(`${usd(forgive)} forgiven`);
  return parts.join(", ");
};

/**
 * The one step for new terms. The area `plans` has no event that re-spreads a term loan in place, so the
 * old loan is paid off by a new loan with one `new-terms` event. This is the only place that changes terms.
 */
export async function newTerms(c: Ctx, loan: string, change: TermChange): Promise<TermResult> {
  const l = await activeLoan(c, loan);
  if (l.status !== "active") throw new RuleError("Only an active loan can get new terms.");
  if (l.weights.length > 1) throw new RuleError("This loan has partner lenders. A change of terms needs each partner to agree first.");
  const s = l.state, oldPayoff = payoff(s), accrued = interestDue(s), wasStopped = s.stopped;
  const rate = await capRate(c, l.id, change.rate ?? s.rate), extend = change.extendMonths ?? 0, skip = change.skipPayments ?? 0, forgive = change.forgive ?? 0;
  if (change.rate !== undefined) await mustKeepCap(c, l.id, change.rate);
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
  // The new loan stays at the branch of the old one.
  await c.q.query("insert into loan_branch select $2, branch from loan_branch where acct = $1 on conflict (acct) do update set branch = excluded.branch", [l.id, newId]);
  const newRow: LoanRow = { id: newId, customer: l.customer, purpose: l.purpose, status: "approved", terms, state: null, apr, fee: 0, autopay: l.autopay, asked_by: c.staff, asked: c.day, own_part: terms.principal, weights: [terms.principal], checks: l.checks, borrower: l.borrower };
  // The new loan opens with our Fed account as the cash side; then the old loan is paid off from it.
  // A stopped loan keeps its stopped mark, so its interest is not income until loan.resume.
  const openState = { ...openLoan(terms), stopped: wasStopped };
  await moveLoan(c, newRow, openState, GL.fed, { kind: "loan-help", memo: `New loan ${newId} with new terms pays off loan ${l.id}` });
  const ev: LoanEvent & { type: "new-terms" } = { type: "new-terms", day: c.day, amount: oldPayoff, capitalized: wasStopped ? 0 : accrued };
  const paidState = apply(s, l.terms, ev);
  const entryOld = await moveLoan(c, l, paidState, GL.fed, { kind: "loan-help", memo: `Loan ${l.id} paid off by loan ${newId} with new terms` });
  await addEvent(c, l.id, ev, GL.fed, entryOld);
  // The same people owe and the same things protect the new loan: move our claims, and copy the people and the file.
  // The old loan keeps its file as a record of the first application. A change of terms is not a new application.
  await c.q.query("update pledge set loan = $2 where loan = $1", [l.id, newId]);
  await c.q.query("insert into app_party (loan, customer, role, share, benefit, common, spouse, joint, added, score) select $2, customer, role, share, benefit, common, spouse, joint, added, score from app_party where loan = $1", [l.id, newId]);
  // The old signature is not copied: the new terms need a signed note of their own.
  const copied = await c.q.query("insert into app_file select (jsonb_populate_record(null::app_file, to_jsonb(f) || jsonb_build_object('loan', $2::text, 'signed', null, 'signed_by', null, 'signed_limit', null))).* from app_file f where f.loan = $1", [l.id, newId]);
  if (!copied.rowCount) await c.q.query("insert into app_file (loan, asked) values ($1, $2)", [newId, c.day]);
  await c.q.query("insert into app_fair select $2, ethnicity, race, sex, marital, age, day, races, taken, seen, co, detail from app_fair where loan = $1", [l.id, newId]);
  await c.q.query("update document set about = $2 where about = $1", [l.id, newId]);
  await c.q.query("update loan_paper set loan = $2 where loan = $1", [l.id, newId]);
  // The yes to take loan payments from another bank goes with the loan. Its limit for a day stays what the customer allowed.
  await c.q.query("update ach_auth set loan = $2 where loan = $1", [l.id, newId]);
  // A moving rate keeps moving. A lower rate that was agreed now comes off the margin, so the next change does not take it back.
  await c.q.query("update loan_float set loan = $2, pending = null, told_first = false, margin = margin - $3::numeric, start_rate = case when $4 then $5::numeric else start_rate end where loan = $1",
    [l.id, newId, change.rate === undefined ? 0 : String(Number(s.rate) - Number(rate)), change.rate !== undefined, rate]);
  // A government guarantee needs the agency's yes. It is not moved by itself.
  if (await one(c.q, "select 1 from gov_loan where loan = $1", [l.id]))
    await addTask(c, { area: "plans", text: `Loan ${l.id} has a government guarantee and got new terms as loan ${newId}. Get the agency's yes, then record the guarantee on loan ${newId}.`, who: "lender", page: "plans", about: `${newId}-guarantee` });
  // An open escrow account follows the loan to its new number.
  await c.q.query("update escrow set loan = $2 where loan = $1 and status = 'open'", [l.id, newId]);
  // The Fed account now holds exactly the forgiven part. Move it to losses, so the Fed account is even again.
  if (forgive > 0) await post(c, { kind: "loan-help", memo: `Part forgiven on loan ${l.id} (new loan ${newId})`, customer: l.customer }, [[GL.coLoss, forgive], [GL.fed, -forgive]]);
  await c.q.query("insert into loan_help (old_loan, new_loan, customer, day, rate_before, rate_after, extend_months, skip_payments, forgiven, note, by) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)",
    [l.id, newId, l.customer, c.day, s.rate, rate, extend, skip, forgive, change.note ?? null, c.staff]);
  // Grade history, the collection case, cure notices and contact history follow the borrower to the new loan.
  await c.q.query("insert into loan_grade (loan, day, grade, reason, by) select $2, day, grade, reason, by from loan_grade where loan = $1 order by id", [l.id, newId]);
  await c.q.query("insert into loan_opt (loan, bill_days, bill_on) select $2, bill_days, bill_on from loan_opt where loan = $1 on conflict (loan) do nothing", [l.id, newId]);
  for (const table of ["collect_case", "cure_notice", "collect_note", "collect_letter", "repo_step", "legal_step"]) await c.q.query(`update ${table} set loan = $2 where loan = $1`, [l.id, newId]);
  await c.q.query("update promise set loan = $2, paid_start = case when status = 'open' then 0 else paid_start end where loan = $1", [l.id, newId]);
  const monthly = schedule(terms).payment;
  const what = helpText(s.rate, rate, extend, skip, forgive);
  const lang = await langOf(c.q, l.customer);
  const whatEs = helpTextEs(s.rate, rate, extend, skip, forgive);
  await write(c, ({ T, es }) => ({ customer: l.customer, about: newId, kind: "help", title: T(`New terms for loan ${l.id}, now loan ${newId}`, `Nuevas condiciones del préstamo ${l.id}, ahora préstamo ${newId}`), body: [
    `${c.bank.cfg.name}`,
    T(`We changed the terms of loan ${l.id} for ${l.borrower}. The new loan is ${newId}. On ${c.day}, ${newId} paid off all of loan ${l.id}.`, `Cambiamos las condiciones del préstamo ${l.id} de ${l.borrower}. El nuevo préstamo es ${newId}. El ${c.day}, ${newId} pagó todo el préstamo ${l.id}.`),
    T(`Changes: ${T(what, whatEs)}.`, `Cambios: ${T(what, whatEs)}.`),
    T(`New balance: ${usd(terms.principal)}. New rate: ${Number(rate).toFixed(2)}% a year. First payment of ${usd(monthly)} is due on ${firstDue}. There are ${terms.count} monthly payments.`, `Nuevo saldo: ${usd(terms.principal)}. Nueva tasa: ${Number(rate).toFixed(2)}% al año. El primer pago de ${usd(monthly)} vence el ${firstDue}. Hay ${terms.count} pagos mensuales.`),
    forgive > 0 ? T(`We forgave ${usd(forgive)} of what you owed.`, `Le perdonamos ${usd(forgive)} de lo que debía.`) : T("No part of what you owed was forgiven.", "No se perdonó ninguna parte de lo que debía."),
    ...(wasStopped ? [T("This loan was 90 days or more late, so we did not count its interest as income. The new loan keeps that mark until you catch up and we count interest again.", "Este préstamo tenía 90 días o más de atraso, así que no contamos su interés como ingreso. El nuevo préstamo mantiene esa marca hasta que se ponga al día y volvamos a contar el interés.")] : []),
    T("If you have questions, call us or write to us.", "Si tiene preguntas, llámenos o escríbanos."),
  ] }), lang);
  await writeNote(c, newRow, await borrower(c, l.customer));
  await addTask(c, { area: "origination", text: "Get the note of the new terms signed and record it", who: "lender", page: "loans", about: `note-${newId}` });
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
    if (!l?.terms) { out.push([h.old_loan, h.new_loan, h.borrower, h.day, helpText(h.rate_before, h.rate_after, h.extend_months, h.skip_payments, h.forgiven), h.forgiven, ...Array<string>(12).fill("-")]); continue; }
    const start0 = openLoan(l.terms), bills = start0.owed.map((o) => ({ n: o.n, due: o.due, amount: o.amount }));
    const paidDay = new Map<number, Day>();
    let state = start0, lostDay: Day | null = null, modDay: Day | null = null;
    for (const e of await loanEvents(q, h.new_loan, day)) {
      if (e.type === "new-terms") { modDay = modDay ?? e.day; break; }
      state = apply(advance(l.terms, state, e.day), l.terms, e);
      if (e.type === "pay") state.owed.forEach((o) => { if (!paidDay.has(o.n) && o.paid >= o.amount) paidDay.set(o.n, e.day); });
      if (e.type === "lose") lostDay = e.day;
    }
    const statuses: string[] = [];
    for (let m = 0; m < 12; m++) {
      const start = addMonths(h.day, m), end = addDays(addMonths(h.day, m + 1), -1);
      const monthBills = bills.filter((o) => o.due >= start && o.due <= end);
      if (!monthBills.length) { statuses.push("-"); continue; }
      const parts = monthBills.map((o) => {
        const paid = paidDay.get(o.n);
        if (paid) { const late = Math.max(0, daysBetween(o.due, paid)); return late > 0 ? `Paid ${late}d late` : "Paid"; }
        const ref = modDay && modDay < day ? modDay : day;
        if (modDay && modDay < o.due) return "Changed";
        if (lostDay && lostDay <= ref && daysBetween(o.due, lostDay) > 0) return "Written off";
        return ref <= o.due ? "Due" : `Late ${daysBetween(o.due, ref)}d`;
      });
      if (parts.every((x) => x === "Paid")) statuses.push("Paid");
      else if (parts.every((x) => x.startsWith("Paid"))) {
        const worst = Math.max(...monthBills.map((o) => { const p = paidDay.get(o.n); return p ? Math.max(0, daysBetween(o.due, p)) : 0; }));
        statuses.push(`Paid ${worst}d late`);
      } else if (parts.every((x) => x === "Changed")) statuses.push("Changed");
      else statuses.push(parts.find((x) => x !== "Paid" && !x.startsWith("Paid")) ?? parts[0]!);
    }
    out.push([h.old_loan, h.new_loan, h.borrower, h.day, helpText(h.rate_before, h.rate_after, h.extend_months, h.skip_payments, h.forgiven), h.forgiven, ...statuses]);
  }
  return { title: "Modifications to borrowers in financial trouble", note: "ASU 2022-02 (since 2023): a loan changed for a borrower in financial trouble keeps this mark. M1 is the month of the change. Each month shows Paid, Paid with days late, Due, Late with days, Written off, or Changed when the loan got new terms again.", heads, rows: out,
    own: { of: out.map((r) => [String(r[0]), String(r[1])]), blank: heads.map((_, i) => i).filter((i) => i === 2 || i > 3).join(" ") } };
}

export { helpText };
