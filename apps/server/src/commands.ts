// Every change to an institution is one of these commands. Nothing else writes money.
// The same key never runs twice. Big actions wait for a second person.
import { isDeepStrictEqual } from "node:util";
import { ACH_MAX, addBusinessDays, addDays, addMonths, apply, apr, AchError, CHART, day as asDay, dec, earlyPenalty, GL, isCredit, maturity, nightInterest, openLoan, readAch, routingOk, ruleOn, RuleError, schedule, checkAll, toCents } from "@cb/engine";
import type { Basis, Cents, Day, LoanEvent, LoanTerms } from "@cb/engine";
import { z } from "zod";
import { closeDay, notePaid } from "./close.ts";
import { loadRules, many, one, tx } from "./db.ts";
import type { Bank } from "./db.ts";
import { available, DEPOSIT, getDeposit, mustHave, post } from "./ledger.ts";
import type { Ctx, DepositRow } from "./ledger.ts";
import { activeLoan, addEvent, firstDueFor, getLoan, mustPass, moveLoan, ownPart, send, testLoan, testPart, undoEvent } from "./loans.ts";
import type { BoughtRow } from "./loans.ts";
import { hashPassword, hide, newTotpSecret, sha256 } from "./secrets.ts";
import { standing } from "./standing.ts";

export type Role = "teller" | "lender" | "manager" | "auditor" | "admin" | "system";
interface Def<T> { title: string; who: Role[]; input: z.ZodType<T>; second?: (c: Ctx, x: T) => string | null; run: (c: Ctx, x: T) => Promise<object> }
const def = <T>(d: Def<T>): Def<T> => d;

const money = z.number().int().positive().max(100_000_000_000), text = z.string().trim().min(1).max(200), id = z.string().regex(/^[A-Z]-\d{4,10}$/);
const rate = z.string().regex(/^\d{1,2}(\.\d{1,4})?$/), date = z.string().transform((s, k) => { try { return asDay(s); } catch { k.addIssue("That is not a real date."); return z.NEVER; } });
const from = z.union([z.literal("cash"), id]);
const TELLERS: Role[] = ["teller", "lender", "manager"], LENDERS: Role[] = ["lender", "manager"], BOSSES: Role[] = ["manager"], ADMIN: Role[] = ["admin"];
const no = (n: number, prefix: string, size: number): string => `${prefix}-${String(n).padStart(size, "0")}`;
const usd = (c: Cents): string => `$${(c / 100).toLocaleString("en-US", { minimumFractionDigits: 2 })}`;
const nextNo = async (c: Ctx, seq: "customer_no" | "deposit_no" | "loan_no"): Promise<number> => (await one<{ n: number }>(c.q, "select nextval($1::regclass) n", [seq]))!.n;

/** Takes money from cash or from an account. Gives the ledger account to use. */
async function source(c: Ctx, x: string, amount: Cents): Promise<string> {
  if (x === "cash") return GL.cash;
  mustHave(await getDeposit(c, x), amount);
  return x;
}
/** Government money above the insured amount needs safe bonds. Stops a deposit that would break that. */
async function publicMoneyOk(c: Ctx, d: DepositRow): Promise<void> {
  if (d.owner_kind !== "government") return;
  const bad = checkAll(await loadRules(c.q, c.bank.cfg.kind), c.bank.cfg.kind, c.day, await standing(c.q)).filter((f) => (f.id === "public-cover" || f.id === "no-public-money") && f.status === "fail");
  mustPass(bad);
}
const into = async (c: Ctx, d: DepositRow, amount: Cents, kind: string, memo: string): Promise<number> => { const e = await post(c, { kind, memo, customer: d.customer }, [[GL.cash, amount], [d.id, -amount]]); await publicMoneyOk(c, d); return e; };
const isMember = async (c: Ctx, customer: string): Promise<boolean> => !!(await one(c.q, "select 1 from deposit where customer = $1 and product = 'share' and status = 'open'", [customer]));

export async function openDeposit(c: Ctx, x: { customer: string; product: string; amount: Cents; from: string }): Promise<string> {
  const who = await one<{ kind: string }>(c.q, "select kind from customer where id = $1", [x.customer]);
  if (!who) throw new RuleError(`There is no customer ${x.customer}.`);
  const p = await one<{ id: string; name: string; type: string; months: number | null; min_balance: Cents; active: boolean }>(c.q, "select * from product where id = $1", [x.product]);
  if (!p?.active) throw new RuleError("That kind of account is not offered.");
  const kind = c.bank.cfg.kind;
  if (kind === "city" && who.kind !== "government") throw new RuleError("This bank holds only the city's money.");
  if (kind === "cu" && who.kind === "government") throw new RuleError("The law does not allow this. A Colorado credit union cannot hold city money (24-75-603).");
  if (kind === "cu" && p.id !== "share" && !(await isMember(c, x.customer))) throw new RuleError("This person is not a member yet. Open a share account first.");
  if (x.amount < p.min_balance) throw new RuleError(`This account needs at least ${usd(p.min_balance)}.`);
  const n = await nextNo(c, "deposit_no"), acct = no(n, "A", 5), src = await source(c, x.from, x.amount);
  const r = p.type === "certificate" ? (await one<{ rate: string }>(c.q, "select rate from product_rate where product = $1 and from_day <= $2 order by from_day desc limit 1", [p.id, c.day]))?.rate ?? "0" : null;
  await c.q.query("insert into acct (id, gl) values ($1, $2)", [acct, GL.deposits]);
  await c.q.query("insert into deposit (id, number, customer, product, opened, matures, rate) values ($1,$2,$3,$4,$5,$6,$7)", [acct, `7${String(n).padStart(9, "0")}`, x.customer, x.product, c.day, p.months ? addMonths(c.day, p.months) : null, r]);
  if (r !== null) await c.q.query("insert into deposit_term values ($1, $2, $3)", [acct, c.day, r]);
  await post(c, { kind: x.from === "cash" ? "cash-in" : "move", memo: `First deposit, ${p.name}`, customer: x.customer }, [[src, x.amount], [acct, -x.amount]]);
  await publicMoneyOk(c, await getDeposit(c, acct));
  return acct;
}

