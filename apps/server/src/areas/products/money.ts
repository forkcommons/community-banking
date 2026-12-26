// Fees at the window and at month end, and overdrafts.
import { addDays, daysBetween, GL, monthStart, RuleError, usd } from "@cb/engine";
import type { Cents, Day } from "@cb/engine";
import { z } from "zod";
import { BOSSES, def, from, id, money, TELLERS, text } from "../../define.ts";
import type { Q } from "../../db.ts";
import { noteChange } from "../../limits.ts";
import { available, getDeposit, post } from "../../ledger.ts";
import type { Ctx } from "../../ledger.ts";
import { many, one } from "../../db.ts";
import { finishTask } from "../../shared.ts";
import { langOf, write } from "../letters/core.ts";
import { source } from "../../work.ts";
import { feeNow, overdraftFee, takeFee } from "../../fees.ts";
import type { FeeRow } from "../../fees.ts";
import { depositRow, plainAccount, touch } from "./common.ts";
import { coverFromLine } from "../plans/lines.ts";

/** What one person may give back in one day without a second person. It starts at 0: every fee given back needs a second person. */
export const giveBackAlone = async (q: Q): Promise<Cents> => Number((await one<{ value: number }>(q, "select value from setting where key = 'fee-back-alone'"))?.value ?? 0);

