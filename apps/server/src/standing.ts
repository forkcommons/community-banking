// Where the institution stands against its limits today.
import type { Cents, Standing } from "@cb/engine";
import { many, one } from "./db.ts";
import type { Q } from "./db.ts";
import { overdrawn, totals, trial } from "./ledger.ts";

const OWN = "round((l.state->>'principal')::numeric * (l.weights->>0)::numeric / (select sum(w::numeric) from jsonb_array_elements_text(l.weights) w))";
export async function standing(q: Q): Promise<Standing> {
  const t = await trial(q), sum = totals(t, await overdrawn(q));
  const top = await one<{ name: string; cents: Cents }>(q, `with x as (
      select coalesce(c.linked_to, c.id) root, ${OWN} cents from loan l join customer c on c.id = l.customer where l.status = 'active'
      union all select coalesce(c.linked_to, c.id), (b.part->>'principal')::numeric from bought b join customer c on lower(c.name) = lower(b.borrower) where b.status = 'active' and (select value->>'kind' from setting where key = 'config') <> 'cu')
    select c.name, sum(x.cents)::bigint cents from x join customer c on c.id = x.root group by c.id order by 2 desc limit 1`);
  const shared = await one<{ name: string; cents: Cents }>(q, "select max(borrower) \"name\", sum((part->>'principal')::bigint)::bigint cents from bought where status = 'active' group by lower(borrower) order by 2 desc limit 1");
  const rate = await one<{ rate: string | null }>(q, "select max(r) rate from (select (state->>'rate')::numeric r from loan where status = 'active' union all select rate::numeric from bought where status = 'active') x");
  const owner = await one<{ cents: Cents }>(q, `select coalesce(sum(${OWN}), 0)::bigint cents from loan l join customer c on c.id = l.customer left join customer r on r.id = c.linked_to where (c.is_owner or r.is_owner) and l.status = 'active'`);
  const ownerParts = await one<{ cents: Cents }>(q, "select coalesce(sum((b.part->>'principal')::bigint), 0)::bigint cents from bought b where b.status = 'active' and exists (select 1 from customer c left join customer r on r.id = c.linked_to where (c.is_owner or r.is_owner) and lower(c.name) = lower(b.borrower))");
  const gov = await many<{ cents: Cents }>(q, "select sum(-a.balance)::bigint cents from deposit d join acct a on a.id = d.id join customer c on c.id = d.customer where c.kind = 'government' and d.status = 'open' group by coalesce(c.linked_to, c.id)");
  // Only US government bonds count toward the rule, and a bond pledged to a borrowing counts once: not here too.
  const safe = await one<{ n: Cents }>(q, "select coalesce(sum(amount), 0)::bigint n from bond where gl = '1100' and amount > 0 and (pledged is null or pledged = 'public')");
  return { assets: sum.assets, ownersMoney: sum.ownersMoney, topBorrower: top ?? { name: "no one", cents: 0 }, topShared: shared ?? { name: "", cents: 0 }, topRate: rate?.rate ?? "0", toOwner: owner!.cents + ownerParts!.cents, publicMoney: gov.map((g) => g.cents), safeBonds: safe!.n };
}
