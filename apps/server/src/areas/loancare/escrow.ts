// I6: escrow for home loan taxes and insurance (12 CFR 1024.17). Each escrow account is an acct row
// E-00001 at GL.escrow. The monthly part is one-twelfth of the year's bills and is collected with the
// loan payment from the same autopay account in its own entry. Bills are paid on their day. Once a
// year the account is checked, with a surplus refund (50 dollars or more within 30 days) or a shortage
// spread over 12 months. When the loan ends, the escrow account ends and the rest goes back (1024.34(b)).
import { addDays, addMonths, daysLate, escrowAnalysis, escrowMonthly, GL, isBusinessDay, RuleError, usd } from "@cb/engine";
import type { Cents, Day, LoanState } from "@cb/engine";
import { writeBankCheck } from "../cash/helpers.ts";
import { z } from "zod";
import { date, def, from as fromSchema, id, LENDERS, money, TELLERS, text } from "../../define.ts";
import { addTask, blockOn, finishTask } from "../../shared.ts";
import { langOf, write } from "../letters/core.ts";
import { loadRules, many, one } from "../../db.ts";
import type { Q } from "../../db.ts";
import type { Ctx, DepositRow } from "../../ledger.ts";
import { DEPOSIT, available, balance, getDeposit, mustHave, post } from "../../ledger.ts";
import { guard } from "../../registry.ts";
import { activeLoan } from "../../loans.ts";
import { no, source } from "../../work.ts";
import { PHONE, homeLoan, ruleNum } from "./common.ts";

interface EscrowRow { id: string; loan: string; customer: string; monthly: Cents; repay: Cents; cushion_months: number; opened: Day; closed: Day | null; status: string }

const escrowId = z.string().regex(/^E-\d{5}$/, "An escrow number looks like E-00001.");

async function annualOf(c: Ctx, escrow: string): Promise<Cents> {
  return (await one<{ n: Cents }>(c.q, "select coalesce(sum(amount), 0)::bigint n from escrow_item where escrow = $1 and active", [escrow]))!.n;
}

/** The monthly part is one-twelfth of the active bills, plus the shortage plan (or less a small kept surplus). */
async function setMonthly(c: Ctx, e: EscrowRow): Promise<{ monthly: Cents; annual: Cents }> {
  const annual = await annualOf(c, e.id), monthly = Math.max(0, escrowMonthly(annual) + e.repay);
  await c.q.query("update escrow set monthly = $2 where id = $1", [e.id, monthly]);
  e.monthly = monthly;
  return { monthly, annual };
}

const payeeKey = (p: string): string => p.trim().toLowerCase();

/** A second person is needed for a new payee or a bill above the teller limit. */
async function itemSecond(c: Ctx, escrow: string, payee: string, amount: Cents, notItem: number | null, oldAmount: Cents | null): Promise<string | null> {
  const rows = await many<{ payee: string }>(c.q, "select distinct payee from escrow_item where escrow = $1 and active and ($2::bigint is null or id <> $2)", [escrow, notItem]);
  const seen = new Set(rows.map((r) => payeeKey(r.payee)));
  const newPayee = !seen.has(payeeKey(payee));
  const larger = amount > c.bank.cfg.tellerLimit || (oldAmount !== null && amount > oldAmount);
  return newPayee || larger ? `A new payee or a larger bill above ${usd(c.bank.cfg.tellerLimit)} needs a second person.` : null;
}