/** Says why a second person is needed to give a fee back, or to take off a late fee, when today's total of this person goes above the free amount. */
export async function giveBackSecond(c: Ctx, amount: Cents): Promise<string | null> {
  const n = await one<{ n: Cents }>(c.q, `select (coalesce((select sum(f.amount) from fee_taken f join entry e on e.id = f.back_entry join command k on k.key = e.command where f.back = $1 and k.made_by = $2 and k.decided_by is null), 0)
    + coalesce((select sum((k.input->>'amount')::bigint) from command k where k.type in ('loan.waive','line.waive') and k.day = $1 and k.made_by = $2 and k.status = 'done' and k.decided_by is null and k.key is distinct from $3), 0))::bigint n`, [c.day, c.staff, c.command]);
  const alone = await giveBackAlone(c.q);
  return n!.n + amount <= alone ? null : alone === 0 ? "Giving a fee back needs a second person." : `Giving back more than ${usd(alone)} in one day needs a second person.`;
}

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
    second: async (c, x) => giveBackSecond(c, (await one<{ amount: Cents }>(c.q, "select amount from fee_taken where id = $1", [x.fee]))?.amount ?? 0),
    run: async (c, x) => {
      // The card payment is locked first, so a card case and this command cannot both give the same fee back.
      const auth = await one<{ id: number }>(c.q, "select a.id from card_auth a join fee_taken f on f.entry = a.fee_entry where f.id = $1 for update of a", [x.fee]);
      const f = await one<{ deposit: string; amount: Cents; day: Day; entry: number; back: Day | null }>(c.q, "select deposit, amount, day, entry, back from fee_taken where id = $1 for update", [x.fee]);
      if (!f) throw new RuleError("There is no such fee.");
      if (f.back) throw new RuleError("That fee was given back before.");
      const claim = auth ? await one<{ id: string }>(c.q, "select d.id from card_dispute_item i join card_dispute d on d.id = i.dispute where i.auth = $1 and (d.state in ('open','provisional') or d.result = 'right') and i.amount > (select final from card_auth where id = $1) limit 1", [auth.id]) : undefined;
      if (claim) throw new RuleError(`This fee is part of card case ${claim.id}. It comes back there if the customer was right.`);
      const d = await getDeposit(c, f.deposit);
      // A fee that was part of a written-off balance only lowers the debt. It puts no money in the account.
      const writtenOff = await one<{ id: number }>(c.q, "select e.id from entry e where e.kind = 'charge-off' and e.day >= $1 and e.id > $2 and e.memo like $3 order by e.id limit 1", [f.day, f.entry, `%account ${f.deposit}%`]);
      const loss = writtenOff ? await one<{ id: number; amount: Cents; recovered: Cents }>(c.q, "select id, amount, recovered from od_loss where deposit = $1 and day >= $2 order by day, id limit 1 for update", [f.deposit, f.day]) : undefined;
      if (loss) {
        const reduce = Math.min(f.amount, Math.max(0, loss.amount - loss.recovered));
        if (reduce > 0) await c.q.query("update od_loss set amount = amount - $2 where id = $1", [loss.id, reduce]);
        await c.q.query("update fee_taken set back = $2, back_entry = null where id = $1", [x.fee, c.day]);
        return { reduced: reduce };
      }
      // It comes out of the line of the books where the fee was booked (card, box and other fees have their own).
      const income = (await one<{ acct: string }>(c.q, "select acct from line where entry = $1 and acct <> $2", [f.entry, f.deposit]))!.acct;
      const entry = await post(c, { kind: "fee-back", memo: `Fee given back: ${x.why}`, customer: d.customer, forced: true }, [[income, f.amount], [d.id, -f.amount]]);
      await c.q.query("update fee_taken set back = $2, back_entry = $3 where id = $1", [x.fee, c.day, entry]);
      return { entry };
    },
  }),
  "fee.back-alone": def({
    title: "Set how much one person may give back alone", who: BOSSES, input: z.strictObject({ amount: z.number().int().min(0).max(100_000) }),
    second: () => "This changes who must say yes to money that goes out, so it needs a second person.",
    run: async (c, x) => {
      await noteChange(c, "fee", "give-back", "one person may give back in a day", usd(await giveBackAlone(c.q)), usd(x.amount));
      await c.q.query("insert into setting values ('fee-back-alone', $1) on conflict (key) do update set value = excluded.value", [JSON.stringify(x.amount)]);
      return { amount: x.amount };
    },
  }),
  "account.flag": def({
    title: "Set paper statements or student", who: TELLERS, input: z.strictObject({ deposit: id, paper: z.boolean(), student: z.boolean() }),
    second: async (c, x) => {
      const cur = await one<{ student: boolean }>(c.q, "select student from account_flag where deposit = $1", [x.deposit]);
      return (cur?.student ?? false) !== x.student ? "Changing the student flag stops or starts a fee, so it needs a second person." : null;
    },
    run: async (c, x) => {
      const d = await getDeposit(c, x.deposit);
      const cur = await one<{ paper: boolean; student: boolean; paper_by: string | null; paper_day: Day | null; student_by: string | null; student_day: Day | null }>(c.q, "select * from account_flag where deposit = $1", [d.id]);
      const paperChanged = !cur || cur.paper !== x.paper, studentChanged = !cur || cur.student !== x.student;
      await c.q.query("insert into account_flag (deposit, paper, student, paper_by, paper_day, student_by, student_day) values ($1,$2,$3,$4,$5,$6,$7) on conflict (deposit) do update set paper = excluded.paper, student = excluded.student, paper_by = excluded.paper_by, paper_day = excluded.paper_day, student_by = excluded.student_by, student_day = excluded.student_day",
        [d.id, x.paper, x.student, paperChanged ? c.staff : cur?.paper_by ?? null, paperChanged ? c.day : cur?.paper_day ?? null, studentChanged ? c.staff : cur?.student_by ?? null, studentChanged ? c.day : cur?.student_day ?? null]);
      await touch(c, d.customer, "Changed paper statements or student flag");
      return { deposit: d.id };
    },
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
      await touch(c, d.customer, "Answered yes or no for card overdrafts");
      // The customer gets the choice back in writing, with the right to change it (12 CFR 1005.17(b)(1)(iv)).
      const lang = await langOf(c.q, d.customer), T = (en: string, es: string): string => (lang === "es" ? es : en);
      await write(c, { customer: d.customer, about: d.id, kind: "overdraft-choice", title: T("Your choice about card overdrafts", "Su decisión sobre los sobregiros con tarjeta"), body: [T(`Dear ${d.holder},`, `Estimado/a ${d.holder}:`),
        x.yes ? T(`On ${c.day} you said yes. When account ${d.id} does not have enough money, we may pay a card or cash machine payment and charge an overdraft fee.`, `El ${c.day} usted dijo que sí. Cuando la cuenta ${d.id} no tiene suficiente dinero, podemos pagar un pago con tarjeta o en cajero automático y cobrar un cargo por sobregiro.`) : T(`On ${c.day} you said no. We charge no overdraft fee for card or cash machine payments on account ${d.id}.`, `El ${c.day} usted dijo que no. No cobramos cargo por sobregiro por pagos con tarjeta o en cajero automático en la cuenta ${d.id}.`),
        T("You can change your choice at any time. Ask at the window, or call or write to us.", "Puede cambiar su decisión en cualquier momento. Pregunte en la ventanilla, o llámenos o escríbanos.")] }, lang);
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
      await c.q.query("insert into od_recovery values ($1,$2,$3)", [entry, x.loss, x.amount]);
      await touch(c, l.customer, "Paid on a written-off overdraft");
      return { entry };
    },
  }),
  "payment.decide": def({
    title: "Pay or send back a payment that waits", who: ["operations", "manager"], input: z.strictObject({ item: z.number().int().positive(), pay: z.boolean(), why: text.optional() }),
    second: async (c, x) => {
      if (!x.pay) return null;
      const it = await one<{ amount: Cents }>(c.q, "select amount from ach_decision where id = $1", [x.item]);
      return it && it.amount > c.bank.cfg.tellerLimit ? `Paying a payment of ${usd(it.amount)} after not enough money needs a second person.` : null;
    },
    run: async (c, x) => {
      const o = await one<{ id: number; file: number; n: number; deposit: string; company: string; what: string; amount: Cents; state: string }>(c.q, "select * from ach_decision where id = $1 for update", [x.item]);
      if (!o) throw new RuleError(`There is no payment ${x.item} in the list.`);
      if (o.state !== "waiting") throw new RuleError("This payment does not wait for an answer.");
      let d = await depositRow(c.q, o.deposit);
      if (x.pay) {
        if (!d || d.status !== "open") throw new RuleError("The account is closed. Send the payment back instead.");
        if (d.type === "certificate") throw new RuleError("A payment cannot be paid from a certificate account. Send it back instead.");
        if (available(d) < o.amount && (await coverFromLine(c, d.id, o.amount))) d = (await depositRow(c.q, o.deposit))!;
        const entry = await post(c, { kind: "transfer-debit", memo: `${o.company}: ${o.what}`, customer: d.customer }, [[d.id, o.amount], [GL.fed, -o.amount]]);
        const fee = await overdraftFee(c, d.id, `${o.company}: ${o.what}`);
        await c.q.query("update ach_item set result = 'posted', entry = $3 where file = $1 and n = $2", [o.file, o.n, entry]);
        await c.q.query("update ach_decision set state = 'paid', entry = $2, reason = $3, decided_by = $4, decided = $5 where id = $1", [o.id, entry, x.why ?? "Paid anyway, overdraft", c.staff, c.day]);
        await finishTask(c, "products", `ach-${o.id}`);
        return { item: o.id, state: "paid", entry, fee };
      }
      const fee = await takeFee(c, o.deposit, "returned", `${o.company}: ${o.what} (item ${o.file}-${o.n})`);
      await goBack(c, o.file, o.n);
      await c.q.query("update ach_decision set state = 'returned', reason = $2, fee = $3, decided_by = $4, decided = $5 where id = $1", [o.id, x.why ?? "Not enough money", fee, c.staff, c.day]);
      await finishTask(c, "products", `ach-${o.id}`);
      return { item: o.id, state: "returned", fee };
    },
  }),
};

