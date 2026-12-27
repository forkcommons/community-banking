// What the parts of the customers area share.
import { RuleError, ruleOn } from "@cb/engine";
import { loadRules, many, one } from "../../db.ts";
import type { Q } from "../../db.ts";
import type { Role } from "../../define.ts";
import type { Ctx } from "../../ledger.ts";

export const SEE: Role[] = ["teller", "lender", "manager", "operations", "compliance", "auditor"];
export interface Person { id: string; name: string; kind: "person" | "business" | "nonprofit" | "government"; born: string | null; address: string | null; linked_to: string | null }
export async function customerOf(q: Q, id: string): Promise<Person> {
  const x = await one<Person>(q, "select id, name, kind, born, address, linked_to from customer where id = $1", [id]);
  if (!x) throw new RuleError(`There is no customer ${id}.`);
  return x;
}
export async function rule(c: Pick<Ctx, "q" | "bank" | "day">, id: string): Promise<number> {
  return Number(ruleOn(await loadRules(c.q, c.bank.cfg.kind), id, c.bank.cfg.kind, c.day)!.value);
}
export const roleOf = async (c: Ctx): Promise<Role> => (await one<{ role: Role }>(c.q, "select role from staff where id = $1", [c.staff]))!.role;
export const by = (c: Ctx): string | null => (c.staff === "system" ? null : c.staff);
export const isDead = async (q: Q, customer: string): Promise<boolean> => !!(await one(q, "select 1 from cust_death where customer = $1", [customer]));
/** The open accounts where this customer is the main owner. */
export const accountsOf = (q: Q, customer: string): Promise<{ id: string }[]> => many(q, "select id from deposit where customer = $1 and status = 'open' order by id", [customer]);
/** Money that moves by force still waits when another freeze or court order is on the account. */
export async function noOtherStop(c: Ctx, deposit: string, notOrder = 0): Promise<void> {
  const block = await one(c.q, "select 1 from block where deposit = $1 and lifted is null and (until is null or until >= $2)", [deposit, c.day]);
  const order = await one(c.q, "select 1 from cust_order where deposit = $1 and status = 'open' and id <> $2", [deposit, notOrder]);
  if (block || order) throw new RuleError(`Another freeze or court order is on account ${deposit}. Lift it first. Money cannot go out yet.`);
}

export const TOGETHER = "The owners of this account must act together. One card or one nightly move cannot do that.";
export const actTogether = async (q: Parameters<typeof one>[0], deposit: string): Promise<boolean> => !!(await one(q, "select 1 from cust_account where deposit = $1 and together", [deposit]));
