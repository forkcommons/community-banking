// A credit line: the borrower takes money, pays it back and takes it again, up to a limit.
// Like a loan, a line is its terms plus a list of events. This file has no database and no clock.
import { add, cents, dec, toCents } from "./money.ts";
import type { Cents } from "./money.ts";
import { addDays, dayOfMonth, daysBetween } from "./dates.ts";
import type { Day } from "./dates.ts";
import { RuleError, STOP_DAYS } from "./loan.ts";
import type { Owed } from "./loan.ts";

export interface LineTerms {
  limit: Cents;
  rate: string;
  start: Day;
  drawUntil: Day; // no more money goes out from this day
  ends: Day; // the month in which everything must be paid
  dueDay: number; // bills are made on the first of a month and are due on this day, 15 to 28
  minPercent: string; // the smallest payment: interest, fees and this part of the money in use
  minAmount: Cents;
  lateFee: Cents;
  graceDays: number;
}
export interface LineState {
  day: Day;
  status: "open" | "closed" | "lost";
  frozen: boolean;
  limit: Cents;
  rate: string;
  principal: Cents;
  accrued: string;
  fees: Cents;
  stopped: boolean;
  owed: Owed[];
  drawn: Cents; principalPaid: Cents; interestPaid: Cents; feesPaid: Cents; lost: Cents; recovered: Cents;
}
export type LineEvent =
  | { type: "draw"; day: Day; amount: Cents }
  | { type: "pay"; day: Day; amount: Cents }
  | { type: "rate"; day: Day; rate: string }
  | { type: "limit"; day: Day; limit: Cents }
  | { type: "freeze"; day: Day; on: boolean }
  | { type: "waive"; day: Day; amount: Cents }
  | { type: "close"; day: Day }
  | { type: "lose"; day: Day }
  | { type: "resume"; day: Day };

export const openLine = (t: LineTerms): LineState => ({ day: t.start, status: "open", frozen: false, limit: t.limit, rate: t.rate, principal: 0, accrued: "0", fees: 0, stopped: false, owed: [], drawn: 0, principalPaid: 0, interestPaid: 0, feesPaid: 0, lost: 0, recovered: 0 });
export const lineInterest = (s: LineState): Cents => toCents(dec(s.accrued));
export const linePayoff = (s: LineState): Cents => s.principal + lineInterest(s) + s.fees;
const unpaid = (o: Owed): Cents => o.amount - o.paid;
const copy = (s: LineState): LineState => ({ ...s, owed: s.owed.map((o) => ({ ...o })) });
export const linePastDue = (s: LineState): Cents => (s.status === "open" ? add(s.owed.filter((o) => o.due < s.day).map(unpaid)) : 0);
/** The fees that are still owed but sit in no bill that is past due. A notice adds these to the past due amount, and no fee twice. */
export const lineFeesNotDue = (s: LineState): Cents => Math.max(0, s.fees - add(s.owed.filter((o) => o.due < s.day).map((o) => o.fees ?? 0)));
export function lineDaysLate(s: LineState): number {
  const first = s.status === "open" ? s.owed.find((o) => unpaid(o) > 0) : undefined;
  return first ? Math.max(0, daysBetween(first.due, s.day)) : 0;
}
/** What can still be taken today. */
export const lineFree = (t: LineTerms, s: LineState): Cents => (s.status !== "open" || s.frozen || s.stopped || s.day >= t.drawUntil || linePastDue(s) > 0 ? 0 : Math.max(0, s.limit - s.principal));

export function advanceLine(t: LineTerms, from: LineState, to: Day): LineState {
  if (to < from.day) throw new RangeError("a credit line cannot go back in time");
  const s = copy(from);
  while (s.day < to) {
    if (s.status === "open") {
      for (const o of s.owed) {
        if (o.due >= s.day) break;
        if (!o.late && unpaid(o) > 0 && daysBetween(o.due, s.day) > t.graceDays) { o.late = true; if (t.lateFee > 0) s.fees += t.lateFee; }
      }
      if (lineDaysLate(s) >= STOP_DAYS) s.stopped = true;
      if (s.principal > 0) s.accrued = dec(s.accrued).plus(dec(s.principal).times(s.rate).div(36500)).toString();
    }
    s.day = addDays(s.day, 1);
    if (s.status === "open" && dayOfMonth(s.day) === 1) lineBill(t, s);
  }
  return s;
}

const monthNo = (d: Day): number => Number(d.slice(0, 4)) * 12 + Number(d.slice(5, 7));
/** The bill of the month. Its amount is only what is new; older unpaid bills stay as they are. */
function lineBill(t: LineTerms, s: LineState): void {
  const all = linePayoff(s), months = monthNo(t.ends) - monthNo(s.day) + 1;
  let need = all;
  if (months > 1) {
    const part = s.day >= t.drawUntil ? toCents(dec(s.principal).div(months).ceil()) : toCents(dec(s.principal).times(t.minPercent).div(100).ceil());
    need = Math.min(all, Math.max(t.minAmount, lineInterest(s) + s.fees + part));
  }
  const amount = need - add(s.owed.map(unpaid));
  if (amount <= 0) return;
  const fees = Math.min(amount, Math.max(0, s.fees - add(s.owed.map((o) => o.fees ?? 0))));
  s.owed.push({ n: s.owed.length + 1, due: `${s.day.slice(0, 8)}${String(t.dueDay).padStart(2, "0")}`, amount, paid: 0, ...(fees > 0 ? { fees } : {}) });
}

