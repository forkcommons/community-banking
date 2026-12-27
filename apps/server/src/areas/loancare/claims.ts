// A thing that protects more than one debt. When it is taken or sold, its money pays every one of them,
// in the order of the written claims, before the owner gets anything. The thing is then gone for all of them.
import { apply, linePayoff, payoff, RuleError } from "@cb/engine";
import type { Cents, LoanEvent } from "@cb/engine";
import { many, one } from "../../db.ts";
import type { Q } from "../../db.ts";
import type { Ctx } from "../../ledger.ts";
import { addEvent, getLoan, moveLoan } from "../../loans.ts";
import { creditName, isLine, needCredit } from "../../credits.ts";
import { langOf } from "../letters/core.ts";
import { freezeLine, getLine, move } from "../plans/lines.ts";
import { homePlaces } from "../returns/form.ts";

export interface Paid { id: string; name: string; amount: Cents; entry: number | null }

export const REAL_PROPERTY = "A house or land is not taken or sold by these steps: UCC article 9 does not cover real property (C.R.S. 4-9-109(d)(11)). Record the legal steps instead. A Colorado deed of trust is foreclosed through the public trustee of the county (C.R.S. 38-38-101).";

/** The one thing that these steps are about, or null when none is on file. `real` says if real property is wanted, or goods. */
export async function thingFor(q: Q, debt: string, chosen: number | undefined, real: boolean): Promise<number | null> {
  const all = await many<{ id: number; kind: string; what: string }>(q, "select co.id, co.kind, co.what from pledge p join collateral co on co.id = p.collateral where p.loan = $1 and co.released is null and co.kind <> 'deposit' order by co.id", [debt]);
  const fit = all.filter((x) => (x.kind === "house" || x.kind === "land") === real);
  if (chosen !== undefined) {
    const x = all.find((y) => y.id === chosen);
    if (!x) throw new RuleError(`Thing ${chosen} does not protect this debt.`);
    if (!fit.includes(x)) throw new RuleError(real ? `Thing ${chosen} is not a house or land.` : REAL_PROPERTY);
    return x.id;
  }
  if (fit.length > 1) throw new RuleError(`More than one thing protects this debt. Give the number of the thing: ${fit.map((x) => `${x.id} (${x.what})`).join(", ")}.`);
  return fit[0]?.id ?? null;
}

/** True when a thing that protected the line was taken or sold. */
export const thingGone = async (q: Q, line: string): Promise<boolean> => !!(await one(q, `select 1 from repo_step r where r.step in ('taken','sale') and (r.loan = $1 or r.thing in (select collateral from pledge where loan = $1))
  union all select 1 from taken t where t.loan = $1 or t.thing in (select collateral from pledge where loan = $1)`, [line]));

/** The debts that the thing secures, the first claim first: the written place on a house, then the day the claim was written down. */
async function claimsOn(c: Ctx, debt: string, thing: number | null): Promise<string[]> {
  if (thing === null) return [debt];
  const rows = await many<{ loan: string; made: string; asked: string }>(c.q, `select p.loan, p.made::text made, coalesce(l.asked, r.asked)::text asked from pledge p left join loan l on l.id = p.loan left join credit_line r on r.id = p.loan where p.collateral = $1`, [thing]);
  const places = await homePlaces(c.q), place = (id: string): number => places.get(id) ?? 1.5;
  return rows.sort((a, b) => place(a.loan) - place(b.loan) || a.made.localeCompare(b.made) || a.asked.localeCompare(b.asked) || a.loan.localeCompare(b.loan)).map((r) => r.loan);
}

const owedOn = async (c: Ctx, id: string): Promise<Cents> => {
  const x = await needCredit(c.q, id);
  if (!x.state || (x.status !== "active" && x.status !== "lost")) return 0;
  if (x.status === "active") return isLine(x) ? linePayoff(x.state) : payoff(x.state);
  const forgiven = (await one<{ n: Cents }>(c.q, "select coalesce(sum(amount), 0)::bigint n from forgiven_debt where loan = $1", [id]))!.n;
  return Math.max(0, x.state.lost - x.state.recovered - forgiven);
};

/** Pays the debts from `money`, which sits in the ledger account `cash`. What is left over belongs to the owner of the thing. */
export async function payClaims(c: Ctx, debt: string, thing: number | null, money: Cents, cash: string, kind: (line: boolean) => string, memo: (id: string, name: string, lost: boolean) => string): Promise<{ paid: Paid[]; left: Cents }> {
  const paid: Paid[] = [];
  let left = money;
  for (const id of await claimsOn(c, debt, thing)) {
    await c.q.query("select 1 from loan where id = $1 for update", [id]);
    await c.q.query("select 1 from credit_line where id = $1 for update", [id]);
    const amount = Math.min(left, await owedOn(c, id));
    if (amount <= 0) continue;
    const x = await needCredit(c.q, id), name = creditName(x), note = { kind: kind(isLine(x)), memo: memo(id, name, x.status === "lost") };
    let entry: number | null;
    if (isLine(x)) {
      const row = await getLine(c, id);
      entry = await move(c, row, { type: "pay", day: row.state!.day, amount }, cash, note);
    } else {
      const l = await getLoan(c, id), e: LoanEvent = { type: "pay", day: c.day, amount };
      entry = await moveLoan(c, l, apply(l.state!, l.terms, e), cash, note);
      await addEvent(c, id, e, cash, entry);
    }
    paid.push({ id, name, amount, entry });
    left -= amount;
  }
  return { paid, left };
}

/** The thing is out of our reach for good: our claim on it ends, and no line that it protected gives new money. */
export async function stopLines(c: Ctx, debt: string, thing: number | null): Promise<void> {
  for (const id of await claimsOn(c, debt, thing)) {
    if (!id.startsWith("R-")) continue;
    const row = await getLine(c, id);
    if (row.status === "open" && !row.state!.frozen) await freezeLine(c, row, true, (await langOf(c.q, row.customer)) === "es" ? "Tomamos la garantía de la línea." : "We took what protects the line.");
  }
}
export const thingLeft = async (c: Ctx, thing: number | null): Promise<void> => {
  if (thing !== null) await c.q.query("update collateral set released = coalesce(released, $2) where id = $1", [thing, c.day]);
};
