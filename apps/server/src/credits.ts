// Loans and credit lines as one list, so that each part of the program counts both. A loan is never counted twice:
// a number is either a loan (L-) or a line (R-).
import { addMonths, daysLate, lineDaysLate, linePastDue, linePayoff, pastDue, payoff, RuleError, split } from "@cb/engine";
import type { Cents, Day, LineState, LineTerms, LoanState, LoanTerms } from "@cb/engine";
import { many, one } from "./db.ts";
import type { Q } from "./db.ts";

export interface Credit {
  id: string; kind: "loan" | "line"; product: "term" | "business" | "home" | "overdraft"; customer: string; borrower: string; person: boolean; purpose: string; status: string;
  terms: LoanTerms & LineTerms; state: (LoanState & LineState) | null; weights: number[]; asked: Day; original: Cents;
  may_refuse: boolean; // the line's agreement lets us refuse more money at any time
}
const SQL = "select x.*, c.name borrower, c.kind = 'person' person from credits x join customer c on c.id = x.customer";
/** Every loan and line with one of these states, in the order of their numbers. */
export const credits = (q: Q, statuses: readonly string[] = ["active"]): Promise<Credit[]> => many<Credit>(q, `${SQL} where x.status = any($1) and x.state is not null order by x.id`, [statuses]);
export const findCredit = async (q: Q, id: string): Promise<Credit | undefined> => one<Credit>(q, `${SQL} where x.id = $1`, [id]);
export async function needCredit(q: Q, id: string): Promise<Credit> {
  const x = await findCredit(q, id);
  if (!x) throw new RuleError(`There is no loan or credit line ${id}.`);
  return x;
}
export const isLine = (x: { kind: string }): boolean => x.kind === "line";
export const lateDays = (x: Credit): number => (x.state ? (isLine(x) ? lineDaysLate(x.state) : daysLate(x.state)) : 0);
export const overdueOf = (x: Credit): Cents => (x.state ? (isLine(x) ? linePastDue(x.state) : pastDue(x.state)) : 0);
export const payoffOf = (x: Credit): Cents => (x.state ? (isLine(x) ? linePayoff(x.state) : payoff(x.state)) : 0);
/** The part that is still owed to us. A partner's part of a shared loan is not ours. */
export const ownPrincipal = (x: Credit): Cents => (x.state ? split(x.state.principal, x.weights)[0]! : 0);
/** A home line or a home loan, for the rules that treat homes differently. */
export const onHome = (x: { kind: string; product: string; purpose: string }): boolean => (isLine(x) ? x.product === "home" : /home|mortgage|housing|dwelling/i.test(x.purpose));
/** What the risk rules call it. A line's purpose is free words, so its kind decides. */
export const riskPurpose = (x: { kind: string; product: string; purpose: string; person?: boolean }): string =>
  !isLine(x) ? x.purpose : x.product === "home" ? "Home" : x.product === "business" || x.person === false ? "Business" : "Personal";
/** "loan L-00001" or "credit line R-00001". */
export const creditName = (x: { id: string; kind: string }): string => `${isLine(x) ? "credit line" : "loan"} ${x.id}`;

/**
 * What we expect a line to pay back each month until it ends, if nothing more is taken: the bills that are open now,
 * then the interest and the smallest part of the money in use, and everything that is left at the end. An estimate, not a bill.
 */
