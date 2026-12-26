// Building loans: a budget, inspections, and money paid out in steps.
import { apply, GL, pastDue, RuleError, usd as money } from "@cb/engine";
import { z } from "zod";
import { def, from, id, LENDERS, money as amountIn, text } from "../../define.ts";
import type { Commands } from "../../define.ts";
import { many, one } from "../../db.ts";
import { cashOf, getDeposit, post } from "../../ledger.ts";
import { activeLoan, addEvent, getLoan, moveLoan } from "../../loans.ts";

export interface Item { n: number; what: string; budget: number; done: number; drawn: number }
const n = z.number().int().positive();

export const buildCommands: Commands = {
  "build.budget": def({
    title: "Write the budget of a building loan", who: LENDERS, input: z.strictObject({ loan: id, items: z.array(z.strictObject({ what: text, amount: amountIn })).min(1).max(30) }),
    run: async (c, x) => {
      const l = await getLoan(c, x.loan);
      if (l.terms.plan?.kind !== "build" || !["asked", "approved"].includes(l.status)) throw new RuleError("A budget is for a building loan that is not paid out yet.");
      const sum = x.items.reduce((t, i) => t + i.amount, 0);
      if (sum !== l.terms.principal) throw new RuleError(`The budget must add up to the loan, ${money(l.terms.principal)}. It adds up to ${money(sum)}.`);
      await c.q.query("delete from build_item where loan = $1", [l.id]);
      for (const [i, item] of x.items.entries()) await c.q.query("insert into build_item (loan, n, what, budget) values ($1,$2,$3,$4)", [l.id, i + 1, item.what, item.amount]);
      return { loan: l.id };
    },
  }),
  "build.inspect": def({
    title: "Write down an inspection of the building", who: LENDERS, input: z.strictObject({ loan: id, note: text, items: z.array(z.strictObject({ n, done: z.number().int().min(0).max(100_000_000_000) })).min(1).max(30) }),
    run: async (c, x) => {
      const l = await activeLoan(c, x.loan);
      if (l.terms.plan?.kind !== "build") throw new RuleError("This is not a building loan.");
      const items = await many<Item>(c.q, "select * from build_item where loan = $1 order by n for update", [l.id]);
      for (const seen of x.items) {
        const item = items.find((i) => i.n === seen.n);
        if (!item) throw new RuleError(`The budget has no line ${seen.n}.`);
        if (seen.done > item.budget) throw new RuleError(`${item.what}: the work done cannot be worth more than the budget, ${money(item.budget)}.`);
        if (seen.done < item.drawn) throw new RuleError(`${item.what}: ${money(item.drawn)} was paid out already. The work done cannot be less.`);
        await c.q.query("update build_item set done = $3 where loan = $1 and n = $2", [l.id, seen.n, seen.done]);
      }
      await c.q.query("insert into build_check select $1, coalesce(max(n), 0) + 1, $2, $3, $4, $5 from build_check where loan = $1", [l.id, c.day, c.staff, x.note, JSON.stringify(x.items)]);
      return { loan: l.id };
    },
  }),
  "build.draw": def({
    title: "Pay out a step of a building loan", who: LENDERS, second: () => "Paying out money needs a second person.", input: z.strictObject({ loan: id, n, amount: amountIn, to: from }),
    run: async (c, x) => {
      const l = await activeLoan(c, x.loan), item = await one<Item>(c.q, "select * from build_item where loan = $1 and n = $2 for update", [l.id, x.n]);
      if (pastDue(l.state) > 0) throw new RuleError("This building loan is behind. Catch up before more money goes out.");
      if (!item) throw new RuleError(`The budget has no line ${x.n}.`);
      if (x.amount > item.done - item.drawn) throw new RuleError(`The inspection shows ${money(item.done)} of work on ${item.what}, and ${money(item.drawn)} was paid. At most ${money(item.done - item.drawn)} can go out now.`);
      if (x.to !== "cash") { const d = await getDeposit(c, x.to); if (d.customer !== l.customer || d.type === "certificate") throw new RuleError("The money must go to the borrower's own checking or savings account."); }
      const e = { type: "draw" as const, day: l.state.day, amount: x.amount };
      const entry = await moveLoan(c, l, apply(l.state, l.terms, e), GL.fed, { kind: "loan-out", memo: `Step paid out, loan ${l.id}: ${item.what}` });
      const dest = x.to === "cash" ? await cashOf(c) : x.to;
      await post(c, { kind: x.to === "cash" ? "loan-out-cash" : "loan-out", memo: `Building money, loan ${l.id}`, customer: l.customer }, [[GL.fed, x.amount], [dest, -x.amount]]);
      await c.q.query("update build_item set drawn = drawn + $3 where loan = $1 and n = $2", [l.id, x.n, x.amount]);
      await addEvent(c, l.id, e, null, entry);
      return { loan: l.id };
    },
  }),
};
