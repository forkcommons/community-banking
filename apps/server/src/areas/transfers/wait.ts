// Money that waits for a person. It is an unclear item, and the received entry points to it.
import { GL } from "@cb/engine";
import type { Cents } from "@cb/engine";
import { post } from "../../ledger.ts";
import type { Ctx } from "../../ledger.ts";
import { clearItem, unclear } from "../../unclear.ts";

export interface Parked { id: string; entry: number }
/** Posts the money to an unclear item and links the received entry to it. */
export async function park(c: Ctx, file: number, n: number, side: "in" | "out", amount: Cents, memo: string, other: string = GL.fed, of: unknown[] = []): Promise<Parked> {
  const v = side === "in" ? amount : -amount, id = await unclear(c, side, amount, memo, `ach-${file}-${n}`, of);
  const entry = await post(c, { kind: "unclear", memo: `Unclear item ${id}: ${memo}` }, [[other, v], [id, -v]]);
  await c.q.query("update ach_item set wait_item = $3, wait_note = $4, entry = $5 where file = $1 and n = $2", [file, n, id, memo, entry]);
  return { id, entry };
}
/** Moves a waiting item to its right account or back to the Fed. */
export const clearWait = (c: Ctx, id: string, to: string, memo: string): Promise<number> => clearItem(c, id, to, memo);
