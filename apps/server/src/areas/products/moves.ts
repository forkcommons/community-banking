// Money that the program moves at night: sweeps and club payouts.
import { RuleError, yearOf, addDays, daysBetween } from "@cb/engine";
import type { Cents, Day } from "@cb/engine";
import { z } from "zod";
import { def, id, TELLERS } from "../../define.ts";
import { available, getDeposit, post } from "../../ledger.ts";
import type { Ctx, DepositRow } from "../../ledger.ts";
import { many, one } from "../../db.ts";
import { addTask, blockOn, finishTask } from "../../shared.ts";
import { depositRow, plainAccount, tryMove } from "./common.ts";
import { actTogether, TOGETHER } from "../customers/common.ts";

/** Another area can set this, so that money above the target pays down a credit line. It gives the cents it used. */
export const creditLine: { pay?: (c: Ctx, deposit: DepositRow, amount: Cents) => Promise<Cents> } = {};

export const commands = {
  "sweep.set": def({
    title: "Move spare money each night", who: TELLERS, input: z.strictObject({ deposit: id, other: id, target: z.number().int().min(0).max(100_000_000_000), refill: z.boolean().default(false) }),
    second: async (c, x) => (await one(c.q, "select 1 from signer where deposit = $1 and active", [x.deposit])) ? "A nightly move from an account with signers needs a second person." : null,
    run: async (c, x) => {
      if (x.deposit === x.other) throw new RuleError("Choose two different accounts.");
      const a = await getDeposit(c, x.deposit);
      await plainAccount(c, a, "a nightly move");
      if (await actTogether(c.q, x.deposit) || (x.refill && await actTogether(c.q, x.other))) throw new RuleError(TOGETHER);
      if (x.other.startsWith("L-")) {
        const l = await one<{ id: string; customer: string }>(c.q, "select id, customer from loan where id = $1 and status = 'active'", [x.other]);
        if (!l) throw new RuleError("There is no running loan with that number.");
        if (l.customer !== a.customer) throw new RuleError("Both must belong to the same owner.");
      } else if (x.other.startsWith("R-")) {
        const l = await one<{ id: string; customer: string; kind: string; status: string }>(c.q, "select id, customer, kind, status from credit_line where id = $1", [x.other]);
        if (!l) throw new RuleError("There is no credit line with that number.");
        if (l.kind !== "business") throw new RuleError("A nightly move pays only a business credit line.");
        if (l.customer !== a.customer) throw new RuleError("Both must belong to the same owner.");
        if (l.status !== "open") throw new RuleError("That credit line is not open.");
      } else {
        const b = await getDeposit(c, x.other);
        if (a.customer !== b.customer) throw new RuleError("Both accounts must belong to the same owner.");
        await plainAccount(c, b, "a nightly move");
      }
      if (await one(c.q, "select 1 from sweep where deposit = $1 and other = $2", [x.other, x.deposit])) throw new RuleError("The other account already moves money to this one. They would move money back and forth.");
      await c.q.query("insert into sweep values ($1,$2,$3,$4) on conflict (deposit) do update set other = excluded.other, target = excluded.target, refill = excluded.refill", [x.deposit, x.other, x.target, x.refill]);
      return { deposit: x.deposit };
    },
  }),
  "sweep.off": def({ title: "Stop the nightly move", who: TELLERS, input: z.strictObject({ deposit: id }), run: async (c, x) => { if (!(await c.q.query("delete from sweep where deposit = $1", [x.deposit])).rowCount) throw new RuleError("There is no nightly move on this account."); return { deposit: x.deposit }; } }),
  "club.target": def({
    title: "Choose where the club pays out", who: TELLERS, input: z.strictObject({ deposit: id, to: id }),
    run: async (c, x) => {
      const a = await getDeposit(c, x.deposit), b = await getDeposit(c, x.to);
      if (!(await one(c.q, "select 1 from product_info where product = $1 and payout is not null", [a.product]))) throw new RuleError("That is not a club account.");
      if (a.customer !== b.customer) throw new RuleError("The payout account must belong to the same person.");
      await plainAccount(c, b, "a club payout");
      await c.q.query("insert into club_link values ($1,$2) on conflict (deposit) do update set payout_to = excluded.payout_to", [x.deposit, x.to]);
      await finishTask(c, "products", x.deposit);
      return { deposit: x.deposit };
    },
  }),
};

