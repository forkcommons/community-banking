import { balance, COA, MONTHS, totals, YEAR } from "./model.ts";
import type { Institution, Kind } from "./model.ts";

/** Changes the finished year by the slider values. Slider values equal to the real year give the real result. */
export function estimate(i: Institution, cost: number, lossPct: number, ratePct: number): { result: number; left: number; ratio: number; years: number } {
  const t = totals(i), avgDep = t.depInterest / i.cfg.depositRate;
  const result = Math.round(t.income - cost * 100 - (t.loans * lossPct) / 100 - (avgDep * ratePct) / 100);
  const start = -balance(i, "capital"), left = start + result;
  return { result, left, ratio: left / (t.assets + result - t.result), years: result < 0 ? start / -result : Infinity };
}

/** Tax on profit. 21% federal plus Colorado's top rate from 2027, 8.4%. See docs/real-costs.md. */
export const TAX: Record<Kind, number> = { bank: 0.276, npo: 0.276, cu: 0, city: 0 };
/** Yearly loan losses in the hard years 4 to 6, the severe loss rate in docs/research/bank-cost-budget.md. */
export const HARD_LOSS = 1.28;
export interface Ahead { result: number; tax: number; left: number; assets: number; ratio: number }
/** The owners' money after tax on the finished year's profit. */
export function startMoney(i: Institution): number {
  const t = totals(i);
  return t.ownersMoney - Math.round(TAX[i.cfg.kind] * Math.max(0, t.result));
}
/** Ten more years like the finished one. Rates stay the same. All profit stays inside. Stops when the owners' money is gone. */
export function tenYears(i: Institution, growPct: number, costPct: number, lossPct: number, hard: boolean): Ahead[] {
  const t = totals(i), open = totals(i, -1), avg = (a: number, b: number): number => (a + b) / 2;
  const earn = t.income / avg(open.assets, t.assets), lent = t.loans / t.assets;
  const out: Ahead[] = [];
  let dep = t.deposits, left = startMoney(i), assets = dep + left, cost = t.running, past = 0;
  for (let y = 1; y <= 10; y++) {
    const dep1 = dep * (1 + growPct / 100), mid = avg(assets, dep1 + left);
    cost *= 1 + costPct / 100;
    const loss = hard && y >= 4 && y <= 6 ? Math.max(lossPct, HARD_LOSS) : lossPct;
    const before = mid * earn - avg(dep, dep1) * i.cfg.depositRate - cost - (mid * lent * loss) / 100;
    // Past losses can cancel up to 80% of a later year's profit.
    const use = Math.min(past, 0.8 * Math.max(0, before)), tax = Math.round(TAX[i.cfg.kind] * Math.max(0, before - use));
    past += Math.max(0, -before) - use;
    const result = Math.round(before) - tax;
    left += result; dep = dep1; assets = dep + left;
    out.push({ result, tax, left, assets, ratio: left / assets });
    if (left <= 0) break;
  }
  return out;
}

type Cell = string | number;
export function csv(rows: Cell[][]): string {
  return rows.map((r) => r.map((c) => { const s = String(c); return /[",\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s; }).join(",")).join("\n") + "\n";
}
const money = (c: number): string => (c / 100).toFixed(2);
export const FILES: { id: string; what: string; rows: (i: Institution) => Cell[][]; total: (i: Institution) => number }[] = [
  { id: "accounts", what: "Every deposit account and its balance", total: (i) => totals(i).deposits,
    rows: (i) => [["account", "holder", "type", "opening", "balance"], ...i.accounts.map((a) => [a.id, a.holder, a.type, money(a.opening), money(a.balance)])] },
  { id: "loans", what: "Every loan and what is still owed", total: (i) => totals(i).loans,
    rows: (i) => [["loan", "borrower", "type", "rate", "months", "our_part_at_start", "still_owed", "days_late"], ...i.loans.map((l) => [l.id, l.borrower, l.type, l.rate, l.months, money(l.opening), money(l.balances[11] as number), l.daysLate])] },
  { id: "loan-shares", what: "Each lender's part of a shared loan when the year began", total: (i) => i.loans.flatMap((l) => l.shares ?? []).reduce((t, s) => t + s.cents, 0),
    rows: (i) => [["loan", "lender", "amount"], ...i.loans.flatMap((l) => (l.shares ?? []).map((s) => [l.id, s.who, money(s.cents)]))] },
  { id: "journal", what: "Every entry in the books", total: () => 0,
    rows: (i) => [["entry", "date", "what", "account", "amount"], ...i.journal.flatMap((e) => e.lines.map((l) => [e.id, e.month < 0 ? `Start ${YEAR}` : `${MONTHS[e.month]} ${YEAR}`, e.what, COA[l.account] ?? l.account, money(l.cents)]))] },
];
