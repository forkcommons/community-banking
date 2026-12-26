// Customers, their accounts, and money that moves at the window.
import { addBusinessDays, addDays, dec, earlyPenalty, GL, nightInterest, RuleError, ruleOn, toCents, usd } from "@cb/engine";
import type { Cents, Day } from "@cb/engine";
import { z } from "zod";
import { BOSSES, date, def, from, id, money, rate, TELLERS, text } from "../define.ts";
import { canDeposit, into, nextNo, no, openDeposit, publicMoneyOk } from "../work.ts";
import { cashOf, getDeposit, mustHave, post } from "../ledger.ts";
import { loadRules, many, one } from "../db.ts";
import { notePaid } from "../close.ts";
import { hide } from "../secrets.ts";
import { area, guard } from "../registry.ts";
import { windowReceipt } from "./cash/helpers.ts";

const UNDO = new Set(["cash-in", "cash-out", "check-in", "move"]);
export default area({ id: "accounts", commands: {
  "customer.add": def({
    title: "Add a customer", who: TELLERS, hide: (x) => ({ ...x, ...(x.taxId ? { taxId: `(ends in ${x.taxId.slice(-4)})` } : {}) }),
    input: z.strictObject({ name: text, kind: z.enum(["person", "business", "nonprofit", "government"]), taxId: z.string().regex(/^\d{9}$/, "A tax number has nine digits.").optional(), born: date.optional(), address: text.optional(), phone: text.optional(), email: text.optional(), insider: z.boolean().default(false), linkedTo: id.optional() }),
    run: async (c, x) => {
      const cid = no(await nextNo(c, "customer_no"), "C", 5);
      const root = x.linkedTo ? (await one<{ root: string }>(c.q, "select coalesce(linked_to, id) root from customer where id = $1", [x.linkedTo]))?.root : null;
      if (x.linkedTo && !root) throw new RuleError(`There is no customer ${x.linkedTo}.`);
      await guard(c, { what: "customer", name: x.name, customer: cid });
      await c.q.query("insert into customer (id, name, kind, tax_secret, tax_last4, born, address, phone, email, insider, linked_to, since) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)",
        [cid, x.name, x.kind, x.taxId ? hide(x.taxId) : null, x.taxId?.slice(-4) ?? null, x.born ?? null, x.address ?? null, x.phone ?? null, x.email ?? null, x.insider, root, c.day]);
      return { customer: cid };
    },
  }),
  "deposit.open": def({
    title: "Open an account", who: TELLERS, input: z.strictObject({ customer: id, product: text, amount: money, from: from.default("cash") }),
    run: async (c, x) => { const deposit = await openDeposit(c, x); await windowReceipt(c, { what: "Open account", amount: x.amount, deposit, customer: x.customer }); return { deposit }; },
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
      if (d.balance !== 0 || interest !== 0) await post(c, { kind: "close", memo: `Account ${deposit} closed${kept ? `, early penalty ${usd(kept)}` : ""}`, customer: d.customer }, [[deposit, d.balance], [GL.depositInterest, interest], [GL.coDeposits, pay - interest], [GL.inFees, -kept], [out !== 0 ? await cashOf(c) : GL.cash, -out]]);
      await c.q.query("update deposit set status = 'closed', closed = $2, accrued = 0 where id = $1", [deposit, c.day]);
      await notePaid(c, [deposit], [pay]);
      const receipt = await windowReceipt(c, { what: "Account closed", amount: out, deposit, customer: d.customer });
      return { paid: out, interest: pay, penalty: kept, receipt };
    },
  }),
  "cash.in": def({
    title: "Cash deposit", who: TELLERS, input: z.strictObject({ deposit: id, amount: money }),
    run: async (c, x) => { const d = await getDeposit(c, x.deposit); canDeposit(d); const entry = await into(c, d, x.amount, "cash-in", "Cash deposit"); const receipt = await windowReceipt(c, { what: "Cash deposit", amount: x.amount, deposit: d.id }); return { entry, receipt }; },
  }),
  "cash.out": def({
    title: "Cash withdrawal", who: TELLERS, input: z.strictObject({ deposit: id, amount: money }),
    second: (c, x) => (x.amount > c.bank.cfg.tellerLimit ? `More than ${usd(c.bank.cfg.tellerLimit)} in cash needs a second person.` : null),
    run: async (c, x) => { const d = await getDeposit(c, x.deposit); mustHave(d, x.amount); const entry = await post(c, { kind: "cash-out", memo: "Cash withdrawal", customer: d.customer }, [[d.id, x.amount], [await cashOf(c), -x.amount]]); const receipt = await windowReceipt(c, { what: "Cash withdrawal", amount: x.amount, deposit: d.id }); return { entry, receipt }; },
  }),
  "check.in": def({
    title: "Check deposit", who: TELLERS, input: z.strictObject({ deposit: id, amount: money }),
    run: async (c, x) => {
      const d = await getDeposit(c, x.deposit);
      canDeposit(d);
      const rules = await loadRules(c.q, c.bank.cfg.kind), first = Number(ruleOn(rules, "check-first", c.bank.cfg.kind, c.day)!.value), days = Number(ruleOn(rules, "check-days", c.bank.cfg.kind, c.day)!.value);
      // The first part is for all checks of the customer on one day, not for each check.
      const before = (await one<{ n: Cents }>(c.q, "select coalesce(sum(-l.amount), 0)::bigint n from entry e join line l on l.entry = e.id join deposit d on d.id = l.acct where e.kind = 'check-in' and e.day = $1 and d.customer = $2 and not exists (select 1 from entry u where u.undoes = e.id)", [c.day, d.customer]))!.n;
      const entry = await into(c, d, x.amount, "check-in", "Check deposit"), early = Math.min(x.amount, Math.max(0, first - before)), next = addBusinessDays(c.day, 1), rest = addBusinessDays(c.day, days);
      if (early > 0) await c.q.query("insert into hold (deposit, amount, until, why, entry) values ($1,$2,$3,'Check deposit',$4)", [d.id, early, next, entry]);
      if (x.amount > early) await c.q.query("insert into hold (deposit, amount, until, why, entry) values ($1,$2,$3,'Check deposit',$4)", [d.id, x.amount - early, rest, entry]);
      const receipt = await windowReceipt(c, { what: "Check deposit", amount: x.amount, deposit: d.id });
      return { entry, free: [{ on: next, amount: early }, { on: rest, amount: x.amount - early }], receipt };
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
      const receipt = await windowReceipt(c, { what: "Money moved between accounts", amount: x.amount, deposit: x.from });
      return { entry, receipt };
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
      // Cash goes back to the drawer of the person who does this now. A check that is still on its way comes off that list.
      const hasCash = lines.some((l) => l.acct === GL.cash || /^[TM]-/.test(l.acct));
      const cash = hasCash ? await cashOf(c) : null;
      return { entry: await post(c, { kind: "undo", memo: `Undo of entry ${e.id}: ${x.why}`, customer: e.customer, undoes: e.id }, lines.map((l) => [cash !== null && (l.acct === GL.cash || /^[TM]-/.test(l.acct)) ? cash : l.acct, -l.amount])) };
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
} });