const night = async (c: Ctx, src: string, to: string, amount: Cents, kind: string, memo: string): Promise<boolean> => {
  if (amount <= 0) return false;
  if ((await blockOn(c, src, "out")) || (await blockOn(c, to, "in"))) return false;
  return tryMove(c, async () => { const d = await getDeposit(c, src); await getDeposit(c, to); await post(c, { kind, memo, customer: d.customer }, [[src, amount], [to, -amount]]); });
};
export async function sweepNight(c: Ctx): Promise<number> {
  let n = 0;
  for (const s of await many<{ deposit: string; other: string; target: Cents; refill: boolean }>(c.q, "select s.* from sweep s join deposit a on a.id = s.deposit and a.status = 'open' order by s.deposit")) {
    const a = (await depositRow(c.q, s.deposit))!, b = await depositRow(c.q, s.other);
    const above = Math.min(a.balance - s.target, available(a));
    if (!b || b.status !== "open") continue;
    if (above > 0) { if (await night(c, a.id, b.id, above, "sweep", `Spare money moved from ${a.id} to ${b.id}`)) n++; }
    else if (above <= 0 && s.refill && a.balance < s.target) { const need = Math.min(s.target - a.balance, available(b)); if (need > 0 && (await night(c, b.id, a.id, need, "sweep", `Money moved from ${b.id} to fill ${a.id}`))) n++; }
  }
  return n;
}
/** The credit line or loan that a sweep names takes the spare money. It runs before the night work on loans and lines, so that the payment has the date of the day that closes. */
export async function sweepDebts(c: Ctx): Promise<number> {
  let n = 0;
  for (const s of await many<{ deposit: string; target: Cents }>(c.q, "select s.deposit, s.target from sweep s join deposit a on a.id = s.deposit and a.status = 'open' order by s.deposit")) {
    const a = (await depositRow(c.q, s.deposit))!;
    const above = Math.min(a.balance - s.target, available(a));
    if (above > 0 && creditLine.pay && !(await blockOn(c, a.id, "out"))) {
      await c.q.query("savepoint sweep_pay");
      let paid = 0;
      try { paid = await creditLine.pay(c, a, above); await c.q.query("release savepoint sweep_pay"); }
      catch (e) { if (!(e instanceof RuleError)) throw e; await c.q.query("rollback to savepoint sweep_pay"); }
      if (paid > 0) n++;
    }
  }
  return n;
}
/** The day after which a club's money is free again, for two weeks. */
export const PAYOUT_DAYS = 14;
export const freeToTake = (payout: string, day: Day): boolean => { const d = `${yearOf(day)}-${payout}`; return day >= d && daysBetween(d, day) <= PAYOUT_DAYS; };
export async function clubNight(c: Ctx, next: Day): Promise<void> {
  const rows = await many<{ id: string; payout_to: string | null }>(c.q, "select d.id, k.payout_to from deposit d join product_info i on i.product = d.product left join club_link k on k.deposit = d.id join acct a on a.id = d.id where d.status = 'open' and i.payout = $1 and a.balance < 0 order by d.id", [next.slice(5)]);
  for (const r of rows) {
    const d = (await depositRow(c.q, r.id))!;
    if (!r.payout_to || !(await night(c, r.id, r.payout_to, available(d), "club-payout", `Club payout from ${r.id}`))) await addTask(c, { area: "products", text: "Pay out a club account", due: addDays(next, PAYOUT_DAYS - 1), who: "teller", page: "people", about: r.id });
  }
}
