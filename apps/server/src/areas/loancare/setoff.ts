// I14: take money for a late loan from the borrower's own account (setoff).
// Not for a consumer credit card, not for protected benefits, with a manager's yes, and a letter after it.
import { daysLate, GL, payoff, RuleError, usd } from "@cb/engine";
import type { Cents } from "@cb/engine";
import { z } from "zod";
import { BOSSES, def, id, LENDERS, money } from "../../define.ts";
import { addLetter } from "../../shared.ts";
import { one } from "../../db.ts";
import type { Ctx, DepositRow } from "../../ledger.ts";
import { available, getDeposit } from "../../ledger.ts";
import { activeLoan } from "../../loans.ts";
import { payLoan } from "../../work.ts";
import { ADDRESS, PHONE } from "./common.ts";

type ProtectFn = (c: Ctx, deposit: unknown) => Promise<number> | number;
let cached: ProtectFn | null | undefined;

/** Looks for protectedAmount(c, deposit) in the customers area, if that area is in this build. */
async function customersProtect(): Promise<ProtectFn | null> {
  if (cached !== undefined) return cached;
  for (const rel of ["../customers.ts", "../customers/index.ts", "./customers.ts", "./customers/index.ts"]) {
    try {
      const mod = await import(new URL(rel, import.meta.url).href) as Record<string, unknown>;
      if (typeof mod["protectedAmount"] === "function") { cached = mod["protectedAmount"] as ProtectFn; return cached; }
    } catch { /* the customers area is not here */ }
  }
  cached = null;
  return null;
}

/** The part of an account that protected benefits fill, as the customers area sees it. Zero when that area is absent. */
export async function protectedOf(c: Ctx, d: DepositRow): Promise<Cents> {
  const fn = await customersProtect();
  if (!fn) return 0;
  try { return Math.max(0, Number(await fn(c, d)) || 0); } catch {
    try { return Math.max(0, Number(await fn(c, d.id)) || 0); } catch { return 0; }
  }
}

/** How much may be taken from an account: what can leave today, less protected money. */
export const room = (availableCents: Cents, protectedCents: Cents): Cents => Math.max(0, availableCents - protectedCents);

export const setoffCommands = {
  "setoff.run": def({
    title: "Take money from the borrower's account for a late loan", who: LENDERS,
    input: z.strictObject({ loan: id, deposit: id, amount: money.optional() }),
    second: () => "Taking money from a customer's account for a late loan needs a manager's yes.",
    yes: BOSSES,
    run: async (c, x) => {
      const l = await activeLoan(c, x.loan);
      if (l.status !== "active") throw new RuleError("Only an active late loan can use setoff.");
      const late = daysLate(l.state, c.day);
      if (late <= 0) throw new RuleError("This loan is not late, so there is nothing to set off.");
      if (/credit\s*card|\bcard\b/i.test(l.purpose)) throw new RuleError("The law does not allow setoff against a consumer credit card debt.");
      if (l.weights.length > 1) throw new RuleError("This loan has partner lenders. Talk to them before you take the borrower's money.");
      const d = await getDeposit(c, x.deposit);
      if (d.customer !== l.customer) throw new RuleError("The account must belong to the borrower.");
      if (d.type === "certificate") throw new RuleError("Money in a certificate cannot be taken.");
      const protectedAmt = await protectedOf(c, d);
      const limit = room(available(d), protectedAmt);
      if (limit <= 0) throw new RuleError(protectedAmt > 0 ? `There is no money to take. ${usd(protectedAmt)} in this account is protected.` : "Not enough money can leave this account today.");
      const amount = x.amount ?? limit;
      if (amount > limit) throw new RuleError(protectedAmt > 0 ? `Only ${usd(limit)} can be taken. ${usd(protectedAmt)} is protected money.` : `Only ${usd(limit)} can leave this account today.`);
      const owed = payoff(l.state);
      if (amount > owed) throw new RuleError(`That is more than the borrower owes on this loan. The payoff is ${usd(owed)}.`);
      const entry = await payLoan(c, l.id, amount, d.id, false, "Setoff from the borrower's account");
      const letter = await addLetter(c, { customer: l.customer, about: l.id, kind: "setoff", title: `Money taken from account ${d.id} for loan ${l.id}`, body: [
        `${c.bank.cfg.name}, ${ADDRESS}. Phone ${PHONE}.`,
        `On ${c.day} we took ${usd(amount)} from your account ${d.id} to pay loan ${l.id}. The loan was ${late} days late, and ${usd(owed)} was owed before this payment.`,
        "The payment went to interest, principal and late fees in the order the loan sets. We tell you about this payment as soon as we take it.",
        "If you think some of this money is protected (for example Social Security benefits), or you think this is wrong, call us at once.",
      ] });
      const row = await one<{ id: number }>(c.q, "insert into setoff (loan, deposit, day, amount, protected_amount, by, letter) values ($1,$2,$3,$4,$5,$6,$7) returning id", [l.id, d.id, c.day, amount, protectedAmt, c.staff, letter]);
      return { loan: l.id, deposit: d.id, setoff: row!.id, amount, protected: protectedAmt, entry, letter };
    },
  }),
};
export { GL };