export function linePlan(x: Credit): { due: Day; principal: Cents; amount: Cents }[] {
  const s = x.state!, t = x.terms, out: { due: Day; principal: Cents; amount: Cents }[] = [];
  const open = s.owed.reduce((n, o) => n + (o.due >= s.day ? o.amount - o.paid : 0), 0);
  let left = s.principal;
  // The open bill holds interest too; we take all of it as money in, and its part above interest off the principal.
  if (open > 0) { const part = Math.min(left, Math.max(0, open - Math.round(Number(s.accrued)))); const due = s.owed.filter((o) => o.due >= s.day && o.paid < o.amount)[0]!.due; out.push({ due, principal: part, amount: open }); left -= part; }
  const from = open > 0 ? addMonths(out[0]!.due, 1) : addMonths(s.day, 1, t.dueDay);
  for (let due = from; left > 0; due = addMonths(due, 1, t.dueDay)) {
    const months = (Number(t.ends.slice(0, 4)) - Number(due.slice(0, 4))) * 12 + Number(t.ends.slice(5, 7)) - Number(due.slice(5, 7)) + 1;
    const interest = Math.round((left * Number(s.rate)) / 1200);
    const part = months <= 1 ? left : due >= t.drawUntil ? Math.ceil(left / months) : Math.min(left, Math.max(t.minAmount - interest, Math.ceil((left * Number(t.minPercent)) / 100)));
    out.push({ due, principal: part, amount: part + interest }); left -= part;
  }
  return out;
}

export interface Promised { id: string; what: "line" | "building" | "approved"; product: Credit["product"]; customer: string; borrower: string; person: boolean; purpose: string; unused: Cents; months: number; cancelable: boolean; /** A building loan: the months of building that are left. */ build?: number }
/** A loan that has a yes and is not paid out yet: our own, or our part of a partner's loan (`terms` is then empty). */
export interface Waiting { id: string; customer: string; borrower: string; person: boolean; purpose: string; amount: Cents; terms: LoanTerms | null; matures: Day | null }
export async function approvedNotPaid(q: Q): Promise<Waiting[]> {
  return many<Waiting>(q, `select l.id, l.customer, c.name borrower, c.kind = 'person' person, l.purpose, l.own_part amount, l.terms, null::date matures from loan l join customer c on c.id = l.customer where l.status = 'approved'
    union all select b.id, coalesce(c.id, ''), b.borrower, coalesce(c.kind = 'person', false), b.purpose, b.amount, null, b.matures from bought b left join lateral (select id, kind from customer where lower(name) = lower(b.borrower) order by id limit 1) c on true where b.status = 'accepted'
    order by 1`);
}
/** Money that we said we would still pay out: approved loans that wait for payout, the unused part of open lines, and building loans that are not all paid out. */
export async function promised(q: Q): Promise<Promised[]> {
  const out: Promised[] = [];
  for (const x of await credits(q)) {
    const s = x.state!, t = x.terms, months = (from: Day, to: Day): number => (Number(to.slice(0, 4)) - Number(from.slice(0, 4))) * 12 + Number(to.slice(5, 7)) - Number(from.slice(5, 7));
    let unused = 0, term = 0, build: number | undefined;
    if (isLine(x)) {
      if (s.frozen || s.day >= t.drawUntil) continue;
      unused = Math.max(0, s.limit - s.principal); term = months(t.start, t.drawUntil);
    } else if (t.plan?.kind === "build" && s.day < (s.owed.filter((o) => (o as { io?: boolean }).io).map((o) => o.due).sort().at(-1) ?? "")) {
      unused = t.principal - (s as LoanState & { lent: Cents }).lent; term = t.count;
      build = Math.max(1, months(s.day, s.owed.filter((o) => (o as { io?: boolean }).io).map((o) => o.due).sort().at(-1)!));
    }
    if (unused > 0) out.push({ id: x.id, what: isLine(x) ? "line" : "building", product: x.product, customer: x.customer, borrower: x.borrower, person: x.person, purpose: x.purpose, unused, months: term, cancelable: isLine(x) && x.may_refuse, ...(build ? { build } : {}) });
  }
  // A yes that is not paid out yet is a commitment too (12 CFR 324.2). Its term is that of the loan.
  // A building loan keeps its plan: it goes out in steps, not all at once.
  for (const w of await approvedNotPaid(q)) out.push({ id: w.id, what: w.terms?.plan?.kind === "build" ? "building" : "approved", ...(w.terms?.plan?.kind === "build" ? { build: w.terms.plan.months } : {}), product: "term", customer: w.customer, borrower: w.borrower, person: w.person, purpose: w.purpose, unused: w.amount, months: w.terms?.count ?? 13, cancelable: false });
  return out;
}
