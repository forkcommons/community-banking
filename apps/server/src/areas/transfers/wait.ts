// Money that waits for a person. It goes to the books area's unclear line when that area is here.
import { GL } from "@cb/engine";
import type { Cents } from "@cb/engine";
import { many, one } from "../../db.ts";
import type { Q } from "../../db.ts";
import { post } from "../../ledger.ts";
import type { Ctx } from "../../ledger.ts";

const PATH = "../../unclear.ts";
interface Books { unclear(c: Ctx, side: "in" | "out", amount: Cents, memo: string, about?: string | null): Promise<string>; clearItem(c: Ctx, id: string, to: string, memo: string): Promise<number> }
async function books(): Promise<Books | null> {
  try { const m = (await import(PATH)) as Partial<Books>; return typeof m.unclear === "function" && typeof m.clearItem === "function" ? (m as Books) : null; } catch { return null; }
}
export interface Parked { id: string; entry: number }
/** Posts the money to a waiting line and links the received entry to it. */
export async function park(c: Ctx, file: number, n: number, side: "in" | "out", amount: Cents, memo: string, other: string = GL.fed): Promise<Parked> {
  const v = side === "in" ? amount : -amount, m = await books();
  let id: string;
  if (m) id = await m.unclear(c, side, amount, memo, `ach-${file}-${n}`);
  else {
    const no = (await one<{ n: number }>(c.q, "select nextval('ach_wait_no') n"))!.n;
    id = `W-${String(no).padStart(6, "0")}`;
    await c.q.query("insert into acct (id, gl) values ($1, $2)", [id, side === "in" ? GL.unclearIn : GL.unclearOut]);
    await c.q.query("insert into ach_wait (id, file, n, side, amount, memo, day) values ($1,$2,$3,$4,$5,$6,$7)", [id, file, n, side, amount, memo, c.day]);
  }
  const entry = await post(c, { kind: "unclear", memo: `Unclear item ${id}: ${memo}` }, [[other, v], [id, -v]]);
  await c.q.query("update ach_item set wait_item = $3, wait_note = $4, entry = $5 where file = $1 and n = $2", [file, n, id, memo, entry]);
  return { id, entry };
}
/** Moves a waiting item to its right account or back to the Fed. */
export async function clearWait(c: Ctx, id: string, to: string, memo: string): Promise<number> {
  if (id.startsWith("X-")) {
    const m = await books();
    if (!m) throw new Error(`Unclear item ${id} cannot be moved without the books area.`);
    return m.clearItem(c, id, to, memo);
  }
  const w = await one<{ id: string; side: "in" | "out"; amount: Cents; cleared: string | null }>(c.q, "select * from ach_wait where id = $1 for update", [id]);
  if (!w || w.cleared) throw new Error(`${id} is not an open waiting item.`);
  const v = w.side === "in" ? w.amount : -w.amount, entry = await post(c, { kind: "unclear", memo }, [[id, v], [to, -v]]);
  await c.q.query("update ach_wait set cleared = $2, cleared_entry = $3, cleared_to = $4 where id = $1", [id, c.day, entry, to]);
  return entry;
}
export async function waitProof(q: Q): Promise<string[]> {
  const rows = await many<{ id: string }>(q, "select w.id from ach_wait w join acct a on a.id = w.id where a.balance <> case when w.cleared is not null then 0 when w.side = 'in' then -w.amount else w.amount end order by w.id");
  return rows.map((r) => `Waiting transfer item ${r.id} does not agree with the books.`);
}
