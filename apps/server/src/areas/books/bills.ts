// Vendors, bills, buildings and equipment, costs paid ahead, and payroll. All names are made up.
import { add, dec, GL, routingOk, RuleError, toCents } from "@cb/engine";
import type { Cents, Day } from "@cb/engine";
import { z } from "zod";
import { many, one } from "../../db.ts";
import type { Q } from "../../db.ts";
import { BOSSES, date, def, money, OFFICE, text } from "../../define.ts";
import type { Commands } from "../../define.ts";
import { post } from "../../ledger.ts";
import type { Ctx } from "../../ledger.ts";
import { hide } from "../../secrets.ts";
import { code, dept } from "./lines.ts";

const no = async (c: Ctx, seq: string, p: string): Promise<string> => `${p}-${String((await one<{ n: number }>(c.q, "select nextval($1::regclass) n", [seq]))!.n).padStart(4, "0")}`;
const ref = (p: string): z.ZodString => z.string().regex(new RegExp(`^${p}-\\d{4,10}$`), `A number here looks like ${p}-0001.`);
const bankDetails = { routing: z.string().regex(/^99\d{7}$/, "A made-up routing number has nine digits and starts with 99."), account: z.string().regex(/^\d{4,17}$/, "An account number has 4 to 17 digits.") };
const checked = (routing: string): void => { if (!routingOk(routing)) throw new RuleError("That routing number has a wrong check digit."); };
const masked = <T extends { account: string }>(x: T): object => ({ ...x, account: `(ends in ${x.account.slice(-4)})` });
const monthStep = (total: Cents, months: number, done: Cents): Cents => Math.min(Math.ceil(total / months), total - done);

