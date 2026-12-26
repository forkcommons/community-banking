// Unclear items (suspense): money that waits for its right account. Every area may use this.
import { GL, RuleError } from "@cb/engine";
import type { Cents } from "@cb/engine";
import { one } from "./db.ts";
import { post } from "./ledger.ts";
import type { Ctx } from "./ledger.ts";

export interface Unclear { id: string; side: "in" | "out"; amount: Cents; memo: string; day: string; owner: string | null; cleared: string | null; cleared_entry: number | null; about: string | null }

/** Makes the item and its ledger account, and gives its number. The caller posts the money line to that number. */
export async function unclear(c: Ctx, side: "in" | "out", amount: Cents, memo: string, about?: string | null): Promise<string> {
  const { n } = (await one<{ n: number }>(c.q, "select nextval('unclear_no') n"))!, id = `X-${String(n).padStart(6, "0")}`;
  await c.q.query("insert into acct (id, gl) values ($1, $2)", [id, side === "in" ? GL.unclearIn : GL.unclearOut]);
  await c.q.query("insert into unclear (id, side, amount, memo, day, owner, about) values ($1,$2,$3,$4,$5,$6,$7)", [id, side, amount, memo, c.day, c.staff === "system" ? null : c.staff, about ?? null]);
  return id;
}
/** Moves the whole item to its right account. */
export async function clearItem(c: Ctx, id: string, to: string, memo: string): Promise<number> {
  const x = await one<Unclear>(c.q, "select * from unclear where id = $1 for update", [id]);
  if (!x || x.cleared) throw new RuleError(`${id} is not an open unclear item.`);
  const v = x.side === "in" ? x.amount : -x.amount;
  const entry = await post(c, { kind: "unclear", memo }, [[id, v], [to, -v]]);
  await c.q.query("update unclear set cleared = $2, cleared_entry = $3 where id = $1", [id, c.day, entry]);
  return entry;
}
