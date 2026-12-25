// The list of ledger accounts, and how a loan's changes become ledger lines.
// In a line, plus means debit and minus means credit. Every entry adds up to zero.
import { add, split } from "./money.ts";
import type { Cents } from "./money.ts";
import { interestDue } from "./loan.ts";
import type { LoanState } from "./loan.ts";

export type Group = "asset" | "debt" | "equity" | "income" | "cost";
export interface GlAccount { code: string; name: string; group: Group }
export const GL = {
  cash: "1000", fromPartners: "1010", safeBonds: "1100", localBonds: "1110", bondInterest: "1120",
  loans: "1200", partsSold: "1205", partsBought: "1210", loanInterest: "1220", loanFees: "1230", reserve: "1290",
  deposits: "2000", depositInterest: "2100", toPartners: "2200", partnerInterest: "2210", transfersOut: "2300",
  capital: "3000", kept: "3100",
  inLoans: "4000", inSafe: "4010", inLocal: "4020", inFees: "4100",
  coDeposits: "5000", coStaff: "5100", coTech: "5110", coOther: "5120", coLoss: "5200",
} as const;
export const CHART: readonly GlAccount[] = [
  { code: "1000", name: "Cash", group: "asset" }, { code: "1010", name: "Owed to us by partner lenders", group: "asset" },
  { code: "1100", name: "US government bonds", group: "asset" }, { code: "1110", name: "Local government bonds", group: "asset" }, { code: "1120", name: "Bond interest earned, not yet received", group: "asset" },
  { code: "1200", name: "Loans", group: "asset" }, { code: "1205", name: "Parts of our loans that partners own", group: "asset" }, { code: "1210", name: "Our parts of partners' loans", group: "asset" },
  { code: "1220", name: "Loan interest earned, not yet paid", group: "asset" }, { code: "1230", name: "Late fees not yet paid", group: "asset" }, { code: "1290", name: "Set aside for bad loans", group: "asset" },
  { code: "2000", name: "Deposits", group: "debt" }, { code: "2100", name: "Deposit interest owed, not yet paid", group: "debt" }, { code: "2200", name: "Collected for partner lenders", group: "debt" },
  { code: "2210", name: "Partners' part of loan interest not yet paid", group: "debt" }, { code: "2300", name: "Transfers on the way out", group: "debt" },
  { code: "3000", name: "Owners' money put in", group: "equity" }, { code: "3100", name: "Results of earlier years", group: "equity" },
  { code: "4000", name: "Interest from loans", group: "income" }, { code: "4010", name: "Interest from US bonds", group: "income" }, { code: "4020", name: "Interest from local bonds", group: "income" }, { code: "4100", name: "Fees", group: "income" },
  { code: "5000", name: "Interest paid on deposits", group: "cost" }, { code: "5100", name: "Staff", group: "cost" }, { code: "5110", name: "Computer systems", group: "cost" }, { code: "5120", name: "Other running costs", group: "cost" }, { code: "5200", name: "Cost of bad loans", group: "cost" },
];
/** Debts, owners' money and income normally have a credit balance. We show them as plus. */
export const sign = (g: Group): 1 | -1 => (g === "asset" || g === "cost" ? 1 : -1);

/** Where one loan stands, for each owner. Owner 0 is the lender that runs the loan. */
export interface Part { principal: Cents; income: Cents; interestPaid: Cents; collected: Cents; lost: Cents }
export function parts(s: LoanState, weights: readonly number[]): Part[] {
  const waiting = s.stopped || s.status !== "active" ? 0 : interestDue(s);
  const principal = split(s.principal, weights), lost = split(s.lost, weights), lent = split(s.lent, weights);
  const interestPaid = split(s.interestPaid, weights), income = split(s.interestPaid + waiting, weights), back = split(s.recovered, weights);
  return weights.map((_, i) => ({
    principal: principal[i]!, income: income[i]!, interestPaid: interestPaid[i]!, lost: lost[i]! - back[i]!,
    collected: lent[i]! - principal[i]! - lost[i]! + interestPaid[i]! + back[i]!,
  }));
}
export type Posting = Map<string, Cents>;
export const put = (p: Posting, account: string, amount: Cents): void => { const v = (p.get(account) ?? 0) + amount; if (v === 0) p.delete(account); else p.set(account, v); };

/**
 * The ledger lines that move the books from one loan state to the next.
 * "loan" is the loan's own ledger account. `cash` is the account that paid or got the money.
 */
export function loanPosting(before: LoanState | null, after: LoanState, weights: readonly number[], cash: string): Posting {
  const p: Posting = new Map();
  const book = (s: LoanState, k: 1 | -1): void => {
    const own = parts(s, weights), [me, ...rest] = own as [Part, ...Part[]], waiting = s.stopped || s.status !== "active" ? 0 : interestDue(s);
    const sold = add(rest.map((r) => r.principal));
    put(p, "loan", k * s.principal);
    put(p, GL.partsSold, -k * sold);
    put(p, GL.loanInterest, k * waiting);
    put(p, GL.loanFees, k * s.fees);
    put(p, GL.partnerInterest, -k * add(rest.map((r) => r.income - r.interestPaid)));
    put(p, GL.toPartners, -k * add(rest.map((r) => r.collected)));
    put(p, GL.inLoans, -k * me.income);
    put(p, GL.inFees, -k * (s.feesPaid + s.fees));
    put(p, GL.reserve, k * me.lost);
    // Partners paid for their parts on the first day, so our cash went out only for our own part.
    const lentParts = split(s.lent, weights);
    put(p, cash, k * (s.principalPaid + s.interestPaid + s.feesPaid + s.recovered) - k * lentParts[0]!);
  };
  book(after, 1);
  if (before) book(before, -1);
  if (add([...p.values()]) !== 0) throw new Error("loan posting does not add up to zero");
  return p;
}
/** The same for a lender that owns part of a partner's loan. It learns of changes from the partner's notices. */
export function partPosting(before: Part | null, after: Part, bought: Cents): Posting {
  const p: Posting = new Map();
  const book = (x: Part, k: 1 | -1): void => {
    put(p, GL.partsBought, k * x.principal); put(p, GL.loanInterest, k * (x.income - x.interestPaid));
    put(p, GL.fromPartners, k * x.collected); put(p, GL.inLoans, -k * x.income); put(p, GL.reserve, k * x.lost);
    put(p, GL.cash, -k * bought);
  };
  book(after, 1);
  if (before) book(before, -1);
  if (add([...p.values()]) !== 0) throw new Error("part posting does not add up to zero");
  return p;
}
