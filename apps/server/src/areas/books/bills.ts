// Vendors, bills, buildings and equipment, costs paid ahead, and payroll. All names are made up.
import { noteChange } from "../../limits.ts";
import { add, dec, GL, routingOk, RuleError, toCents } from "@cb/engine";
import type { Cents, Day } from "@cb/engine";
import { z } from "zod";
import { many, one } from "../../db.ts";
import type { Q } from "../../db.ts";
import { BOSSES, date, def, money, OFFICE, text } from "../../define.ts";
import type { Commands } from "../../define.ts";
import { post, taxHeld } from "../../ledger.ts";
import type { Ctx } from "../../ledger.ts";
import { hide, show } from "../../secrets.ts";
import { guard } from "../../registry.ts";
import { code, dept } from "./lines.ts";

const no = async (c: Ctx, seq: string, p: string): Promise<string> => `${p}-${String((await one<{ n: number }>(c.q, "select nextval($1::regclass) n", [seq]))!.n).padStart(4, "0")}`;
const ref = (p: string): z.ZodString => z.string().regex(new RegExp(`^${p}-\\d{4,10}$`), `A number here looks like ${p}-0001.`);
const bankDetails = { routing: z.string().regex(/^99\d{7}$/, "A made-up routing number has nine digits and starts with 99."), account: z.string().regex(/^\d{4,17}$/, "An account number has 4 to 17 digits.") };
const checked = (routing: string): void => { if (!routingOk(routing)) throw new RuleError("That routing number has a wrong check digit."); };
const masked = <T extends { account: string }>(x: T): object => ({ ...x, account: `(ends in ${x.account.slice(-4)})` });
const monthStep = (total: Cents, months: number, done: Cents): Cents => Math.min(Math.ceil(total / months), total - done);
const currentPeriod = (d: Day): string => `${d.slice(0, 7)}-${Number(d.slice(8, 10)) <= 15 ? 1 : 2}`;
const beforePeriod = (p: string): string => {
  if (p.endsWith("-2")) return `${p.slice(0, 7)}-1`;
  const y = Number(p.slice(0, 4)), m = Number(p.slice(5, 7)) - 1;
  return `${m === 0 ? y - 1 : y}-${String(m === 0 ? 12 : m).padStart(2, "0")}-2`;
};

