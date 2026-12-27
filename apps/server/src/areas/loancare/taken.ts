// I12: property we took back. Each property has its own ledger account (P-00001) at GL.takenBack.
// It starts at fair value less cost to sell. The value counts as recovery up to what was written off;
// the rest is owed to the borrower. Later writes-down go to losses, costs add to the book, rent is income,
// and the sale posts a gain or a loss.
import { addDays, addMonths, dayOfMonth, daysLate, GL, lineDaysLate, RuleError, usd } from "@cb/engine";
import type { Cents, Day, Rule } from "@cb/engine";
import { getLine, move } from "../plans/lines.ts";
import { writeBankCheck } from "../cash/helpers.ts";
import { z } from "zod";
import { def, LENDERS, money, text } from "../../define.ts";
import { addTask, finishTask } from "../../shared.ts";
import { langOf, write } from "../letters/core.ts";
import { loadRules, many, one } from "../../db.ts";
import type { Q } from "../../db.ts";
import type { Ctx } from "../../ledger.ts";
import { post } from "../../ledger.ts";
import { guard } from "../../registry.ts";
import { getLoan, moveLoan } from "../../loans.ts";
import { change, no } from "../../work.ts";
import { consumerLoan, daysFromFirstUnpaid, homeLoan, ruleNum } from "./common.ts";
import { cureNoticeOk } from "./collect.ts";

interface TakenRow { id: string; loan: string; customer: string; kind: string; what: string; taken: Day; value_start: Cents; book: Cents; surplus: Cents; surplus_paid: Cents; status: string; sold: Day | null; sold_price: Cents | null; gain: Cents | null; limit_date: Day; by: string }
const heldRow = async (c: Ctx, id: string): Promise<TakenRow> => {
  const t = await one<TakenRow>(c.q, "select * from taken where id = $1 for update", [id]);
  if (!t) throw new RuleError("There is no such property.");
  if (t.status !== "held") throw new RuleError("That property was sold already.");
  return t;
};
const propId = z.string().regex(/^P-\d{5}$/, "A property number looks like P-00001.");

/** A written-off loan or line that property is taken back for. */
interface Lost { id: string; customer: string; en: "loan" | "credit line"; es: string; owedStill: Cents; recover: (amount: Cents, account: string, memo: string) => Promise<number | null> }
const oneTake = async (c: Ctx, id: string, word: "loan" | "line"): Promise<void> => {
  if (await one(c.q, "select 1 from taken where loan = $1 and status = 'held'", [id])) throw new RuleError(`This ${word} already has property taken back that is still held.`);
};
async function lostLoan(c: Ctx, id: string, rules: readonly Rule[]): Promise<Lost> {
  const l0 = await getLoan(c, id);
  if (!l0.state) throw new RuleError("This loan was never paid out.");
  if (l0.weights.length > 1) throw new RuleError("This loan has partner lenders. A shared loan cannot take back property here. Ask each partner first.");
  await oneTake(c, l0.id, "loan");
  const late = l0.status === "active" && daysLate(l0.state) > 0;
  if (!(l0.status === "lost" || late)) throw new RuleError("Only a lost or late loan can give property back.");
  if (homeLoan(l0.purpose)) {
    const wait = ruleNum(rules, "foreclose-wait-days", c.bank.cfg.kind, c.day, 120);
    if (daysFromFirstUnpaid(l0.state, c.day) <= wait) throw new RuleError(`A home loan must be more than ${wait} days late before we take real estate (12 CFR 1024.41(f), (j)).`);
  } else if (await consumerLoan(c.q, l0)) {
    const firstDue = l0.state.owed.find((o) => o.paid < o.amount)?.due;
    if (firstDue) await cureNoticeOk(c, l0.id, l0.state, rules);
  }
  if (late) await change(c, l0.id, { type: "lose", day: c.day }, "Write-off to take the property back");
  const l = await getLoan(c, id);
  if (!l.state) throw new RuleError("This loan was never paid out.");
  const s = l.state;
  return { id: l.id, customer: l.customer, en: "loan", es: "el préstamo", owedStill: Math.max(0, s.lost - s.recovered), recover: (amount, account, memo) => moveLoan(c, l, { ...s, recovered: s.recovered + amount }, account, { kind: "taken", memo }) };
}
/** The same for a credit line. The 120 days are only for closed-end home loans (12 CFR 1024.31); Colorado's right to cure is for consumers. */
async function lostLine(c: Ctx, id: string, rules: readonly Rule[]): Promise<Lost> {
  const l = await getLine(c, id);
  if (!l.state) throw new RuleError("This line was never opened.");
  await oneTake(c, l.id, "line");
  const late = l.status === "open" && lineDaysLate(l.state) > 0;
  if (!(l.status === "lost" || late)) throw new RuleError("Only a lost or late line can give property back.");
  if (l.person && l.kind !== "business" && l.state.owed.some((o) => o.paid < o.amount)) await cureNoticeOk(c, l.id, l.state, rules);
  if (late) await move(c, l, { type: "lose", day: l.state.day }, GL.fed, { kind: "loan-change", memo: `Line ${l.id} written off to take the property back` });
  const forgiven = (await one<{ n: Cents }>(c.q, "select coalesce(sum(amount), 0)::bigint n from forgiven_debt where loan = $1", [l.id]))!.n;
  return { id: l.id, customer: l.customer, en: "credit line", es: "la línea de crédito", owedStill: Math.max(0, l.state!.lost - l.state!.recovered - forgiven), recover: (amount, account, memo) => move(c, l, { type: "pay", day: l.state!.day, amount }, account, { kind: "taken", memo }) };
}

