import { addDays, addMonths, apply, advance, dayOfMonth, interestDue, openLoan, payoff, pastDue } from "../src/index.ts";
import type { Basis, LoanEvent, LoanState, LoanTerms } from "../src/index.ts";

/** Repeatable random numbers. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = Math.imul(a ^ (a >>> 15), a | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
export interface Story { terms: LoanTerms; events: LoanEvent[]; states: LoanState[] }

/** A made-up borrower: pays on time, late, early, too little, or not at all. */
export function story(seed: number): Story {
  const r = rng(seed), int = (a: number, b: number): number => a + Math.floor(r() * (b - a + 1));
  const basis = (["actual/365", "actual/actual", "actual/360", "30/360"] as Basis[])[int(0, 3)]!;
  const start = addDays("2023-01-01", int(0, 1200)), dueDay = int(1, basis === "30/360" ? 28 : 31);
  let firstDue = addMonths(start, 1, dueDay);
  if (r() < 0.2) firstDue = addMonths(start, 2, dueDay);
  const terms: LoanTerms = {
    principal: int(50_000, 40_000_000), rate: (int(0, 1799) / 100).toFixed(2), basis, start, firstDue, dueDay, count: int(1, 36),
    lateFee: int(0, 3) * 1000, graceDays: int(5, 15), order: r() < 0.7 ? ["interest", "principal", "fees"] : ["fees", "interest", "principal"],
  };
  const events: LoanEvent[] = [], states: LoanState[] = [];
  let s = openLoan(terms);
  const kind = r(), days = int(20, 700);
  const act = (e: LoanEvent): void => { s = apply(s, terms, e); events.push(e); states.push(s); };
  for (let k = 0; k < days && s.status === "active"; k++) {
    s = advance(terms, s, addDays(s.day, 1));
    const due = s.owed.find((o) => o.due === s.day), dice = r();
    if (due && dice > kind * 0.6) act({ type: "pay", day: s.day, amount: Math.max(1, Math.min(payoff(s), due.amount - due.paid)) });
    else if (dice < 0.01) act({ type: "pay", day: s.day, amount: int(1, Math.max(1, Math.min(payoff(s), 500_000))) });
    else if (dice < 0.013 && pastDue(s) === 0 && s.principal > 1000) act({ type: "pay", day: s.day, amount: int(1, s.principal), principalOnly: true });
    else if (dice < 0.015) act({ type: "rate", day: s.day, rate: (int(0, 1799) / 100).toFixed(2) });
    else if (dice < 0.017 && s.fees > 0) act({ type: "waive", day: s.day, amount: int(1, s.fees) });
    else if (dice < 0.0175) act({ type: "pay", day: s.day, amount: payoff(s) });
    else if (dice > 0.998 && s.stopped) act({ type: "lose", day: s.day });
  }
  void interestDue; void dayOfMonth;
  states.push(s);
  return { terms, events, states };
}