export function applyLine(from: LineState, t: LineTerms, e: LineEvent): LineState {
  if (e.day !== from.day) throw new RangeError("an event must happen on the line's day");
  const s = copy(from);
  if (e.type === "pay") return payLine(s, e.amount);
  if (s.status !== "open") throw new RuleError("This credit line is not open.");
  switch (e.type) {
    case "draw":
      cents(e.amount);
      if (e.amount <= 0) throw new RuleError("The amount must be more than zero.");
      if (s.frozen) throw new RuleError("This line is frozen. No more money can be taken.");
      if (s.stopped) throw new RuleError("This line is stopped. Turn interest back on before more money goes out.");
      if (s.day >= t.drawUntil) throw new RuleError("The time for taking money has ended.");
      if (linePastDue(s) > 0) throw new RuleError("A bill is late. Pay it before you take more.");
      if (s.principal + e.amount > s.limit) throw new RuleError(`That is over the limit. ${(Math.max(0, s.limit - s.principal) / 100).toFixed(2)} is free.`);
      s.principal += e.amount; s.drawn += e.amount; break;
    case "rate":
      if (!(Number(e.rate) >= 0 && Number(e.rate) < 100)) throw new RuleError("The rate must be from 0 to 100 percent.");
      s.rate = e.rate; break;
    case "limit":
      if (!Number.isSafeInteger(e.limit) || e.limit <= 0) throw new RuleError("The limit must be more than zero.");
      s.limit = e.limit; break;
    case "freeze":
      if (s.frozen === e.on) throw new RuleError(e.on ? "This line is frozen already." : "This line is not frozen.");
      s.frozen = e.on; break;
    case "waive":
      if (e.amount <= 0 || e.amount > s.fees) throw new RuleError("You can waive only fees that are still owed.");
      s.fees -= e.amount;
      // The fee leaves the bill that holds it, the oldest first, so the line is not late because of it.
      waiveFromBills(s, e.amount); settle(s); break;
    case "close":
      if (linePayoff(s) > 0) throw new RuleError("Everything must be paid before the line can close.");
      s.status = "closed"; break;
    case "lose":
      s.status = "lost"; s.lost = s.principal; s.principal = 0; s.accrued = "0"; s.fees = 0; s.stopped = false; break;
    case "resume":
      if (!s.stopped) throw new RuleError("This line already counts its interest.");
      if (lineDaysLate(s) > 0) throw new RuleError("The borrower must catch up first.");
      s.stopped = false; break;
  }
  return s;
}
function waiveFromBills(s: LineState, amount: Cents): void {
  let left = amount;
  for (const o of s.owed) {
    const x = Math.min(left, o.fees ?? 0, unpaid(o));
    if (x > 0) { o.amount -= x; o.fees! -= x; left -= x; }
  }
}
function payLine(s: LineState, amount: Cents): LineState {
  cents(amount);
  if (amount <= 0) throw new RuleError("A payment must be more than zero.");
  if (s.status === "lost") { if (s.recovered + amount > s.lost) throw new RuleError("That is more than the bank lost on this line."); s.recovered += amount; return s; }
  if (amount > linePayoff(s)) throw new RuleError(`That is more than the borrower owes. The full payoff is ${(linePayoff(s) / 100).toFixed(2)}.`);
  const all = lineInterest(s), interest = Math.min(amount, all);
  s.accrued = interest === all ? "0" : dec(s.accrued).minus(interest).toString();
  s.interestPaid += interest;
  const fees = Math.min(amount - interest, s.fees), principal = amount - interest - fees;
  s.fees -= fees; s.feesPaid += fees; s.principal -= principal; s.principalPaid += principal;
  let left = amount, paidFees = fees;
  for (const o of s.owed) {
    const x = Math.min(left, unpaid(o)); o.paid += x; left -= x;
    if (o.fees) { const f = Math.min(paidFees, o.fees); o.fees = Math.min(o.fees - f, unpaid(o)); paidFees -= f; }
  }
  settle(s);
  return s;
}
/** When nothing is owed, no bill is open. */
function settle(s: LineState): void {
  if (s.principal !== 0 || lineInterest(s) !== 0 || s.fees !== 0) return;
  s.accrued = "0"; s.stopped = false;
  for (const o of s.owed) { o.amount = o.paid; delete o.fees; }
}
export function replayLine(t: LineTerms, events: readonly LineEvent[], to: Day): LineState {
  let s = openLine(t);
  for (const e of events) s = applyLine(advanceLine(t, s, e.day), t, e);
  return advanceLine(t, s, to);
}