export const takenCommands = {
  "taken.take": def({
    title: "Take back property for a lost or late loan", who: LENDERS,
    input: z.strictObject({ loan: z.string().regex(/^[LR]-\d{4,10}$/, "Write a loan number like L-00001 or a line number like R-00001."), kind: z.enum(["real_estate", "other"]), what: text, value: money, costToSell: z.number().int().min(0).max(100_000_000_000).default(0), why: text.optional() }),
    second: () => "Taking property back needs a second person.",
    run: async (c, x) => {
      const rules = await loadRules(c.q, c.bank.cfg.kind);
      const l = x.loan.startsWith("R-") ? await lostLine(c, x.loan, rules) : await lostLoan(c, x.loan, rules);
      const book = x.value - x.costToSell;
      if (book <= 0) throw new RuleError("The fair value less the cost to sell must be more than zero.");
      const years = x.kind === "real_estate" ? ruleNum(rules, "taken-real-years", c.bank.cfg.kind, c.day, 10) : ruleNum(rules, "taken-other-years", c.bank.cfg.kind, c.day, 2);
      const limit = addMonths(c.day, years * 12, dayOfMonth(c.day));
      const n = (await one<{ n: number }>(c.q, "select nextval('property_no') n"))!.n, id = no(n, "P", 5);
      await c.q.query("insert into acct (id, gl) values ($1,$2)", [id, GL.takenBack]);
      // The value counts as recovery up to what was written off. The rest is a debt to the borrower, not profit.
      const remaining = l.owedStill, recovery = Math.min(book, remaining), surplus = book - recovery;
      await c.q.query("insert into taken (id, loan, customer, kind, what, taken, value_start, book, surplus, limit_date, by) values ($1,$2,$3,$4,$5,$6,$7,$7,$8,$9,$10)", [id, l.id, l.customer, x.kind, x.what, c.day, book, surplus, limit, c.staff]);
      let loanEntry: number | null = null, surplusEntry: number | null = null;
      if (recovery > 0) {
        loanEntry = await l.recover(recovery, id, `Property ${id} taken back for ${l.en} ${l.id}: ${usd(recovery)} recovered of the written-off ${l.en}`);
        await c.q.query("insert into taken_move (property, day, kind, acct, amount, entry, memo) values ($1,$2,'start',$3,$3,$4,$5)", [id, c.day, recovery, loanEntry, `Recovery of ${l.en} ${l.id} up to the amount written off`]);
      }
      if (surplus > 0) {
        surplusEntry = await post(c, { kind: "taken-surplus", memo: `Property ${id} is worth ${usd(surplus)} more than ${l.en} ${l.id} was written off for. Owed to the borrower.` }, [[id, surplus], [GL.owedToBorrower, -surplus]]);
        await c.q.query("insert into taken_move (property, day, kind, acct, amount, entry, memo) values ($1,$2,'surplus',$3,$3,$4,$5)", [id, c.day, surplus, surplusEntry, "Value above the amount written off, owed to the borrower"]);
        await addTask(c, { area: "taken", text: `Pay the ${usd(surplus)} surplus from property ${id} to the borrower`, due: addDays(c.day, 10), who: "lender", page: "taken", about: `surplus:${id}` });
        const lang = await langOf(c.q, l.customer);
        await write(c, ({ T, es }) => ({ customer: l.customer, about: l.id, kind: "taken-surplus", title: T(`Property ${id} is worth more than ${l.en} ${l.id}`, `La propiedad ${id} vale más que ${l.es} ${l.id}`), body: [
          `${c.bank.cfg.name}`,
          T(`We took back ${x.what} for ${l.en} ${l.id}. It is worth ${usd(book)}, which is ${usd(surplus)} more than the amount written off.`, `Recuperamos ${x.what} por ${l.es} ${l.id}. Vale ${usd(book)}, que es ${usd(surplus)} más que la cantidad dada de baja.`),
          T(`The extra ${usd(surplus)} is yours. We will pay it to you.`, `El dinero extra, ${usd(surplus)}, es suyo. Se lo pagaremos.`),
        ] }), lang);
      }
      await addTask(c, { area: "taken", text: `Sell property ${id} by ${limit}`, due: limit, who: "lender", page: "taken", about: id });
      return { property: id, book, entry: loanEntry ?? surplusEntry, limit, recovered: recovery, surplus };
    },
  }),
  "taken.cost": def({
    title: "Pay a cost on taken property", who: LENDERS,
    input: z.strictObject({ property: propId, payee: text, amount: money, what: text }),
    second: (c, x) => (x.amount > c.bank.cfg.tellerLimit ? `A cost above ${usd(c.bank.cfg.tellerLimit)} needs a second person.` : null),
    run: async (c, x) => {
      const t = await heldRow(c, x.property);
      await guard(c, { what: "payee", name: x.payee, amount: x.amount, kind: "taken-cost", customer: t.customer });
      const entry = await post(c, { kind: "taken-cost", memo: `Cost on property ${t.id} to ${x.payee}: ${x.what}` }, [[t.id, x.amount], [GL.fed, -x.amount]]);
      await c.q.query("update taken set book = book + $2 where id = $1", [t.id, x.amount]);
      await c.q.query("insert into taken_move (property, day, kind, acct, amount, entry, memo) values ($1,$2,'cost',$3,$3,$4,$5)", [t.id, c.day, x.amount, entry, `${x.what} to ${x.payee}`]);
      return { property: t.id, book: t.book + x.amount };
    },
  }),
  "taken.value": def({
    title: "Write down taken property to a lower value", who: LENDERS,
    input: z.strictObject({ property: propId, value: money, why: text }),
    second: async (c, x) => {
      const t = await one<{ book: Cents }>(c.q, "select book from taken where id = $1", [x.property]);
      return t && t.book - x.value > c.bank.cfg.tellerLimit ? `A write-down above ${usd(c.bank.cfg.tellerLimit)} needs a second person.` : null;
    },
    run: async (c, x) => {
      const t = await heldRow(c, x.property);
      if (x.value >= t.book) throw new RuleError("Write down only to a lower value.");
      const loss = t.book - x.value;
      const entry = await post(c, { kind: "taken-loss", memo: `Lower value of property ${t.id}: ${x.why}` }, [[GL.coLosses, loss], [t.id, -loss]]);
      await c.q.query("update taken set book = book - $2 where id = $1", [t.id, loss]);
      await c.q.query("insert into taken_move (property, day, kind, acct, amount, entry, memo) values ($1,$2,'writedown',$3,$4,$5,$6)", [t.id, c.day, -loss, loss, entry, x.why]);
      return { property: t.id, book: x.value, loss };
    },
  }),
  "taken.rent": def({
    title: "Record rent from taken property", who: LENDERS,
    input: z.strictObject({ property: propId, payee: text, amount: money }),
    second: (c, x) => (x.amount > c.bank.cfg.tellerLimit ? `Rent above ${usd(c.bank.cfg.tellerLimit)} needs a second person.` : null),
    run: async (c, x) => {
      const t = await heldRow(c, x.property);
      await guard(c, { what: "payee", name: x.payee, amount: x.amount, kind: "taken-rent", customer: t.customer });
      const entry = await post(c, { kind: "taken-rent", memo: `Rent from property ${t.id}, paid by ${x.payee}` }, [[GL.fed, x.amount], [GL.inOther, -x.amount]]);
      await c.q.query("insert into taken_move (property, day, kind, acct, amount, entry, memo) values ($1,$2,'rent',0,$3,$4,$5)", [t.id, c.day, x.amount, entry, `Rent from ${x.payee}`]);
      return { property: t.id, entry };
    },
  }),
  "taken.sell": def({
    title: "Sell taken property", who: LENDERS,
    input: z.strictObject({ property: propId, payee: text, price: money, note: text.optional() }),
    second: () => "Selling taken property needs a second person.",
    run: async (c, x) => {
      const t = await heldRow(c, x.property);
      await guard(c, { what: "payee", name: x.payee, amount: x.price, kind: "taken-sale", customer: t.customer });
      const gain = x.price - t.book;
      const lines: [string, Cents][] = [[GL.fed, x.price], [t.id, -t.book]];
      if (gain > 0) lines.push([GL.inGains, -gain]);
      if (gain < 0) lines.push([GL.coLosses, -gain]);
      const entry = await post(c, { kind: "taken-sale", memo: `Sold property ${t.id} to ${x.payee} for ${usd(x.price)}: ${gain >= 0 ? "gain" : "loss"} of ${usd(Math.abs(gain))}` }, lines);
      await c.q.query("update taken set status = 'sold', sold = $2, sold_price = $3, gain = $4, book = 0 where id = $1", [t.id, c.day, x.price, gain]);
      await c.q.query("insert into taken_move (property, day, kind, acct, amount, entry, memo) values ($1,$2,'sale',$3,$4,$5,$6)", [t.id, c.day, -t.book, x.price, entry, x.note ? `${x.note} (buyer ${x.payee})` : `Sale to ${x.payee}`]);
      await finishTask(c, "taken", t.id);
      return { property: t.id, gain, entry };
    },
  }),
  "taken.surplus": def({
    title: "Pay the borrower the extra value from taken property", who: LENDERS,
    second: () => "Paying bank money needs a second person.",
    input: z.strictObject({ property: propId }),
    run: async (c, x) => {
      const t = await one<TakenRow>(c.q, "select * from taken where id = $1 for update", [x.property]);
      if (!t) throw new RuleError("There is no such property.");
      const amount = t.surplus - t.surplus_paid;
      if (amount <= 0) throw new RuleError("There is no surplus to pay on this property.");
      const borrower = (await one<{ name: string }>(c.q, "select name from customer where id = $1", [t.customer]))?.name ?? t.customer;
      await guard(c, { what: "payee", name: borrower, amount, kind: "taken-surplus-paid", customer: t.customer });
      const entry = await post(c, { kind: "taken-surplus-paid", memo: `Paid the surplus of ${usd(amount)} from property ${t.id} to ${borrower}`, customer: t.customer }, [[GL.owedToBorrower, amount], [GL.bankChecks, -amount]]);
      const check = await writeBankCheck(c, { amount, payee: borrower, entry, about: "extra value of taken property", customer: t.customer });
      await c.q.query("update taken set surplus_paid = surplus_paid + $2 where id = $1", [t.id, amount]);
      await c.q.query("insert into taken_move (property, day, kind, acct, amount, entry, memo) values ($1,$2,'surplus-paid',0,$3,$4,$5)", [t.id, c.day, amount, entry, "Surplus paid to the borrower"]);
      await finishTask(c, "taken", `surplus:${t.id}`);
      const lang = await langOf(c.q, t.customer);
      await write(c, ({ T }) => ({ customer: t.customer, about: t.loan, kind: "taken-surplus", title: T(`Surplus from property ${t.id} paid`, `Pagamos el excedente de la propiedad ${t.id}`), body: [`${c.bank.cfg.name}`, T(`We paid you ${usd(amount)}, the extra value from property ${t.id} taken back for loan ${t.loan}.`, `Le pagamos ${usd(amount)}, el valor extra de la propiedad ${t.id} que recuperamos por el préstamo ${t.loan}.`)] }), lang);
      return { property: t.id, paid: amount, entry, check };
    },
  }),
};

