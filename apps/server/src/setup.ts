// Makes a new, empty institution. The practice data uses it, the tests use it, and a real start would use it too.
import { CHART, RULES } from "@cb/engine";
import type { Cents, Day } from "@cb/engine";
import type { Bank, Config } from "./db.ts";
import { createDatabase, tx } from "./db.ts";
import { post } from "./ledger.ts";

export interface Product { id: string; name: string; type: "checking" | "savings" | "certificate"; months?: number; penaltyDays?: number; min?: Cents; rate: string }
export async function newBank(id: string, cfg: Config, day: Day, products: Product[], start: { capital: Cents; kept: Cents }, replace = false): Promise<Bank> {
  const pool = await createDatabase(id, replace), bank: Bank = { id, pool, cfg };
  await tx(pool, async (q) => {
    await q.query("insert into setting values ('config', $1)", [cfg]);
    await q.query("insert into bank_day (day) values ($1)", [day]);
    await q.query("insert into staff (id, name, role) values ('system', 'The program', 'system')");
    for (const a of CHART) { await q.query("insert into gl values ($1, $2, $3)", [a.code, a.name, a.group]); if (a.code !== "1200" && a.code !== "2000") await q.query("insert into acct (id, gl) values ($1, $1)", [a.code]); }
    for (const r of RULES) if (r.kinds.includes(cfg.kind)) await q.query("insert into rule values ($1,$2,$3,$4,$5,$6,$7,$8,$9)", [r.id, r.from, r.to, r.value, r.name, r.plain, r.unit, r.cite, r.url]);
    for (const p of products) { await q.query("insert into product (id, name, type, months, penalty_days, min_balance) values ($1,$2,$3,$4,$5,$6)", [p.id, p.name, p.type, p.months ?? null, p.penaltyDays ?? 0, p.min ?? 0]); await q.query("insert into product_rate values ($1, '2026-01-01', $2)", [p.id, p.rate]); }
    await post({ q, bank, day, staff: "system", command: null }, { kind: "start", memo: "Owners' money on the first day" }, [["1000", start.capital + start.kept], ["3000", -start.capital], ["3100", -start.kept]]);
  });
  return bank;
}