export const billCommands: Commands = {
  // Bank details are secret, so the second person works here and not from the list of waiting actions, which keeps what was typed.
  "vendor.add": def({
    title: "Add a vendor", who: OFFICE, hide: masked, input: z.strictObject({ name: text, ...bankDetails }),
    run: async (c, x) => {
      checked(x.routing);
      await guard(c, { what: "payee", name: x.name, amount: 0, kind: "vendor", customer: null });
      const v = await no(c, "vendor_no", "V"), request = await no(c, "vendor_req_no", "VR");
      await c.q.query("insert into vendor (id, name, routing, account_secret, account_last4, asked_by, req) values ($1,$2,$3,$4,$5,$6,$7)", [v, x.name, x.routing, hide(x.account), x.account.slice(-4), c.staff, request]);
      return { vendor: v, request };
    },
  }),
  "vendor.bank": def({
    title: "Change a vendor's bank details", who: OFFICE, hide: masked, input: z.strictObject({ vendor: ref("V"), ...bankDetails, callNote: text }),
    run: async (c, x) => {
      checked(x.routing);
      const v = await one<{ ok: boolean; new_secret: string | null }>(c.q, "select ok, new_secret from vendor where id = $1 for update", [x.vendor]);
      if (!v || !v.ok) throw new RuleError("There is no approved vendor with that number.");
      if (v.new_secret) throw new RuleError("A change of bank details waits for approval already.");
      const request = await no(c, "vendor_req_no", "VR");
      await c.q.query("update vendor set new_routing = $2, new_secret = $3, new_last4 = $4, call_note = $5, asked_by = $6, req = $7 where id = $1", [x.vendor, x.routing, hide(x.account), x.account.slice(-4), x.callNote, c.staff, request]);
      return { vendor: x.vendor, request };
    },
  }),
  "vendor.ok": def({
    title: "Approve a vendor or new bank details", who: BOSSES, input: z.strictObject({ vendor: ref("V"), request: ref("VR") }),
    run: async (c, x) => {
      const v = await one<{ ok: boolean; new_secret: string | null; asked_by: string; req: string | null }>(c.q, "select ok, new_secret, asked_by, req from vendor where id = $1 for update", [x.vendor]);
      if (!v || (v.ok && !v.new_secret)) throw new RuleError("Nothing waits for this vendor.");
      if (v.req !== x.request) throw new RuleError("That is not the request that waits. Look at the vendor again.");
      if (v.asked_by === c.staff) throw new RuleError("A second person must approve it. You asked for this.");
      if (v.new_secret) {
        // Only the last four of an account number are ever shown.
        const d = (await one<{ routing: string | null; account_last4: string | null; new_routing: string | null; new_last4: string | null }>(c.q, "select routing, account_last4, new_routing, new_last4 from vendor where id = $1", [x.vendor]))!;
        const shown = (r: string | null, l: string | null): string | null => (r === null || l === null ? null : `routing ${r}, account ending ${l}`);
        await noteChange(c, "supplier bank details", x.vendor, "where we pay", shown(d.routing, d.account_last4), shown(d.new_routing, d.new_last4));
      }
      await c.q.query("update vendor set ok = true, ok_by = $2, routing = coalesce(new_routing, routing), account_secret = coalesce(new_secret, account_secret), account_last4 = coalesce(new_last4, account_last4), new_routing = null, new_secret = null, new_last4 = null, req = null where id = $1", [x.vendor, c.staff]);
      return { vendor: x.vendor };
    },
  }),
  "bill.add": def({
    title: "Enter a bill", who: OFFICE, input: z.strictObject({ vendor: ref("V"), number: text, amount: money, line: code, due: date, dept: dept.optional(), months: z.number().int().min(1).max(60).default(1) }), second: () => "A bill needs a second person.",
    run: async (c, x) => {
      const vendor = await one<{ name: string }>(c.q, "select name from vendor where id = $1 and ok", [x.vendor]);
      if (!vendor) throw new RuleError("That vendor is not approved yet.");
      if (!(await one(c.q, "select 1 from gl where code = $1 and grp = 'cost' and active and code <> $2", [x.line, GL.coTax]))) throw new RuleError("A bill goes to a line of costs.");
      if (await one(c.q, "select 1 from bill where vendor = $1 and lower(number) = lower($2)", [x.vendor, x.number])) throw new RuleError(`This vendor's bill ${x.number} is in the books already.`);
      await guard(c, { what: "payee", name: vendor.name, amount: x.amount, kind: "bill", customer: null });
      const b = await no(c, "bill_no", "I");
      await c.q.query("insert into bill (id, vendor, number, day, due, amount, line, dept, months) values ($1,$2,$3,$4,$5,$6,$7,$8,$9)", [b, x.vendor, x.number, c.day, x.due, x.amount, x.line, x.dept ?? null, x.months]);
      // A cost for more than one month is paid ahead first, and becomes a cost month by month.
      const entry = await post(c, { kind: "bill", memo: `Bill ${x.number}, ${b}` }, [[x.months > 1 ? GL.paidAhead : x.line, x.amount], [GL.bills, -x.amount]]);
      if (x.dept && x.months === 1) await c.q.query("insert into entry_dept values ($1,$2)", [entry, x.dept]);
      return { bill: b };
    },
  }),
  "bill.pay": def({
    title: "Pay a bill", who: OFFICE, input: z.strictObject({ bill: ref("I"), how: z.enum(["transfer", "check"]) }), second: () => "Paying a bill needs a second person.",
    run: async (c, x) => {
      const b = await one<{ amount: Cents; number: string; paid: Day | null; vendor: string }>(c.q, "select b.amount, b.number, b.paid, v.name vendor from bill b join vendor v on v.id = b.vendor where b.id = $1 for update of b", [x.bill]);
      if (!b) throw new RuleError(`There is no bill ${x.bill}.`);
      if (b.paid) throw new RuleError("This bill was paid already.");
      await guard(c, { what: "payee", name: b.vendor, amount: b.amount, kind: "bill-pay", customer: null });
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
  // Pay changes wait in their own list, so that the action log and the Second person page never hold a pay amount.
  "payroll.person": def({
    title: "Ask for a change of pay for one job", who: OFFICE, hide: (x) => ({ ...x, yearly: "(hidden)" }), input: z.strictObject({ id: z.string().regex(/^P-\d{2,4}$/, "A job number looks like P-01."), title: text, yearly: z.number().int().min(0).max(1_000_000_000), heldPercent: z.string().regex(/^\d{1,2}(\.\d{1,2})?$/) }),
    run: async (c, x) => {
      if (Number(x.heldPercent) >= 60) throw new RuleError("The part that is held back must be less than 60 percent.");
      if (await one(c.q, "select 1 from pay_request where job = $1", [x.id])) throw new RuleError("A new pay for this job waits for a second person already.");
      const request = await no(c, "pay_request_no", "PR");
      await c.q.query("insert into pay_request (id, job, title, yearly, held_percent, asked_by, day) values ($1,$2,$3,$4,$5,$6,$7)", [request, x.id, x.title, x.yearly, x.heldPercent, c.staff, c.day]);
      return { request };
    },
  }),
  "payroll.person.ok": def({
    title: "Approve a change of pay for one job", who: BOSSES, input: z.strictObject({ request: ref("PR") }),
    run: async (c, x) => {
      const r = await one<{ job: string; title: string; yearly: Cents; held_percent: string; asked_by: string }>(c.q, "select * from pay_request where id = $1 for update", [x.request]);
      if (!r) throw new RuleError("There is no such pay request.");
      if (r.asked_by === c.staff) throw new RuleError("A second person must approve it. You asked for this.");
      await c.q.query("insert into payee_staff values ($1,$2,$3,$4) on conflict (id) do update set title = excluded.title, yearly = excluded.yearly, held_percent = excluded.held_percent", [r.job, r.title, r.yearly, r.held_percent]);
      await c.q.query("delete from pay_request where id = $1", [x.request]);
      return { job: r.job };
    },
  }),
  "payroll.run": def({
    title: "Ask to pay the staff for half a month", who: OFFICE, input: z.strictObject({ period: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])-[12]$/, "Write it like 2026-10-1 or 2026-10-2.") }),
    run: async (c, x) => {
      const cur = currentPeriod(c.day), prev = beforePeriod(cur);
      if (x.period !== cur && x.period !== prev) throw new RuleError("Payroll is only for this half month or the one before it.");
      if (await one(c.q, "select 1 from payroll where period = $1", [x.period])) throw new RuleError(`Payroll ${x.period} was paid already.`);
      if (await one(c.q, "select 1 from payrun_request where period = $1", [x.period])) throw new RuleError(`Payroll ${x.period} waits for a second person already.`);
      const people = await many<{ yearly: Cents; held_percent: string }>(c.q, "select yearly, held_percent from payee_staff order by id");
      const pay = people.map((p) => Math.round(p.yearly / 24)), total = add(pay), held = add(pay.map((g, i) => toCents(dec(g).times(people[i]!.held_percent).div(100))));
      if (total <= 0) throw new RuleError("The payroll list is empty.");
      const request = await no(c, "payrun_request_no", "RN");
      await c.q.query("insert into payrun_request (id, period, total, held, paid, asked_by, day) values ($1,$2,$3,$4,$5,$6,$7)", [request, x.period, total, held, total - held, c.staff, c.day]);
      return { request };
    },
  }),
  "payroll.run.ok": def({
    title: "Approve the payroll for half a month", who: BOSSES, input: z.strictObject({ request: ref("RN") }),
    run: async (c, x) => {
      const r = await one<{ period: string; total: Cents; held: Cents; paid: Cents; asked_by: string }>(c.q, "select * from payrun_request where id = $1 for update", [x.request]);
      if (!r) throw new RuleError("There is no such payroll request.");
      if (r.asked_by === c.staff) throw new RuleError("A second person must approve it. You asked for this.");
      if (await one(c.q, "select 1 from payroll where period = $1", [r.period])) throw new RuleError(`Payroll ${r.period} was paid already.`);
      const entry = await post(c, { kind: "payroll", memo: `Payroll ${r.period}` }, [[GL.coStaff, r.total], [GL.taxHeld, -r.held], [GL.fed, r.held - r.total]]);
      await c.q.query("insert into payroll values ($1,$2,$3,$4,$5,$6)", [r.period, c.day, r.total, r.held, r.paid, entry]);
      await c.q.query("delete from payrun_request where id = $1", [x.request]);
      return { total: r.total, held: r.held };
    },
  }),
  "payroll.taxpay": def({
    title: "Send the tax held from pay to the IRS (pretend)", who: OFFICE, input: z.strictObject({ amount: money }), second: () => "Sending money needs a second person.",
    run: async (c, x) => {
      const owed = (await taxHeld(c.q)).pay;
      if (x.amount > owed) throw new RuleError("That is more than the tax that is held from pay.");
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
  const groups = new Map<string, { dept: string | null; lines: Map<string, Cents> }>();
  for (const b of await many<{ id: string; amount: Cents; months: number; spread: Cents; line: string; dept: string | null }>(c.q, "select id, amount, months, spread, line, dept from bill where months > 1 and spread < amount order by id for update")) {
    const v = monthStep(b.amount, b.months, b.spread);
    spread += v;
    const key = b.dept ?? "", g = groups.get(key) ?? { dept: b.dept, lines: new Map<string, Cents>() };
    g.lines.set(b.line, (g.lines.get(b.line) ?? 0) + v);
    groups.set(key, g);
    await c.q.query("update bill set spread = spread + $2 where id = $1", [b.id, v]);
  }
  for (const g of groups.values()) {
    const parts = [...g.lines] as [string, Cents][];
    if (!parts.length) continue;
    const entry = await post(c, { kind: "paid-ahead", memo: "One month of costs that were paid ahead" }, [...parts, [GL.paidAhead, -add(parts.map(([, v]) => v))]]);
    if (g.dept) await c.q.query("insert into entry_dept values ($1,$2)", [entry, g.dept]);
  }
  return { wear, spread };
}

export async function billsView(q: Q): Promise<object> {
  const rows = await many<{ id: string; name: string; ok: boolean; routing: string | null; account_secret: string | null; account_last4: string | null; new_routing: string | null; new_secret: string | null; new_last4: string | null; call_note: string | null; asked_by: string | null; ok_by: string | null; req: string | null }>(q, "select id, name, ok, routing, account_secret, account_last4, new_routing, new_secret, new_last4, call_note, asked_by, ok_by, req from vendor order by id");
  return {
    vendors: rows.map((v) => ({ id: v.id, name: v.name, ok: v.ok, routing: v.routing, account: v.account_secret ? show(v.account_secret) : null, account_last4: v.account_last4, new_routing: v.new_routing, new_account: v.new_secret ? show(v.new_secret) : null, new_last4: v.new_last4, call_note: v.call_note, asked_by: v.asked_by, ok_by: v.ok_by, req: v.req })),
    bills: await many(q, "select b.id, b.vendor, v.name, b.number, b.day, b.due, b.amount, b.line, g.name line_name, b.dept, b.months, b.spread, b.paid, b.how, b.cashed from bill b join vendor v on v.id = b.vendor join gl g on g.code = b.line order by b.paid is not null, b.due desc, b.id desc limit 100"),
    assets: await many(q, "select id, name, kind, cost, bought, months, worn, sold, price from asset order by sold is not null, id"),
    jobs: await many(q, "select id, title, yearly, held_percent from payee_staff order by id"),
    payRequests: await many(q, "select id, job, title, yearly, held_percent::text held_percent, asked_by, day from pay_request order by id"),
    payrunRequests: await many(q, "select id, period, total, held, paid, asked_by, day from payrun_request order by id"),
    payroll: await many(q, "select period, day, total, held, paid from payroll order by period desc limit 24"),
    held: (await taxHeld(q)).pay,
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
