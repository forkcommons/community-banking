// Pieces that more than one part of the loan-care area uses.
import { daysBetween, GL, RuleError, ruleOn, usd } from "@cb/engine";
import type { Cents, Day, LoanState, LoanTerms, Rule } from "@cb/engine";
import { one } from "../../db.ts";
import type { Bank, Q } from "../../db.ts";
import type { Role } from "../../define.ts";
import type { Ctx } from "../../ledger.ts";
import type { LoanRow } from "../../loans.ts";
import { creditName, needCredit } from "../../credits.ts";
import type { Credit } from "../../credits.ts";

/** The jobs that may see customers and their money. Board and admin work without names. */
export const SEE: Role[] = ["teller", "lender", "manager", "operations", "compliance", "auditor"];
export const LENDER_JOBS: Role[] = ["lender", "manager"];

export const PHONE = "303-555-0100";
export const ADDRESS = "100 Main Street, Vista Verde";
export const HUD_COUNSELOR = "https://www.hud.gov/i_want_to/talk_to_a_housing_counselor";
export const HUD_PHONE = "1-800-569-4287";

/** A home loan for the statements and early-contact rules. */
export const homeLoan = (purpose: string): boolean => /home|mortgage|housing|dwelling/i.test(purpose);

export const yearStart = (day: Day): Day => `${day.slice(0, 4)}-01-01`;

export const getSetting = async (q: Q, key: string, fallback: number): Promise<number> => {
  const row = await one<{ v: string }>(q, "select value #>> '{}' v from setting where key = $1", [key]);
  return row ? Number(row.v) : fallback;
};

export const setSetting = async (c: Ctx, key: string, value: number): Promise<void> => {
  await c.q.query("insert into setting (key, value) values ($1, to_jsonb($2::bigint)) on conflict (key) do update set value = excluded.value", [key, value]);
};

export const REVIEW_LIMIT_KEY = "loancare.review_limit";
export const REVIEW_LIMIT_DEFAULT: Cents = 10_000_000; // $100,000

export const ruleNum = (rules: readonly Rule[], id: string, kind: Bank["cfg"]["kind"], day: Day, fallback: number): number => {
  const x = ruleOn(rules, id, kind, day);
  return x ? Number(x.value) : fallback;
};

/** Loads one loan and refuses if it is not active. */
export const lateLoan = async (c: Ctx, id: string): Promise<LoanRow & { state: LoanState; terms: LoanTerms }> => {
  const l = await one<LoanRow>(c.q, `select l.*, l.state || jsonb_build_object('owed', l.owed) state, c.name borrower from loan l join customer c on c.id = l.customer where l.id = $1 for update of l`, [id]);
  if (!l) throw new RuleError(`There is no loan ${id}.`);
  if (!l.state || l.status !== "active") throw new RuleError(`Loan ${id} is not active.`);
  return l as LoanRow & { state: LoanState; terms: LoanTerms };
};

/** A loan or a credit line that is running, locked while we work on it. */
export const lateCredit = async (c: Ctx, id: string): Promise<Credit & { state: NonNullable<Credit["state"]> }> => {
  await c.q.query("select 1 from loan where id = $1 for update", [id]);
  await c.q.query("select 1 from credit_line where id = $1 for update", [id]);
  const x = await needCredit(c.q, id);
  if (!x.state || x.status !== "active") throw new RuleError(`The ${creditName(x)} is not active.`);
  return x as Credit & { state: NonNullable<Credit["state"]> };
};

export const borrowerKind = async (q: Q, customer: string): Promise<string> => (await one<{ kind: string }>(q, "select kind from customer where id = $1", [customer]))?.kind ?? "person";

/** Days since the first bill that is not paid in full, also after a write-off. Zero if every bill is paid. */
export const daysFromFirstUnpaid = (s: Pick<LoanState, "owed">, day: Day): number => {
  const first = s.owed.find((o) => o.paid < o.amount)?.due;
  return first ? Math.max(0, daysBetween(first, day)) : 0;
};

/** A consumer loan: a person, for something that is not a business. */
export const consumerLoan = async (q: Q, l: { customer: string; purpose: string }): Promise<boolean> =>
  (await borrowerKind(q, l.customer)) === "person" && !/business|commercial|farm/i.test(l.purpose);

export { GL, RuleError, ruleOn, usd };