export const escrowCommands = {
  "escrow.open": def({
    title: "Open an escrow account for a home loan", who: LENDERS,
    input: z.strictObject({ loan: id, cushionMonths: z.number().int().min(0).max(2).default(2), first: money.optional() }),
    run: async (c, x) => {
      const l = await activeLoan(c, x.loan);
      if (l.status !== "active") throw new RuleError("Escrow accounts are for active home loans.");
      if (!homeLoan(l.purpose)) throw new RuleError("Escrow accounts here are for home loans. 12 CFR 1024.17 is for home loans.");
      if (!l.autopay) throw new RuleError("Set automatic payments first, so we know which account pays the escrow part.");
      if (await one(c.q, "select 1 from escrow where loan = $1 and status = 'open'", [l.id])) throw new RuleError("This loan has an escrow account already.");
      const n = (await one<{ n: number }>(c.q, "select nextval('escrow_no') n"))!.n, escId = no(n, "E", 5);
      await c.q.query("insert into acct (id, gl) values ($1,$2)", [escId, GL.escrow]);
      await c.q.query("insert into escrow (id, loan, customer, monthly, cushion_months, opened) values ($1,$2,$3,0,$4,$5)", [escId, l.id, l.customer, x.cushionMonths, c.day]);
      if (x.first) {
        const d = await getDeposit(c, l.autopay); mustHave(d, x.first);
        const entry = await post(c, { kind: "escrow-first", memo: `First money into escrow ${escId} for loan ${l.id}`, customer: l.customer }, [[d.id, x.first], [escId, -x.first]]);
        await c.q.query("insert into escrow_move (escrow, day, kind, amount, entry, memo) values ($1,$2,'first',$3,$4,$5)", [escId, c.day, -x.first, entry, `First deposit from ${d.id}`]);
      }
      return { escrow: escId };
    },
  }),
  "escrow.item": def({
    title: "Add a tax or insurance bill to an escrow account", who: LENDERS,
    input: z.strictObject({ escrow: escrowId, what: text, payee: text, amount: money, due: date }),
    second: (c, x) => itemSecond(c, x.escrow, x.payee, x.amount, null, null),
    run: async (c, x) => {
      const e = await one<EscrowRow>(c.q, "select * from escrow where id = $1 for update", [x.escrow]);
      if (!e) throw new RuleError("There is no such escrow account.");
      if (e.status !== "open") throw new RuleError("That escrow account is closed.");
      if (x.due <= c.day) throw new RuleError("Choose a due date after today.");
      if (x.due > addMonths(c.day, 12)) throw new RuleError("Choose a due date in the next 12 months.");
      const item = await one<{ id: number }>(c.q, "insert into escrow_item (escrow, what, payee, amount, due) values ($1,$2,$3,$4,$5) returning id", [e.id, x.what, x.payee, x.amount, x.due]);
      const r = await setMonthly(c, e);
      return { item: item!.id, ...r };
    },
  }),
  "escrow.item.edit": def({
    title: "Correct a tax or insurance bill in an escrow account", who: LENDERS,
    input: z.strictObject({ item: z.number().int().positive(), what: text.optional(), payee: text.optional(), amount: money.optional(), due: date.optional() }),
    second: async (c, x) => {
      const it = await one<{ escrow: string; payee: string; amount: Cents; active: boolean }>(c.q, "select escrow, payee, amount, active from escrow_item where id = $1", [x.item]);
      if (!it?.active) return null;
      return itemSecond(c, it.escrow, x.payee ?? it.payee, x.amount ?? it.amount, x.item, it.amount);
    },
    run: async (c, x) => {
      const it = await one<{ id: number; escrow: string; what: string; payee: string; amount: Cents; due: Day; active: boolean }>(c.q, "select * from escrow_item where id = $1 for update", [x.item]);
      if (!it || !it.active) throw new RuleError("There is no such active bill.");
      const e = await one<EscrowRow>(c.q, "select * from escrow where id = $1 for update", [it.escrow]);
      if (!e || e.status !== "open") throw new RuleError("That escrow account is closed.");
      if (x.what === undefined && x.payee === undefined && x.amount === undefined && x.due === undefined) throw new RuleError("Choose at least one change.");
      if (x.due !== undefined && x.due <= c.day) throw new RuleError("Choose a due date after today.");
      if (x.due !== undefined && x.due > addMonths(c.day, 12)) throw new RuleError("Choose a due date in the next 12 months.");
      await c.q.query("update escrow_item set what = $2, payee = $3, amount = $4, due = $5 where id = $1", [it.id, x.what ?? it.what, x.payee ?? it.payee, x.amount ?? it.amount, x.due ?? it.due]);
      const r = await setMonthly(c, e);
      return { item: it.id, ...r };
    },
  }),
  "escrow.item.end": def({
    title: "Take a bill off an escrow account", who: LENDERS,
    input: z.strictObject({ item: z.number().int().positive() }),
    run: async (c, x) => {
      const it = await one<{ id: number; escrow: string; active: boolean }>(c.q, "select id, escrow, active from escrow_item where id = $1 for update", [x.item]);
      if (!it || !it.active) throw new RuleError("There is no such active bill.");
      const e = await one<EscrowRow>(c.q, "select * from escrow where id = $1 for update", [it.escrow]);
      if (!e || e.status !== "open") throw new RuleError("That escrow account is closed.");
      await c.q.query("update escrow_item set active = false where id = $1", [it.id]);
      const r = await setMonthly(c, e);
      return { item: it.id, ...r };
    },
  }),
  "escrow.pay": def({
    title: "Take an escrow payment at the window", who: TELLERS,
    input: z.strictObject({ escrow: escrowId, amount: money, from: fromSchema.default("cash") }),
    run: async (c, x) => {
      const e = await one<EscrowRow>(c.q, "select * from escrow where id = $1 for update", [x.escrow]);
      if (!e) throw new RuleError("There is no such escrow account.");
      if (e.status !== "open") throw new RuleError("That escrow account is closed.");
      const src = await source(c, x.from, x.amount);
      const entry = await post(c, { kind: "escrow-pay", memo: `Escrow payment at the window for ${e.id}, loan ${e.loan}`, customer: e.customer }, [[src, x.amount], [e.id, -x.amount]]);
      await c.q.query("insert into escrow_move (escrow, day, kind, amount, entry, memo) values ($1,$2,'collect',$3,$4,$5)", [e.id, c.day, -x.amount, entry, `Paid at the window from ${x.from}`]);
      let left = x.amount;
      const paidTo: string[] = [];
      for (const due of await dueMonths(c, e)) {
        if (left <= 0) break;
        const month = due.month, paid = (await one<{ n: Cents }>(c.q, "select coalesce(amount, 0)::bigint n from escrow_month where escrow = $1 and month = $2", [e.id, month]))?.n ?? 0;
        const take = Math.min(left, e.monthly - paid);
        if (take <= 0) continue;
        await recordMonth(c, e, month, take, x.from, entry);
        left -= take;
        paidTo.push(month);
      }
      return { escrow: e.id, entry, paidTo };
    },
  }),
};