export const billCommands: Commands = {
  // Bank details are secret, so the second person works here and not from the list of waiting actions, which keeps what was typed.
  "vendor.add": def({
    title: "Add a vendor", who: OFFICE, hide: masked, input: z.strictObject({ name: text, ...bankDetails }),
    run: async (c, x) => {
      checked(x.routing);
      const v = await no(c, "vendor_no", "V");
      await c.q.query("insert into vendor (id, name, routing, account_secret, account_last4, asked_by) values ($1,$2,$3,$4,$5,$6)", [v, x.name, x.routing, hide(x.account), x.account.slice(-4), c.staff]);
      return { vendor: v };
    },
  }),
  "vendor.bank": def({
    title: "Change a vendor's bank details", who: OFFICE, hide: masked, input: z.strictObject({ vendor: ref("V"), ...bankDetails, callNote: text }),
    run: async (c, x) => {
      checked(x.routing);
      const r = await c.q.query("update vendor set new_routing = $2, new_secret = $3, new_last4 = $4, call_note = $5, asked_by = $6 where id = $1 and ok", [x.vendor, x.routing, hide(x.account), x.account.slice(-4), x.callNote, c.staff]);
      if (!r.rowCount) throw new RuleError("There is no approved vendor with that number.");
      return { vendor: x.vendor };
    },
  }),
  "vendor.ok": def({
    title: "Approve a vendor or new bank details", who: BOSSES, input: z.strictObject({ vendor: ref("V") }),
    run: async (c, x) => {
      const v = await one<{ ok: boolean; new_secret: string | null; asked_by: string }>(c.q, "select ok, new_secret, asked_by from vendor where id = $1 for update", [x.vendor]);
      if (!v || (v.ok && !v.new_secret)) throw new RuleError("Nothing waits for this vendor.");
      if (v.asked_by === c.staff) throw new RuleError("A second person must approve it. You asked for this.");
      await c.q.query("update vendor set ok = true, ok_by = $2, routing = coalesce(new_routing, routing), account_secret = coalesce(new_secret, account_secret), account_last4 = coalesce(new_last4, account_last4), new_routing = null, new_secret = null, new_last4 = null where id = $1", [x.vendor, c.staff]);
      return { vendor: x.vendor };
    },
  }),
  "bill.add": def({
    title: "Enter a bill", who: OFFICE, input: z.strictObject({ vendor: ref("V"), number: text, amount: money, line: code, due: date, dept: dept.optional(), months: z.number().int().min(1).max(60).default(1) }), second: () => "A bill needs a second person.",
    run: async (c, x) => {
      if (!(await one(c.q, "select 1 from vendor where id = $1 and ok", [x.vendor]))) throw new RuleError("That vendor is not approved yet.");
      if (!(await one(c.q, "select 1 from gl where code = $1 and grp = 'cost' and active and code <> $2", [x.line, GL.coTax]))) throw new RuleError("A bill goes to a line of costs.");
      if (await one(c.q, "select 1 from bill where vendor = $1 and lower(number) = lower($2)", [x.vendor, x.number])) throw new RuleError(`This vendor's bill ${x.number} is in the books already.`);
      const b = await no(c, "bill_no", "I");
      await c.q.query("insert into bill (id, vendor, number, day, due, amount, line, dept, months) values ($1,$2,$3,$4,$5,$6,$7,$8,$9)", [b, x.vendor, x.number, c.day, x.due, x.amount, x.line, x.dept ?? null, x.months]);
      // A cost for more than one month is paid ahead first, and becomes a cost month by month.
      const entry = await post(c, { kind: "bill", memo: `Bill ${x.number}, ${b}` }, [[x.months > 1 ? GL.paidAhead : x.line, x.amount], [GL.bills, -x.amount]]);
      if (x.dept) await c.q.query("insert into entry_dept values ($1,$2)", [entry, x.dept]);
      return { bill: b };
    },
  }),
  "bill.pay": def({
    title: "Pay a bill", who: OFFICE, input: z.strictObject({ bill: ref("I"), how: z.enum(["transfer", "check"]) }), second: () => "Paying a bill needs a second person.",
    run: async (c, x) => {
      const b = await one<{ amount: Cents; number: string; paid: Day | null }>(c.q, "select amount, number, paid from bill where id = $1 for update", [x.bill]);
      if (!b) throw new RuleError(`There is no bill ${x.bill}.`);
      if (b.paid) throw new RuleError("This bill was paid already.");
      await c.q.query("update bill set paid = $2, how = $3 where id = $1", [x.bill, c.day, x.how]);
      await post(c, { kind: "bill-pay", memo: `Paid bill ${b.number} by ${x.how} (pretend)` }, [[GL.bills, b.amount], [x.how === "check" ? GL.billChecks : GL.fed, -b.amount]]);
      return { bill: x.bill };
    },
  }),
  "bill.cashed": def({
    title: "A check for a bill was cashed", who: OFFICE, input: z.strictObject({ bill: ref("I") }),
    run: async (c, x) => {
      const b = await one<{ amount: Cents; number: string }>(c.q, "update bill set cashed = $2 where id = $1 and how = 'check' and cashed is null returning amount, number", [x.bill, c.day]);
      if (!b) throw new RuleError("There is no check for this bill that waits.");
      await post(c, { kind: "bill-check", memo: `Check for bill ${b.number} was cashed` }, [[GL.billChecks, b.amount], [GL.fed, -b.amount]]);
      return { bill: x.bill };
    },
  }),
  "asset.buy": def({
    title: "Buy a building or equipment", who: OFFICE, input: z.strictObject({ name: text, kind: z.enum(["building", "equipment"]), cost: money, months: z.number().int().min(1).max(600) }), second: () => "Buying a building or equipment needs a second person.",
    run: async (c, x) => {
      const a = await no(c, "asset_no", "E");
      await c.q.query("insert into asset (id, name, kind, cost, bought, months) values ($1,$2,$3,$4,$5,$6)", [a, x.name, x.kind, x.cost, c.day, x.months]);
      await post(c, { kind: "asset", memo: `Bought: ${x.name}, ${a}` }, [[GL.buildings, x.cost], [GL.fed, -x.cost]]);
      return { asset: a };
    },
  }),
  "asset.sell": def({
    title: "Sell or throw away a building or equipment", who: OFFICE, input: z.strictObject({ asset: ref("E"), price: z.number().int().min(0).max(100_000_000_000) }), second: () => "Selling needs a second person.",
    run: async (c, x) => {
      const a = await one<{ name: string; cost: Cents; worn: Cents }>(c.q, "select name, cost, worn from asset where id = $1 and sold is null for update", [x.asset]);
      if (!a) throw new RuleError("There is no such item that we still own.");
      await c.q.query("update asset set sold = $2, price = $3 where id = $1", [x.asset, c.day, x.price]);
      const gain = x.price - (a.cost - a.worn);
      await post(c, { kind: "asset", memo: `Sold: ${a.name}, ${x.asset}` }, [[GL.fed, x.price], [GL.wear, a.worn], [GL.buildings, -a.cost], gain >= 0 ? [GL.inGains, -gain] : [GL.coLosses, -gain]]);
      return { asset: x.asset, gain };
    },
  }),
  "payroll.person": def({
    title: "Set the pay for one job", who: OFFICE, input: z.strictObject({ id: z.string().regex(/^P-\d{2,4}$/, "A job number looks like P-01."), title: text, yearly: z.number().int().min(0).max(1_000_000_000), heldPercent: z.string().regex(/^\d{1,2}(\.\d{1,2})?$/) }), second: () => "A change of pay needs a second person.",
    run: async (c, x) => {
      if (Number(x.heldPercent) >= 60) throw new RuleError("The part that is held back must be less than 60 percent.");
      await c.q.query("insert into payee_staff values ($1,$2,$3,$4) on conflict (id) do update set title = excluded.title, yearly = excluded.yearly, held_percent = excluded.held_percent", [x.id, x.title, x.yearly, x.heldPercent]);
      return { job: x.id };
    },
  }),
  "payroll.run": def({
    title: "Pay the staff for half a month", who: OFFICE, input: z.strictObject({ period: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])-[12]$/, "Write it like 2026-10-1 or 2026-10-2.") }), second: () => "Payroll needs a second person.",
    run: async (c, x) => {
      if (x.period.slice(0, 7) > c.day.slice(0, 7)) throw new RuleError("That month has not started.");
      if (await one(c.q, "select 1 from payroll where period = $1", [x.period])) throw new RuleError(`Payroll ${x.period} was paid already.`);
      const people = await many<{ yearly: Cents; held_percent: string }>(c.q, "select yearly, held_percent from payee_staff order by id");
      const pay = people.map((p) => Math.round(p.yearly / 24)), total = add(pay), held = add(pay.map((g, i) => toCents(dec(g).times(people[i]!.held_percent).div(100))));
      if (total <= 0) throw new RuleError("The payroll list is empty.");
      const entry = await post(c, { kind: "payroll", memo: `Payroll ${x.period}` }, [[GL.coStaff, total], [GL.taxHeld, -held], [GL.fed, held - total]]);
      await c.q.query("insert into payroll values ($1,$2,$3,$4,$5,$6)", [x.period, c.day, total, held, total - held, entry]);
      return { total, held };
    },
  }),
  "payroll.taxpay": def({
    title: "Send the tax held from pay to the IRS (pretend)", who: OFFICE, input: z.strictObject({ amount: money }), second: () => "Sending money needs a second person.",
    run: async (c, x) => {
      const owed = -(await one<{ balance: Cents }>(c.q, "select balance from acct where id = $1", [GL.taxHeld]))!.balance;
      if (x.amount > owed) throw new RuleError("That is more than the tax that is held.");
      return { entry: await post(c, { kind: "payroll-tax", memo: "Tax held from pay, sent to the IRS (pretend)" }, [[GL.taxHeld, x.amount], [GL.fed, -x.amount]]) };
    },
  }),
};

