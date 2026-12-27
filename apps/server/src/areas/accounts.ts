// Customers, their accounts, and money that moves at the window.
import { addBusinessDays, addDays, dec, earlyPenalty, GL, nightInterest, RuleError, ruleOn, toCents, usd } from "@cb/engine";
import type { Cents, Day } from "@cb/engine";
import { z } from "zod";
import { BOSSES, date, def, from, id, money, rate, TELLERS, text } from "../define.ts";
import { giveHome } from "./cash/helpers.ts";
import { canDeposit, into, nextNo, no, openDeposit, publicMoneyOk } from "../work.ts";
import type { Ctx } from "../ledger.ts";
import { cashOf, getDeposit, mustHave, post } from "../ledger.ts";
import { many, one } from "../db.ts";
import { GRACE_DAYS, notePaid } from "../close.ts";
import { hide } from "../secrets.ts";
import { holdBack, noteHeld } from "./letters/backup.ts";
import { area, guard } from "../registry.ts";
import { undoInterest } from "./products/interest.ts";
import { infoOf, touch } from "./products/common.ts";
import { undoRecovery } from "./products/money.ts";
import { noteChange, otherOwner, overToday } from "../limits.ts";
import { windowReceipt } from "./cash/helpers.ts";
import { mustKnow } from "./customers/identity.ts";
import { naicsOk } from "../naics.ts";