/** The months whose escrow part came due and is not paid in full. A missed month stays here until it is paid. */
async function dueMonths(c: Ctx, e: EscrowRow): Promise<{ month: string; due: Day }[]> {
  if (e.monthly <= 0) return [];
  return many<{ month: string; due: Day }>(c.q, `select to_char((o->>'due')::date, 'YYYY-MM') as "month", min((o->>'due')::date) as "due"
    from escrow e join loan l on l.id = e.loan
    cross join lateral jsonb_array_elements(coalesce(l.owed, '[]'::jsonb)) o
    left join escrow_month m on m.escrow = e.id and m.month = to_char((o->>'due')::date, 'YYYY-MM')
    where e.id = $1 and l.status = 'active' and (o->>'due')::date <= $2 and (o->>'due')::date >= e.opened
      and coalesce(m.amount, 0) < e.monthly
    group by 1 order by 2`, [e.id, c.day]);
}

async function recordMonth(c: Ctx, e: EscrowRow, month: string, amount: Cents, deposit: string, entry: number): Promise<void> {
  await c.q.query(`insert into escrow_month (escrow, month, day, amount, deposit, entry) values ($1,$2,$3,$4,$5,$6)
    on conflict (escrow, month) do update set day = excluded.day, amount = escrow_month.amount + excluded.amount, deposit = excluded.deposit, entry = excluded.entry`, [e.id, month, c.day, amount, deposit, entry]);
  const paid = (await one<{ n: Cents }>(c.q, "select amount n from escrow_month where escrow = $1 and month = $2", [e.id, month]))!.n;
  if (paid >= e.monthly) await finishTask(c, "escrow", `${e.id}:${month}`);
}

/** Records a month that could not be collected: a letter and a task once per month. */
async function recordMiss(c: Ctx, e: EscrowRow & { loan: string; borrower: string }, month: string, need: Cents): Promise<void> {
  const miss = await one<{ tries: number }>(c.q, "select tries from escrow_miss where escrow = $1 and month = $2", [e.id, month]);
  if (miss) { await c.q.query("update escrow_miss set tries = tries + 1, last_try = $3 where escrow = $1 and month = $2", [e.id, month, c.day]); return; }
  const lang = await langOf(c.q, e.customer), T = (en: string, es: string): string => (lang === "es" ? es : en);
  const letter = await write(c, { customer: e.customer, about: e.loan, kind: "escrow-late", title: T(`Escrow payment not collected for loan ${e.loan}, ${month}`, `No cobramos el pago de depósito en garantía (escrow) del préstamo ${e.loan}, ${month}`), body: [
    `${c.bank.cfg.name}`,
    T(`Escrow account ${e.id} for loan ${e.loan}, ${e.borrower}.`, `Cuenta de depósito en garantía (escrow) ${e.id} del préstamo ${e.loan}, ${e.borrower}.`),
    T(`We could not collect the escrow payment of ${usd(need)} for ${month} on ${c.day}. It is still owed.`, `No pudimos cobrar el pago de escrow de ${usd(need)} para ${month} el ${c.day}. Todavía se debe.`),
    T(`We will try again each business day. You can pay it at the window, from cash or from your account, or call ${PHONE}.`, `Volveremos a intentarlo cada día hábil. Puede pagarlo en la ventanilla, en efectivo o desde su cuenta, o llamar al ${PHONE}.`),
  ] }, lang);
  await c.q.query("insert into escrow_miss (escrow, month, first_day, last_try, tries, letter) values ($1,$2,$3,$3,1,$4)", [e.id, month, c.day, letter]);
  await addTask(c, { area: "escrow", text: `Escrow payment for loan ${e.loan}, ${month}, was not collected. ${usd(need)} is still owed.`, due: addDays(c.day, 1), who: "lender", page: "loans", about: `${e.id}:${month}` });
}

