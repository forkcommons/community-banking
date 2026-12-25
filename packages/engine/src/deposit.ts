// Interest on deposit accounts. Method: the full balance at the end of each day earns that day's interest.
import { dec, toCents } from "./money.ts";
import type { Cents, Decimal } from "./money.ts";
import { daysBetween } from "./dates.ts";
import type { Day } from "./dates.ts";

/** Exact cents of interest for one night. A 365-day year, also in a leap year. */
export const nightInterest = (balance: Cents, rate: string): Decimal => (balance <= 0 ? dec(0) : dec(balance).times(rate).div(36500));

/** Annual percentage yield: 12 CFR 1030, Appendix A. Percent with two decimals. */
export function apy(interest: Cents, principal: Cents, days: number): string {
  if (principal <= 0 || days <= 0) return "0.00";
  return dec(interest).div(principal).plus(1).pow(dec(365).div(days)).minus(1).times(100).toFixed(2);
}
/** The yield for a rate that is paid each month. We use a large principal so that rounding to cents does not matter. */
export function apyOfRate(rate: string): string {
  let bal = dec(1);
  for (const days of [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]) bal = bal.plus(bal.times(rate).div(36500).times(days));
  return bal.minus(1).times(100).toFixed(2);
}
/** Money kept back if a certificate is closed early: simple interest for a set number of days. */
export function earlyPenalty(balance: Cents, rate: string, penaltyDays: number, opened: Day, today: Day, matures: Day): Cents {
  if (today >= matures) return 0;
  // Never fewer than 7 days' interest in the first 6 days. 12 CFR 204.2(c)(1).
  const days = daysBetween(opened, today) <= 6 ? Math.max(7, penaltyDays) : penaltyDays;
  return toCents(dec(balance).times(rate).div(36500).times(days));
}
