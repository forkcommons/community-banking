// Deposit insurance for each person. The math is in the engine. Here we only collect the accounts.
import { addMonths, coverage, dec, toCents } from "@cb/engine";
import type { Cents, Coverage, Day, Insured } from "@cb/engine";
import { many } from "../../db.ts";
import type { Bank, Q } from "../../db.ts";
import { rule } from "./common.ts";

interface Row { id: string; owner: string; holder: Insured["holder"]; checking: boolean; retirement: boolean; balance: Cents; accrued: string; died: Day | null; others: { id: string; role: "joint" | "beneficiary"; kind: string; died: Day | null }[] }
const ACCOUNTS = `select d.id, d.customer owner, c.kind holder, p.type = 'checking' checking, coalesce(x.retirement, false) retirement, -a.balance balance, d.accrued, m.died,
  coalesce((select jsonb_agg(jsonb_build_object('id', o.customer, 'role', o.role, 'kind', k.kind, 'died', y.died) order by o.customer) from deposit_owner o join customer k on k.id = o.customer left join cust_death y on y.customer = o.customer where o.deposit = d.id), '[]') others
  from deposit d join acct a on a.id = d.id join customer c on c.id = d.customer join product p on p.id = d.product left join cust_account x on x.deposit = d.id left join cust_death m on m.customer = d.customer
  where d.status = 'open' and a.balance < 0`;

async function load(q: Q, bank: Bank, only: string | null): Promise<{ accounts: Insured[]; limit: Cents; people: number }> {
  const day = (await many<{ day: Day }>(q, "select day from bank_day"))[0]!.day, at = { q: q as never, bank, day };
  const limit = await rule(at, "insured-amount"), people = await rule(at, "insured-trust-people"), months = await rule(at, "insured-after-death");
  const rows = await many<Row>(q, `${ACCOUNTS}${only ? " and (d.customer = $1 or exists (select 1 from deposit_owner o where o.deposit = d.id and o.customer = $1))" : ""} order by d.id`, only ? [only] : []);
  // For some months after a death, an owner still counts. After that only the living do.
  const counts = (died: Day | null): boolean => !died || addMonths(died, months) >= day;
  const accounts = rows.map((r): Insured => {
    const all = [...(counts(r.died) ? [r.owner] : []), ...r.others.filter((o) => o.role === "joint" && o.kind === "person" && counts(o.died)).map((o) => o.id)];
    return {
      // A credit union insures only the dividends that were paid. A bank also insures the interest earned so far.
      amount: r.balance + (bank.cfg.kind === "cu" ? 0 : Math.max(0, toCents(dec(r.accrued)))), holder: r.holder, checking: r.checking, retirement: r.retirement,
      owner: all[0] ?? r.owner, joint: all.slice(1), beneficiaries: r.others.filter((o) => o.role === "beneficiary" && !o.died && (o.kind === "person" || o.kind === "nonprofit")).map((o) => o.id),
    };
  });
  return { accounts, limit, people };
}
/** What one customer has in each owner group, and how much of it is above the limit. */
export async function insured(q: Q, bank: Bank, customer: string): Promise<Coverage> {
  const x = await load(q, bank, customer);
  return coverage(customer, x.accounts, x.limit, x.people);
}
/** Every customer with money above the limit, the most first. */
export async function allOver(q: Q, bank: Bank): Promise<{ rows: { customer: string; name: string; total: Cents; over: Cents; groups: string }[]; over: Cents; limit: Cents }> {
  const x = await load(q, bank, null), of = new Map<string, Insured[]>();
  for (const a of x.accounts) for (const c of new Set([a.owner, ...a.joint])) { const l = of.get(c); if (l) l.push(a); else of.set(c, [a]); }
  const found = [...of].map(([customer, list]) => ({ customer, ...coverage(customer, list, x.limit, x.people) })).filter((r) => r.over > 0).sort((a, b) => b.over - a.over || a.customer.localeCompare(b.customer));
  const names = new Map((await many<{ id: string; name: string }>(q, "select id, name from customer where id = any($1)", [found.map((r) => r.customer)])).map((r) => [r.id, r.name]));
  return { rows: found.map((r) => ({ customer: r.customer, name: names.get(r.customer)!, total: r.total, over: r.over, groups: r.parts.filter((p) => p.over > 0).map((p) => p.group).join(", ") })), over: found.reduce((t, r) => t + r.over, 0), limit: x.limit };
}
