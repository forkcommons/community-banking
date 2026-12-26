// Escrow account math, from 12 CFR 1024.17. No database and no clock.
// The bank holds the borrower's money for taxes and insurance, pays the bills on their day,
// and once a year compares the balance with a target that has a cushion of at most two months.
import { addDays, addMonths } from "./dates.ts";
import type { Day } from "./dates.ts";
import { add } from "./money.ts";
import type { Cents } from "./money.ts";

export interface EscrowItem { amount: Cents; due: Day }
export interface EscrowCheck { annual: Cents; cushion: Cents; target: Cents; low: Cents; surplus: Cents; shortage: Cents; newMonthly: Cents }

const ceilDiv = (n: number, d: number): number => Math.floor((n + d - 1) / d);

/** One-sixth of a year's bills is two months of the escrow payment: the most a cushion may be. */
export const escrowCushion = (annual: Cents, months: number): Cents => Math.floor((annual * months) / 12);

/** The monthly part to collect: one-twelfth of the year's bills, plus the cushion spread over the year. */
export function escrowMonthly(annual: Cents, cushionMonths: number): Cents {
  return ceilDiv(annual + escrowCushion(annual, cushionMonths), 12);
}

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
 * The yearly escrow analysis. A shortage goes back over 12 monthly payments; a surplus of $50 or more
 * goes to the borrower within 30 days. The cushion is at most `min(months, 2)` months of the bills.
 */
export function escrowAnalysis(x: { from: Day; start: Cents; monthly: Cents; cushionMonths: number; bills: readonly EscrowItem[] }): EscrowCheck {
  const months = Math.max(0, Math.min(2, x.cushionMonths));
  const annual = add(x.bills.map((b) => b.amount));
  const cushion = escrowCushion(annual, months);
  const low = escrowLow(x.from, x.start, x.monthly, x.bills);
  const requiredStart = Math.max(0, -low);
  const target = requiredStart + cushion;
  const surplus = Math.max(0, x.start - target);
  const shortage = Math.max(0, target - x.start);
  // A small surplus stays in the account and lowers the next year's payments. A large one is refunded.
  const kept = surplus >= 5000 ? 0 : surplus;
  const newMonthly = shortage > 0 ? ceilDiv(annual + shortage, 12) : ceilDiv(Math.max(0, annual - kept), 12);
  return { annual, cushion, target, low, surplus, shortage, newMonthly };
}
