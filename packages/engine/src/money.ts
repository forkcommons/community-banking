// Money is always a whole number of cents. Interest is worked out with 34 exact digits and rounded once, at the end.
import { Decimal as DecimalJs } from "decimal.js";

export const Decimal = DecimalJs.clone({ precision: 34, rounding: DecimalJs.ROUND_HALF_EVEN });
export type Decimal = DecimalJs;
export const dec = (x: DecimalJs.Value): Decimal => new Decimal(x);

/** Whole cents. A JavaScript number holds every whole number up to 90 trillion dollars exactly. */
export type Cents = number;

export function cents(x: unknown, name = "amount"): Cents {
  if (typeof x !== "number" || !Number.isSafeInteger(x)) throw new RangeError(`${name} must be a whole number of cents`);
  return x;
}
/** Rounds an exact number of cents to a whole cent. A half goes to the even cent, so rounding does not lean one way. */
/**
 * Rounds to whole cents. Exactly half a cent goes to the even cent.
 * Division leaves an error far behind the point, for example 0.4999999999999999999999999999999999 in place of 0.5.
 * So we first round to 15 places. No real amount of interest is that close to half a cent without being half a cent.
 */
export const toCents = (x: Decimal): Cents => cents(x.toDecimalPlaces(15).toDecimalPlaces(0, DecimalJs.ROUND_HALF_EVEN).toNumber());
export const add = (xs: readonly number[]): number => xs.reduce((a, b) => a + b, 0);

/** Splits a total by weights. The parts always add up to the total exactly. Works for a minus total too. */
export function split(total: Cents, weights: readonly number[]): Cents[] {
  const sum = add(weights);
  if (!(sum > 0) || weights.some((w) => w < 0)) throw new RangeError("weights must be zero or more, and not all zero");
  const sign = total < 0 ? -1 : 1, whole = Math.abs(total);
  const exact = weights.map((w) => dec(whole).times(w).div(sum));
  const parts = exact.map((x) => x.floor().toNumber());
  let left = whole - add(parts);
  // The largest leftovers get the last cents. A tie goes to the first one, so the answer never changes.
  const order = exact.map((x, i) => ({ i, rest: x.minus(x.floor()) })).sort((a, b) => b.rest.comparedTo(a.rest) || a.i - b.i);
  for (const { i } of order) { if (left === 0) break; parts[i] = parts[i]! + 1; left--; }
  return parts.map((p) => (p === 0 ? 0 : p * sign));
}

export const usd = (c: Cents): string => c === null ? "" : (c < 0 ? "-" : "") + "$" + (Math.abs(c) / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
