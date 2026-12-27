// Unclear items (suspense): money that waits for its right account. Every area may use this.
// The caller posts the money line into the X- account. clearItem moves it out to the right account later.
import { GL, RuleError } from "@cb/engine";
import type { Cents } from "@cb/engine";
import { one } from "./db.ts";
import { getDeposit, mustHave, post } from "./ledger.ts";
import type { Ctx } from "./ledger.ts";
import { whose, WHOSE_SQL } from "./shared.ts";

export type Side = "in" | "out";
export interface Unclear { id: string; side: Side; amount: Cents; memo: string; day: string; owner: string | null; cleared: string | null; cleared_entry: number | null; about: string | null }
export type UnclearRow = Unclear;

/** Makes the item and its ledger account, and gives its number. The caller posts the money line to that number. */
export async function unclear(c: Ctx, side: Side, amount: Cents, memo: string, about?: string | null, of: unknown[] = []): Promise<string> {
  if (side !== "in" && side !== "out") throw new RuleError("An unclear item is money in or money out.");
  if (!Number.isSafeInteger(amount) || amount <= 0) throw new RuleError("An unclear item needs an amount of more than zero.");
  if (!memo.trim()) throw new RuleError("Write a note about this unclear item.");
  const { n } = (await one<{ n: number }>(c.q, "select nextval('unclear_no') n"))!, id = `X-${String(n).padStart(6, "0")}`;
  await c.q.query("insert into acct (id, gl) values ($1, $2)", [id, side === "in" ? GL.unclearIn : GL.unclearOut]);
  await c.q.query(`insert into unclear (id, side, amount, memo, day, owner, about, whose) values ($1,$2,$3,$4,$5,$6,$7,${WHOSE_SQL(8)})`, [id, side, amount, memo, c.day, c.staff === "system" ? null : c.staff, about ?? null, whose(of, memo, about)]);
  return id;
}
/** Moves the whole item to its right account. */
export async function clearItem(c: Ctx, id: string, to: string, memo: string): Promise<number> {
  await c.q.query("select 1 from acct where id = $1 for update", [id]);
  const x = await one<Unclear>(c.q, "select * from unclear where id = $1 for update", [id]);
  if (!x) throw new RuleError(`There is no unclear item ${id}.`);
  if (x.cleared) throw new RuleError(`${id} is not an open unclear item.`);
  const bal = (await one<{ balance: Cents }>(c.q, "select balance from acct where id = $1", [id]))!.balance, want = x.side === "out" ? x.amount : -x.amount;
  if (bal !== want) throw new RuleError(`${id} does not agree with the books. A person must look at it.`);
  // Money out to a customer's account follows the usual rules: enough free money, holds, minimums and certificates.
  if (x.side === "out" && to.startsWith("A-")) mustHave(await getDeposit(c, to), x.amount);
  const v = x.side === "in" ? x.amount : -x.amount;
  const entry = await post(c, { kind: "unclear", memo }, [[id, v], [to, -v]]);
  await c.q.query("update unclear set cleared = $2, cleared_entry = $3 where id = $1", [id, c.day, entry]);
  if (x.about) await c.q.query("update task set done = $2, done_by = $3 where about = $1 and done is null", [x.about, c.day, c.staff === "system" ? null : c.staff]);
  return entry;
}