/** Takes the monthly escrow part from the same account as the loan's autopay. A missed month stays owed and is tried each business day. */
export async function escrowCollectNight(c: Ctx): Promise<number> {
  const rows = await many<EscrowRow & { loan: string; borrower: string; autopay: string }>(c.q, `select e.*, c.name borrower, l.autopay
    from escrow e join loan l on l.id = e.loan join customer c on c.id = e.customer
    where e.status = 'open' and l.status = 'active' and l.autopay is not null and e.monthly > 0 order by e.id`);
  let n = 0;
  for (const e of rows) {
    const dues = await dueMonths(c, e);
    for (const d of dues) {
      const month = d.month;
      const paid = (await one<{ n: Cents }>(c.q, "select coalesce(amount, 0)::bigint n from escrow_month where escrow = $1 and month = $2", [e.id, month]))?.n ?? 0;
      const need = e.monthly - paid;
      if (need <= 0) continue;
      const miss = await one(c.q, "select 1 from escrow_miss where escrow = $1 and month = $2", [e.id, month]);
      if (miss && !isBusinessDay(c.day)) continue; // a missed month is tried again each business day
      const dep = await one<{ status: string; type: string }>(c.q, "select d.status, p.type from deposit d join product p on p.id = d.product where d.id = $1", [e.autopay]);
      if (!dep || dep.status !== "open" || dep.type === "certificate") { await recordMiss(c, e, month, need); break; }
      const dr = await one<DepositRow>(c.q, `${DEPOSIT} where d.id = $1`, [e.autopay]);
      if (!dr || available(dr) < need || (await blockOn(c, e.autopay, "out"))) { await recordMiss(c, e, month, need); break; }
      const entry = await post(c, { kind: "escrow-collect", memo: `Escrow for loan ${e.loan}, ${month}`, customer: e.customer }, [[e.autopay, need], [e.id, -need]]);
      await recordMonth(c, e, month, need, e.autopay, entry);
      await c.q.query("insert into escrow_move (escrow, day, kind, amount, entry, memo) values ($1,$2,'collect',$3,$4,$5)", [e.id, c.day, -need, entry, `Collected from ${e.autopay}`]);
      n++;
    }
  }
  return n;
}
/** Pays each tax or insurance bill on its due day for an active loan, and moves its due date one year later. */
export async function escrowBillNight(c: Ctx): Promise<number> {
  const rows = await many<{ id: number; escrow: string; what: string; payee: string; amount: Cents; due: Day; loan: string; customer: string }>(c.q, `select i.id, i.escrow, i.what, i.payee, i.amount, i.due, e.loan, e.customer
    from escrow_item i join escrow e on e.id = i.escrow join loan l on l.id = e.loan
    where i.active and e.status = 'open' and l.status = 'active' and l.state is not null and i.due <= $1 order by i.due, i.id`, [c.day]);
  let n = 0;
  for (const b of rows) {
    await guard(c, { what: "payee", name: b.payee, amount: b.amount, kind: "escrow-bill", customer: b.customer });
    const entry = await post(c, { kind: "escrow-bill", memo: `Escrow paid ${b.what} to ${b.payee} for loan ${b.loan}`, customer: b.customer }, [[b.escrow, b.amount], [GL.fed, -b.amount]]);
    await c.q.query("insert into escrow_paid (item, escrow, due, paid, amount, entry) values ($1,$2,$3,$4,$5,$6)", [b.id, b.escrow, b.due, c.day, b.amount, entry]);
    await c.q.query("update escrow_item set due = $2 where id = $1", [b.id, addMonths(b.due, 12)]);
    await c.q.query("insert into escrow_move (escrow, day, kind, amount, entry, memo) values ($1,$2,'bill',$3,$4,$5)", [b.escrow, c.day, b.amount, entry, `${b.what} to ${b.payee}`]);
    n++;
  }
  return n;
}

/** The account that can take a refund today, or why it cannot. Checks the block before any money moves. */
async function refundPlace(c: Ctx, autopay: string | null): Promise<{ dest: string; kind: "account" | "check" | "blocked" }> {
  if (autopay) {
    const d = await one<{ status: string; type: string }>(c.q, "select d.status, p.type from deposit d join product p on p.id = d.product where d.id = $1", [autopay]);
    if (d?.status === "open" && d.type !== "certificate") {
      if (await blockOn(c, autopay, "in")) return { dest: "", kind: "blocked" };
      return { dest: autopay, kind: "account" };
    }
  }
  return { dest: GL.bankChecks, kind: "check" };
}