/** Month end: wear of buildings and equipment, and one month of each cost that was paid ahead. */
export async function monthCosts(c: Ctx): Promise<{ wear: Cents; spread: Cents }> {
  let wear = 0, spread = 0;
  for (const a of await many<{ id: string; cost: Cents; months: number; worn: Cents }>(c.q, "select id, cost, months, worn from asset where sold is null and worn < cost order by id for update")) {
    const v = monthStep(a.cost, a.months, a.worn);
    wear += v;
    await c.q.query("update asset set worn = worn + $2 where id = $1", [a.id, v]);
  }
  if (wear) await post(c, { kind: "wear", memo: "One month of wear of buildings and equipment" }, [[GL.coBuildings, wear], [GL.wear, -wear]]);
  const lines = new Map<string, Cents>();
  for (const b of await many<{ id: string; amount: Cents; months: number; spread: Cents; line: string }>(c.q, "select id, amount, months, spread, line from bill where months > 1 and spread < amount order by id for update")) {
    const v = monthStep(b.amount, b.months, b.spread);
    spread += v; lines.set(b.line, (lines.get(b.line) ?? 0) + v);
    await c.q.query("update bill set spread = spread + $2 where id = $1", [b.id, v]);
  }
  if (spread) await post(c, { kind: "paid-ahead", memo: "One month of costs that were paid ahead" }, [...lines, [GL.paidAhead, -spread]]);
  return { wear, spread };
}

export async function billsView(q: Q): Promise<object> {
  return {
    vendors: await many(q, "select id, name, ok, routing, account_last4, new_last4, call_note, asked_by, ok_by from vendor order by id"),
    bills: await many(q, "select b.id, b.vendor, v.name, b.number, b.day, b.due, b.amount, b.line, g.name line_name, b.dept, b.months, b.spread, b.paid, b.how, b.cashed from bill b join vendor v on v.id = b.vendor join gl g on g.code = b.line order by b.paid is not null, b.due desc, b.id desc limit 100"),
    assets: await many(q, "select id, name, kind, cost, bought, months, worn, sold, price from asset order by sold is not null, id"),
    jobs: await many(q, "select id, title, yearly, held_percent from payee_staff order by id"),
    payroll: await many(q, "select period, day, total, held, paid from payroll order by period desc limit 24"),
    held: -(await one<{ balance: Cents }>(q, "select balance from acct where id = $1", [GL.taxHeld]))!.balance,
  };
}
export async function billProof(q: Q): Promise<string[]> {
  const bad: string[] = [];
  const same = async (what: string, gl: string, sql: string): Promise<void> => {
    const books = (await one<{ balance: Cents }>(q, "select balance from acct where id = $1", [gl]))!.balance, list = (await one<{ n: Cents }>(q, sql))!.n;
    if (books !== list) bad.push(`${what}: the books say ${books}, but the list says ${list}.`);
  };
  await same("Buildings and equipment", GL.buildings, "select coalesce(sum(cost), 0)::bigint n from asset where sold is null");
  await same("Wear of buildings", GL.wear, "select coalesce(-sum(worn), 0)::bigint n from asset where sold is null");
  await same("Bills to pay", GL.bills, "select coalesce(-sum(amount), 0)::bigint n from bill where paid is null");
  await same("Checks for bills", GL.billChecks, "select coalesce(-sum(amount), 0)::bigint n from bill where how = 'check' and cashed is null");
  return bad;
}
