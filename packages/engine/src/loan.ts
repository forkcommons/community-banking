// One loan, from the first dollar to the last. This file has no database and no clock.
// A loan is its terms plus a list of events. The same list always gives the same loan, so a wrong
// payment is undone by playing the list again without it.
import { add, cents, dec, split, toCents } from "./money.ts";
import type { Cents } from "./money.ts";
import { addDays, dayOfMonth, daysBetween } from "./dates.ts";
import type { Day } from "./dates.ts";
import { interestOnly, lines, planDates, schedule, yearPart } from "./schedule.ts";
import type { Terms } from "./schedule.ts";

export class RuleError extends Error { override name = "RuleError"; }

export type Bucket = "interest" | "principal" | "fees";
export interface LoanTerms extends Terms {
  payment?: Cents; // use this payment, for a loan that came from another system
  lateFee: Cents;
  graceDays: number; // days after the due date before a late fee
  order: Bucket[]; // what a payment covers first
}
/** `io` marks a bill that asks only for the interest earned. Its amount is set on its due day. */
// fees: on a credit line bill, the part of what is still unpaid that is fees.
export interface Owed { n: number; due: Day; amount: Cents; paid: Cents; late?: boolean; io?: boolean; fees?: Cents }
/** A part of the loan that was sold after the start. The totals say what had happened before the sale. */
export interface Sold { w: [number, number]; interestPaid: Cents; lost: Cents; recovered: Cents; accrued: Cents }
export interface LoanState {
  day: Day; // interest is counted up to the morning of this day
  status: "active" | "paid" | "lost";
  principal: Cents;
  accrued: string; // exact cents of interest earned and not yet paid
  fees: Cents;
  rate: string;
  stopped: boolean; // interest is not counted as income, because the loan is very late
  owed: Owed[];
  lent: Cents; principalPaid: Cents; interestPaid: Cents; feesPaid: Cents; lost: Cents; recovered: Cents;
  sold?: Sold;
}
export type LoanEvent =
  | { type: "pay"; day: Day; amount: Cents; principalOnly?: boolean }
  | { type: "rate"; day: Day; rate: string }
  | { type: "waive"; day: Day; amount: Cents }
  | { type: "resume"; day: Day }
  | { type: "draw"; day: Day; amount: Cents } // a building loan pays out one more step
  | { type: "sell"; day: Day; amount: Cents } // another lender buys a part of what is still owed
  | { type: "lose"; day: Day }
  // New terms: a new loan takes over the whole payoff. It is not a payment in cash, and it cannot be undone by half.
  | { type: "new-terms"; day: Day; amount: Cents; capitalized?: Cents };

/** A payment this many days early still counts for the next bill. More than that goes to the principal. */
export const BILL_DAYS = 21;
/** A loan this late stops counting interest as income. */
export const STOP_DAYS = 90;

export function openLoan(t: LoanTerms): LoanState {
  const s = schedule(t, t.payment);
  const out = t.plan?.kind === "build" ? 0 : t.principal, io = interestOnly(t.plan); // a building loan has paid nothing out yet
  return {
    day: t.start, status: "active", principal: out, accrued: "0", fees: 0, rate: t.rate, stopped: false,
    owed: s.rows.map((r) => ({ n: r.n, due: r.due, amount: r.principal + r.interest, paid: 0, ...(r.n <= io ? { io: true } : {}) })),
    lent: out, principalPaid: 0, interestPaid: 0, feesPaid: 0, lost: 0, recovered: 0,
  };
}

export const interestDue = (s: LoanState): Cents => toCents(dec(s.accrued));
export const payoff = (s: LoanState): Cents => s.principal + interestDue(s) + s.fees;
const unpaid = (o: Owed): Cents => o.amount - o.paid;
const copy = (s: LoanState): LoanState => ({ ...s, owed: s.owed.map((o) => ({ ...o })) });

export function daysLate(s: LoanState, on: Day = s.day): number {
  if (s.status !== "active") return 0;
  const first = s.owed.find((o) => unpaid(o) > 0);
  return first ? Math.max(0, daysBetween(first.due, on)) : 0;
}
export const pastDue = (s: LoanState): Cents => (s.status === "active" ? add(s.owed.filter((o) => o.due < s.day).map(unpaid)) : 0);
export const nextDue = (s: LoanState): Owed | undefined => (s.status === "active" ? s.owed.find((o) => unpaid(o) > 0) : undefined);

/** Closes each day from the loan's day up to `to`. */
export function advance(t: LoanTerms, from: LoanState, to: Day): LoanState {
  if (to < from.day) throw new RangeError("a loan cannot go back in time");
  const s = copy(from);
  while (s.day < to) {
    const next = addDays(s.day, 1);
    if (s.status === "active") {
      for (const o of s.owed) {
        if (o.due >= s.day) break;
        if (!o.late && unpaid(o) > 0 && daysBetween(o.due, s.day) > t.graceDays) { o.late = true; if (t.lateFee > 0) s.fees += t.lateFee; }
      }
      if (daysLate(s) >= STOP_DAYS) s.stopped = true;
      s.accrued = dec(s.accrued).plus(yearPart(t.basis, s.day, next, t.dueDay ?? dayOfMonth(t.firstDue)).times(s.rate).div(100).times(s.principal)).toString();
    }
    s.day = next;
    if (s.status === "active") bill(s, t);
  }
  return s;
}

