// Shared clear items: money that came in or went out and we do not know whose account it belongs to.
// The caller posts the money line into the X- account. clearItem moves it out to the right account later.
import { GL, RuleError } from "@cb/engine";
import type { Cents } from "@cb/engine";
import { one } from "./db.ts";
import { post } from "./ledger.ts";
import type { Ctx } from "./ledger.ts";

export type Side = "in" | "out";
export interface UnclearRow { id: string; side: Side; amount: Cents; memo: string; day: string; owner: string | null; cleared: string | null; cleared_entry: number | null; about: string | null }

/** Makes the acct row (GL.unclearOut for "out", GL.unclearIn for "in") and its unclear row. Gives the acct id X-000001. The caller posts the money line. */
export async function unclear(c: Ctx, side: Side, amount: Cents, memo: string, about?: string | null): Promise<string> {
  if (side !== "in" && side !== "out") throw new RuleError("An unclear item is money in or money out.");
  if (!Number.isSafeInteger(amount) || amount <= 0) throw new RuleError("An unclear item needs an amount of more than zero.");
  if (!memo.trim()) throw new RuleError("Write a note about this unclear item.");
  const n = (await one<{ n: number }>(c.q, "select nextval('unclear_no') n"))!.n, id = `X-${String(n).padStart(6, "0")}`, gl = side === "out" ? GL.unclearOut : GL.unclearIn;
  await c.q.query("insert into acct (id, gl) values ($1, $2)", [id, gl]);
  await c.q.query("insert into unclear (id, side, amount, memo, day, about) values ($1,$2,$3,$4,$5,$6)", [id, side, amount, memo, c.day, about ?? null]);
  return id;
}

/** Moves the money from an open unclear item into `to`, and closes the item. Gives the entry number. */
export async function clearItem(c: Ctx, id: string, to: string, memo: string): Promise<number> {
  await c.q.query("select 1 from acct where id = $1 for update", [id]);
  const u = await one<UnclearRow>(c.q, "select * from unclear where id = $1 for update", [id]);
  if (!u) throw new RuleError(`There is no unclear item ${id}.`);
  if (u.cleared) throw new RuleError(`Unclear item ${id} was cleared on ${u.cleared}.`);
  const bal = (await one<{ balance: Cents }>(c.q, "select balance from acct where id = $1", [id]))!.balance, want = u.side === "out" ? u.amount : -u.amount;
  if (bal !== want) throw new RuleError(`Unclear item ${id} holds ${bal} cents, but the item says ${u.amount}. A person must look at it.`);
  const entry = await post(c, { kind: "unclear", memo: memo || `Cleared ${id}` }, [[to, bal], [id, -bal]]);
  await c.q.query("update unclear set cleared = $2, cleared_entry = $3 where id = $1", [id, c.day, entry]);
  if (u.about) await c.q.query("update task set done = $2, done_by = $3 where about = $1 and done is null", [u.about, c.day, c.staff === "system" ? null : c.staff]);
  return entry;
}
