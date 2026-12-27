// Retirement accounts (IRA): yearly limits, payouts with a reason code, forced payouts, tax held back, and the data for Forms 5498 and 1099-R.
import { addMonths, ageAtEnd, ageOn, dec, forcedPayout, GL, nextBusinessDay, RuleError, toCents, usd, yearOf } from "@cb/engine";
import type { Cents, Day } from "@cb/engine";
import { z } from "zod";
import { def, from, id, money, TELLERS, text } from "../../define.ts";
import { cashOf, getDeposit, mustHave, post } from "../../ledger.ts";
import type { Ctx, DepositRow } from "../../ledger.ts";
import { many, one } from "../../db.ts";
import type { Q } from "../../db.ts";
import { openDeposit, source } from "../../work.ts";
import { addTask, blockOn, finishTask } from "../../shared.ts";
import { noteTaxDue } from "../letters/backup.ts";
import { infoOf, ruleNumber, tryMove } from "./common.ts";
import { otherOwner } from "../../limits.ts";

export interface IraRow { deposit: string; kind: "traditional" | "roth"; withhold: number; payout_to: string | null; prior_year: number | null; prior_value: Cents | null; customer: string; born: Day | null; holder: string; balance: Cents; opened: Day }
export const IRA = `select i.*, d.customer, d.opened, c.born, c.name holder, -a.balance balance from ira i join deposit d on d.id = i.deposit join customer c on c.id = d.customer join acct a on a.id = d.id`;
const iraOf = async (c: Ctx, deposit: string): Promise<IraRow> => { const r = await one<IraRow>(c.q, `${IRA} where i.deposit = $1`, [deposit]); if (!r) throw new RuleError("That is not a retirement account."); return r; };
const born = (x: Day | null): Day => { if (!x) throw new RuleError("We need the customer's day of birth for a retirement account."); return x; };
/** Money for a tax year can come in until April 15 of the next year. On a weekend or holiday, the next business day. */
export const lastDayFor = (taxYear: number): Day => nextBusinessDay(`${taxYear + 1}-04-15`);

export async function limitFor(q: Q, kind: Parameters<typeof ruleNumber>[1], birth: Day, taxYear: number): Promise<Cents> {
  const day = `${taxYear}-12-31`;
  return (await ruleNumber(q, kind, "ira-limit", day)) + (ageAtEnd(birth, taxYear) >= 50 ? await ruleNumber(q, kind, "ira-catch-up", day) : 0);
}
const putBefore = async (q: Q, customer: string, taxYear: number): Promise<Cents> => (await one<{ n: Cents }>(q, "select coalesce(sum(m.amount), 0)::bigint n from ira_move m join deposit d on d.id = m.deposit where d.customer = $1 and m.way = 'in' and m.tax_year = $2", [customer, taxYear]))!.n;
async function checkLimit(c: Ctx, customer: string, birth: Day, taxYear: number, amount: Cents): Promise<void> {
  const year = yearOf(c.day);
  if (taxYear !== year && !(taxYear === year - 1 && c.day <= lastDayFor(taxYear))) throw new RuleError(`Money can count for ${year}, or for ${year - 1} until ${lastDayFor(year - 1)}.`);
  const limit = await limitFor(c.q, c.bank.cfg.kind, birth, taxYear), had = await putBefore(c.q, customer, taxYear);
  if (had + amount > limit) throw new RuleError(`The limit for ${taxYear} is ${usd(limit)} for all retirement accounts together. ${usd(had)} is in already.`);
}
const record = async (c: Ctx, deposit: string, way: "in" | "out", taxYear: number, amount: Cents, entry: number, code: string | null = null, withheld: Cents = 0, payee: string | null = null): Promise<void> =>
  void (await c.q.query("insert into ira_move (deposit, day, way, tax_year, amount, code, withheld, entry, payee) values ($1,$2,$3,$4,$5,$6,$7,$8,$9)", [deposit, c.day, way, taxYear, amount, code, withheld, entry, payee]));

