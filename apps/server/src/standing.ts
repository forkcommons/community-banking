// Where the institution stands against its limits today.
import type { Cents, Standing } from "@cb/engine";
import { many, one } from "./db.ts";
import type { Q } from "./db.ts";
import { overdrawn, totals, trial } from "./ledger.ts";

const OWN = "round((l.state->>'principal')::numeric * (l.weights->>0)::numeric / (select sum(w::numeric) from jsonb_array_elements_text(l.weights) w))";
export async function standing(q: Q): Promise<Standing> {
  const t = await trial(q), sum = totals(t, await overdrawn(q));
  const kind = (await one<{ kind: string }>(q, "select value->>'kind' kind from setting where key = 'config'"))?.kind ?? "bank";
  // The same total that approval tests: loans, bought parts, unused credit lines and building promises, less a government promise for a bank.
  const rows = await many<{ name: string; cents: Cents; shared: boolean }>(q, `with exp as (
      select coalesce(c.linked_to, c.id) root, ${OWN} cents from loan l join customer c on c.id = l.customer where l.status = 'active'
      union all select coalesce(c.linked_to, c.id), l.own_part from loan l join customer c on c.id = l.customer where l.status = 'approved'
      union all select coalesce(c.linked_to, c.id), greatest((l.state->>'limit')::bigint, (l.state->>'principal')::bigint) from credit_line l join customer c on c.id = l.customer where l.status = 'open'
      union all select coalesce(c.linked_to, c.id), (l.terms->>'principal')::bigint - (l.state->>'lent')::bigint from loan l join customer c on c.id = l.customer
        where l.status = 'active' and l.terms->'plan'->>'kind' = 'build' and (l.state->>'day')::date < (select max((o->>'due')::date) from jsonb_array_elements(coalesce(l.owed, '[]'::jsonb)) o where o ? 'io')
      ${kind === "cu" ? "" : `union all select coalesce(c.linked_to, c.id), case when b.status = 'active' then (b.part->>'principal')::bigint else b.amount end from bought b join customer c on lower(c.name) = lower(b.borrower) where b.status in ('accepted', 'active')`}
      ${kind === "cu" ? "" : `union all select coalesce(c.linked_to, c.id), (-round((case when l.status = 'approved' then l.own_part else (l.state->>'principal')::numeric end) * g.percent / 100))::bigint from gov_loan g join loan l on l.id = g.loan join customer c on c.id = l.customer where l.status in ('approved', 'active')`}
    ), shared as (
      select distinct coalesce(c.linked_to, c.id) root from bought b join customer c on lower(c.name) = lower(b.borrower) where b.status in ('accepted', 'active')
    )
    select c.name, sum(x.cents)::bigint cents, exists (select 1 from shared s where s.root = c.id) shared
    from exp x join customer c on c.id = x.root group by c.id, c.name order by 2 desc`);
  const top = rows[0] ? { name: rows[0].name, cents: rows[0].cents } : undefined, shared = rows.find((r) => r.shared);
  const rate = await one<{ rate: string | null }>(q, "select max(r) rate from (select (state->>'rate')::numeric r from loan where status = 'active' union all select rate::numeric from bought where status = 'active') x");
  const owner = await one<{ cents: Cents }>(q, `select coalesce(sum(${OWN}), 0)::bigint cents from loan l join customer c on c.id = l.customer left join customer r on r.id = c.linked_to where (c.is_owner or r.is_owner) and l.status = 'active'`);
  // The owner's unused credit lines and building promises count too, as when a new loan is approved.
  const ownerOther = await one<{ cents: Cents }>(q, `with owners as (select c.id from customer c left join customer r on r.id = c.linked_to where c.is_owner or r.is_owner)
    select (coalesce((select sum(greatest((l.state->>'limit')::bigint, (l.state->>'principal')::bigint)) from credit_line l join owners o on o.id = l.customer where l.status = 'open'), 0)
    + coalesce((select sum((l.terms->>'principal')::bigint - (l.state->>'lent')::bigint) from loan l join owners o on o.id = l.customer
      where l.status = 'active' and l.terms->'plan'->>'kind' = 'build' and (l.state->>'day')::date < (select max((x->>'due')::date) from jsonb_array_elements(coalesce(l.owed, '[]'::jsonb)) x where x ? 'io')), 0))::bigint cents`);
  const ownerParts = await one<{ cents: Cents }>(q, "select coalesce(sum((b.part->>'principal')::bigint), 0)::bigint cents from bought b where b.status = 'active' and exists (select 1 from customer c left join customer r on r.id = c.linked_to where (c.is_owner or r.is_owner) and lower(c.name) = lower(b.borrower))");
  const gov = await many<{ cents: Cents }>(q, "select sum(-a.balance)::bigint cents from deposit d join acct a on a.id = d.id join customer c on c.id = d.customer where c.kind = 'government' and d.status = 'open' group by coalesce(c.linked_to, c.id)");
  // Only US government bonds count toward the rule, and a bond pledged to a borrowing counts once: not here too.
  const safe = await one<{ n: Cents }>(q, "select coalesce(sum(amount), 0)::bigint n from bond where gl = '1100' and amount > 0 and (pledged is null or pledged = 'public')");
  return { assets: sum.assets, ownersMoney: sum.ownersMoney, topBorrower: top ?? { name: "no one", cents: 0 }, topShared: shared ?? { name: "", cents: 0 }, topRate: rate?.rate ?? "0", toOwner: owner!.cents + ownerOther!.cents + ownerParts!.cents, publicMoney: gov.map((g) => g.cents), safeBonds: safe!.n };
}
