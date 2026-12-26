import { addDays, addMonths, apply, advance, dayOfMonth, interestDue, openLoan, payoff, pastDue } from "../src/index.ts";
import { advanceLine, applyLine, lineDaysLate, lineFree, linePastDue, linePayoff, openLine } from "../src/index.ts";
import type { Basis, LineEvent, LineState, LineTerms, LoanEvent, LoanState, LoanTerms, Plan } from "../src/index.ts";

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

export const PLAN_KINDS: readonly Plan["kind"][] = ["interest-only", "balloon", "seasons", "every", "build"];
/** A made-up loan with another payment plan. A building loan is paid out in steps. A part may be sold. */
export function planStory(seed: number): Story {
  const r = rng(seed), int = (a: number, b: number): number => a + Math.floor(r() * (b - a + 1));
  const kind = PLAN_KINDS[seed % PLAN_KINDS.length]!, basis = (["actual/365", "actual/actual", "actual/360", "30/360"] as Basis[])[int(0, 3)]!;
  const start = addDays("2023-01-01", int(0, 1200)), dueDay = int(1, 28);
  let firstDue = addMonths(start, 1, dueDay), count = int(3, 36), plan: Plan;
  if (kind === "interest-only") plan = { kind, months: int(1, count - 1) };
  else if (kind === "balloon") plan = { kind, over: count + int(1, 300) };
  else if (kind === "seasons") { const months = [...new Set([int(1, 12), int(1, 12), int(1, 12)])]; while (!months.includes(Number(firstDue.slice(5, 7)))) firstDue = addMonths(firstDue, 1, dueDay); plan = { kind, months }; count = int(2, 12); }
  else if (kind === "every") { const months = r() < 0.6 ? 3 : 12; firstDue = addMonths(start, months, dueDay); plan = { kind, months }; count = int(2, 12); }
  else { count = int(8, 36); plan = { kind, months: int(2, 6) }; }
  const terms: LoanTerms = { principal: int(100_000, 40_000_000), rate: (int(1, 1799) / 100).toFixed(2), basis, start, firstDue, dueDay, count, plan, lateFee: int(0, 3) * 1000, graceDays: int(5, 15), order: ["interest", "principal", "fees"] };
  const events: LoanEvent[] = [], states: LoanState[] = [];
  let s = openLoan(terms);
  const lazy = r(), days = int(60, 900);
  const act = (e: LoanEvent): void => { s = apply(s, terms, e); events.push(e); states.push(s); };
  if (kind === "build") act({ type: "draw", day: s.day, amount: int(1, Math.floor(terms.principal / 2)) });
  for (let k = 0; k < days && s.status === "active"; k++) {
    s = advance(terms, s, addDays(s.day, 1));
    const due = s.owed.find((o) => o.due === s.day), dice = r(), room = terms.principal - s.lent;
    if (due && dice > lazy * 0.6 && due.amount > due.paid && payoff(s) > 0) act({ type: "pay", day: s.day, amount: Math.max(1, Math.min(payoff(s), due.amount - due.paid)) });
    else if (dice < 0.01 && payoff(s) > 0) act({ type: "pay", day: s.day, amount: int(1, Math.max(1, Math.min(payoff(s), 500_000))) });
    else if (dice < 0.012 && pastDue(s) === 0 && s.principal > 1000) act({ type: "pay", day: s.day, amount: int(1, Math.floor(s.principal / 2)), principalOnly: true });
    else if (dice < 0.015) act({ type: "rate", day: s.day, rate: (int(0, 1799) / 100).toFixed(2) });
    else if (dice < 0.04 && kind === "build" && room > 0 && s.day < s.owed.filter((o) => o.io).at(-1)!.due) act({ type: "draw", day: s.day, amount: int(1, room) });
    else if (dice < 0.017 && kind !== "build" && !s.sold && !s.stopped && s.principal > 1000) act({ type: "sell", day: s.day, amount: int(1, s.principal - 1) });
    else if (dice < 0.0175 && payoff(s) > 0) act({ type: "pay", day: s.day, amount: payoff(s) });
    else if (dice > 0.998 && s.stopped) act({ type: "lose", day: s.day });
  }
  states.push(s);
  return { terms, events, states };
}

export interface LineStory { terms: LineTerms; events: LineEvent[]; states: LineState[] }
/** A made-up user of a credit line: takes money, pays bills or not, takes again. */
export function lineStory(seed: number): LineStory {
  const r = rng(seed), int = (a: number, b: number): number => a + Math.floor(r() * (b - a + 1));
  const start = addDays("2023-01-01", int(0, 1200)), months = int(3, 36), ends = addMonths(start, months);
  const terms: LineTerms = { limit: int(50_000, 20_000_000), rate: (int(0, 1799) / 100).toFixed(2), start, ends, drawUntil: r() < 0.5 ? ends : addMonths(start, int(1, months)), dueDay: int(15, 28), minPercent: String(int(1, 10)), minAmount: int(1, 100) * 100, lateFee: int(0, 3) * 1000, graceDays: int(5, 15) };
  const events: LineEvent[] = [], states: LineState[] = [];
  let s = openLine(terms);
  const lazy = r(), days = int(40, 900);
  const act = (e: LineEvent): void => { s = applyLine(s, terms, e); events.push(e); states.push(s); };
  for (let k = 0; k < days && s.status === "open"; k++) {
    s = advanceLine(terms, s, addDays(s.day, 1));
    const late = s.owed.find((o) => o.amount > o.paid), dice = r(), free = lineFree(terms, s), all = linePayoff(s);
    if (late && late.due === s.day && dice > lazy * 0.6 && all > 0) act({ type: "pay", day: s.day, amount: Math.min(all, late.amount - late.paid) });
    else if (dice < 0.05 && free > 0) act({ type: "draw", day: s.day, amount: int(1, free) });
    else if (dice < 0.065 && all > 0) act({ type: "pay", day: s.day, amount: r() < 0.3 ? all : int(1, all) });
    else if (dice < 0.068) act({ type: "rate", day: s.day, rate: (int(0, 1799) / 100).toFixed(2) });
    else if (dice < 0.07) act({ type: "limit", day: s.day, limit: int(10_000, 20_000_000) });
    else if (dice < 0.072) act({ type: "freeze", day: s.day, on: !s.frozen });
    else if (dice < 0.074 && s.fees > 0) act({ type: "waive", day: s.day, amount: int(1, s.fees) });
    else if (dice > 0.998 && s.stopped) act({ type: "lose", day: s.day });
  }
  void lineDaysLate; void linePastDue; void interestDue; void dayOfMonth;
  states.push(s);
  return { terms, events, states };
}