const UNDO = new Set(["cash-in", "cash-out", "check-in", "move", "card-atm"]);
const KINDS = ["person", "business", "nonprofit", "government"] as const, taxNo = z.string().regex(/^\d{9}$/, "A tax number has nine digits.");
const maskTax = <T extends { taxId?: string | undefined }>(x: T): T => ({ ...x, ...(x.taxId ? { taxId: `(ends in ${x.taxId.slice(-4)})` } : {}) });
/** A new kind changes which rules for government money apply, so they are checked again. */
async function kindRules(c: Ctx, customer: string, kind: string): Promise<void> {
  const open = await many<{ id: string }>(c.q, "select id from deposit where customer = $1 and status = 'open' order by id", [customer]);
  if (!open.length) return;
  if (c.bank.cfg.kind === "city" && kind !== "government") throw new RuleError("This bank holds only the city's money, so this customer stays a government.");
  if (c.bank.cfg.kind === "cu" && kind === "government") throw new RuleError("The law does not allow this. A Colorado credit union cannot hold city money (24-75-603).");
  for (const d of open) await publicMoneyOk(c, await getDeposit(c, d.id));
}
export default area({ id: "accounts", commands: {
  "customer.add": def({
    title: "Add a customer", who: TELLERS, hide: maskTax,
    input: z.strictObject({ name: text, kind: z.enum(KINDS), taxId: taxNo.optional(), born: date.optional(), address: text.optional(), phone: text.optional(), email: text.optional(), naics: z.string().regex(/^\d{2}$/, "A kind of business is two digits, like 44 for retail trade.").optional(), insider: z.boolean().default(false), linkedTo: id.optional() }),
    run: async (c, x) => {
      if (x.naics && x.kind !== "business") throw new RuleError("A kind of business is only for a business customer.");
      if (x.naics && !naicsOk(x.naics)) throw new RuleError("Choose a kind of business from the list, such as 44 for retail trade.");
      const cid = no(await nextNo(c, "customer_no"), "C", 5);
      const root = x.linkedTo ? (await one<{ root: string }>(c.q, "select coalesce(linked_to, id) root from customer where id = $1", [x.linkedTo]))?.root : null;
      if (x.linkedTo && !root) throw new RuleError(`There is no customer ${x.linkedTo}.`);
      await guard(c, { what: "customer", name: x.name, customer: cid, kind: x.kind, born: x.born ?? null, address: x.address ?? null });
      await c.q.query("insert into customer (id, name, kind, tax_secret, tax_last4, born, address, phone, email, naics, insider, linked_to, since) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)",
        [cid, x.name, x.kind, x.taxId ? hide(x.taxId) : null, x.taxId?.slice(-4) ?? null, x.born ?? null, x.address ?? null, x.phone ?? null, x.email ?? null, x.naics ?? null, x.insider, root, c.day]);
      await giveHome(c.q, cid, c.staff);
      return { customer: cid };
    },
  }),
  "customer.change": def({
    title: "Change a customer's details", who: TELLERS, hide: maskTax,
    input: z.strictObject({ customer: id, name: text.optional(), kind: z.enum(KINDS).optional(), taxId: taxNo.optional(), born: date.nullable().optional(), address: text.nullable().optional(), phone: text.nullable().optional(), email: text.nullable().optional(), naics: z.string().regex(/^\d{2}$/, "A kind of business is two digits, like 44 for retail trade.").nullable().optional(), insider: z.boolean().optional(), linkedTo: id.nullable().optional() }),
    second: async (c, x) => {
      const old = await one<{ name: string; kind: string; insider: boolean; linked_to: string | null }>(c.q, "select name, kind, insider, linked_to from customer where id = $1", [x.customer]);
      const risky = (x.name !== undefined && x.name !== old?.name) || (x.kind !== undefined && x.kind !== old?.kind) || x.taxId !== undefined || (x.insider !== undefined && x.insider !== old?.insider) || (x.linkedTo !== undefined && x.linkedTo !== old?.linked_to);
      return risky ? "A new name, kind, tax number, insider mark or family link needs a second person." : null;
    },
    run: async (c, x) => {
      const old = await one<{ name: string; kind: string; tax_last4: string | null; born: Day | null; address: string | null; phone: string | null; email: string | null; naics: string | null; insider: boolean; linked_to: string | null }>(c.q, "select name, kind, tax_last4, born, address, phone, email, naics, insider, linked_to from customer where id = $1 for update", [x.customer]);
      if (!old) throw new RuleError(`There is no customer ${x.customer}.`);
      if (x.naics && (x.kind ?? old.kind) !== "business") throw new RuleError("A kind of business is only for a business customer.");
      if (x.naics && !naicsOk(x.naics)) throw new RuleError("Choose a kind of business from the list, such as 44 for retail trade.");
      let root: string | null | undefined = x.linkedTo === null ? null : undefined;
      if (x.linkedTo) {
        root = (await one<{ root: string }>(c.q, "select coalesce(linked_to, id) root from customer where id = $1", [x.linkedTo]))?.root;
        if (!root || root === x.customer || (await one(c.q, "select 1 from customer where linked_to = $1", [x.customer]))) throw new RuleError("Choose another customer to count together with.");
      }
      const next = { name: x.name, kind: x.kind, born: x.born, address: x.address, phone: x.phone, email: x.email, naics: x.naics, insider: x.insider, linked_to: root };
      const changed = Object.entries(next).filter(([k, v]) => v !== undefined && v !== old[k as keyof typeof next]);
      if (!changed.length && !x.taxId) throw new RuleError("Nothing is different. Type the new detail.");
      if (x.name !== undefined && x.name !== old.name) await guard(c, { what: "customer", name: x.name, customer: x.customer });
      for (const [k, v] of changed) { await c.q.query(`update customer set ${k} = $2 where id = $1`, [x.customer, v]); await noteChange(c, "customer", x.customer, k, old[k as keyof typeof next], v); }
      if (x.kind !== undefined && x.kind !== old.kind) await kindRules(c, x.customer, x.kind);
      if (x.taxId) {
        await c.q.query("update customer set tax_secret = $2, tax_last4 = $3 where id = $1", [x.customer, hide(x.taxId), x.taxId.slice(-4)]);
        // Only the last four digits are ever in this list.
        await c.q.query("insert into change (what, id, field, old, new, day, who, second) values ('customer',$1,'tax number',$2,$3,$4,$5,(select decided_by from command where key = $6))", [x.customer, old.tax_last4 ? `ends in ${old.tax_last4}` : null, `ends in ${x.taxId.slice(-4)}`, c.day, c.staff, c.command]);
      }
      return { customer: x.customer };
    },
  }),
  "deposit.open": def({
    title: "Open an account", who: TELLERS, input: z.strictObject({ customer: id, product: text, amount: money, from: from.default("cash") }), second: (c, x) => otherOwner(c, x.from, x.customer, x.amount),
    run: async (c, x) => { const deposit = await openDeposit(c, x); await windowReceipt(c, { what: "Open account", amount: x.amount, deposit, customer: x.customer }); return { deposit }; },
  }),
  "deposit.owner": def({
    title: "Add an owner to an account", who: TELLERS, input: z.strictObject({ deposit: id, customer: id, role: z.enum(["joint", "beneficiary"]) }),
    second: async (c, x) => (await one(c.q, "select 1 from deposit_owner where deposit = $1 and customer = $2 and role <> $3", [x.deposit, x.customer, x.role])) ? "Changing the role of a person on an account needs a second person." : null,
    run: async (c, x) => {
      const d = await getDeposit(c, x.deposit);
      if (d.customer === x.customer) throw new RuleError("This person is already the main owner.");
      if (await one(c.q, "select 1 from cust_death where customer = $1 or estate = $1", [d.customer])) throw new RuleError("The owner of this account has died, or this is an estate account. Nobody can be added now.");
      if (!(await one(c.q, "select 1 from customer where id = $1", [x.customer]))) throw new RuleError(`There is no customer ${x.customer}.`);
      if (x.role === "joint") await mustKnow(c, x.customer);
      await guard(c, { what: "open", customer: x.customer, product: d.product });
      await c.q.query("insert into deposit_owner values ($1,$2,$3) on conflict (deposit, customer) do update set role = excluded.role", [x.deposit, x.customer, x.role]);
      return { deposit: x.deposit };
    },
  }),
  "deposit.close": def({
    title: "Close an account", who: TELLERS, input: z.strictObject({ deposit: id }), second: () => "Closing an account needs a second person.",
    run: async (c, { deposit }) => {
      const d = await getDeposit(c, deposit);
      if (await one(c.q, "select 1 from pay_instant where deposit = $1 and direction = 'out' and status = 'notsure'", [deposit])) throw new RuleError("An instant payment from this account is not sure yet. Wait for the answer before closing it.");
      if (await one(c.q, "select 1 from card_dispute where deposit = $1 and state <> 'closed'", [deposit])) throw new RuleError("This account has an open card case. Finish the case first.");
      if (await one(c.q, "select 1 from dispute where deposit = $1 and (status in ('open','credited') or (status in ('wrong','right') and credited > 0 and takeback_entry is null and (status = 'wrong' or credited > amount - max_loss))) limit 1", [deposit])) throw new RuleError("This account has an open “this is wrong” case, or money will be taken back on it. Finish the case first.");
      if (d.held > 0) throw new RuleError("Some money is still on hold.");
      if (d.balance < 0) throw new RuleError("This account is below zero.");
      if (await one(c.q, "select 1 from loan where autopay = $1 and status = 'active'", [deposit])) throw new RuleError("A loan is paid from this account. Change that first.");
      const ids = async (sql: string): Promise<string> => (await many<{ id: number }>(c.q, sql, [deposit])).map((r) => r.id).join(", "), blockers: string[] = [];
      const repeats = await ids("select id from ach_repeat where deposit = $1 and status = 'on' order by id");
      const auths = await ids("select id from ach_auth where deposit = $1 and status = 'active' order by id");
      const moves = await ids("select id from (select id, deposit, status from transfer union all select id, deposit, status from ach_pull) t where deposit = $1 and status in ('waiting','sent') order by id");
      const companies = await ids("select id from ach_company where deposit = $1 and stopped is null order by id");
      const files = await ids("select b.id from ach_batch b join ach_company o on o.id = b.company where o.deposit = $1 and o.stopped is null and b.status in ('preview','approved','held') order by b.id");
      if (repeats) blockers.push(`repeat payments (${repeats})`);
      if (auths) blockers.push(`permissions to take money (${auths})`);
      if (moves) blockers.push(`transfers or pulls (${moves})`);
      if (companies) blockers.push(`company agreements (${companies})`);
      if (files) blockers.push(`company files (${files})`);
      if (blockers.length) throw new RuleError(`Stop or finish these first: ${blockers.join("; ")}.`);
      if (d.product === "share" && (await one(c.q, "select 1 from deposit where customer = $1 and id <> $2 and status = 'open' union all select 1 from loan where customer = $1 and status in ('approved','active')", [d.customer, deposit]))) throw new RuleError("This is the membership account. Close the member's other accounts and loans first.");
      const interest = toCents(dec(d.accrued)), pay = Math.max(0, interest);
      if (pay > 0 && (await infoOf(c.q, d.product)).trust) throw new RuleError("The interest of this month goes to the state bar foundation first. Close the account after the month ends.");
      // A certificate that started again has some days in which it can be closed without a penalty.
      const start = d.term_start ?? d.opened, grace = start > d.opened && c.day <= addDays(start, GRACE_DAYS);
      const kept = d.type === "certificate" && d.matures && d.rate && !grace ? Math.min(d.balance + pay, earlyPenalty(d.balance, d.rate, d.penalty_days, start, c.day, d.matures)) : 0;
      const tax = await holdBack(c, d, pay), out = d.balance + pay - kept - tax;
      if (d.balance !== 0 || interest !== 0) await post(c, { kind: "close", memo: `Account ${deposit} closed${kept ? `, early penalty ${usd(kept)}` : ""}`, customer: d.customer }, [[deposit, d.balance], [GL.depositInterest, interest], [GL.coDeposits, pay - interest], [GL.inFees, -kept], [GL.taxHeld, -tax], [out !== 0 ? await cashOf(c) : GL.cash, -out]]);
      await noteHeld(c, d, pay, tax);
      await c.q.query("update deposit set status = 'closed', closed = $2, accrued = 0 where id = $1", [deposit, c.day]);
      await notePaid(c, [deposit], [pay]);
      await touch(c, d.customer, "Closed an account");
      const receipt = await windowReceipt(c, { what: "Account closed", amount: out, deposit, customer: d.customer });
      return { paid: out, interest: pay, penalty: kept, receipt };
    },
  }),
  "cash.in": def({
    title: "Cash deposit", who: TELLERS, input: z.strictObject({ deposit: id, amount: money }),
    run: async (c, x) => {
      const d = await getDeposit(c, x.deposit, true);
      if (d.status !== "open") {
        const owed = -d.balance;
        if (owed <= 0) throw new RuleError(`Account ${d.id} is closed.`);
        if (x.amount > owed) throw new RuleError(`Account ${d.id} is closed. Only ${usd(owed)} is owed.`);
      }
      canDeposit(d);
      const entry = await into(c, d, x.amount, "cash-in", "Cash deposit"), receipt = await windowReceipt(c, { what: "Cash deposit", amount: x.amount, deposit: d.id });
      return { entry, receipt };
    },
  }),
  "cash.out": def({
    title: "Cash withdrawal", who: TELLERS, input: z.strictObject({ deposit: id, amount: money }),
    second: (c, x) => overToday(c, "cash", x.amount, "in cash"),
    run: async (c, x) => { const d = await getDeposit(c, x.deposit); mustHave(d, x.amount); const entry = await post(c, { kind: "cash-out", memo: "Cash withdrawal", customer: d.customer }, [[d.id, x.amount], [await cashOf(c), -x.amount]]); const receipt = await windowReceipt(c, { what: "Cash withdrawal", amount: x.amount, deposit: d.id }); return { entry, receipt }; },
  }),
  "move": def({
    title: "Move money between accounts", who: TELLERS, input: z.strictObject({ from: id, to: id, amount: money }),
    second: async (c, x) => otherOwner(c, x.from, (await one<{ customer: string }>(c.q, "select customer from deposit where id = $1", [x.to]))?.customer, x.amount),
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
      if (e.kind === "check-in" && await one(c.q, "select 1 from check_item where entry = $1 and state <> 'taken'", [x.entry])) throw new RuleError("This check is on its way to another bank or was collected. Use “A check came back” instead.");
      // A withdrawal at our own cash machine goes back into that machine. Another bank's machine needs a card case.
      const atm = e.kind === "card-atm" ? await one<{ id: number; machine: string | null; posted: Day }>(c.q, "select id, machine, posted from card_auth where entry = $1 for update", [x.entry]) : null;
      if (e.kind === "card-atm") {
        if (!atm?.machine) throw new RuleError("Only a withdrawal at our own cash machine can be undone here. Open a card case for another machine.");
        if (await one(c.q, "select 1 from card_dispute_item where auth = $1", [atm.id])) throw new RuleError("There is a card case on this withdrawal. Decide the case instead.");
        if (await one(c.q, "select 1 from machine_count where machine = $1 and day >= $2 and difference <> 0", [atm.machine, atm.posted])) throw new RuleError("The machine was counted over or short since then. Settle that count first, so the cash is not booked twice.");
        await c.q.query("update card_auth set status = 'undone' where id = $1", [atm.id]);
        await c.q.query("delete from card_net_txn where ref = $1", [`auth-${atm.id}`]);
      }
      const lines = await many<{ acct: string; amount: Cents }>(c.q, "select acct, amount from line where entry = $1 order by acct", [x.entry]);
      for (const l of lines) if (/^A-/.test(l.acct)) {
        const d = await getDeposit(c, l.acct);
        // Take back, or give back, the interest that this money earned since that day.
        if (d.balance + l.amount < 0) throw new RuleError(`The customer already used this money. Account ${d.id} would go below zero.`);
        const per = await undoInterest(c, d, e.day, l.amount);
        const now = toCents(dec(d.accrued)), then = dec(d.accrued).plus(per);
        await c.q.query("update deposit set accrued = $2 where id = $1", [d.id, then.toString()]);
        const diff = toCents(then) - now;
        if (diff !== 0) await post(c, { kind: "interest-fix", memo: `Interest changed: entry ${e.id} was undone`, customer: d.customer }, [[GL.coDeposits, diff], [GL.depositInterest, -diff]]);
      }
      await c.q.query("delete from hold where entry = $1", [x.entry]);
      await undoRecovery(c, e.id);
      // Cash goes back to the drawer of the person who does this now. A check that is still on its way comes off that list.
      const hasCash = !atm && lines.some((l) => l.acct === GL.cash || /^[TM]-/.test(l.acct));
      const cash = hasCash ? await cashOf(c) : null;
      return { entry: await post(c, { kind: "undo", memo: `Undo of entry ${e.id}: ${x.why}`, customer: e.customer, undoes: e.id }, lines.map((l) => [cash !== null && (l.acct === GL.cash || /^[TM]-/.test(l.acct)) ? cash : l.acct, -l.amount])) };
    },
  }),
  "product.rate": def({
    title: "Set a deposit rate", who: BOSSES, input: z.strictObject({ product: text, rate, from: date }), second: () => "A new rate needs a second person.",
    run: async (c, x) => {
      if (x.from <= c.day) throw new RuleError("A new rate must start after today.");
      if (!(await one(c.q, "select 1 from product where id = $1", [x.product]))) throw new RuleError("There is no such kind of account.");
      await noteChange(c, "deposit rate", x.product, `from ${x.from}`, (await one<{ rate: string }>(c.q, "select rate from product_rate where product = $1 and from_day <= $2 order by from_day desc limit 1", [x.product, x.from]))?.rate, x.rate);
      // One rate on this day replaces any rates by balance that start on the same day.
      await c.q.query("delete from rate_tier where product = $1 and from_day = $2", [x.product, x.from]);
      await c.q.query("insert into product_rate values ($1,$2,$3) on conflict (product, from_day) do update set rate = excluded.rate", [x.product, x.from, x.rate]);
      return { product: x.product };
    },
  }),
} });
