// Transfers between banks, with ACH files.
import { ACH_MAX, AchError, GL, isCredit, readAch, routingOk, RuleError, usd } from "@cb/engine";
import type { Cents } from "@cb/engine";
import { z } from "zod";
import { def, id, money, OFFICE, TELLERS, text } from "../define.ts";
import { available, DEPOSIT, getDeposit, mustHave, post } from "../ledger.ts";
import type { Ctx, DepositRow } from "../ledger.ts";
import { one } from "../db.ts";
import { blockOn } from "../shared.ts";
import { sha256 } from "../secrets.ts";
import { area, guard } from "../registry.ts";
import { lockMoneyChecks, outOn, overToday, ownInFile } from "../limits.ts";
export default area({ id: "transfers", commands: {
  "transfer.send": def({
    title: "Send money to another bank", who: TELLERS, hide: (x) => ({ ...x, account: x.account.length > 4 ? `(ends in ${x.account.slice(-4)})` : "(hidden)" }), input: z.strictObject({ deposit: id, name: text, routing: z.string().refine(routingOk, "That is not a good routing number."), account: z.string().regex(/^[0-9A-Za-z-]{1,17}$/), type: z.enum(["checking", "savings"]), amount: money.max(ACH_MAX, "One transfer can hold at most $99,999,999.99.") }),
    second: async (c, x) => {
      const d = await one<{ customer: string }>(c.q, "select customer from deposit where id = $1", [x.deposit]);
      if (!d) return null;
      await lockMoneyChecks(c, d.customer);
      const mine = await overToday(c, "transfer", x.amount, "in transfers"), daily = c.bank.cfg.tellerLimit;
      if (mine) return mine;
      return (await outOn(c, d.customer, c.day)) + x.amount > daily ? `The money that leaves for this customer on this bank day would pass ${usd(daily)}. A second person must say yes.` : null;
    },
    run: async (c, x) => {
      const d = await getDeposit(c, x.deposit); mustHave(d, x.amount);
      await guard(c, { what: "payee", name: x.name, amount: x.amount, kind: "transfer-out", customer: d.customer, routing: x.routing, account: x.account });
      const entry = await post(c, { kind: "transfer-out", memo: `Transfer to ${x.name}`, customer: d.customer }, [[d.id, x.amount], [GL.transfersOut, -x.amount]]);
      const t = await one<{ id: number }>(c.q, "insert into transfer (deposit, name, routing, account, code, amount) values ($1,$2,$3,$4,$5,$6) returning id", [d.id, x.name, x.routing, x.account, x.type === "checking" ? 22 : 32, x.amount]);
      return { entry, transfer: t!.id };
    },
  }),
  "ach.receive": def({ title: "Load a transfer file", who: OFFICE, hide: (x) => ({ file: sha256(x.content) }), input: z.strictObject({ content: z.string().min(94).max(5_000_000) }),
    second: async (c, x) => ((await ownInFile(c.q, c.staff, x.content)) ? "The file moves money on your own account, so another person must say yes." : null), run: async (c, x) => receiveAch(c, x.content) }),

} });

async function receiveAch(c: Ctx, content: string): Promise<object> {
  let f; try { f = readAch(content); } catch (e) { if (e instanceof AchError) throw new RuleError(`The file is not good. ${e.message}`); throw e; }
  if (f.to !== c.bank.cfg.routing) throw new RuleError("This file is for another bank.");
  const all = f.batches.flatMap((b) => b.entries.map((e) => ({ e, b })));
  const late = f.batches.find((b) => b.effective > c.day);
  if (late) throw new RuleError(`This file is for ${late.effective}. Load it on that day.`);
  const add2 = (credit: boolean): Cents => all.filter((x) => isCredit(x.e.code) === credit).reduce((t, x) => t + x.e.amount, 0);
  const file = await one<{ id: number }>(c.q, "insert into ach_file (way, day, hash, content, items, debit, credit) values ('in',$1,$2,$3,$4,$5,$6) on conflict (hash) do nothing returning id", [c.day, sha256(content.replaceAll("\r", "")), content, all.length, add2(false), add2(true)]);
  if (!file) throw new RuleError("This file was loaded before. Nothing was posted twice.");
  // Lock every account in the file first. Then nobody can empty or close one between our look and our entry.
  await c.q.query("select 1 from acct where id in (select id from deposit where number = any($1) union select deposit from transfer where trace = any($2)) order by id for update", [all.map((x) => x.e.account), all.flatMap((x) => x.e.returns?.trace ?? [])]);
  let done = 0, refused = 0, n = 0;
  for (const { e, b } of all) {
    n++;
    let result = "posted", entry: number | null = null;
    const credit = isCredit(e.code);
    if (e.returns) {
      const t = await one<{ id: number; deposit: string; amount: Cents }>(c.q, "update transfer set status = 'returned', why = $2 where trace = $1 and status = 'settled' and amount = $3 returning id, deposit, amount", [e.returns.trace, e.returns.reason, e.amount]);
      if (t) { const d = await one<DepositRow>(c.q, `${DEPOSIT} where d.id = $1`, [t.deposit]); if (d?.status === "open") entry = await post(c, { kind: "transfer-back", memo: `Transfer came back: ${e.returns.reason}`, customer: d.customer, forced: true }, [[GL.fed, t.amount], [d.id, -t.amount]]); else result = "needs a person"; }
      else result = "needs a person";
    } else {
      const d = await one<DepositRow>(c.q, `${DEPOSIT} where d.number = $1`, [e.account]);
      if (!d) result = "R03"; else if (d.status !== "open") result = "R02";
      else if (d.type === "certificate") result = "R03";
      else if (await blockOn(c, d.id, credit ? "in" : "out")) result = "R16";
      else if (!credit && available(d) < e.amount) result = "R01";
      else entry = await post(c, { kind: credit ? "transfer-in" : "transfer-debit", memo: `${b.company}: ${b.what}`, customer: d.customer }, credit ? [[GL.fed, e.amount], [d.id, -e.amount]] : [[d.id, e.amount], [GL.fed, -e.amount]]);
    }
    if (entry) done++; else refused++;
    await c.q.query("insert into ach_item values ($1,$2,$3,$4,$5,$6,$7,$8,$9)", [file.id, n, e.trace, e.code, e.account, e.name, e.amount, result, entry]);
  }
  return { file: file.id, posted: done, sentBack: refused };
}