export async function takenNight(c: Ctx): Promise<{ takenTasks: number }> {
  const r = await c.q.query(`insert into task (area, text, due, who, page, about, made)
    select 'taken', 'Sell property ' || t.id || ' by ' || t.limit_date, t.limit_date, 'lender', 'taken', t.id, $1::date
    from taken t where t.status = 'held' and not exists (select 1 from task x where x.area = 'taken' and x.about = t.id and x.done is null)`, [c.day]);
  return { takenTasks: r.rowCount ?? 0 };
}

/** Every taken-back property agrees with its ledger account, and nothing else sits in GL.takenBack. */
export async function takenProof(q: Q): Promise<string[]> {
  const bad: string[] = [];
  const rows = await many<{ id: string; status: string; book: Cents; balance: Cents; moved: Cents }>(q, `select t.id, t.status, t.book, a.balance,
      coalesce((select sum(m.acct) from taken_move m where m.property = t.id), 0)::bigint moved
    from taken t join acct a on a.id = t.id`);
  for (const t of rows) {
    const want = t.status === "held" ? t.book : 0;
    if (t.balance !== want) bad.push(`Property ${t.id}: the books say ${t.balance}, but the property says ${want}.`);
    if (t.balance !== t.moved) bad.push(`Property ${t.id}: the account is ${t.balance}, but its moves add up to ${t.moved}.`);
  }
  for (const r of await many<{ id: string }>(q, "select a.id from acct a where a.gl = $1 and a.id <> a.gl and not exists (select 1 from taken t where t.id = a.id)", [GL.takenBack])) bad.push(`Account ${r.id} is in taken-back property, but there is no property record.`);
  for (const r of await many<{ id: string; gl: string }>(q, "select t.id, a.gl from taken t join acct a on a.id = t.id where a.gl <> $1", [GL.takenBack])) bad.push(`Property ${r.id} has ledger line ${r.gl}, not taken-back property.`);
  return bad;
}