/** What must still be paid out, from this year and from any year that is still open, and by which day. */
const dueFor = (x: IraRow, year: number): { must: Cents; due: Day } | null => {
  if (x.kind !== "traditional" || !x.born || x.prior_year !== year - 1) return null;
  const must = forcedPayout(x.born, year, x.prior_value ?? 0);
  if (!must) return null;
  // The first forced payout can wait until April 1 of the next year.
  const first = !forcedPayout(x.born, year - 1, 1);
  return { must, due: first ? `${year + 1}-04-01` : `${year}-12-31` };
};
async function ensureDue(c: Ctx, x: IraRow, year: number): Promise<void> {
  const d = dueFor(x, year);
  if (d) await c.q.query("insert into ira_due (deposit, year, must, paid, due) values ($1,$2,$3,0,$4) on conflict (deposit, year) do nothing", [x.deposit, year, d.must, d.due]);
}
export async function forced(q: Q, x: IraRow, year: number): Promise<{ must: Cents; taken: Cents; due: Day } | null> {
  if (x.kind !== "traditional" || !x.born) return null;
  const all = await many<{ year: number; must: Cents; paid: Cents; due: Day }>(q, "select year, must, paid, due from ira_due where deposit = $1 order by year", [x.deposit]);
  if (!all.some((r) => r.year === year)) { const d = dueFor(x, year); if (d) all.push({ year, must: d.must, paid: 0, due: d.due }); }
  const open = all.filter((r) => r.paid < r.must);
  if (!open.length) return null;
  return { must: open.reduce((t, r) => t + r.must, 0), taken: open.reduce((t, r) => t + r.paid, 0), due: open.map((r) => r.due).sort()[0]! };
}
/** Applies a payout to the oldest open year first, so a deferred first payout is paid before a later one. */
async function applyDue(c: Ctx, x: IraRow, amount: Cents): Promise<void> {
  await ensureDue(c, x, yearOf(c.day));
  let left = amount;
  for (const r of await many<{ year: number; must: Cents; paid: Cents }>(c.q, "select year, must, paid from ira_due where deposit = $1 and paid < must order by year for update", [x.deposit])) {
    if (left <= 0) break;
    const put = Math.min(left, r.must - r.paid);
    await c.q.query("update ira_due set paid = paid + $2 where deposit = $1 and year = $3", [x.deposit, put, r.year]);
    left -= put;
  }
}
/** Moves between retirement accounts are not built: refuse them with a plain sentence. */
async function refuseIraMove(c: Ctx, acct: string): Promise<void> {
  if (acct === "cash" || acct === "fed") return;
  const d = await one<{ product: string }>(c.q, "select product from deposit where id = $1", [acct]);
  if (d && (await infoOf(c.q, d.product)).ira) throw new RuleError("Moves between retirement accounts are not built.");
}

/** The 1099-R codes: IRS Instructions for Forms 1099-R and 5498. */
export function payoutCode(x: { kind: string; born: Day; opened: Day }, reason: string, day: Day): string {
  const old = ageOn(x.born, addMonths(day, -6)) >= 59; // age 59 and a half
  if (reason === "normal" && !old) throw new RuleError("The customer is younger than 59 and a half. Choose early, or a reason that allows it.");
  // Death and disability count at any age. So does 59 and a half, whatever reason was chosen.
  const allowed = old || reason === "disability" || reason === "death";
  if (x.kind === "roth") return !allowed ? "J" : yearOf(day) - yearOf(x.opened) >= 5 ? "Q" : "T";
  return reason === "death" ? "4" : reason === "disability" ? "3" : old ? "7" : reason === "exception" ? "2" : "1";
}
/** Takes money out, holds back tax, and writes down the reason code. */
async function payout(c: Ctx, x: IraRow, amount: Cents, code: string, to: string, pct: number, memo: string, payee: string | null = null): Promise<{ entry: number; tax: Cents; paid: Cents }> {
  const d: DepositRow = await getDeposit(c, x.deposit);
  mustHave(d, amount);
  const tax = toCents(dec(amount).times(pct).div(100)), net = amount - tax;
  if (to !== "cash") await payoutTarget(c, payee ?? d.customer, to);
  const entry = await post(c, { kind: "ira-out", memo, customer: d.customer }, [[d.id, amount], [GL.taxHeld, -tax], [to === "cash" ? await cashOf(c) : to, -net]]);
  await record(c, d.id, "out", yearOf(c.day), amount, entry, code, tax, payee);
  if (tax > 0) await noteTaxDue(c);
  await applyDue(c, x, amount);
  const f = await forced(c.q, x, yearOf(c.day));
  if (!f || f.taken >= f.must) await finishTask(c, "products", x.deposit);
  return { entry, tax, paid: net };
}
async function payoutTarget(c: Ctx, customer: string, target: string): Promise<void> {
  const t = await getDeposit(c, target);
  if (t.customer !== customer) throw new RuleError("The payout account must belong to the same person.");
  const i = await infoOf(c.q, t.product);
  if (t.type === "certificate" || i.ira || i.trust || i.payout) throw new RuleError("Choose a normal checking or savings account for payouts.");
}