/** On a due date, a bill never asks for more than the whole debt. The last bill asks for all of it, each day until it is paid. */
function bill(s: LoanState, t: LoanTerms): void {
  const end = s.owed[s.owed.length - 1]!, o = s.day >= end.due ? end : s.owed.find((x) => x.due === s.day);
  if (!o) return;
  const older = add(s.owed.filter((x) => x.n < o.n).map(unpaid));
  if (o.io) {
    if (o.paid === 0) o.amount = Math.max(0, interestDue(s) - older);
    // The building time ends. The equal payments are worked out from what was really paid out.
    if (t.plan?.kind === "build" && o.n === t.plan.months) {
      replan(s, t);
      // Nothing was drawn, so there is nothing left to pay.
      if (s.principal === 0 && interestDue(s) === 0 && s.fees === 0) {
        s.status = "paid"; s.accrued = "0"; s.stopped = false;
        for (const x of s.owed) x.amount = x.paid;
      }
    }
    return;
  }
  const rest = Math.max(0, s.principal + interestDue(s) - older);
  if (o.n === s.owed.length || o.amount - o.paid > rest) o.amount = o.paid + rest;
}

export function pay(from: LoanState, t: LoanTerms, amount: Cents, principalOnly = false): LoanState {
  cents(amount);
  if (amount <= 0) throw new RuleError("A payment must be more than zero.");
  const s = copy(from);
  if (s.status === "lost") { if (s.recovered + amount > s.lost) throw new RuleError("That is more than the bank lost on this loan."); s.recovered += amount; return s; }
  if (s.status === "paid") throw new RuleError("This loan is already paid.");
  if (amount > payoff(s)) throw new RuleError(`That is more than the borrower owes. The full payoff is ${(payoff(s) / 100).toFixed(2)}.`);
  let left = amount;
  const toInterest = (max: Cents): void => {
    const all = interestDue(s), x = Math.min(max, all);
    // When all whole cents are paid, the part of a cent that is left does not carry over. This keeps us equal to the schedule.
    s.accrued = x === all ? "0" : dec(s.accrued).minus(x).toString();
    s.interestPaid += x; left -= x;
  };
  const toPrincipal = (max: Cents): void => { const x = Math.min(max, s.principal); s.principal -= x; s.principalPaid += x; left -= x; };
  const toFees = (): void => { const x = Math.min(left, s.fees); s.fees -= x; s.feesPaid += x; left -= x; };

  if (principalOnly) {
    if (pastDue(s) > 0) throw new RuleError("This loan is behind. A payment must cover what is late first.");
    if (amount > s.principal) throw new RuleError("That is more than the principal.");
    toPrincipal(left);
  } else {
    // An interest-only bill that is not due yet has no amount. Money paid early goes to the interest earned first.
    const soon = addDays(s.day, BILL_DAYS), bills = s.owed.filter((o) => o.due <= soon && unpaid(o) > 0 && !(o.io && o.due > s.day));
    // `billed` is the part of this payment that covers bills. Fees never make a bill look unpaid.
    let billed = Math.min(add(bills.map(unpaid)), s.principal + interestDue(s));
    for (const b of t.order) {
      if (b === "fees") { toFees(); continue; }
      const before = left, max = Math.min(left, billed);
      if (b === "interest") toInterest(max); else toPrincipal(max);
      billed -= before - left; cover(bills, before - left);
    }
    if (left > 0) { toInterest(left); toFees(); toPrincipal(left); }
  }
  if (left !== 0) throw new Error("payment was not used in full");
  if (s.principal === 0 && interestDue(s) === 0) {
    s.accrued = "0"; s.stopped = false;
    for (const o of s.owed) o.amount = o.paid; // only fees can still be owed
    if (s.fees === 0) s.status = "paid";
  }
  return s;
}
function cover(bills: Owed[], amount: Cents): void {
  let left = amount;
  for (const o of bills) { const x = Math.min(left, unpaid(o)); o.paid += x; left -= x; if (left === 0) return; }
}

/** A new rate from today. The payments that are not due yet are worked out again. */
export function changeRate(from: LoanState, t: LoanTerms, rate: string): LoanState {
  const s = copy(from);
  if (s.status !== "active") throw new RuleError("Only an active loan can get a new rate.");
  if (!(Number(rate) >= 0 && Number(rate) < 100)) throw new RuleError("The rate must be from 0 to 100 percent.");
  s.rate = rate;
  replan(s, t);
  return s;
}