/** Sends a surplus refund that waited because the account was blocked, as soon as the account can take it. */
export async function escrowRefundNight(c: Ctx): Promise<number> {
  const rows = await many<{ id: string; loan: string; customer: string; borrower: string; autopay: string | null; year: number; amount: Cents }>(c.q, `select e.id, e.loan, e.customer, c.name borrower, l.autopay, k.year, k.refund_pending amount
    from escrow_check k join escrow e on e.id = k.escrow join loan l on l.id = e.loan join customer c on c.id = e.customer
    where k.refund_pending > 0 and e.status = 'open' and l.status = 'active' order by e.id, k.year`);
  let n = 0;
  for (const e of rows) {
    const place = await refundPlace(c, e.autopay);
    if (place.kind === "blocked") continue; // the money waits
    if (place.kind === "check") await guard(c, { what: "payee", name: e.borrower, amount: e.amount, kind: "escrow-refund", customer: e.customer });
    const entry = await post(c, { kind: "escrow-refund", memo: `Escrow surplus refund for loan ${e.loan} to ${e.borrower}`, customer: e.customer }, [[e.id, e.amount], [place.dest, -e.amount]]);
    if (place.kind === "check") await writeBankCheck(c, { amount: e.amount, payee: e.borrower, entry, about: "escrow refund", customer: e.customer });
    await c.q.query("insert into escrow_move (escrow, day, kind, amount, entry, memo) values ($1,$2,'refund',$3,$4,$5)", [e.id, c.day, e.amount, entry, place.kind === "account" ? `Refund to ${place.dest}` : `Refund by check to ${e.borrower}`]);
    await c.q.query("update escrow_check set refund = refund + $3, refund_pending = 0 where escrow = $1 and year = $2", [e.id, e.year, e.amount]);
    await finishTask(c, "escrow", `refund:${e.id}`);
    const lang = await langOf(c.q, e.customer), T = (en: string, es: string): string => (lang === "es" ? es : en);
    await write(c, { customer: e.customer, about: e.loan, kind: "escrow-surplus", title: T(`Escrow surplus refund for loan ${e.loan}`, `Devolución del excedente de escrow del préstamo ${e.loan}`), body: [`${c.bank.cfg.name}`, T(`Your escrow account ${e.id} had a surplus of ${usd(e.amount)}. We sent it back on ${c.day}, within 30 days of the yearly check (12 CFR 1024.17(f)(2)).`, `Su cuenta de escrow ${e.id} tuvo un excedente de ${usd(e.amount)}. Se lo devolvimos el ${c.day}, dentro de 30 días de la revisión anual (12 CFR 1024.17(f)(2)).`), place.kind === "account" ? T(`We put it in your account ${place.dest}.`, `Lo pusimos en su cuenta ${place.dest}.`) : T("We are sending it to you by check.", "Se lo enviamos por cheque.")] }, lang);
    n++;
  }
  return n;
}

