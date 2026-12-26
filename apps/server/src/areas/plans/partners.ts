// Shared loans after the start: a part is sold, the rate changes with every owner's yes, and lenders outside our system.
import { apply, GL, parts, RuleError, ruleOn } from "@cb/engine";
import type { Cents, LoanState } from "@cb/engine";
import { z } from "zod";
import { BOSSES, def, id, LENDERS, money, rate, text } from "../../define.ts";
import type { Commands } from "../../define.ts";
import { loadRules, many, one } from "../../db.ts";
import type { Q } from "../../db.ts";
import { post } from "../../ledger.ts";
import { activeLoan, addEvent, getLoan, isOutside, rateAnswer, saveLoan, send } from "../../loans.ts";
import { hide } from "../../secrets.ts";
import { mustKeepCap } from "../origination/core.ts";

/** What lenders outside our system own of our loans now, and what we still have to send them. */
export async function outsideShare(q: Q): Promise<{ principal: Cents; owed: Cents }> {
  const rows = await many<{ n: number; paid_over: Cents; weights: number[]; state: LoanState }>(q, "select p.n, p.paid_over, l.weights, l.state from loan_part p join outside_lender o on o.name = p.lender join loan l on l.id = p.loan where l.state is not null and jsonb_array_length(l.weights) > p.n");
  let principal = 0, owed = 0;
  for (const r of rows) { const x = parts(r.state, r.weights)[r.n]!; principal += x.principal; owed += x.collected - r.paid_over; }
  return { principal, owed };
}