/** Works out again the payments that are not due yet, from what is owed today. */
function replan(s: LoanState, t: LoanTerms): void {
  const open = s.owed.filter((o) => o.due > s.day && o.paid === 0), behind = add(s.owed.filter((o) => o.due <= s.day && !o.io).map(unpaid));
  if (!open.length) return;
  if (s.principal - behind <= 0 && t.plan) { for (const o of open) o.amount = 0; return; }
  const rest = Math.max(1, s.principal - behind), dueDay = t.dueDay ?? dayOfMonth(t.firstDue);
  const over = t.plan?.kind === "balloon" ? t.plan.over - (open[0]!.n - 1) : undefined;
  // Without a plan the dates are one month apart, so this is the same as a new loan from today.
  const dates = t.plan ? open.map((o) => o.due) : planDates({ ...t, firstDue: open[0]!.due, dueDay }, open.length);
  const next = lines({ principal: rest, rate: s.rate, basis: t.basis, start: s.day }, dates, dueDay, { io: open.filter((o) => o.io).length, ...(over === undefined ? {} : { over }) });
  open.forEach((o, i) => { const r = next.rows[i]!; o.amount = r.principal + r.interest; });
}

export function apply(from: LoanState, t: LoanTerms, e: LoanEvent): LoanState {
  if (e.day !== from.day) throw new RangeError("an event must happen on the loan's day");
  switch (e.type) {
    case "pay": return pay(from, t, e.amount, e.principalOnly);
    case "rate": return changeRate(from, t, e.rate);
    case "waive": {
      if (e.amount <= 0 || e.amount > from.fees) throw new RuleError("You can waive only fees that are still owed.");
      const fees = from.fees - e.amount;
      return { ...copy(from), fees, status: from.principal === 0 && fees === 0 && interestDue(from) === 0 ? "paid" : from.status };
    }
    case "draw": {
      const plan = t.plan, end = from.owed.filter((o) => o.io).at(-1);
      if (plan?.kind !== "build" || from.status !== "active") throw new RuleError("Only an active building loan can pay out a step.");
      if (!end || from.day >= end.due) throw new RuleError("The building time is over. No more money goes out.");
      if (!Number.isSafeInteger(e.amount) || e.amount <= 0 || from.lent + e.amount > t.principal) throw new RuleError(`That is more than is left of the loan. ${((t.principal - from.lent) / 100).toFixed(2)} is left.`);
      return { ...copy(from), principal: from.principal + e.amount, lent: from.lent + e.amount };
    }
    case "sell": {
      if (from.status !== "active" || from.stopped || from.sold) throw new RuleError("A part can be sold once, of a loan that is paid on time.");
      if (t.plan?.kind === "build") throw new RuleError("A part of a building loan cannot be sold.");
      if (!Number.isSafeInteger(e.amount) || e.amount <= 0 || e.amount > from.principal) throw new RuleError("The part cannot be more than what is still owed.");
      const w: [number, number] = [from.principal - e.amount, e.amount];
      return { ...copy(from), sold: { w, interestPaid: from.interestPaid, lost: from.lost, recovered: from.recovered, accrued: split(interestDue(from), w)[1]! } };
    }
    case "resume": {
      if (!from.stopped) throw new RuleError("This loan already counts its interest.");
      if (daysLate(from) > 0) throw new RuleError("The borrower must catch up first.");
      return { ...copy(from), stopped: false };
    }
    case "lose": {
      if (from.status !== "active") throw new RuleError("Only an active loan can be written off.");
      return { ...copy(from), status: "lost", lost: from.principal, principal: 0, accrued: "0", fees: 0, stopped: false };
    }
    case "new-terms": {
      if (from.status !== "active") throw new RuleError("Only an active loan can get new terms.");
      // A stopped loan never counted its accrued interest as income. Capitalizing it does not make it income.
      const wasStopped = from.stopped, accrued = interestDue(from);
      const s = pay(from, t, e.amount);
      if (wasStopped) { s.interestPaid -= accrued; s.stopped = true; }
      return s;
    }
  }
}

export function replay(t: LoanTerms, events: readonly LoanEvent[], to: Day): LoanState {
  let s = openLoan(t);
  for (const e of events) s = apply(advance(t, s, e.day), t, e);
  return advance(t, s, to);
}

/** What the rest of the loan looks like if every payment comes on its due date. */
export function outlook(t: LoanTerms, s: LoanState): { due: Day; amount: Cents; left: Cents }[] {
  if (s.status !== "active") return [];
  const out: { due: Day; amount: Cents; left: Cents }[] = [];
  let at = copy(s);
  for (const o of s.owed) {
    if (o.due < s.day || at.status !== "active") continue;
    at = advance({ ...t, lateFee: 0 }, at, o.due);
    const amount = Math.min(add(at.owed.filter((x) => x.n <= o.n).map(unpaid)), payoff(at)); // late bills are caught up first
    if (amount <= 0) continue;
    at = pay(at, t, amount);
    out.push({ due: o.due, amount, left: at.principal });
  }
  return out;
}
export const maturity = (t: Terms): Day => planDates(t).at(-1)!;