/** Once a year: the escrow account statement, the surplus refund or the shortage plan. */
export async function escrowCheckNight(c: Ctx, next: Day): Promise<number> {
  const year = Number(c.day.slice(0, 4));
  const rules = await loadRules(c.q, c.bank.cfg.kind);
  const refundDays = ruleNum(rules, "escrow-refund-days", c.bank.cfg.kind, c.day, 30);
  const rows = await many<{ id: string; loan: string; customer: string; borrower: string; monthly: Cents; repay: Cents; cushion_months: number; autopay: string | null; state: LoanState & { owed: LoanState["owed"] } }>(c.q, `select e.id, e.loan, e.customer, c.name borrower, e.monthly, e.repay, e.cushion_months, l.autopay,
      l.state || jsonb_build_object('owed', l.owed) state
    from escrow e join loan l on l.id = e.loan join customer c on c.id = e.customer
    where e.status = 'open' and l.status = 'active' and l.state is not null order by e.id`);
  let n = 0;
  for (const e of rows) {
    const items = await many<{ id: number; what: string; payee: string; amount: Cents; due: Day }>(c.q, "select id, what, payee, amount, due from escrow_item where escrow = $1 and active order by id", [e.id]);
    const funds = -(await balance(c.q, e.id));
    const res = escrowAnalysis({ from: next, start: funds, cushionMonths: e.cushion_months, bills: items.map((i) => ({ amount: i.amount, due: i.due })) });
    const current = daysLate(e.state) <= 30;
    const refund = res.surplus >= 5000 && current ? res.surplus : 0;
    let newMonthly = res.newMonthly;
    if (res.surplus >= 5000 && !current) newMonthly = Math.ceil(Math.max(0, res.annual - res.surplus) / 12);
    let refundDone = 0, pending = 0, refundTo = "";
    if (refund > 0) {
      const place = await refundPlace(c, e.autopay);
      if (place.kind === "blocked") {
        pending = refund;
        refundTo = (await langOf(c.q, e.customer)) === "es" ? `La cuenta ${e.autopay} está bloqueada, así que la devolución espera en la cuenta de escrow. La enviaremos dentro de ${refundDays} días después de quitar el bloqueo.` : `Account ${e.autopay} is blocked, so the refund waits in the escrow account. We will send it within ${refundDays} days after the block is lifted.`;
        await addTask(c, { area: "escrow", text: `Refund escrow surplus of ${usd(refund)} for loan ${e.loan}: account ${e.autopay} is blocked`, due: addDays(c.day, refundDays), who: "lender", page: "loans", about: `refund:${e.id}` });
      } else {
        if (place.kind === "check") await guard(c, { what: "payee", name: e.borrower, amount: refund, kind: "escrow-refund", customer: e.customer });
        const entry = await post(c, { kind: "escrow-refund", memo: `Escrow surplus refund for loan ${e.loan}${place.kind === "check" ? ` to ${e.borrower}` : ""}`, customer: e.customer }, [[e.id, refund], [place.dest, -refund]]);
        if (place.kind === "check") await writeBankCheck(c, { amount: refund, payee: e.borrower, entry, about: "escrow refund", customer: e.customer });
        await c.q.query("insert into escrow_move (escrow, day, kind, amount, entry, memo) values ($1,$2,'refund',$3,$4,$5)", [e.id, c.day, refund, entry, place.kind === "account" ? `Refund to ${place.dest}` : `Refund by check to ${e.borrower}`]);
        refundDone = refund;
        const esRefund = (await langOf(c.q, e.customer)) === "es";
        refundTo = place.kind === "account" ? (esRefund ? `Lo pusimos en su cuenta ${place.dest}.` : `We put it in your account ${place.dest}.`) : esRefund ? "Se lo enviamos por cheque." : "We are sending it to you by check.";
      }
    }
    const paidIn = (await one<{ n: Cents }>(c.q, "select coalesce(sum(amount), 0)::bigint n from escrow_month where escrow = $1 and month like $2", [e.id, `${year}-%`]))!.n;
    const paidOut = await many<{ what: string; total: Cents }>(c.q, `select i.what, sum(p.amount)::bigint total from escrow_paid p join escrow_item i on i.id = p.item where p.escrow = $1 and extract(year from p.paid) = $2 group by i.what order by i.what`, [e.id, year]);
    const pastMonthly = e.monthly;
    const lang = await langOf(c.q, e.customer), T = (en: string, es: string): string => (lang === "es" ? es : en);
    const body = [
      T(`${c.bank.cfg.name} — yearly escrow account statement`, `${c.bank.cfg.name} — estado anual de la cuenta de escrow`),
      T(`Loan ${e.loan} for ${e.borrower}, escrow account ${e.id}, year ${year}.`, `Préstamo ${e.loan} de ${e.borrower}, cuenta de escrow ${e.id}, año ${year}.`),
      T(`Monthly mortgage payment: the loan payment plus ${usd(newMonthly)} for escrow. Last year the escrow part was ${usd(pastMonthly)}.`, `Pago mensual de la hipoteca: el pago del préstamo más ${usd(newMonthly)} para escrow. El año pasado la parte de escrow fue ${usd(pastMonthly)}.`),
      T(`Paid into the escrow account in ${year}: ${usd(paidIn)}.`, `Pagado a la cuenta de escrow en ${year}: ${usd(paidIn)}.`),
      T(`Paid out of the escrow account in ${year}: ${paidOut.length ? paidOut.map((p) => `${p.what} ${usd(p.total)}`).join("; ") : "nothing"}.`, `Pagado desde la cuenta de escrow en ${year}: ${paidOut.length ? paidOut.map((p) => `${p.what} ${usd(p.total)}`).join("; ") : "nada"}.`),
      T(`Balance at the end of ${year}: ${usd(funds)}.`, `Saldo al final de ${year}: ${usd(funds)}.`),
      res.surplus >= 5000
        ? (refundDone > 0 ? T(`Surplus: ${usd(res.surplus)}. We sent it back on ${c.day}, within 30 days (12 CFR 1024.17(f)(2)). ${refundTo}`, `Excedente: ${usd(res.surplus)}. Se lo devolvimos el ${c.day}, dentro de 30 días (12 CFR 1024.17(f)(2)). ${refundTo}`) : pending > 0 ? T(`Surplus: ${usd(res.surplus)}. ${refundTo}`, `Excedente: ${usd(res.surplus)}. ${refundTo}`) : T(`Surplus: ${usd(res.surplus)}. Your loan is more than 30 days late, so we kept it in the escrow account for now.`, `Excedente: ${usd(res.surplus)}. Su préstamo tiene más de 30 días de atraso, así que por ahora lo dejamos en la cuenta de escrow.`))
        : res.surplus > 0 ? T(`Small surplus of ${usd(res.surplus)} stays in the account and lowers next year's payments.`, `Un excedente pequeño de ${usd(res.surplus)} se queda en la cuenta y baja los pagos del próximo año.`) : T("Surplus: none.", "Excedente: ninguno."),
      res.shortage > 0
        ? T(`Shortage: ${usd(res.shortage)}. We spread it over 12 monthly payments. Your new monthly escrow part is ${usd(newMonthly)}.`, `Faltante: ${usd(res.shortage)}. Lo repartimos en 12 pagos mensuales. Su nueva parte mensual de escrow es ${usd(newMonthly)}.`)
        : T(`Shortage: none. Your new monthly escrow part is ${usd(newMonthly)}.`, `Faltante: ninguno. Su nueva parte mensual de escrow es ${usd(newMonthly)}.`),
      ...(res.deficiency > 0 ? [T(`The account was below zero by ${usd(res.deficiency)}.`, `La cuenta estuvo por debajo de cero por ${usd(res.deficiency)}.`)] : []),
      T(`The cushion is at most two months of the bills. This account uses ${e.cushion_months} month(s). Questions? Call ${PHONE}.`, `El colchón es como máximo dos meses de cuentas. Esta cuenta usa ${e.cushion_months} mes(es). ¿Preguntas? Llame al ${PHONE}.`),
    ];
    const letter = await write(c, { customer: e.customer, about: e.loan, kind: "escrow-check", title: T(`Yearly escrow statement ${year} for loan ${e.loan}`, `Estado anual de escrow ${year} del préstamo ${e.loan}`), body }, lang);
    if (refundDone > 0) await write(c, { customer: e.customer, about: e.loan, kind: "escrow-surplus", title: T(`Escrow surplus refund for loan ${e.loan}`, `Devolución del excedente de escrow del préstamo ${e.loan}`), body: [`${c.bank.cfg.name}`, T(`Your escrow account ${e.id} had a surplus of ${usd(refundDone)} at the yearly check on ${c.day}.`, `Su cuenta de escrow ${e.id} tuvo un excedente de ${usd(refundDone)} en la revisión anual del ${c.day}.`), T(`We sent it back within ${refundDays} days, as 12 CFR 1024.17(f)(2) requires for $50 or more. ${refundTo}`, `Se lo devolvimos dentro de ${refundDays} días, como exige 12 CFR 1024.17(f)(2) para $50 o más. ${refundTo}`)] }, lang);
    if (res.shortage > 0) await write(c, { customer: e.customer, about: e.loan, kind: "escrow-shortage", title: T(`Escrow shortage for loan ${e.loan}`, `Faltante de escrow del préstamo ${e.loan}`), body: [`${c.bank.cfg.name}`, T(`Your escrow account ${e.id} is short ${usd(res.shortage)} at the yearly check on ${c.day}.`, `Su cuenta de escrow ${e.id} está corta ${usd(res.shortage)} en la revisión anual del ${c.day}.`), T(`We will collect it over 12 monthly payments. Your monthly escrow part goes from ${usd(e.monthly)} to ${usd(newMonthly)}. 12 CFR 1024.17(f)(3).`, `Lo cobraremos en 12 pagos mensuales. Su parte mensual de escrow sube de ${usd(e.monthly)} a ${usd(newMonthly)}. 12 CFR 1024.17(f)(3).`)] }, lang);
    await c.q.query("insert into escrow_check (escrow, day, year, start_balance, target, surplus, shortage, refund, new_monthly, letter, deficiency, refund_pending) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)", [e.id, c.day, year, funds, res.target, res.surplus, res.shortage, refundDone, newMonthly, letter, res.deficiency, pending]);
    await c.q.query("update escrow set monthly = $2, repay = $3 where id = $1", [e.id, newMonthly, newMonthly - escrowMonthly(res.annual)]);
    n++;
  }
  return n;
}

