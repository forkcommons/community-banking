// Fees at the window and at month end, and overdrafts.
import { addDays, daysBetween, GL, monthStart, RuleError, usd } from "@cb/engine";
import type { Cents, Day } from "@cb/engine";
import { z } from "zod";
import { def, from, id, money, TELLERS, text } from "../../define.ts";
import { getDeposit, post } from "../../ledger.ts";
import type { Ctx } from "../../ledger.ts";
import { many, one } from "../../db.ts";
import { addLetter } from "../../shared.ts";
import { source } from "../../work.ts";
import { feeNow, takeFee } from "../../fees.ts";
import type { FeeRow } from "../../fees.ts";
import { plainAccount } from "./common.ts";

/** One person can give back this much in one day. More needs a second person. */
export const GIVE_BACK_ALONE: Cents = 5_000;

export const commands = {
  "fee.charge": def({
    title: "Charge a fee for copies or a paper statement", who: TELLERS, input: z.strictObject({ deposit: id, kind: z.enum(["copy", "statement"]), about: text }),
    run: async (c, x) => {
      await getDeposit(c, x.deposit);
      const taken = await takeFee(c, x.deposit, x.kind, x.about);
      if (!taken) throw new RuleError("No fee was taken. This kind of account has no such fee, or the account is blocked or empty.");
      return { taken };
    },
  }),
  "fee.back": def({
    title: "Give a fee back", who: TELLERS, input: z.strictObject({ fee: z.number().int().positive(), why: text }),
    second: async (c, x) => {
      const n = await one<{ n: Cents }>(c.q, "select (coalesce((select amount from fee_taken where id = $1), 0) + coalesce((select sum(f.amount) from fee_taken f join entry e on e.id = f.back_entry join command k on k.key = e.command where f.back = $2 and k.made_by = $3 and k.decided_by is null), 0))::bigint n", [x.fee, c.day, c.staff]);
      return n!.n > GIVE_BACK_ALONE ? `Giving back more than ${usd(GIVE_BACK_ALONE)} in one day needs a second person.` : null;
    },
    run: async (c, x) => {
      const f = await one<{ deposit: string; amount: Cents; back: Day | null }>(c.q, "select deposit, amount, back from fee_taken where id = $1 for update", [x.fee]);
      if (!f) throw new RuleError("There is no such fee.");
      if (f.back) throw new RuleError("That fee was given back before.");
      const d = await getDeposit(c, f.deposit);
      const entry = await post(c, { kind: "fee-back", memo: `Fee given back: ${x.why}`, customer: d.customer, forced: true }, [[GL.inAccountFees, f.amount], [d.id, -f.amount]]);
      await c.q.query("update fee_taken set back = $2, back_entry = $3 where id = $1", [x.fee, c.day, entry]);
      return { entry };
    },
  }),
  "account.flag": def({
    title: "Set paper statements or student", who: TELLERS, input: z.strictObject({ deposit: id, paper: z.boolean(), student: z.boolean() }),
    run: async (c, x) => { await getDeposit(c, x.deposit); await c.q.query("insert into account_flag values ($1,$2,$3) on conflict (deposit) do update set paper = excluded.paper, student = excluded.student", [x.deposit, x.paper, x.student]); return { deposit: x.deposit }; },
  }),
  "overdraft.set": def({
    title: "Set an overdraft limit", who: TELLERS, input: z.strictObject({ deposit: id, limit: z.number().int().min(0).max(1_000_000) }),
    second: (_c, x) => (x.limit > 0 ? "An overdraft limit is a loan, so it needs a second person." : null),
    run: async (c, x) => {
      const d = await getDeposit(c, x.deposit);
      if (x.limit) await plainAccount(c, d, "an overdraft limit");
      await c.q.query("update deposit set od_limit = $2 where id = $1", [d.id, x.limit]);
      return { deposit: d.id };
    },
  }),
  "overdraft.consent": def({
    title: "Record the customer's yes or no for card overdrafts", who: TELLERS, input: z.strictObject({ deposit: id, yes: z.boolean(), way: z.enum(["window", "online", "mail", "phone"]) }),
    run: async (c, x) => {
      const d = await getDeposit(c, x.deposit);
      await c.q.query("insert into od_consent (deposit, day, way, yes) values ($1,$2,$3,$4)", [d.id, c.day, x.way, x.yes]);
      // The customer gets the choice back in writing, with the right to change it (12 CFR 1005.17(b)(1)(iv)).
      await addLetter(c, { customer: d.customer, about: d.id, kind: "overdraft-choice", title: "Your choice about card overdrafts", body: [`Dear ${d.holder},`,
        x.yes ? `On ${c.day} you said yes. When account ${d.id} does not have enough money, we may pay a card or cash machine payment and charge an overdraft fee.` : `On ${c.day} you said no. We charge no overdraft fee for card or cash machine payments on account ${d.id}.`,
        "You can change your choice at any time. Ask at the window, or call or write to us."] });
      return { deposit: d.id };
    },
  }),
  "overdraft.recover": def({
    title: "Take in money for a written-off overdraft", who: TELLERS, input: z.strictObject({ loss: z.number().int().positive(), amount: money, from: from.default("cash") }),
    run: async (c, x) => {
      const l = await one<{ deposit: string; amount: Cents; recovered: Cents; customer: string }>(c.q, "select l.*, d.customer from od_loss l join deposit d on d.id = l.deposit where l.id = $1 for update of l", [x.loss]);
      if (!l) throw new RuleError("There is no such written-off overdraft.");
      if (x.amount > l.amount - l.recovered) throw new RuleError(`Only ${usd(l.amount - l.recovered)} is still owed.`);
      const src = await source(c, x.from, x.amount);
      const entry = await post(c, { kind: x.from === "cash" ? "cash-in" : "move", memo: `Money for a written-off overdraft of ${l.deposit}`, customer: l.customer }, [[src, x.amount], [GL.reserve, -x.amount]]);
      await c.q.query("update od_loss set recovered = recovered + $2 where id = $1", [x.loss, x.amount]);
      return { entry };
    },
  }),
};

