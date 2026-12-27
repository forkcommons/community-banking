// Business accounts: signers with limits and "two must sign", the monthly analysis, and lawyer trust accounts with a part for each client.
import { noteChange, otherOwner } from "../../limits.ts";
import { daysBetween, dec, RuleError, toCents, usd } from "@cb/engine";
import type { Cents } from "@cb/engine";
import { z } from "zod";
import { BOSSES, def, from, id, money, TELLERS, text } from "../../define.ts";
import { cashOf, getDeposit, mustHave, post } from "../../ledger.ts";
import type { Ctx } from "../../ledger.ts";
import { many, one } from "../../db.ts";
import { openDeposit, source } from "../../work.ts";
import { takeFee } from "../../fees.ts";
import { infoOf, plainAccount, touch } from "./common.ts";
import { monthOf } from "./money.ts";

const signerList = async (c: Ctx, deposit: string): Promise<{ id: number; name: string; limit_amount: Cents }[]> => many(c.q, "select id, name, limit_amount from signer where deposit = $1 and active order by id", [deposit]);

async function addClient(c: Ctx, deposit: string, name: string): Promise<number> { return (await one<{ id: number }>(c.q, "insert into trust_client (deposit, name) values ($1,$2) returning id", [deposit, name]))!.id; }
const clientLine = async (c: Ctx, client: number, amount: Cents, what: string, entry: number): Promise<void> => {
  await c.q.query("update trust_client set balance = balance + $2 where id = $1", [client, amount]);
  await c.q.query("insert into trust_line (client, day, amount, what, entry) values ($1,$2,$3,$4,$5)", [client, c.day, amount, what, entry]);
};
const clientRow = async (c: Ctx, client: number): Promise<{ id: number; deposit: string; name: string; balance: Cents }> => { const r = await one<{ id: number; deposit: string; name: string; balance: Cents }>(c.q, "select * from trust_client where id = $1 for update", [client]); if (!r) throw new RuleError("There is no such client of a trust account."); return r; };

