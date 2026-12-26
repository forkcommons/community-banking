// Escrow account math, from 12 CFR 1024.17(d) and Appendix E. No database and no clock.
// Aggregate analysis: the monthly part is one-twelfth of the coming year's bills (1024.17(d)(2)(i)(A)).
// Run a trial running balance for 12 months from zero with that monthly part. Its lowest point is L.
// The start that the account needs is the cushion less L (1024.17(d)(2)(i)(B) and (C)).
// The real balance above that need is a surplus; below it is a shortage; a balance below zero is a deficiency.
import { addDays, addMonths } from "./dates.ts";
import type { Day } from "./dates.ts";
import { add } from "./money.ts";
import type { Cents } from "./money.ts";

export interface EscrowItem { amount: Cents; due: Day }
export interface EscrowCheck { annual: Cents; cushion: Cents; target: Cents; low: Cents; surplus: Cents; shortage: Cents; deficiency: Cents; newMonthly: Cents }

const ceilDiv = (n: number, d: number): number => Math.floor((n + d - 1) / d);

/** One-sixth of a year's bills is two months of the escrow payment: the most a cushion may be. */
export const escrowCushion = (annual: Cents, months: number): Cents => Math.floor((annual * months) / 12);

/** The monthly part: one-twelfth of the year's bills. The cushion is held in the account, not added here. */
export const escrowMonthly = (annual: Cents): Cents => ceilDiv(annual, 12);

/** The lowest balance over 12 months if the borrower pays `monthly` and each bill is paid on its due day. */
export function escrowLow(from: Day, start: Cents, monthly: Cents, bills: readonly EscrowItem[]): Cents {
  let balance = start, low = start;
  for (let k = 0; k < 12; k++) {
    const end = addDays(addMonths(from, k + 1), -1), startOfMonth = addDays(addMonths(from, k), 0);
    balance += monthly;
    balance -= add(bills.filter((b) => b.due >= startOfMonth && b.due <= end).map((b) => b.amount));
    if (balance < low) low = balance;
  }
  return low;
}

/**
 * The yearly escrow analysis (12 CFR 1024.17(d), (f)). A shortage goes back over 12 monthly payments;
 * a surplus of $50 or more goes to the borrower within 30 days. The cushion is at most `min(months, 2)` months of the bills.
 *
 * By hand, the reviewer's two cases:
 * Case 1: bills $600 in June and $1,200 in November, cushion 2 months = $300. Annual $1,800, monthly part $150.
 *   Trial from zero: Jan 150 ... May 750, June 900-600=300, Oct 900, Nov 1050-1200=-150, Dec 0. Lowest L = -$150.
 *   Needed start = cushion - L = 300 + 150 = $450. With a real balance of $400 that is a $50 shortage.
 *   With a real balance of $1,000 and one $1,200 bill in June: annual $1,200, cushion $200, monthly $100.
 *   Trial from zero: Jan 100 ... May 500, June 600-1200=-600, Dec 0. Lowest L = -$600.
 *   Needed start = 200 + 600 = $800. A real balance of $1,000 is a $200 surplus; $800 stays and $100 a month is right.
 */
export function escrowAnalysis(x: { from: Day; start: Cents; cushionMonths: number; bills: readonly EscrowItem[] }): EscrowCheck {
  const months = Math.max(0, Math.min(2, x.cushionMonths));
  const annual = add(x.bills.map((b) => b.amount));
  const cushion = escrowCushion(annual, months);
  const base = escrowMonthly(annual);
  const low = Math.min(0, escrowLow(x.from, 0, base, x.bills));
  const target = cushion - low;
  const surplus = Math.max(0, x.start - target);
  const shortage = Math.max(0, target - x.start);
  const deficiency = Math.max(0, -x.start);
  // A small surplus stays in the account and lowers the next year's payments. A large one is refunded.
  const kept = surplus >= 5000 ? 0 : surplus;
  const newMonthly = shortage > 0 ? ceilDiv(annual + shortage, 12) : ceilDiv(Math.max(0, annual - kept), 12);
  return { annual, cushion, target, low, surplus, shortage, deficiency, newMonthly };
}
