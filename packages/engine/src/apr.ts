// Annual percentage rate for a loan with monthly payments. The actuarial method in 12 CFR 1026, Appendix J.
import { dec, toCents } from "./money.ts";
import type { Cents } from "./money.ts";
import { addDays, addMonths, dayOfMonth, daysBetween } from "./dates.ts";
import { schedule, yearPart } from "./schedule.ts";
import type { Terms } from "./schedule.ts";
import type { Day } from "./dates.ts";

/** Full months counted back from the later date, then the days left over divided by 30. */
export function unitPeriods(from: Day, to: Day, unit = 1): { full: number; part: number } {
  let months = 0;
  while (addMonths(to, -(months + 1), dayOfMonth(to)) >= from) months++;
  const days = daysBetween(from, addMonths(to, -months, dayOfMonth(to)));
  if (unit === 1) return { full: months, part: days / 30 };
  // Appendix J, (b)(5): a multiple of a month counts 30 days a month. A year counts whole months, or days over 365.
  if (unit < 12) { const all = months * 30 + days, full = Math.floor(all / (unit * 30)); return { full, part: (all - full * unit * 30) / (unit * 30) }; }
  const full = Math.floor(months / 12), left = months - full * 12;
  return { full, part: days === 0 ? left / 12 : daysBetween(from, addMonths(to, -full * 12, dayOfMonth(to))) / 365 };
}
/** The common time between payments: the one that comes most often, and the shorter one of two. Appendix J, (b)(4). */
export function unitOf(start: Day, payments: readonly { due: Day }[]): number {
  const seen = new Map<number, number>();
  let last = start;
  for (const p of payments) { const m = Math.min(12, Math.max(1, Math.round(daysBetween(last, p.due) / 30.4375))); seen.set(m, (seen.get(m) ?? 0) + 1); last = p.due; }
  return [...seen].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0]?.[0] ?? 1;
}
/** `financed` is what the borrower can really use: the loan less fees paid up front. */
export function apr(financed: Cents, start: Day, payments: readonly { due: Day; amount: Cents }[], unit = 1): string {
  const at = payments.map((p) => ({ ...unitPeriods(start, p.due, unit), amount: p.amount }));
  const worth = (i: number): number => at.reduce((t, p) => t + p.amount / ((1 + p.part * i) * (1 + i) ** p.full), 0);
  let low = 0, high = 1;
  if (worth(0) <= financed) return "0.00";
  for (let k = 0; k < 200 && high - low > 1e-14; k++) { const mid = (low + high) / 2; if (worth(mid) > financed) low = mid; else high = mid; }
  return dec(((low + high) / 2) * (1200 / unit)).toFixed(2);
}

/** The APR of a loan by its plan. `fee` is paid up front, so the borrower cannot use it. */
export function loanApr(t: Terms, fee: Cents): string {
  const rows = schedule(t).rows.map((r) => ({ due: r.due, amount: r.principal + r.interest }));
  if (t.plan?.kind !== "build") return apr(t.principal - fee, t.start, rows, t.plan ? unitOf(t.start, rows) : 1);
  // Appendix D, part II: half of the money is taken as out for all the building time. That interest counts like
  // a fee. The first payment period is half of the building time plus the time to the first equal payment.
  const k = t.plan.months, end = rows[k - 1]!.due, interest = toCents(yearPart(t.basis, t.start, end, t.dueDay ?? dayOfMonth(t.firstDue)).times(t.rate).div(100).times(t.principal).div(2));
  return apr(t.principal - fee - interest, addDays(t.start, Math.round(daysBetween(t.start, end) / 2)), rows.slice(k));
}