/** When the loan ends, the escrow account ends. After payoff, 12 CFR 1024.34(b) gives 20 business days for the rest.
 *  After a write-off or a taking back we also close it and return the rest, so the bank stops paying bills for a dead loan. */
export async function escrowEndNight(c: Ctx): Promise<number> {
  const rules = await loadRules(c.q, c.bank.cfg.kind);
  const payoffDays = ruleNum(rules, "escrow-payoff-days", c.bank.cfg.kind, c.day, 20);
  const rows = await many<{ id: string; loan: string; customer: string; borrower: string; autopay: string | null; status: string }>(c.q, `select e.id, e.loan, e.customer, c.name borrower, l.autopay, l.status
    from escrow e join loan l on l.id = e.loan join customer c on c.id = e.customer
    where e.status = 'open' and l.status <> 'active' order by e.id`);
  let n = 0;
  for (const e of rows) {
    const funds = -(await balance(c.q, e.id));
    let sent = "", sentEsText = "";
    if (funds > 0) {
      const place = await refundPlace(c, e.autopay);
      const dest = place.dest;
      if (place.kind === "check") await guard(c, { what: "payee", name: e.borrower, amount: funds, kind: "escrow-close", customer: e.customer });
      const entry = await post(c, { kind: "escrow-close", memo: `Escrow account ${e.id} closed, ${usd(funds)} returned${place.kind === "check" ? ` to ${e.borrower}` : ""}, loan ${e.loan}`, customer: e.customer }, [[e.id, funds], [dest, -funds]]);
      if (place.kind === "check") await writeBankCheck(c, { amount: funds, payee: e.borrower, entry, about: "escrow closed", customer: e.customer });
      await c.q.query("insert into escrow_move (escrow, day, kind, amount, entry, memo) values ($1,$2,'close',$3,$4,$5)", [e.id, c.day, funds, entry, place.kind === "account" ? `Closed, refund to ${dest}` : "Closed, refund by check"]);
      sent = place.kind === "account" ? `We put ${usd(funds)} in your account ${dest}.` : `We are sending ${usd(funds)} to you by check.`;
      sentEsText = place.kind === "account" ? `Pusimos ${usd(funds)} en su cuenta ${dest}.` : `Le enviamos ${usd(funds)} por cheque.`;
    }
    await c.q.query("update escrow set status = 'closed', closed = $2, monthly = 0, repay = 0 where id = $1", [e.id, c.day]);
    await c.q.query("update escrow_check set refund = refund + refund_pending, refund_pending = 0 where escrow = $1 and refund_pending > 0", [e.id]);
    await c.q.query("update task set done = $2, done_by = null where area = 'escrow' and done is null and (about like $1 || ':%' or about = 'refund:' || $1)", [e.id, c.day]);
    const lang = await langOf(c.q, e.customer), T = (en: string, es: string): string => (lang === "es" ? es : en);
    const sentEs = sentEsText;
    const body = e.status === "paid"
      ? [`${c.bank.cfg.name}`, T(`Loan ${e.loan} was paid in full. We closed escrow account ${e.id}. ${sent || "No money was left in it."}`, `El préstamo ${e.loan} se pagó por completo. Cerramos la cuenta de escrow ${e.id}. ${sentEs || "No quedó dinero en ella."}`), T(`12 CFR 1024.34(b) requires the rest of an escrow account back within ${payoffDays} business days after payoff.`, `12 CFR 1024.34(b) exige devolver el resto de una cuenta de escrow dentro de ${payoffDays} días hábiles después del pago total.`)]
      : [`${c.bank.cfg.name}`, T(`Loan ${e.loan} was written off or its property was taken back. We closed escrow account ${e.id}. ${sent || "No money was left in it."}`, `El préstamo ${e.loan} se dio de baja como pérdida o se le quitó la propiedad. Cerramos la cuenta de escrow ${e.id}. ${sentEs || "No quedó dinero en ella."}`), T("We will not pay tax or insurance bills from this account again.", "No volveremos a pagar cuentas de impuestos o seguros desde esta cuenta.")];
    await write(c, { customer: e.customer, about: e.loan, kind: "escrow-close", title: T(`Escrow account ${e.id} closed for loan ${e.loan}`, `Cuenta de escrow ${e.id} cerrada del préstamo ${e.loan}`), body }, lang);
    n++;
  }
  return n;
}