export const commands = {
  "signer.add": def({
    title: "Add a signer to a business account", who: TELLERS, input: z.strictObject({ deposit: id, name: text, limit: money }), second: () => "A new signer needs a second person.",
    run: async (c, x) => {
      const d = await getDeposit(c, x.deposit);
      if (d.owner_kind === "person") throw new RuleError("Signers are for business and nonprofit accounts.");
      await c.q.query("insert into signer (deposit, name, limit_amount) values ($1,$2,$3)", [d.id, x.name, x.limit]);
      await touch(c, d.customer, "Added a signer");
      return { deposit: d.id };
    },
  }),
  "signer.remove": def({
    title: "Remove a signer", who: TELLERS, input: z.strictObject({ signer: z.number().int().positive() }), second: () => "Removing a signer needs a second person.",
    run: async (c, x) => {
      const s = await one<{ deposit: string; customer: string }>(c.q, "select s.deposit, d.customer from signer s join deposit d on d.id = s.deposit where s.id = $1 and s.active", [x.signer]);
      if (!s || !(await c.q.query("update signer set active = false where id = $1 and active", [x.signer])).rowCount) throw new RuleError("There is no such signer.");
      await touch(c, s.customer, "Removed a signer");
      return { signer: x.signer };
    },
  }),
  "signer.two": def({
    title: "Set when two must sign", who: TELLERS, input: z.strictObject({ deposit: id, above: z.number().int().min(0).max(100_000_000_000) }), second: () => "A change of who must sign needs a second person.",
    run: async (c, x) => {
      const d = await getDeposit(c, x.deposit);
      if ((await signerList(c, x.deposit)).length < 2) throw new RuleError("Add two signers first.");
      await c.q.query("insert into sign_rule values ($1,$2) on conflict (deposit) do update set two_above = excluded.two_above", [x.deposit, x.above]);
      await touch(c, d.customer, "Changed when two must sign");
      return { deposit: x.deposit };
    },
  }),
  "slip.sign": def({
    title: "Record who signed for a payment", who: TELLERS, input: z.strictObject({ deposit: id, amount: money, signer: z.number().int().positive(), second: z.number().int().positive().optional() }),
    run: async (c, x) => {
      const d = await getDeposit(c, x.deposit), all = await signerList(c, d.id), rule = await one<{ two_above: Cents }>(c.q, "select two_above from sign_rule where deposit = $1", [d.id]);
      if (x.second === x.signer) throw new RuleError("Two signatures must be from two different people.");
      const who = [x.signer, ...(x.second ? [x.second] : [])].map((n) => { const s = all.find((a) => a.id === n); if (!s) throw new RuleError("That person does not sign for this account."); return s; });
      for (const s of who) if (x.amount > s.limit_amount) throw new RuleError(`${s.name} may sign for up to ${usd(s.limit_amount)}.`);
      if (rule && x.amount > rule.two_above && who.length < 2) throw new RuleError(`Above ${usd(rule.two_above)}, two people must sign.`);
      await c.q.query("insert into slip (deposit, day, amount, signers) values ($1,$2,$3,$4)", [d.id, c.day, x.amount, who.map((s) => s.name).join(" and ")]);
      await touch(c, d.customer, "Signed for a payment");
      return { deposit: d.id };
    },
  }),
  "analysis.price": def({
    title: "Set the price list of the business analysis", who: BOSSES, input: z.strictObject({ product: text, monthly: z.number().int().min(0).max(1_000_000), perItem: z.number().int().min(0).max(10_000), creditRate: z.string().regex(/^\d{1,2}(\.\d{1,4})?$/) }), second: () => "A change of prices needs a second person.",
    run: async (c, x) => {
      if (!(await infoOf(c.q, x.product)).analysis) throw new RuleError("That kind of account has no monthly analysis.");
      const old = await one<{ monthly: number; per_item: number; credit_rate: string }>(c.q, "select * from analysis_price where product = $1", [x.product]);
      const shown = (m: number, i: number, r: string): string => `${usd(m)} a month, ${usd(i)} an item, credit ${r}%`;
      await noteChange(c, "fee", `${x.product} business analysis`, "prices", old ? shown(old.monthly, old.per_item, old.credit_rate) : null, shown(x.monthly, x.perItem, x.creditRate));
      await c.q.query("insert into analysis_price values ($1,$2,$3,$4) on conflict (product) do update set monthly = excluded.monthly, per_item = excluded.per_item, credit_rate = excluded.credit_rate", [x.product, x.monthly, x.perItem, x.creditRate]);
      return { product: x.product };
    },
  }),
  "trust.open": def({
    title: "Open a lawyer trust account", who: TELLERS, input: z.strictObject({ customer: id, product: text, amount: money, from: from.default("cash"), client: text }),
    second: (c, x) => otherOwner(c, "trust.open", x),
    run: async (c, x) => {
      if (!(await infoOf(c.q, x.product)).trust) throw new RuleError("That is not a trust kind of account.");
      if (x.from !== "cash") await plainAccount(c, await getDeposit(c, x.from), "trust money");
      const { client, ...rest } = x, deposit = await openDeposit(c, rest);
      const entry = (await one<{ entry: number }>(c.q, "select max(entry) entry from line where acct = $1", [deposit]))!.entry;
      await clientLine(c, await addClient(c, deposit, client), x.amount, "First money", entry);
      return { deposit };
    },
  }),
  "trust.client": def({
    title: "Add a client to a trust account", who: TELLERS, input: z.strictObject({ deposit: id, name: text }),
    run: async (c, x) => {
      const d = await getDeposit(c, x.deposit);
      if (!(await infoOf(c.q, d.product)).trust) throw new RuleError("That is not a trust account.");
      await touch(c, d.customer, "Added a trust client");
      return { client: await addClient(c, d.id, x.name) };
    },
  }),
  "trust.in": def({
    title: "Trust money in for a client", who: TELLERS, input: z.strictObject({ client: z.number().int().positive(), amount: money, from: from.default("cash") }),
    second: (c, x) => otherOwner(c, "trust.in", x),
    run: async (c, x) => {
      const k = await clientRow(c, x.client), d = await getDeposit(c, k.deposit);
      if (x.from !== "cash") await plainAccount(c, await getDeposit(c, x.from), "trust money");
      const src = await source(c, x.from, x.amount);
      const entry = await post(c, { kind: "trust-in", memo: `Trust money for ${k.name}`, customer: d.customer }, [[src, x.amount], [d.id, -x.amount]]);
      await clientLine(c, k.id, x.amount, "Money in", entry);
      return { entry };
    },
  }),
  "trust.out": def({
    title: "Trust money out for a client", who: TELLERS, input: z.strictObject({ client: z.number().int().positive(), amount: money, to: from.default("cash"), why: text }),
    second: (c, x) => (x.amount > c.bank.cfg.tellerLimit ? `Trust money above ${usd(c.bank.cfg.tellerLimit)} needs a second person.` : null),
    run: async (c, x) => {
      const k = await clientRow(c, x.client), d = await getDeposit(c, k.deposit);
      if (x.amount > k.balance) throw new RuleError(`Only ${usd(k.balance)} of this account belongs to ${k.name}. One client's money cannot pay for another.`);
      mustHave(d, x.amount);
      if (x.to !== "cash") await plainAccount(c, await getDeposit(c, x.to), "trust money");
      const entry = await post(c, { kind: "trust-out", memo: `Trust money for ${k.name}: ${x.why}`, customer: d.customer }, [[d.id, x.amount], [x.to === "cash" ? await cashOf(c) : x.to, -x.amount]]);
      await clientLine(c, k.id, -x.amount, x.why, entry);
      return { entry };
    },
  }),
};

/** At month end: what the account costs, less the credit for the money that stayed in it. Only the rest is charged. */
export async function analysisNight(c: Ctx): Promise<Cents> {
  const rows = await many<{ id: string; monthly: Cents; per_item: Cents; credit_rate: string; opened: string }>(c.q, "select d.id, d.opened, p.monthly, p.per_item, p.credit_rate from deposit d join analysis_price p on p.product = d.product where d.status = 'open' order by d.id");
  const month = c.day.slice(0, 7), seen = await monthOf(c, rows.map((r) => r.id));
  let total = 0;
  for (const r of rows) {
    const items = (await one<{ n: number }>(c.q, "select count(*) n from line l join entry e on e.id = l.entry where l.acct = $1 and e.day >= $2 and e.day <= $3 and e.kind not in ('interest','interest-fix','fee','fee-back','start','undo','charge-off')", [r.id, `${month}-01`, c.day]))!.n;
    // A new account gets credit only for the days that it was open.
    const first = r.opened > `${month}-01` ? r.opened : `${month}-01`, days = daysBetween(first, c.day) + 1;
    const average = Math.max(0, seen.get(r.id)!.average), credit = toCents(dec(average).times(r.credit_rate).times(days).div(36500)), charges = r.monthly + items * r.per_item;
    const fee = await takeFee(c, r.id, "analysis", month, Math.max(0, charges - credit));
    await c.q.query("insert into analysis values ($1,$2,$3,$4,$5,$6,$7) on conflict (deposit, month) do nothing", [r.id, month, average, credit, charges, items, fee]);
    total += fee;
  }
  return total;
}