const JOURNAL = new Set<string>([GL.cash, GL.capital, GL.inFees, GL.coStaff, GL.coTech, GL.coOther, GL.coLoss, GL.reserve]);
const UNDO = new Set(["cash-in", "cash-out", "check-in", "move"]);

export const COMMANDS = {
  "customer.add": def({
    title: "Add a customer", who: TELLERS,
    input: z.strictObject({ name: text, kind: z.enum(["person", "business", "nonprofit", "government"]), taxId: z.string().regex(/^\d{9}$/, "A tax number has nine digits.").optional(), born: date.optional(), address: text.optional(), phone: text.optional(), email: text.optional(), insider: z.boolean().default(false), linkedTo: id.optional() }),
    run: async (c, x) => {
      const cid = no(await nextNo(c, "customer_no"), "C", 5);
      const root = x.linkedTo ? (await one<{ root: string }>(c.q, "select coalesce(linked_to, id) root from customer where id = $1", [x.linkedTo]))?.root : null;
      if (x.linkedTo && !root) throw new RuleError(`There is no customer ${x.linkedTo}.`);
      await c.q.query("insert into customer (id, name, kind, tax_secret, tax_last4, born, address, phone, email, insider, linked_to, since) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)",
        [cid, x.name, x.kind, x.taxId ? hide(x.taxId) : null, x.taxId?.slice(-4) ?? null, x.born ?? null, x.address ?? null, x.phone ?? null, x.email ?? null, x.insider, root, c.day]);
      return { customer: cid };
    },
  }),
  "deposit.open": def({
    title: "Open an account", who: TELLERS, input: z.strictObject({ customer: id, product: text, amount: money, from: from.default("cash") }),
    run: async (c, x) => ({ deposit: await openDeposit(c, x) }),
  }),
  "deposit.owner": def({
    title: "Add an owner to an account", who: TELLERS, input: z.strictObject({ deposit: id, customer: id, role: z.enum(["joint", "beneficiary"]) }),
    run: async (c, x) => {
      const d = await getDeposit(c, x.deposit);
      if (d.customer === x.customer) throw new RuleError("This person is already the main owner.");
      if (!(await one(c.q, "select 1 from customer where id = $1", [x.customer]))) throw new RuleError(`There is no customer ${x.customer}.`);
      await c.q.query("insert into deposit_owner values ($1,$2,$3) on conflict (deposit, customer) do update set role = excluded.role", [x.deposit, x.customer, x.role]);
      return { deposit: x.deposit };
    },
  }),
  "deposit.close": def({
    title: "Close an account", who: TELLERS, input: z.strictObject({ deposit: id }), second: () => "Closing an account needs a second person.",
    run: async (c, { deposit }) => {
      const d = await getDeposit(c, deposit);
      if (d.held > 0) throw new RuleError("Some money is still on hold.");
      if (d.balance < 0) throw new RuleError("This account is below zero.");
      if (await one(c.q, "select 1 from loan where autopay = $1 and status = 'active'", [deposit])) throw new RuleError("A loan is paid from this account. Change that first.");
      if (await one(c.q, "select 1 from transfer where deposit = $1 and status in ('waiting','sent')", [deposit])) throw new RuleError("A transfer from this account is not finished.");
      if (d.product === "share" && (await one(c.q, "select 1 from deposit where customer = $1 and id <> $2 and status = 'open' union all select 1 from loan where customer = $1 and status in ('approved','active')", [d.customer, deposit]))) throw new RuleError("This is the membership account. Close the member's other accounts and loans first.");
      const interest = toCents(dec(d.accrued)), pay = Math.max(0, interest);
      const kept = d.type === "certificate" && d.matures && d.rate ? Math.min(d.balance + pay, earlyPenalty(d.balance, d.rate, d.penalty_days, d.opened, c.day, d.matures)) : 0;
      const out = d.balance + pay - kept;
      if (d.balance !== 0 || interest !== 0) await post(c, { kind: "close", memo: `Account ${deposit} closed${kept ? `, early penalty ${usd(kept)}` : ""}`, customer: d.customer }, [[deposit, d.balance], [GL.depositInterest, interest], [GL.coDeposits, pay - interest], [GL.inFees, -kept], [GL.cash, -out]]);
      await c.q.query("update deposit set status = 'closed', closed = $2, accrued = 0 where id = $1", [deposit, c.day]);
      await notePaid(c, [deposit], [pay]);
      return { paid: out, interest: pay, penalty: kept };
    },
  }),
  "cash.in": def({
    title: "Cash deposit", who: TELLERS, input: z.strictObject({ deposit: id, amount: money }),
    run: async (c, x) => { const d = await getDeposit(c, x.deposit); if (d.type === "certificate") throw new RuleError("You cannot add money to a certificate."); return { entry: await into(c, d, x.amount, "cash-in", "Cash deposit") }; },
  }),
  "cash.out": def({
    title: "Cash withdrawal", who: TELLERS, input: z.strictObject({ deposit: id, amount: money }),
    second: (c, x) => (x.amount > c.bank.cfg.tellerLimit ? `More than ${usd(c.bank.cfg.tellerLimit)} in cash needs a second person.` : null),
    run: async (c, x) => { const d = await getDeposit(c, x.deposit); mustHave(d, x.amount); return { entry: await post(c, { kind: "cash-out", memo: "Cash withdrawal", customer: d.customer }, [[d.id, x.amount], [GL.cash, -x.amount]]) }; },
  }),
  "check.in": def({
    title: "Check deposit", who: TELLERS, input: z.strictObject({ deposit: id, amount: money }),
    run: async (c, x) => {
      const d = await getDeposit(c, x.deposit);
      if (d.type === "certificate") throw new RuleError("You cannot add money to a certificate.");
      const rules = await loadRules(c.q, c.bank.cfg.kind), first = Number(ruleOn(rules, "check-first", c.bank.cfg.kind, c.day)!.value), days = Number(ruleOn(rules, "check-days", c.bank.cfg.kind, c.day)!.value);
      // The first part is for all checks of the customer on one day, not for each check.
      const before = (await one<{ n: Cents }>(c.q, "select coalesce(sum(-l.amount), 0)::bigint n from entry e join line l on l.entry = e.id join deposit d on d.id = l.acct where e.kind = 'check-in' and e.day = $1 and d.customer = $2 and not exists (select 1 from entry u where u.undoes = e.id)", [c.day, d.customer]))!.n;
      const entry = await into(c, d, x.amount, "check-in", "Check deposit"), early = Math.min(x.amount, Math.max(0, first - before)), next = addBusinessDays(c.day, 1), rest = addBusinessDays(c.day, days);
      if (early > 0) await c.q.query("insert into hold (deposit, amount, until, why, entry) values ($1,$2,$3,'Check deposit',$4)", [d.id, early, next, entry]);
      if (x.amount > early) await c.q.query("insert into hold (deposit, amount, until, why, entry) values ($1,$2,$3,'Check deposit',$4)", [d.id, x.amount - early, rest, entry]);
      return { entry, free: [{ on: next, amount: early }, { on: rest, amount: x.amount - early }] };
    },
  }),
  "move": def({
    title: "Move money between accounts", who: TELLERS, input: z.strictObject({ from: id, to: id, amount: money }),
    run: async (c, x) => {
      if (x.from === x.to) throw new RuleError("Choose two different accounts.");
      const a = await getDeposit(c, x.from < x.to ? x.from : x.to), b = await getDeposit(c, x.from < x.to ? x.to : x.from), src = a.id === x.from ? a : b, dst = a.id === x.from ? b : a;
      mustHave(src, x.amount);
      if (dst.type === "certificate") throw new RuleError("You cannot add money to a certificate.");
      const entry = await post(c, { kind: "move", memo: `Moved from ${x.from} to ${x.to}`, customer: src.customer }, [[x.from, x.amount], [x.to, -x.amount]]);
      await publicMoneyOk(c, dst);
      return { entry };
    },
  }),
  "entry.undo": def({
    title: "Undo a cash, check or move entry", who: TELLERS, input: z.strictObject({ entry: z.number().int().positive(), why: text }), second: () => "Undoing an entry needs a second person.",
    run: async (c, x) => {
      const e = await one<{ id: number; day: Day; kind: string; memo: string; customer: string }>(c.q, "select id, day, kind, memo, customer from entry where id = $1", [x.entry]);
      if (!e || !UNDO.has(e.kind)) throw new RuleError("Only cash, checks and moves can be undone here. Undo a loan payment on the loan's page.");
      if (await one(c.q, "select 1 from entry where undoes = $1", [x.entry])) throw new RuleError("That entry was undone before.");
      const lines = await many<{ acct: string; amount: Cents }>(c.q, "select acct, amount from line where entry = $1 order by acct", [x.entry]);
      for (const l of lines) if (/^A-/.test(l.acct)) {
        const d = await getDeposit(c, l.acct);
        // Take back, or give back, the interest that this money earned since that day.
        const rates = await many<{ rate: string; from_day: Day }>(c.q, d.type === "certificate" ? "select rate, from_day from deposit_term where deposit = $1 order by from_day desc" : "select rate, from_day from product_rate where product = $1 order by from_day desc", [d.type === "certificate" ? d.id : d.product]);
        const rateOn = (n: Day): string => rates.find((x) => x.from_day <= n)?.rate ?? "0";
        if (d.balance + l.amount < 0) throw new RuleError(`The customer already used this money. Account ${d.id} would go below zero.`);
        let per = dec(0);
        for (let n = e.day; n < c.day; n = addDays(n, 1)) per = per.plus(nightInterest(Math.abs(l.amount), rateOn(n)).times(Math.sign(l.amount)));
        const now = toCents(dec(d.accrued)), then = dec(d.accrued).plus(per);
        await c.q.query("update deposit set accrued = $2 where id = $1", [d.id, then.toString()]);
        const diff = toCents(then) - now;
        if (diff !== 0) await post(c, { kind: "interest-fix", memo: `Interest changed: entry ${e.id} was undone`, customer: d.customer }, [[GL.coDeposits, diff], [GL.depositInterest, -diff]]);
      }
      await c.q.query("delete from hold where entry = $1", [x.entry]);
      return { entry: await post(c, { kind: "undo", memo: `Undo of entry ${e.id}: ${x.why}`, customer: e.customer, undoes: e.id }, lines.map((l) => [l.acct, -l.amount])) };
    },
  }),
  "transfer.send": def({
    title: "Send money to another bank", who: TELLERS, input: z.strictObject({ deposit: id, name: text, routing: z.string().refine(routingOk, "That is not a good routing number."), account: z.string().regex(/^[0-9A-Za-z-]{1,17}$/), type: z.enum(["checking", "savings"]), amount: money.max(ACH_MAX, "One transfer can hold at most $99,999,999.99.") }),
    second: (c, x) => (x.amount > c.bank.cfg.tellerLimit ? `A transfer above ${usd(c.bank.cfg.tellerLimit)} needs a second person.` : null),
    run: async (c, x) => {
      const d = await getDeposit(c, x.deposit); mustHave(d, x.amount);
      const entry = await post(c, { kind: "transfer-out", memo: `Transfer to ${x.name}`, customer: d.customer }, [[d.id, x.amount], [GL.transfersOut, -x.amount]]);
      const t = await one<{ id: number }>(c.q, "insert into transfer (deposit, name, routing, account, code, amount) values ($1,$2,$3,$4,$5,$6) returning id", [d.id, x.name, x.routing, x.account, x.type === "checking" ? 22 : 32, x.amount]);
      return { entry, transfer: t!.id };
    },
  }),
  "ach.receive": def({ title: "Load a transfer file", who: BOSSES, input: z.strictObject({ content: z.string().min(94).max(5_000_000) }), run: async (c, x) => receiveAch(c, x.content) }),

  "loan.ask": def({
    title: "Loan application", who: LENDERS,
    input: z.strictObject({ customer: id, purpose: text, amount: money, rate, count: z.number().int().min(1).max(480), dueDay: z.number().int().min(1).max(28), basis: z.enum(["actual/365", "actual/actual", "actual/360", "30/360"]).default("actual/365"), lateFee: z.number().int().min(0).max(100_000).default(2500), graceDays: z.number().int().min(1).max(60).default(15), fee: z.number().int().min(0).default(0), parts: z.array(z.strictObject({ lender: text, amount: money })).max(8).default([]) }),
    run: async (c, x) => {
      const shared = x.parts.reduce((t, p) => t + p.amount, 0);
      if (shared >= x.amount) throw new RuleError("We must keep a part of our own loan.");
      if (new Set(x.parts.map((p) => p.lender)).size !== x.parts.length) throw new RuleError("A partner is there twice.");
      if (x.parts.some((p) => !c.bank.cfg.partners.some((k) => k.id === p.lender))) throw new RuleError("That lender is not a partner.");
      if (c.bank.cfg.kind === "cu" && !(await isMember(c, x.customer))) throw new RuleError("A credit union lends to its members. Open a share account first.");
      if (x.fee >= x.amount) throw new RuleError("The fee is larger than the loan.");
      const own = x.amount - shared, checks = await testLoan(c, { customer: x.customer, ownPart: own, rate: x.rate });
      const terms: LoanTerms = { principal: x.amount, rate: x.rate, basis: x.basis as Basis, start: c.day, firstDue: firstDueFor(c.day, x.dueDay), count: x.count, dueDay: x.dueDay, lateFee: x.lateFee, graceDays: x.graceDays, order: ["interest", "principal", "fees"] };
      const lid = no(await nextNo(c, "loan_no"), "L", 4);
      await c.q.query("insert into acct (id, gl) values ($1, $2)", [lid, GL.loans]);
      await c.q.query("insert into loan (id, customer, purpose, status, terms, apr, fee, asked_by, asked, own_part, weights, checks) values ($1,$2,$3,'asked',$4,$5,$6,$7,$8,$9,$10,$11)", [lid, x.customer, x.purpose, terms, aprOf(terms, x.fee), x.fee, c.staff, c.day, own, JSON.stringify([own, ...x.parts.map((p) => p.amount)]), JSON.stringify(checks)]);
      for (const [i, p] of x.parts.entries()) await c.q.query("insert into loan_part (loan, n, lender, amount) values ($1,$2,$3,$4)", [lid, i + 1, p.lender, p.amount]);
      return { loan: lid, checks };
    },
  }),
  "loan.decide": def({
    title: "Say yes or no to a loan", who: BOSSES, input: z.strictObject({ loan: id, yes: z.boolean(), why: text.optional() }),
    run: async (c, x) => {
      const l = await getLoan(c, x.loan);
      if (l.status !== "asked") throw new RuleError("This loan was decided before.");
      if (l.asked_by === c.staff) throw new RuleError("A second person must decide. You wrote this application.");
      if (!x.yes) { if (!x.why) throw new RuleError("Write down why. The borrower has a right to know."); await c.q.query("update loan set status = 'declined' where id = $1", [l.id]); return { loan: l.id, status: "declined" }; }
      const checks = await testLoan(c, { customer: l.customer, ownPart: l.own_part, rate: l.terms.rate, id: l.id });
      mustPass(checks);
      await c.q.query("update loan set status = 'approved', checks = $2 where id = $1", [l.id, JSON.stringify(checks)]);
      for (const p of await many<{ lender: string; amount: Cents }>(c.q, "select lender, amount from loan_part where loan = $1", [l.id])) await send(c, p.lender, { type: "offer", loan: l.id, borrower: l.borrower, purpose: l.purpose, rate: l.terms.rate, matures: maturity(l.terms), whole: l.terms.principal, amount: p.amount });
      return { loan: l.id, status: "approved" };
    },
  }),
  "loan.cancel": def({
    title: "Cancel a loan before it is paid out", who: LENDERS, input: z.strictObject({ loan: id, why: text }),
    run: async (c, x) => {
      const l = await getLoan(c, x.loan);
      if (!["asked", "approved"].includes(l.status)) throw new RuleError("Only a loan that is not paid out yet can be canceled.");
      await c.q.query("update loan set status = 'declined' where id = $1", [l.id]);
      if (l.status === "approved") for (const p of await many<{ lender: string }>(c.q, "select lender from loan_part where loan = $1", [l.id])) await send(c, p.lender, { type: "cancel", loan: l.id });
      return { loan: l.id };
    },
  }),
  "loan.fund": def({
    title: "Pay out a loan", who: LENDERS, input: z.strictObject({ loan: id, to: from }),
    run: async (c, x) => {
      const l = await getLoan(c, x.loan);
      if (l.status !== "approved") throw new RuleError("This loan is not approved.");
      if (await one(c.q, "select 1 from loan_part where loan = $1 and status <> 'accepted'", [l.id])) throw new RuleError("Not every partner lender said yes yet.");
      mustPass(await testLoan(c, { customer: l.customer, ownPart: l.own_part, rate: l.terms.rate, id: l.id }));
      const terms: LoanTerms = { ...l.terms, start: c.day, firstDue: firstDueFor(c.day, l.terms.dueDay!) };
      await c.q.query("update loan set terms = $2, apr = $3 where id = $1", [l.id, terms, aprOf(terms, l.fee)]);
      l.terms = terms;
      if (x.to !== "cash") { const d = await getDeposit(c, x.to); if (d.customer !== l.customer) throw new RuleError("The money must go to the borrower's own account."); if (d.type === "certificate") throw new RuleError("Choose a checking or savings account."); }
      const entry = await moveLoan(c, l, openLoan(terms), GL.cash, { kind: x.to === "cash" ? "loan-out-cash" : "loan-out", memo: `Loan ${l.id} paid out` }), dest = x.to === "cash" ? GL.cash : x.to;
      if (x.to !== "cash") await post(c, { kind: "loan-out", memo: `Money from loan ${l.id}`, customer: l.customer }, [[GL.cash, terms.principal], [x.to, -terms.principal]]);
      if (l.fee > 0) await post(c, { kind: "fee", memo: `Fee for loan ${l.id}`, customer: l.customer }, [[dest, l.fee], [GL.inFees, -l.fee]]);
      return { loan: l.id, entry };
    },
  }),
  "loan.pay": def({
    title: "Loan payment", who: TELLERS, input: z.strictObject({ loan: id, amount: money, from, principalOnly: z.boolean().default(false) }),
    run: async (c, x) => ({ loan: x.loan, entry: await payLoan(c, x.loan, x.amount, x.from, x.principalOnly) }),
  }),
  "loan.undo": def({
    title: "Undo a loan payment", who: LENDERS, input: z.strictObject({ loan: id, n: z.number().int().positive(), why: text }), second: () => "Undoing a payment needs a second person.",
    run: async (c, x) => ({ loan: x.loan, entry: await undoEvent(c, x.loan, x.n) }),
  }),
  "loan.rate": def({
    title: "Change a loan's rate", who: LENDERS, input: z.strictObject({ loan: id, rate }), second: () => "A new rate needs a second person.",
    run: async (c, x) => {
      if ((await getLoan(c, x.loan)).weights.length > 1) throw new RuleError("Partner lenders own parts of this loan at the old rate. Its rate cannot change here.");
      const rules = await loadRules(c.q, c.bank.cfg.kind), top = ruleOn(rules, "top-rate", c.bank.cfg.kind, c.day);
      if (top && Number(x.rate) > Number(top.value)) throw new RuleError(`The law does not allow this. The highest rate is ${top.value}%.`);
      return change(c, x.loan, { type: "rate", day: c.day, rate: x.rate }, `New rate ${x.rate}%`);
    },
  }),
  "loan.waive": def({ title: "Take off a late fee", who: LENDERS, input: z.strictObject({ loan: id, amount: money }), run: (c, x) => change(c, x.loan, { type: "waive", day: c.day, amount: x.amount }, "Late fee taken off") }),
  "loan.resume": def({ title: "Count interest again", who: LENDERS, input: z.strictObject({ loan: id }), second: () => "This needs a second person.", run: (c, x) => change(c, x.loan, { type: "resume", day: c.day }, "Interest counts as income again") }),
  "loan.lose": def({ title: "Write off a loan", who: LENDERS, input: z.strictObject({ loan: id, why: text }), second: () => "A write-off needs a second person.", run: (c, x) => change(c, x.loan, { type: "lose", day: c.day }, "Loan written off") }),
  "loan.autopay": def({
    title: "Pay a loan from an account each month", who: TELLERS, input: z.strictObject({ loan: id, deposit: id.nullable() }),
    run: async (c, x) => { const l = await activeLoan(c, x.loan); if (x.deposit) { const d = await getDeposit(c, x.deposit); if (d.customer !== l.customer || d.type === "certificate") throw new RuleError("Choose a checking or savings account of the borrower."); } await c.q.query("update loan set autopay = $2 where id = $1", [l.id, x.deposit]); return { loan: l.id }; },
  }),
  "part.answer": def({
    title: "Answer a partner's offer", who: BOSSES, input: z.strictObject({ part: id, yes: z.boolean() }), second: (_c, x) => (x.yes ? "Buying a part of a loan needs a second person." : null),
    run: async (c, x) => {
      const b = await one<BoughtRow>(c.q, "select * from bought where id = $1 for update", [x.part]);
      if (b?.status !== "offered") throw new RuleError("There is no open offer with that number.");
      const checks = await testPart(c, b, b.id);
      if (x.yes) mustPass(checks);
      await c.q.query("update bought set status = $2, checks = $3 where id = $1", [b.id, x.yes ? "accepted" : "declined", JSON.stringify(checks)]);
      await send(c, b.lender, { type: "answer", loan: b.loan, yes: x.yes });
      return { part: b.id };
    },
  }),
  "books.journal": def({
    title: "Write in the books by hand", who: BOSSES, input: z.strictObject({ memo: text, lines: z.array(z.strictObject({ account: z.string(), amount: z.number().int().min(-100_000_000_000).max(100_000_000_000) })).min(2).max(20) }), second: () => "An entry by hand needs a second person.",
    run: async (c, x) => {
      for (const l of x.lines) if (!JOURNAL.has(l.account)) throw new RuleError(`${CHART.find((a) => a.code === l.account)?.name ?? l.account} cannot be changed by hand.`);
      if (x.lines.reduce((t, l) => t + l.amount, 0) !== 0) throw new RuleError("The two sides do not add up to zero.");
      if (x.lines.some((l) => l.amount === 0)) throw new RuleError("An amount must not be zero.");
      if (new Set(x.lines.map((l) => l.account)).size !== x.lines.length) throw new RuleError("Use each line of the books once.");
      return { entry: await post(c, { kind: "journal", memo: x.memo }, x.lines.map((l) => [l.account, l.amount])) };
    },
  }),
  "product.rate": def({
    title: "Set a deposit rate", who: BOSSES, input: z.strictObject({ product: text, rate, from: date }), second: () => "A new rate needs a second person.",
    run: async (c, x) => {
      if (x.from <= c.day) throw new RuleError("A new rate must start after today.");
      if (!(await one(c.q, "select 1 from product where id = $1", [x.product]))) throw new RuleError("There is no such kind of account.");
      await c.q.query("insert into product_rate values ($1,$2,$3) on conflict (product, from_day) do update set rate = excluded.rate", [x.product, x.from, x.rate]);
      return { product: x.product };
    },
  }),
  "rule.set": def({
    title: "Change a legal limit from a date", who: ADMIN, input: z.strictObject({ id: text, value: z.string().regex(/^\d{1,12}(\.\d{1,4})?$/), from: date, cite: text, url: z.url({ protocol: /^https$/ }) }), second: () => "A new legal limit needs a second person.",
    run: async (c, x) => {
      if (x.from <= c.day) throw new RuleError("A new limit must start after today. The past does not change.");
      const old = await one<{ from_day: Day; to_day: Day | null }>(c.q, "select from_day, to_day from rule where id = $1 and from_day <= $2 and (to_day is null or to_day >= $2) order by from_day desc limit 1", [x.id, x.from]);
      if (!old) throw new RuleError("There is no such limit.");
      if (old.from_day === x.from) throw new RuleError("A limit starts on that date already.");
      await c.q.query("insert into rule select id, $2::date, to_day, $3, name, plain, unit, $4, $5 from rule where id = $1 and from_day = $6", [x.id, x.from, x.value, x.cite, x.url, old.from_day]);
      await c.q.query("update rule set to_day = $2::date - 1 where id = $1 and from_day = $3", [x.id, x.from, old.from_day]);
      return { rule: x.id };
    },
  }),
  "staff.add": def({
    title: "Add a staff member", who: ADMIN, input: z.strictObject({ id: z.string().regex(/^[a-z][a-z0-9.-]{1,30}$/), name: text, role: z.enum(["teller", "lender", "manager", "auditor", "admin"]), password: z.string().min(12, "Use at least 12 letters.").max(200) }),
    run: async (c, x) => {
      const secret = newTotpSecret();
      const r = await c.q.query("insert into staff (id, name, role, password, totp, active) values ($1,$2,$3,$4,$5,false) on conflict do nothing", [x.id, x.name, x.role, hashPassword(x.password), hide(secret)]);
      if (!r.rowCount) throw new RuleError("That name is taken.");
      return { staff: x.id };
    },
  }),
  // One person sets the password. Another person starts the account and gets the phone code. So nobody can sign in as a person that they made up.
  "staff.start": def({
    title: "Let a new staff member start", who: ["manager", "admin"], input: z.strictObject({ staff: text }),
    run: async (c, x) => {
      const maker = await one<{ made_by: string }>(c.q, "select made_by from command where type = 'staff.add' and status = 'done' and input->>'id' = $1", [x.staff]);
      if (!maker) throw new RuleError("There is no new staff member with that name.");
      if (maker.made_by === c.staff) throw new RuleError("A second person must do this. You added this person.");
      if (!(await c.q.query("update staff set active = true where id = $1 and not active and totp_step = 0", [x.staff])).rowCount) throw new RuleError("This person can sign in already.");
      return { staff: x.staff };
    },
  }),
  "export.make": def({
    title: "Take a full copy of all data", who: ADMIN, input: z.strictObject({ why: text }), second: () => "The copy holds every tax number. It needs a second person.",
    run: async (c) => ({ ready: c.command }),
  }),
  "day.close": def({ title: "Close the day", who: BOSSES, input: z.strictObject({ day: date }), run: async (c, x) => { if (x.day !== c.day) throw new RuleError(`The bank's day is ${c.day}. It was closed already, or you have an old page.`); return closeDay(c); } }),
};
export type CommandType = keyof typeof COMMANDS;