export const partnerCommands: Commands = {
  "outside.add": def({
    // No second person here: the account number must not wait in the action log. Money reaches this lender only
    // after a sale or a shared loan, and each of those needs a second person.
    title: "Add a lender outside our system", who: LENDERS, hide: (x) => ({ ...x, account: `(ends in ${x.account.slice(-4)})` }),
    input: z.strictObject({ name: text, routing: z.string().regex(/^99\d{7}$/, "A made-up routing number has nine digits and starts with 99."), account: z.string().regex(/^\d{4,17}$/, "An account number has 4 to 17 digits.") }),
    run: async (c, x) => {
      if (await one(c.q, "select 1 from outside_lender where name = $1", [x.name]) || c.bank.cfg.partners.some((p) => p.id === x.name)) throw new RuleError("That lender is there already.");
      await c.q.query("insert into outside_lender values ($1,$2,$3,$4)", [x.name, x.routing, hide(x.account), x.account.slice(-4)]);
      return { lender: x.name };
    },
  }),
  "part.outside": def({
    title: "Write down the answer of an outside lender", who: BOSSES, second: () => "A second person must see the lender's written answer.",
    input: z.strictObject({ loan: id, lender: text, yes: z.boolean() }),
    run: async (c, x) => {
      if (!(await isOutside(c, x.lender))) throw new RuleError("That is not a lender outside our system.");
      const offer = await c.q.query("update loan_part set status = $3 where loan = $1 and lender = $2 and status = 'asked'", [x.loan, x.lender, x.yes ? "accepted" : "declined"]);
      if (offer.rowCount) return { loan: x.loan };
      const ask = await one<{ rate: string }>(c.q, "select rate from rate_ask where loan = $1 and lender = $2 and answer is null and closed is null", [x.loan, x.lender]);
      if (!ask) throw new RuleError("Nothing waits for an answer from that lender.");
      await rateAnswer(c, x.loan, x.lender, ask.rate, x.yes);
      return { loan: x.loan };
    },
  }),
  "loan.sell": def({
    title: "Offer a part of a loan to another lender", who: LENDERS, second: () => "Selling a part of a loan needs a second person.", input: z.strictObject({ loan: id, lender: text, amount: money }),
    run: async (c, x) => {
      const l = await activeLoan(c, x.loan);
      if (l.status !== "active" || l.weights.length > 1) throw new RuleError("Only an active loan that is all our own can be sold in part.");
      if (x.amount >= l.state.principal) throw new RuleError("We must keep a part of our own loan.");
      // The engine knows the rules of a sale. Try it on a copy before we ask.
      apply(l.state, l.terms, { type: "sell", day: l.state.day, amount: x.amount });
      if (await one(c.q, "select 1 from loan_part where loan = $1 and status <> 'declined'", [l.id])) throw new RuleError("A part of this loan is offered already.");
      if (await one(c.q, "select 1 from loan_float where loan = $1", [l.id])) throw new RuleError("A loan with a rate that moves cannot be sold in part.");
      if (await one(c.q, "select 1 from gov_loan where loan = $1", [l.id])) throw new RuleError("A loan with a government promise cannot be sold in part here.");
      await c.q.query("delete from loan_part where loan = $1", [l.id]);
      await c.q.query("insert into loan_part (loan, n, lender, amount) values ($1,1,$2,$3)", [l.id, x.lender, x.amount]);
      await send(c, x.lender, { type: "offer", loan: l.id, borrower: l.borrower, purpose: l.purpose, rate: l.state.rate, matures: l.state.owed.at(-1)!.due, whole: l.state.principal, amount: x.amount });
      return { loan: l.id };
    },
  }),
  "loan.sell.close": def({
    title: "Finish the sale of a part", who: LENDERS, second: () => "Money changes hands. This needs a second person.", input: z.strictObject({ loan: id }),
    run: async (c, x) => {
      const l = await activeLoan(c, x.loan), p = await one<{ lender: string; amount: number; status: string }>(c.q, "select lender, amount, status from loan_part where loan = $1", [l.id]);
      if (l.weights.length > 1 || !p) throw new RuleError("No sale of this loan is waiting.");
      if (p.status !== "accepted") throw new RuleError(p.status === "declined" ? "The other lender said no." : "The other lender did not answer yet.");
      // The borrower may have paid down since the offer. Sell no more than is still owed today.
      const amount = Math.min(p.amount, l.state.principal);
      if (amount <= 0) throw new RuleError("The loan is paid in full. There is no part left to sell. Take back the offer.");
      const e = { type: "sell" as const, day: l.state.day, amount }, next = apply(l.state, l.terms, e), waiting = next.sold!.accrued;
      // The buyer pays its part and its share of the interest that waits. From now on we owe it that share when the borrower pays.
      const entry = await post(c, { kind: "partners", memo: `Part of loan ${l.id} sold to ${p.lender}`, customer: l.customer }, [[GL.fed, amount + waiting], [GL.partsSold, -amount], [GL.partnerInterest, -waiting]]);
      l.weights = [...next.sold!.w];
      await c.q.query("update loan set weights = $2, own_part = $3 where id = $1", [l.id, JSON.stringify(l.weights), l.weights[0]]);
      if (amount !== p.amount) await c.q.query("update loan_part set amount = $2 where loan = $1 and status <> 'declined'", [l.id, amount]);
      await saveLoan(c, l, next);
      await addEvent(c, l.id, e, null, entry);
      return { loan: l.id, paidToUs: amount + waiting };
    },
  }),
  "loan.sell.cancel": def({
    title: "Take back an offer to sell a part", who: LENDERS, input: z.strictObject({ loan: id }),
    run: async (c, x) => {
      const l = await getLoan(c, x.loan);
      if (l.weights.length > 1) throw new RuleError("The sale is finished. It cannot be taken back.");
      const p = await one<{ lender: string }>(c.q, "select lender from loan_part where loan = $1 and status <> 'declined' order by n limit 1", [l.id]);
      if (!p) throw new RuleError("No offer for this loan is open.");
      await c.q.query("update loan_part set status = 'declined' where loan = $1 and status <> 'declined'", [l.id]);
      await send(c, p.lender, { type: "cancel", loan: l.id });
      return { loan: l.id };
    },
  }),
  "loan.rate.ask": def({
    title: "Ask the other owners for a new rate", who: LENDERS, second: () => "A new rate needs a second person.", input: z.strictObject({ loan: id, rate }),
    run: async (c, x) => {
      const l = await activeLoan(c, x.loan);
      if (l.status !== "active" || l.weights.length < 2) throw new RuleError("This is for an active shared loan. For our own loan, change the rate directly.");
      const top = ruleOn(await loadRules(c.q, c.bank.cfg.kind), "top-rate", c.bank.cfg.kind, c.day);
      if (top && Number(x.rate) > Number(top.value)) throw new RuleError(`The law does not allow this. The highest rate is ${top.value}%.`);
      await mustKeepCap(c, l.id, x.rate);
      if (await one(c.q, "select 1 from rate_ask where loan = $1 and closed is null", [l.id])) throw new RuleError("A wish for a new rate waits already.");
      for (const p of await many<{ lender: string }>(c.q, "select lender from loan_part where loan = $1 and status = 'accepted' order by n", [l.id])) {
        await c.q.query("insert into rate_ask (loan, lender, rate, day) values ($1,$2,$3,$4)", [l.id, p.lender, x.rate, c.day]);
        await send(c, p.lender, { type: "rate-ask", loan: l.id, rate: x.rate });
      }
      return { loan: l.id };
    },
  }),
  "part.rate.answer": def({
    title: "Answer a partner's wish for a new rate", who: BOSSES, second: (_c, x) => (x.yes ? "Agreeing to a new rate needs a second person." : null), input: z.strictObject({ offer: id, yes: z.boolean() }),
    run: async (c, x) => {
      const o = await one<{ lender: string; loan: string; rate: string; answer: boolean | null }>(c.q, "select * from rate_offer where id = $1 for update", [x.offer]);
      if (!o || o.answer !== null) throw new RuleError("There is no open wish with that number.");
      await c.q.query("update rate_offer set answer = $2 where id = $1", [x.offer, x.yes]);
      await send(c, o.lender, { type: "rate-answer", loan: o.loan, rate: o.rate, yes: x.yes });
      return { offer: x.offer };
    },
  }),
};
