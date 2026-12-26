// Equal-payment loan schedules. The method and the answers match Apache Fineract's published examples; the code is ours.
import { dec, toCents } from "./money.ts";
import type { Cents, Decimal } from "./money.ts";
import { addMonths, dayOfMonth, daysInYear, isMonthEnd, num, yearOf, addDays } from "./dates.ts";
import type { Day } from "./dates.ts";

/** How days count toward a year of interest. "30/360" gives each month the same interest. */
export type Basis = "actual/actual" | "actual/365" | "actual/360" | "30/360";
export const BASES: readonly Basis[] = ["actual/actual", "actual/365", "actual/360", "30/360"];

/**
 * The part of a year between two dates. It adds up: a to b plus b to c is always a to c.
 * dueDay matters only for 30/360: with a due day after the 28th, the last day of any month counts as day 30.
 */
export function yearPart(basis: Basis, from: Day, to: Day, dueDay = 1): Decimal {
  if (basis === "actual/365") return dec(num(to) - num(from)).div(365);
  if (basis === "actual/360") return dec(num(to) - num(from)).div(360);
  if (basis === "30/360") {
    const at = (d: Day): number => yearOf(d) * 360 + Number(d.slice(5, 7)) * 30 + (dueDay > 28 && isMonthEnd(d) ? 30 : Math.min(dayOfMonth(d), 30));
    return dec(at(to) - at(from)).div(360);
  }
  // The night that ends on January 1 belongs to the new year.
  let sum = dec(0), at = from;
  while (at < to) {
    const y = yearOf(addDays(at, 1)), end = `${y}-12-31`, stop = to < end ? to : end;
    sum = sum.plus(dec(num(stop) - num(at)).div(daysInYear(y)));
    at = stop;
  }
  return sum;
}

/**
 * How a loan is paid back, when it is not the usual equal payment each month. A loan without a plan is the usual kind.
 * interest-only: the first `months` payments are interest only, then equal payments.
 * balloon: payments as large as for `over` months, but the loan ends sooner, so the last one is large.
 * seasons: a payment only in the named months of the year. every: one payment each 3 or 12 months.
 * build: the money goes out in steps. Interest only for `months` payments, on what is out. Then equal payments.
 */
export type Plan =
  | { kind: "interest-only"; months: number }
  | { kind: "balloon"; over: number }
  | { kind: "seasons"; months: number[] }
  | { kind: "every"; months: 3 | 12 }
  | { kind: "build"; months: number };
export const interestOnly = (p: Plan | undefined): number => (p?.kind === "interest-only" || p?.kind === "build" ? p.months : 0);
export interface Terms {
  principal: Cents;
  rate: string; // percent for one year, such as "6.35"
  basis: Basis;
  start: Day; // the day the money goes out
  firstDue: Day;
  count: number; // number of monthly payments
  dueDay?: number; // the wanted day of the month, if the first due date was cut short, such as 31
  plan?: Plan | undefined;
}
export interface Installment { n: number; due: Day; principal: Cents; interest: Cents; left: Cents }
export interface Schedule { payment: Cents; rows: Installment[] }

/** Due dates: the first, then the same day of each month. */
export const dueDates = (firstDue: Day, count: number, dueDay = dayOfMonth(firstDue)): Day[] => Array.from({ length: count }, (_, i) => addMonths(firstDue, i, dueDay));

function rows(principalOf: Cents, dates: readonly Day[], growth: readonly Decimal[], payment: Cents): Installment[] {
  let left = principalOf;
  return dates.map((due, i) => {
    const interest = toCents(growth[i]!.times(left));
    const principal = i === dates.length - 1 ? left : Math.max(0, Math.min(left, payment - interest));
    left -= principal;
    return { n: i + 1, due, principal, interest, left };
  });
}

export function checkPlan(t: Terms): void {
  const p = t.plan;
  if (!p) return;
  const whole = (n: number, a: number, b: number): boolean => Number.isInteger(n) && n >= a && n <= b;
  if ((p.kind === "interest-only" || p.kind === "build") && !whole(p.months, 1, t.count - 1)) throw new RangeError("the interest-only payments must be fewer than all payments");
  if (p.kind === "balloon" && !whole(p.over, t.count + 1, 600)) throw new RangeError("a balloon loan must be worked out over more months than it lasts");
  if (p.kind === "every" && p.months !== 3 && p.months !== 12) throw new RangeError("payments come every 3 or 12 months");
  if (p.kind === "seasons") {
    if (!p.months.length || p.months.length > 11 || new Set(p.months).size !== p.months.length || !p.months.every((m) => whole(m, 1, 12))) throw new RangeError("choose from 1 to 11 different months of the year");
    if (!p.months.includes(Number(t.firstDue.slice(5, 7)))) throw new RangeError("the first payment must be in one of the chosen months");
  }
}

