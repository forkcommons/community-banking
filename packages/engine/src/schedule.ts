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

export interface Terms {
  principal: Cents;
  rate: string; // percent for one year, such as "6.35"
  basis: Basis;
  start: Day; // the day the money goes out
  firstDue: Day;
  count: number; // number of monthly payments
  dueDay?: number; // the wanted day of the month, if the first due date was cut short, such as 31
}
export interface Installment { n: number; due: Day; principal: Cents; interest: Cents; left: Cents }
export interface Schedule { payment: Cents; rows: Installment[] }

/** Due dates: the first, then the same day of each month. */
export const dueDates = (firstDue: Day, count: number, dueDay = dayOfMonth(firstDue)): Day[] => Array.from({ length: count }, (_, i) => addMonths(firstDue, i, dueDay));

function rows(t: Terms, dates: readonly Day[], growth: readonly Decimal[], payment: Cents): Installment[] {
  let left = t.principal;
  return dates.map((due, i) => {
    const interest = toCents(growth[i]!.times(left));
    const principal = i === dates.length - 1 ? left : Math.max(0, Math.min(left, payment - interest));
    left -= principal;
    return { n: i + 1, due, principal, interest, left };
  });
}

/** Works out the equal payment, then every line. A payment given by the caller is used as it is. */
export function schedule(t: Terms, given?: Cents): Schedule {
  if (!Number.isInteger(t.count) || t.count < 1 || t.count > 600) throw new RangeError("the number of payments must be from 1 to 600");
  if (t.principal <= 0) throw new RangeError("the loan amount must be more than zero");
  if (t.firstDue <= t.start) throw new RangeError("the first payment must be after the start");
  const dueDay = t.dueDay ?? dayOfMonth(t.firstDue), dates = dueDates(t.firstDue, t.count, dueDay);
  // For each period: the interest on one dollar.
  const growth = dates.map((d, i) => yearPart(t.basis, i ? dates[i - 1]! : t.start, d, dueDay).times(t.rate).div(100));
  if (given !== undefined) return { payment: given, rows: rows(t, dates, growth, given) };
  let product = dec(1), sum = dec(0);
  for (const g of growth) { product = product.times(g.plus(1)); sum = sum.times(g.plus(1)).plus(1); }
  let payment = toCents(product.times(t.principal).div(sum)), out = rows(t, dates, growth, payment);
  const gap = (r: Installment[], p: Cents): Cents => { const z = r[r.length - 1]!; return z.principal + z.interest - p; };
  // Rounding lands on the last payment. If that makes it stand out, move the payment a little, at most three times.
  for (let tries = 0; tries < 3; tries++) {
    const g = gap(out, payment), half = Math.floor(t.count / 2);
    if (half === 0 || Math.abs(g) <= half) break;
    const next = payment + toCents(dec(g).div(t.count));
    if (next === payment) break;
    const better = rows(t, dates, growth, next);
    if (Math.abs(gap(better, next)) >= Math.abs(g)) break;
    payment = next; out = better;
  }
  return { payment, rows: out };
}
