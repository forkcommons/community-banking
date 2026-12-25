// Carries notices between partner lenders. A notice can come twice. It counts only once.
import type { Day } from "@cb/engine";
import { many, one, tx } from "./db.ts";
import type { Bank } from "./db.ts";
import { receive } from "./loans.ts";
import type { Notice } from "./loans.ts";

/** Delivers all waiting notices from every bank. Gives the number delivered. */
export async function deliver(banks: ReadonlyMap<string, Bank>): Promise<number> {
  let done = 0, again = true;
  while (again) {
    again = false;
    for (const from of banks.values()) {
      for (const n of await many<{ id: string; seq: number; partner: string; body: Notice }>(from.pool, "select id, seq, partner, body from notice_out where sent is null order by seq")) {
        const to = banks.get(n.partner);
        if (!to) continue;
        await tx(to.pool, async (q) => {
          const { day } = (await one<{ day: Day }>(q, "select day from bank_day for share"))!;
          const got = await q.query("insert into notice_in (id, partner, body) values ($1, $2, $3) on conflict do nothing", [n.id, from.id, n.body]);
          if (got.rowCount) await receive({ q, bank: to, day, staff: "system", command: null }, from.id, n.seq, n.body);
        });
        await from.pool.query("update notice_out set sent = now() where id = $1", [n.id]);
        done++; again = true;
      }
    }
  }
  return done;
}