/** Puts the payment in line for the next return file. */
async function goBack(c: Ctx, file: number, n: number): Promise<void> {
  await c.q.query("update ach_item set result = 'R01' where file = $1 and n = $2", [file, n]);
  await c.q.query("insert into ach_back (file, n, reason, day) values ($1,$2,'R01',$3)", [file, n, c.day]);
}
/** An incoming payment with no answer by the close goes back to the other bank. Runs before the return file is written. */
export async function closeDecisions(c: Ctx): Promise<void> {
  for (const o of await many<{ id: number; file: number; n: number; deposit: string; company: string; what: string }>(c.q, "select * from ach_decision where state = 'waiting' order by id for update")) {
    const fee = await takeFee(c, o.deposit, "returned", `${o.company}: ${o.what} (item ${o.file}-${o.n})`);
    await goBack(c, o.file, o.n);
    await c.q.query("update ach_decision set state = 'returned', reason = 'No answer by the close', fee = $2 where id = $1", [o.id, fee]);
    await finishTask(c, "products", `ach-${o.id}`);
  }
}
/** An undo of money for a written-off overdraft puts the debt back. */
export async function undoRecovery(c: Ctx, entry: number): Promise<void> {
  const r = await one<{ loss: number; amount: Cents }>(c.q, "select loss, amount from od_recovery where entry = $1 for update", [entry]);
  if (!r) return;
  await c.q.query("update od_loss set recovered = greatest(0, recovered - $2) where id = $1", [r.loss, r.amount]);
  await c.q.query("delete from od_recovery where entry = $1", [entry]);
}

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
    const lang = await langOf(c.q, r.customer), T = (en: string, es: string): string => (lang === "es" ? es : en);
    await write(c, { customer: r.customer, about: r.id, kind: "overdraft-written-off", title: T("Your account was below zero too long", "Su cuenta estuvo bajo cero demasiado tiempo"), body: [T(`Dear ${r.holder},`, `Estimado/a ${r.holder}:`), T(`Account ${r.id} was below zero for ${limitDays} days. You still owe us ${usd(r.owed)}.`, `La cuenta ${r.id} estuvo bajo cero por ${limitDays} días. Todavía nos debe ${usd(r.owed)}.`), T("Please pay at the window, or talk with us about how to pay.", "Por favor, pague en la ventanilla, o hable con nosotros sobre cómo pagar.")] }, lang);
  }
  return old.reduce((t, r) => t + r.owed, 0);
}
