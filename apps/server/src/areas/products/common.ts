// Pieces that the parts of this area share.
import { RuleError } from "@cb/engine";
import type { Cents, Day, Kind } from "@cb/engine";
import { loadRules, one } from "../../db.ts";
import type { Q } from "../../db.ts";
import { DEPOSIT } from "../../ledger.ts";
import type { Ctx, DepositRow } from "../../ledger.ts";

export interface Info { product: string; template: string; who: string[]; age_under: number | null; payout: string | null; ira: "traditional" | "roth" | null; trust: boolean; analysis: boolean }
export const PLAIN: Info = { product: "", template: "", who: ["person", "business", "nonprofit", "government"], age_under: null, payout: null, ira: null, trust: false, analysis: false };
export const infoOf = async (q: Q, product: string): Promise<Info> => (await one<Info>(q, "select * from product_info where product = $1", [product])) ?? { ...PLAIN, product };
export const depositRow = (q: Q, id: string): Promise<DepositRow | undefined> => one<DepositRow>(q, `${DEPOSIT} where d.id = $1`, [id]);
/** The kind of command that is running now, so that a restricted account can tell its own work from other work. */
export const commandType = async (c: Ctx): Promise<string> => (c.command ? ((await one<{ type: string }>(c.q, "select type from command where key = $1", [c.command]))?.type ?? "") : "");
export async function ruleNumber(q: Q, kind: Kind, id: string, day: Day): Promise<number> {
  const x = (await loadRules(q, kind)).filter((r) => r.id === id && r.from <= day && (!r.to || day <= r.to)).sort((a, b) => b.from.localeCompare(a.from))[0];
  if (!x) throw new RuleError(`The program has no number for "${id}" on ${day}.`);
  return Number(x.value);
}
/** An account that works in the usual way: not a certificate, a club, a retirement or a clients' account. */
export async function plainAccount(c: Ctx, d: DepositRow, what: string): Promise<Info> {
  const i = await infoOf(c.q, d.product);
  if (d.type === "certificate" || i.trust || i.ira || i.payout) throw new RuleError(`A ${d.product_name} cannot have ${what}.`);
  return i;
}
/**
 * Night work uses this to move money. It gives false when a rule of any area says no, and then nothing happened.
 * A refusal must never stop the close of the day.
 */
export async function tryMove(c: Ctx, work: () => Promise<unknown>): Promise<boolean> {
  await c.q.query("savepoint night_move");
  try { await work(); await c.q.query("release savepoint night_move"); return true; }
  catch (e) { if (!(e instanceof RuleError)) throw e; await c.q.query("rollback to savepoint night_move"); return false; }
}
/** Remembers something that the owner did at the bank, for the activity that keeps an account awake. */
export async function touch(c: Ctx, customer: string, what: string): Promise<void> {
  await c.q.query("insert into customer_touch values ($1,$2,$3) on conflict (customer) do update set day = greatest(customer_touch.day, excluded.day), what = excluded.what", [customer, c.day, what]);
}
export type Cent = Cents;