const pct = z.number().int().min(0).max(100);
export const commands = {
  "ira.open": def({
    title: "Open a retirement account", who: TELLERS, input: z.strictObject({ customer: id, product: text, amount: money, from: from.default("cash"), taxYear: z.number().int(), payoutTo: id.optional() }),
    second: (c, x) => otherOwner(c, "ira.open", x),
    run: async (c, x) => {
      const i = await infoOf(c.q, x.product), k = await one<{ born: Day | null }>(c.q, "select born from customer where id = $1", [x.customer]);
      if (!i.ira) throw new RuleError("That is not a retirement kind of account.");
      await refuseIraMove(c, x.from);
      await checkLimit(c, x.customer, born(k?.born ?? null), x.taxYear, x.amount);
      const deposit = await openDeposit(c, x);
      // No tax is held back from a Roth account unless the owner asks, because most of it was taxed before.
      await c.q.query("insert into ira (deposit, kind, withhold) values ($1,$2,$3)", [deposit, i.ira, i.ira === "roth" ? 0 : await ruleNumber(c.q, c.bank.cfg.kind, "ira-tax-held", c.day)]);
      if (x.payoutTo) { await payoutTarget(c, x.customer, x.payoutTo); await c.q.query("update ira set payout_to = $2 where deposit = $1", [deposit, x.payoutTo]); }
      const entry = (await one<{ entry: number }>(c.q, "select max(entry) entry from line where acct = $1", [deposit]))!.entry;
      await record(c, deposit, "in", x.taxYear, x.amount, entry);
      return { deposit };
    },
  }),
  "ira.put": def({
    title: "Put money in a retirement account", who: TELLERS, input: z.strictObject({ deposit: id, amount: money, from: from.default("cash"), taxYear: z.number().int() }),
    second: (c, x) => otherOwner(c, "ira.put", x),
    run: async (c, x) => {
      const r = await iraOf(c, x.deposit), d = await getDeposit(c, x.deposit);
      await refuseIraMove(c, x.from);
      await checkLimit(c, r.customer, born(r.born), x.taxYear, x.amount);
      const src = await source(c, x.from, x.amount);
      const entry = await post(c, { kind: "ira-in", memo: `Retirement money for ${x.taxYear}`, customer: d.customer }, [[src, x.amount], [d.id, -x.amount]]);
      await record(c, d.id, "in", x.taxYear, x.amount, entry);
      return { entry };
    },
  }),
  "ira.take": def({
    title: "Take money out of a retirement account", who: TELLERS, input: z.strictObject({ deposit: id, amount: money, reason: z.enum(["normal", "early", "exception", "disability", "death"]), to: from.default("cash"), withhold: pct.optional(), beneficiary: id.optional() }),
    second: (c, x) => (x.to === "cash" && x.amount > c.bank.cfg.tellerLimit ? `More than ${usd(c.bank.cfg.tellerLimit)} in cash needs a second person.` : null),
    run: async (c, x) => {
      await refuseIraMove(c, x.to);
      const r = await iraOf(c, x.deposit), code = payoutCode({ kind: r.kind, born: born(r.born), opened: r.opened }, x.reason, c.day);
      // After a death the money and Form 1099-R are the beneficiary's, under their own name and number.
      if (x.reason === "death") {
        if (!x.beneficiary) throw new RuleError("Say who gets the money: the customer number of the beneficiary.");
        if (x.beneficiary === r.customer) throw new RuleError("The beneficiary is another customer than the owner who died.");
        if (!(await one(c.q, "select 1 from customer where id = $1 and tax_secret is not null", [x.beneficiary]))) throw new RuleError("We need the beneficiary as a customer with a tax number.");
      } else if (x.beneficiary) throw new RuleError("A beneficiary is named only after the owner died.");
      return payout(c, r, x.amount, code, x.to, x.withhold ?? r.withhold, `Retirement payout, code ${code}`, x.beneficiary ?? null);
    },
  }),
  "ira.setup": def({
    title: "Set tax, payout account or last year's value of a retirement account", who: [...TELLERS, "operations"],
    input: z.strictObject({ deposit: id, withhold: pct.optional(), payoutTo: id.optional(), priorValue: money.optional() }),
    second: (_c, x) => (x.priorValue !== undefined ? "Last year's value decides the forced payout, so it needs a second person." : null),
    run: async (c, x) => {
      const r = await iraOf(c, x.deposit);
      if (x.payoutTo) await payoutTarget(c, r.customer, x.payoutTo);
      await c.q.query("update ira set withhold = coalesce($2, withhold), payout_to = coalesce($3, payout_to), prior_value = coalesce($4, prior_value), prior_year = case when $4::bigint is null then prior_year else $5 end where deposit = $1", [x.deposit, x.withhold ?? null, x.payoutTo ?? null, x.priorValue ?? null, yearOf(c.day) - 1]);
      return { deposit: x.deposit };
    },
  }),
};

/** Tells the staff about forced payouts, and pays them in December when a payout account is set. A block or a refusal leaves the task open. */
export async function forcedNight(c: Ctx, next: Day): Promise<void> {
  const year = yearOf(c.day);
  for (const x of await many<IraRow>(c.q, `${IRA} where d.status = 'open' order by i.deposit`)) {
    await ensureDue(c, x, year);
    const f = await forced(c.q, x, year);
    if (!f || f.taken >= f.must) continue;
    await addTask(c, { area: "products", text: "Forced retirement payout to make", due: f.due, who: "teller", page: "people", about: x.deposit });
    const left = Math.min(f.must - f.taken, x.balance);
    if (next.slice(5, 7) !== "12" || !x.payout_to || left <= 0 || (await blockOn(c, x.deposit, "out")) || (await blockOn(c, x.payout_to, "in"))) continue;
    await tryMove(c, () => payout(c, x, left, "7", x.payout_to!, x.withhold, `Forced retirement payout for ${year}`));
  }
}
/** At the end of the year we keep each account's value. The next year's forced payout and Form 5498 use it. */
export async function yearValues(c: Ctx): Promise<void> {
  await c.q.query("update ira set prior_year = $1, prior_value = greatest(0, -a.balance) from acct a, deposit d where a.id = ira.deposit and d.id = ira.deposit and d.opened <= $2", [yearOf(c.day), c.day]);
}
