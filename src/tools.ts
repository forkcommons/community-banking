import { balance, COA, MONTHS, totals, YEAR } from "./model.ts";
import type { Institution } from "./model.ts";

/** Changes the finished year by the slider values. Slider values equal to the real year give the real result. */
export function estimate(i: Institution, cost: number, lossPct: number, ratePct: number): { result: number; left: number; ratio: number; years: number } {
  const t = totals(i), avgDep = t.depInterest / i.cfg.depositRate;
  const result = Math.round(t.income - cost * 100 - (t.loans * lossPct) / 100 - (avgDep * ratePct) / 100);
  const start = -balance(i, "capital"), left = start + result;
  return { result, left, ratio: left / (t.assets + result - t.result), years: result < 0 ? start / -result : Infinity };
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