export async function escrowNight(c: Ctx, n: { next: Day; yearEnd: boolean }): Promise<{ escrowEnded: number; escrowRefunded: number; escrowCollected: number; escrowBills: number; escrowChecks: number }> {
  const escrowEnded = await escrowEndNight(c);
  const escrowRefunded = await escrowRefundNight(c);
  const escrowCollected = await escrowCollectNight(c);
  const escrowBills = await escrowBillNight(c);
  const escrowChecks = n.yearEnd ? await escrowCheckNight(c, n.next) : 0;
  return { escrowEnded, escrowRefunded, escrowCollected, escrowBills, escrowChecks };
}

/** Every escrow account agrees with its ledger account, and nothing else sits in GL.escrow. */
export async function escrowProof(q: Q): Promise<string[]> {
  const bad: string[] = [];
  const rows = await many<{ id: string; balance: Cents; gl: string; moved: Cents }>(q, `select e.id, a.balance, a.gl, coalesce((select sum(m.amount) from escrow_move m where m.escrow = e.id), 0)::bigint moved
    from escrow e join acct a on a.id = e.id`);
  for (const e of rows) {
    if (e.gl !== GL.escrow) bad.push(`Escrow ${e.id} has ledger line ${e.gl}, not escrow money.`);
    if (e.balance !== e.moved) bad.push(`Escrow ${e.id}: the books say ${e.balance}, but its moves add up to ${e.moved}.`);
  }
  for (const r of await many<{ id: string }>(q, "select a.id from acct a where a.gl = $1 and a.id <> a.gl and not exists (select 1 from escrow e where e.id = a.id)", [GL.escrow])) bad.push(`Account ${r.id} is in escrow money, but there is no escrow record.`);
  return bad;
}

export async function escrowPanel(q: Q, loan: string): Promise<{ row: EscrowRow | null; balance: Cents; items: { id: number; what: string; payee: string; amount: Cents; due: Day; active: boolean }[]; paid: { what: string; due: Day; paid: Day; amount: Cents }[]; months: { month: string; day: Day; amount: Cents; deposit: string; entry: number }[]; checks: { day: Day; year: number; start_balance: Cents; target: Cents; surplus: Cents; shortage: Cents; refund: Cents; new_monthly: Cents; deficiency: Cents; refund_pending: Cents }[]; misses: { month: string; first_day: Day; last_try: Day; tries: number }[] }> {
  const row = await one<EscrowRow>(q, "select * from escrow where loan = $1 order by opened desc limit 1", [loan]) ?? null;
  if (!row) return { row: null, balance: 0, items: [], paid: [], months: [], checks: [], misses: [] };
  return {
    row, balance: await balance(q, row.id),
    items: await many(q, "select id, what, payee, amount, due, active from escrow_item where escrow = $1 order by due", [row.id]),
    paid: await many(q, "select i.what, p.due, p.paid, p.amount from escrow_paid p join escrow_item i on i.id = p.item where p.escrow = $1 order by p.paid desc, p.id desc limit 24", [row.id]),
    months: await many(q, "select month, day, amount, deposit, entry from escrow_month where escrow = $1 order by month desc limit 24", [row.id]),
    checks: await many(q, "select day, year, start_balance, target, surplus, shortage, refund, new_monthly, deficiency, refund_pending from escrow_check where escrow = $1 order by year desc limit 5", [row.id]),
    misses: await many(q, "select month, first_day, last_try, tries from escrow_miss where escrow = $1 order by month desc limit 24", [row.id]),
  };
}
