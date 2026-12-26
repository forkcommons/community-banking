// Interest on deposit accounts. Method: the full balance at the end of each day earns that day's interest.
import { dec, Decimal, toCents } from "./money.ts";
import type { Cents } from "./money.ts";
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

/** Rates by balance. `whole` pays one rate on all of the balance. `each` pays each part at its own rate. */
export interface Tier { floor: Cents; rate: string }
export type TierWay = "whole" | "each";
const tierDay = (balance: Decimal, way: TierWay, tiers: readonly Tier[]): Decimal => {
  if (balance.lte(0)) return dec(0);
  const up = [...tiers].sort((a, b) => a.floor - b.floor);
  if (way === "whole") { const at = up.filter((t) => balance.gte(t.floor)).at(-1); return at ? balance.times(at.rate).div(36500) : dec(0); }
  // Add first and divide once, so that the answer is as exact as with one rate.
  return up.reduce((sum, t, i) => { const part = Decimal.min(balance, up[i + 1]?.floor ?? balance).minus(t.floor); return part.gt(0) ? sum.plus(part.times(t.rate)) : sum; }, dec(0)).div(36500);
};
export const tierNight = (balance: Cents, way: TierWay, tiers: readonly Tier[]): Decimal => tierDay(dec(balance), way, tiers);

const tierYield = (balance: Cents, way: TierWay, tiers: readonly Tier[]): string => {
  let bal = dec(balance);
  for (const days of [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]) bal = bal.plus(tierDay(bal, way, tiers).times(days));
  return bal.div(balance).minus(1).times(100).toFixed(2);
};
/** The yield of each tier: 12 CFR 1030, Appendix A, Part I. With `each`, a tier has a range, from its lowest balance to its highest. */
export function tierYields(way: TierWay, tiers: readonly Tier[]): { floor: Cents; rate: string; low: string; high: string }[] {
  const up = [...tiers].sort((a, b) => a.floor - b.floor);
  return up.map((t, i) => {
    if (way === "whole" || i === 0) { const y = apyOfRate(t.rate); return { floor: t.floor, rate: t.rate, low: y, high: y }; }
    // The top of the last tier has no end, so the yield there comes near the yield of its own rate.
    const next = up[i + 1]?.floor, a = tierYield(Math.max(1, t.floor), way, tiers), b = next ? tierYield(next - 1, way, tiers) : apyOfRate(t.rate), [low, high] = Number(a) <= Number(b) ? [a, b] : [b, a];
    return { floor: t.floor, rate: t.rate, low, high };
  });
}