const aprOf = (t: LoanTerms, fee: Cents): string => apr(t.principal - fee, t.start, schedule(t).rows.map((r) => ({ due: r.due, amount: r.principal + r.interest })));
async function change(c: Ctx, loan: string, e: LoanEvent, memo: string): Promise<object> {
  const l = await activeLoan(c, loan), entry = await moveLoan(c, l, apply(l.state, l.terms, e), GL.cash, { kind: "loan-change", memo: `${memo}, loan ${loan}` });
  await addEvent(c, loan, e, null, entry);
  return { loan, entry };
}
export async function payLoan(c: Ctx, loan: string, amount: Cents, src: string, principalOnly = false, memo = "Loan payment"): Promise<number | null> {
  const l = await activeLoan(c, loan), cash = await source(c, src, amount), e: LoanEvent = { type: "pay", day: c.day, amount, ...(principalOnly ? { principalOnly } : {}) };
  const entry = await moveLoan(c, l, apply(l.state, l.terms, e), cash, { kind: src === "cash" ? "loan-cash" : "loan-pay", memo: `${memo}, loan ${loan}` });
  await addEvent(c, loan, e, cash, entry);
  return entry;
}

async function receiveAch(c: Ctx, content: string): Promise<object> {
  let f; try { f = readAch(content); } catch (e) { if (e instanceof AchError) throw new RuleError(`The file is not good. ${e.message}`); throw e; }
  if (f.to !== c.bank.cfg.routing) throw new RuleError("This file is for another bank.");
  const all = f.batches.flatMap((b) => b.entries.map((e) => ({ e, b })));
  const late = f.batches.find((b) => b.effective > c.day);
  if (late) throw new RuleError(`This file is for ${late.effective}. Load it on that day.`);
  const add2 = (credit: boolean): Cents => all.filter((x) => isCredit(x.e.code) === credit).reduce((t, x) => t + x.e.amount, 0);
  const file = await one<{ id: number }>(c.q, "insert into ach_file (way, day, hash, content, items, debit, credit) values ('in',$1,$2,$3,$4,$5,$6) on conflict (hash) do nothing returning id", [c.day, sha256(content.replaceAll("\r", "")), content, all.length, add2(false), add2(true)]);
  if (!file) throw new RuleError("This file was loaded before. Nothing was posted twice.");
  // Lock every account in the file first. Then nobody can empty or close one between our look and our entry.
  await c.q.query("select 1 from acct where id in (select id from deposit where number = any($1) union select deposit from transfer where trace = any($2)) order by id for update", [all.map((x) => x.e.account), all.flatMap((x) => x.e.returns?.trace ?? [])]);
  let done = 0, refused = 0, n = 0;
  for (const { e, b } of all) {
    n++;
    let result = "posted", entry: number | null = null;
    const credit = isCredit(e.code);
    if (e.returns) {
      const t = await one<{ id: number; deposit: string; amount: Cents }>(c.q, "update transfer set status = 'returned', why = $2 where trace = $1 and status = 'settled' and amount = $3 returning id, deposit, amount", [e.returns.trace, e.returns.reason, e.amount]);
      if (t) { const d = await one<DepositRow>(c.q, `${DEPOSIT} where d.id = $1`, [t.deposit]); if (d?.status === "open") entry = await post(c, { kind: "transfer-back", memo: `Transfer came back: ${e.returns.reason}`, customer: d.customer }, [[GL.cash, t.amount], [d.id, -t.amount]]); else result = "needs a person"; }
      else result = "needs a person";
    } else {
      const d = await one<DepositRow>(c.q, `${DEPOSIT} where d.number = $1`, [e.account]);
      if (!d) result = "R03"; else if (d.status !== "open") result = "R02";
      else if (d.type === "certificate") result = "R03";
      else if (!credit && available(d) < e.amount) result = "R01";
      else entry = await post(c, { kind: credit ? "transfer-in" : "transfer-debit", memo: `${b.company}: ${b.what}`, customer: d.customer }, credit ? [[GL.cash, e.amount], [d.id, -e.amount]] : [[d.id, e.amount], [GL.cash, -e.amount]]);
    }
    if (entry) done++; else refused++;
    await c.q.query("insert into ach_item values ($1,$2,$3,$4,$5,$6,$7,$8,$9)", [file.id, n, e.trace, e.code, e.account, e.name, e.amount, result, entry]);
  }
  return { file: file.id, posted: done, sentBack: refused };
}