/** The due dates of a loan, by its plan. */
export function planDates(t: Terms, count = t.count): Day[] {
  const dueDay = t.dueDay ?? dayOfMonth(t.firstDue), p = t.plan;
  if (p?.kind === "every") return Array.from({ length: count }, (_, i) => addMonths(t.firstDue, i * p.months, dueDay));
  if (p?.kind === "seasons") {
    const out: Day[] = [];
    for (let k = 0; out.length < count; k++) { const d = addMonths(t.firstDue, k, dueDay); if (p.months.includes(Number(d.slice(5, 7)))) out.push(d); }
    return out;
  }
  return dueDates(t.firstDue, count, dueDay);
}

/** The interest on one dollar in each period. */
const growthOf = (t: Pick<Terms, "basis" | "rate" | "start">, dates: readonly Day[], dueDay: number): Decimal[] =>
  dates.map((d, i) => yearPart(t.basis, i ? dates[i - 1]! : t.start, d, dueDay).times(t.rate).div(100));

/** The equal payment for these periods, then every line. A payment given by the caller is used as it is. */
function level(principal: Cents, dates: readonly Day[], growth: readonly Decimal[], given?: Cents): Schedule {
  if (given !== undefined) return { payment: given, rows: rows(principal, dates, growth, given) };
  const count = dates.length;
  let product = dec(1), sum = dec(0);
  for (const g of growth) { product = product.times(g.plus(1)); sum = sum.times(g.plus(1)).plus(1); }
  let payment = toCents(product.times(principal).div(sum)), out = rows(principal, dates, growth, payment);
  const gap = (r: Installment[], p: Cents): Cents => { const z = r[r.length - 1]!; return z.principal + z.interest - p; };
  // Rounding lands on the last payment. If that makes it stand out, move the payment a little, at most three times.
  for (let tries = 0; tries < 3; tries++) {
    const g = gap(out, payment), half = Math.floor(count / 2);
    if (half === 0 || Math.abs(g) <= half) break;
    const next = payment + toCents(dec(g).div(count));
    if (next === payment) break;
    const better = rows(principal, dates, growth, next);
    if (Math.abs(gap(better, next)) >= Math.abs(g)) break;
    payment = next; out = better;
  }
  return { payment, rows: out };
}

/**
 * The lines for set due dates. `io` of them are interest only. With `over`, the payment is as large as if
 * there were `over` of them, and the last line takes all that is left.
 */
export function lines(t: Pick<Terms, "principal" | "rate" | "basis" | "start">, dates: readonly Day[], dueDay: number, more: { io?: number; over?: number; given?: Cents | undefined } = {}): Schedule {
  const io = Math.min(more.io ?? 0, dates.length);
  if (more.over !== undefined && more.over > dates.length) {
    const all = [...dates, ...Array.from({ length: more.over - dates.length }, (_, i) => addMonths(dates[dates.length - 1]!, i + 1, dueDay))];
    const payment = more.given ?? level(t.principal, all, growthOf(t, all, dueDay)).payment;
    return { payment, rows: rows(t.principal, dates, growthOf(t, dates, dueDay), payment) };
  }
  const growth = growthOf(t, dates, dueDay);
  if (io === 0) return level(t.principal, dates, growth, more.given);
  const first: Installment[] = dates.slice(0, io).map((due, i) => ({ n: i + 1, due, principal: 0, interest: toCents(growth[i]!.times(t.principal)), left: t.principal }));
  if (io === dates.length) return { payment: first[0]!.interest, rows: first };
  const rest = level(t.principal, dates.slice(io), growth.slice(io), more.given);
  return { payment: rest.payment, rows: [...first, ...rest.rows.map((r) => ({ ...r, n: r.n + io }))] };
}

/** Works out every line of a loan. A payment given by the caller is used as it is. */
export function schedule(t: Terms, given?: Cents): Schedule {
  if (!Number.isInteger(t.count) || t.count < 1 || t.count > 600) throw new RangeError("the number of payments must be from 1 to 600");
  if (t.principal <= 0) throw new RangeError("the loan amount must be more than zero");
  if (t.firstDue <= t.start) throw new RangeError("the first payment must be after the start");
  checkPlan(t);
  const dueDay = t.dueDay ?? dayOfMonth(t.firstDue);
  return lines(t, planDates(t), dueDay, { io: interestOnly(t.plan), ...(t.plan?.kind === "balloon" ? { over: t.plan.over } : {}), given });
}