/** What the month looked like for each account: the lowest and the average end-of-day balance, and whether pay came in by transfer. */
export async function monthOf(c: Ctx, ids: string[]): Promise<Map<string, { low: Cents; average: Cents; direct: boolean }>> {
  const start = monthStart(c.day);
  const now = await many<{ id: string; balance: Cents; opened: Day }>(c.q, "select d.id, -a.balance balance, d.opened from deposit d join acct a on a.id = d.id where d.id = any($1)", [ids]);
  const moves = await many<{ id: string; day: Day; net: Cents; direct: boolean }>(c.q, "select l.acct id, e.day, sum(-l.amount)::bigint net, bool_or(e.kind = 'transfer-in') direct from line l join entry e on e.id = l.entry where l.acct = any($1) and e.day >= $2 and e.day <= $3 group by 1, 2", [ids, start, c.day]);
  const by = new Map<string, Map<Day, { net: Cents; direct: boolean }>>();
  for (const m of moves) (by.get(m.id) ?? by.set(m.id, new Map()).get(m.id)!).set(m.day, m);
  return new Map(now.map((a) => {
    // An account that opened this month is looked at from the day that it opened.
    const first = a.opened > start ? a.opened : start, days = daysBetween(first, c.day) + 1;
    let balance = a.balance, low = Number.MAX_SAFE_INTEGER, total = 0, direct = false;
    for (let i = days - 1; i >= 0; i--) { const m = by.get(a.id)?.get(addDays(first, i)); low = Math.min(low, balance); total += balance; direct ||= m?.direct ?? false; balance -= m?.net ?? 0; }
    return [a.id, { low, average: Math.round(total / days), direct }];
  }));
}
/** The monthly fee and the paper statement fee. Any one rule that is met excuses the monthly fee. */
export async function monthlyFees(c: Ctx): Promise<Cents> {
  const rows = await many<{ id: string; product: string; born: Day | null; paper: boolean; student: boolean }>(c.q, `select d.id, d.product, x.born, coalesce(f.paper, false) paper, coalesce(f.student, false) student from deposit d join customer x on x.id = d.customer left join account_flag f on f.deposit = d.id
    where d.status = 'open' and d.opened < $1 and d.product in (select product from fee where kind in ('monthly','statement')) order by d.id`, [c.day]);
  const fees = new Map<string, FeeRow | undefined>(), month = await monthOf(c, rows.map((r) => r.id)), about = c.day.slice(0, 7);
  const feeOf = async (product: string, kind: string): Promise<FeeRow | undefined> => { const k = `${product} ${kind}`; if (!fees.has(k)) fees.set(k, await feeNow(c.q, product, kind, c.day)); return fees.get(k); };
  let total = 0;
  for (const r of rows) {
    const f = await feeOf(r.product, "monthly"), m = month.get(r.id)!;
    const excused = !!f && ((f.min_balance !== null && m.low >= f.min_balance) || (f.avg_balance !== null && m.average >= f.avg_balance) || (f.direct_deposit && m.direct) || (f.students && r.student) || (f.under_age !== null && r.born !== null && daysBetween(r.born, c.day) < f.under_age * 365.25));
    if (f && !excused) total += await takeFee(c, r.id, "monthly", about);
    if (r.paper && (await feeOf(r.product, "statement"))) total += await takeFee(c, r.id, "statement", about);
  }
  return total;
}

/** Keeps the list of accounts below zero, and writes off the ones that stayed there too long. `next` is the day that starts after tonight. */
export async function overdrawnNight(c: Ctx, next: Day, limitDays: number): Promise<Cents> {
  await c.q.query("delete from overdrawn where deposit in (select d.id from deposit d join acct a on a.id = d.id where a.balance <= 0)");
  await c.q.query("insert into overdrawn select d.id, $1 from deposit d join acct a on a.id = d.id where a.balance > 0 on conflict do nothing", [c.day]);
  const old = await many<{ id: string; customer: string; holder: string; owed: Cents }>(c.q, "select d.id, d.customer, x.name holder, a.balance owed from overdrawn o join deposit d on d.id = o.deposit join acct a on a.id = d.id join customer x on x.id = d.customer where o.since <= $1 order by d.id", [addDays(next, -limitDays)]);
  for (const r of old) {
    await post(c, { kind: "charge-off", memo: `Overdraft written off after ${limitDays} days, account ${r.id}`, customer: r.customer, forced: true }, [[GL.reserve, r.owed], [r.id, -r.owed]]);
    await c.q.query("insert into od_loss (deposit, day, amount) values ($1,$2,$3)", [r.id, c.day, r.owed]);
    await c.q.query("update deposit set od_limit = 0 where id = $1", [r.id]);
    await c.q.query("delete from overdrawn where deposit = $1", [r.id]);
    await addLetter(c, { customer: r.customer, about: r.id, kind: "overdraft-written-off", title: "Your account was below zero too long", body: [`Dear ${r.holder},`, `Account ${r.id} was below zero for ${limitDays} days. You still owe us ${usd(r.owed)}.`, "Please pay at the window, or talk with us about how to pay."] });
  }
  return old.reduce((t, r) => t + r.owed, 0);
}