export interface Outcome { status: "waiting" | "done" | "refused" | "declined"; key: string; type: string; why?: string | null; result?: unknown; error?: string | null }
export class BadRequest extends Error { code: number; constructor(message: string, code = 400) { super(message); this.code = code; } }
interface CommandRow { key: string; type: string; input: object; status: Outcome["status"]; why: string | null; result: object | null; error: string | null; made_by: string }
const outcome = (r: CommandRow): Outcome => ({ status: r.status, key: r.key, type: r.type, why: r.why, result: r.result, error: r.error });
const hidden = (type: string, x: object): object => (type === "staff.add" ? { ...x, password: "(hidden)" }  : type === "ach.receive" && "content" in x ? { file: sha256(String(x.content)) } : type === "customer.add" && "taxId" in x && typeof x.taxId === "string" ? { ...x, taxId: `(ends in ${x.taxId.slice(-4)})` } : x);

/** Runs a command once. A second call with the same key gives the first answer again. */
export async function run(bank: Bank, staff: { id: string; role: Role }, key: string, type: string, raw: unknown): Promise<Outcome> {
  if (!Object.hasOwn(COMMANDS, type)) throw new BadRequest("There is no such command.");
  const d = COMMANDS[type as CommandType] as unknown as Def<object>;
  if (staff.role !== "system" && !d.who.includes(staff.role)) throw new BadRequest("Your job does not include this.", 403);
  const parsed = d.input.safeParse(raw);
  if (!parsed.success) throw new BadRequest(parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join(" "));
  const input = parsed.data, log = JSON.parse(JSON.stringify(hidden(type, input))) as object;
  return tx(bank.pool, async (q) => {
    // Other work may share the day. Closing the day needs it alone.
    const { day } = (await one<{ day: Day }>(q, `select day from bank_day for ${type === "day.close" ? "update" : "share"}`))!;
    const made = await q.query("insert into command (key, type, input, status, day, made_by) values ($1,$2,$3,'done',$4,$5) on conflict (key) do nothing", [key, type, log, day, staff.id]);
    if (!made.rowCount) {
      const old = (await one<CommandRow>(q, "select * from command where key = $1", [key]))!;
      if (old.type !== type || old.made_by !== staff.id || !isDeepStrictEqual(old.input, log)) throw new BadRequest("That key was used for something else.", 409);
      return outcome(old);
    }
    const c: Ctx = { q, bank, day, staff: staff.id, command: key }, why = d.second?.(c, input) ?? null;
    return finish(c, d, input, key, type, why);
  });
}
async function finish(c: Ctx, d: Def<object>, input: object, key: string, type: string, wait: string | null): Promise<Outcome> {
  const { q } = c;
  await q.query("savepoint work");
  let status: Outcome["status"] = "done", result: object | null = null, error: string | null = null;
  try {
    result = await d.run(c, input);
    await q.query("set constraints all immediate"); await q.query("set constraints all deferred");
    // It works. If it needs a second person, take it back and keep only the question.
    if (wait) { await q.query("rollback to savepoint work"); status = "waiting"; result = null; }
  } catch (e) {
    if (!(e instanceof RuleError)) throw e;
    await q.query("rollback to savepoint work"); status = "refused"; error = e.message;
  }
  const { rows } = await q.query<CommandRow>("update command set status = $2, why = $3, result = $4, error = $5 where key = $1 returning *", [key, status, wait, result, error]);
  return { ...outcome(rows[0]!), type };
}
/** The second person says yes or no. */
export async function decide(bank: Bank, staff: { id: string; role: Role }, key: string, yes: boolean): Promise<Outcome> {
  if (!["manager", "admin"].includes(staff.role)) throw new BadRequest("Your job does not include this.", 403);
  return tx(bank.pool, async (q) => {
    const { day } = (await one<{ day: Day }>(q, "select day from bank_day for share"))!;
    const r = await one<CommandRow>(q, "select * from command where key = $1 for update", [key]);
    if (r?.status !== "waiting") throw new BadRequest("That is not waiting for anyone.", 409);
    if (r.made_by === staff.id) throw new BadRequest("A second person must decide. You asked for this.", 403);
    await q.query("update command set decided_by = $2, decided_at = now(), status = 'declined' where key = $1", [key, staff.id]);
    if (!yes) return { ...outcome(r), status: "declined" };
    const d = COMMANDS[r.type as CommandType] as unknown as Def<object>;
    return finish({ q, bank, day, staff: r.made_by, command: key }, d, d.input.parse(r.input), key, r.type, null);
  });
}
