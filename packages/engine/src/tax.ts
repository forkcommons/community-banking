// Income tax of a bank for the year so far, in a simple form.
// Left out: the other differences between the books and the tax return, such as money set aside for bad loans,
// interest cost of holding local bonds, and Colorado's own additions and credits.
import { dec, toCents } from "./money.ts";
import type { Cents } from "./money.ts";

export interface TaxIn { result: Cents; freeInterest: Cents; lossLeft: Cents; federalPercent: string; statePercent: string; lossUsePercent: string }
export interface TaxOut { taxable: Cents; lossUsed: Cents; state: Cents; federal: Cents; total: Cents }
const part = (x: Cents, percent: string): Cents => toCents(dec(x).times(percent).div(100));
/** `result` is income less costs before income tax. A loss of an earlier year lowers the taxable income, but only by part of it. */
export function incomeTax(x: TaxIn): TaxOut {
  const taxable = x.result - x.freeInterest, base = Math.max(0, taxable);
  const lossUsed = Math.min(x.lossLeft, Math.floor(dec(base).times(x.lossUsePercent).div(100).toNumber()));
  // The state tax is a cost in the federal return.
  const state = part(base - lossUsed, x.statePercent), federal = part(Math.max(0, base - lossUsed - state), x.federalPercent);
  return { taxable, lossUsed, state, federal, total: state + federal };
}
