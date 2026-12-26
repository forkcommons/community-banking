// Pieces that more than one part of the loan-care area uses.
import { GL, RuleError, ruleOn, usd } from "@cb/engine";
import type { Cents, Day, LoanState, LoanTerms, Rule } from "@cb/engine";
import { one } from "../../db.ts";
import type { Bank, Q } from "../../db.ts";
import type { Role } from "../../define.ts";
import type { Ctx } from "../../ledger.ts";
import type { LoanRow } from "../../loans.ts";

/** The jobs that may see customers and their money. Board and admin work without names. */
export const SEE: Role[] = ["teller", "lender", "manager", "operations", "compliance", "auditor"];
export const LENDER_JOBS: Role[] = ["lender", "manager"];

export const PHONE = "303-555-0100";
export const ADDRESS = "100 Main Street, Vista Verde";
export const HUD_COUNSELOR = "https://www.hud.gov/i_want_to/talk_to_a_housing_counselor";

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

export const fullName = (first: string, last: string): string => (last ? `${first} ${last}` : first);
export const moneyText = (c: Cents): string => usd(c);

/** Loads one loan and refuses if it is not active. */
export const lateLoan = async (c: Ctx, id: string): Promise<LoanRow & { state: LoanState; terms: LoanTerms }> => {
  const l = await one<LoanRow>(c.q, `select l.*, l.state || jsonb_build_object('owed', l.owed) state, c.name borrower from loan l join customer c on c.id = l.customer where l.id = $1 for update of l`, [id]);
  if (!l) throw new RuleError(`There is no loan ${id}.`);
  if (!l.state || l.status !== "active") throw new RuleError(`Loan ${id} is not active.`);
  return l as LoanRow & { state: LoanState; terms: LoanTerms };
};

export const borrowerKind = async (q: Q, customer: string): Promise<string> => (await one<{ kind: string }>(q, "select kind from customer where id = $1", [customer]))?.kind ?? "person";

export const isLate = (l: { status: string; state: LoanState | null }): boolean => !!l.state && l.status === "active" && (l.state.owed.some((o) => o.amount > o.paid && o.due < l.state!.day));

export { GL, RuleError, ruleOn, usd };
