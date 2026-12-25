// Annual percentage rate for a loan with monthly payments. The actuarial method in 12 CFR 1026, Appendix J.
import { dec } from "./money.ts";
import type { Cents } from "./money.ts";
import { addMonths, dayOfMonth, daysBetween } from "./dates.ts";
import type { Day } from "./dates.ts";

/** Full months counted back from the later date, then the days left over divided by 30. */
export function unitPeriods(from: Day, to: Day): { full: number; part: number } {
  let full = 0;
  while (addMonths(to, -(full + 1), dayOfMonth(to)) >= from) full++;
  return { full, part: daysBetween(from, addMonths(to, -full, dayOfMonth(to))) / 30 };
}
/** `financed` is what the borrower can really use: the loan less fees paid up front. */
export function apr(financed: Cents, start: Day, payments: readonly { due: Day; amount: Cents }[]): string {
  const at = payments.map((p) => ({ ...unitPeriods(start, p.due), amount: p.amount }));
  const worth = (i: number): number => at.reduce((t, p) => t + p.amount / ((1 + p.part * i) * (1 + i) ** p.full), 0);
  let low = 0, high = 1;
  if (worth(0) <= financed) return "0.00";
  for (let k = 0; k < 200 && high - low > 1e-14; k++) { const mid = (low + high) / 2; if (worth(mid) > financed) low = mid; else high = mid; }
  return dec(((low + high) / 2) * 1200).toFixed(2);
}
