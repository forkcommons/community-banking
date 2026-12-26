// I12: property we took back. Each property has its own ledger account (P-00001) at GL.takenBack.
// It starts at fair value less cost to sell, with the difference to the reserve. Later writes-down go
// to losses, costs add to the book, rent is income, and the sale posts a gain or a loss.
import { addMonths, dayOfMonth, daysLate, GL, RuleError, ruleOn, usd } from "@cb/engine";
import type { Cents, Day } from "@cb/engine";
import { z } from "zod";
import { date, def, LENDERS, money, text } from "../../define.ts";
import { addTask, finishTask } from "../../shared.ts";
import { loadRules, many, one } from "../../db.ts";
import type { Q } from "../../db.ts";
import type { Ctx } from "../../ledger.ts";
import { post } from "../../ledger.ts";
import { getLoan } from "../../loans.ts";
import { change, no } from "../../work.ts";
import { ruleNum } from "./common.ts";

interface TakenRow { id: string; loan: string; customer: string; kind: string; what: string; taken: Day; value_start: Cents; book: Cents; status: string; sold: Day | null; sold_price: Cents | null; gain: Cents | null; limit_date: Day; by: string }
const heldRow = async (c: Ctx, id: string): Promise<TakenRow> => {
  const t = await one<TakenRow>(c.q, "select * from taken where id = $1 for update", [id]);
  if (!t) throw new RuleError("There is no such property.");
  if (t.status !== "held") throw new RuleError("That property was sold already.");
  return t;
};

export const takenCommands = {
  "taken.take": def({
    title: "Take back property for a lost or late loan", who: LENDERS,
    input: z.strictObject({ loan: z.string().regex(/^L-\d{4,10}$/), kind: z.enum(["real_estate", "other"]), what: text, value: money, costToSell: z.number().int().min(0).max(100_000_000_000).default(0), why: text.optional() }),
    second: () => "Taking property back needs a second person.",
    run: async (c, x) => {
      const l = await getLoan(c, x.loan);
      const late = !!l.state && l.status === "active" && daysLate(l.state) > 0;
      if (!l.state || !(l.status === "lost" || late)) throw new RuleError("Only a lost or late loan can give property back.");
      if (late) await change(c, l.id, { type: "lose", day: c.day }, "Write-off to take the property back");
      const book = x.value - x.costToSell;
      if (book <= 0) throw new RuleError("The fair value less the cost to sell must be more than zero.");
      const rules = await loadRules(c.q, c.bank.cfg.kind);
      const years = x.kind === "real_estate" ? ruleNum(rules, "taken-real-years", c.bank.cfg.kind, c.day, 10) : ruleNum(rules, "taken-other-years", c.bank.cfg.kind, c.day, 2);
      const limit = addMonths(c.day, years * 12, dayOfMonth(c.day));
      const n = (await one<{ n: number }>(c.q, "select nextval('property_no') n"))!.n, id = no(n, "P", 5);
      await c.q.query("insert into acct (id, gl) values ($1,$2)", [id, GL.takenBack]);
      const entry = await post(c, { kind: "taken", memo: `Property ${id} taken back for loan ${l.id}: fair value ${usd(x.value)} less cost to sell ${usd(x.costToSell)}`, customer: l.customer }, [[id, book], [GL.reserve, -book]]);
      await c.q.query("insert into taken (id, loan, customer, kind, what, taken, value_start, book, limit_date, by) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)", [id, l.id, l.customer, x.kind, x.what, c.day, book, book, limit, c.staff]);
      await c.q.query("insert into taken_move (property, day, kind, acct, amount, entry, memo) values ($1,$2,'start',$3,$4,$5,$6)", [id, c.day, book, book, entry, `Fair value ${usd(x.value)} less cost to sell ${usd(x.costToSell)}`]);
      await addTask(c, { area: "taken", text: `Sell property ${id} by ${limit}`, due: limit, who: "lender", page: "taken", about: id });
      return { property: id, book, entry, limit };
    },
  }),
  "taken.cost": def({
    title: "Pay a cost on taken property", who: LENDERS,
    input: z.strictObject({ property: z.string().regex(/^P-\d{5}$/, "A property number looks like P-00001."), amount: money, what: text }),
    run: async (c, x) => {
      const t = await heldRow(c, x.property);
      const entry = await post(c, { kind: "taken-cost", memo: `Cost on property ${t.id}: ${x.what}` }, [[t.id, x.amount], [GL.fed, -x.amount]]);
      await c.q.query("update taken set book = book + $2 where id = $1", [t.id, x.amount]);
      await c.q.query("insert into taken_move (property, day, kind, acct, amount, entry, memo) values ($1,$2,'cost',$3,$4,$5,$6)", [t.id, c.day, x.amount, x.amount, entry, x.what]);
      return { property: t.id, book: t.book + x.amount };
    },
  }),
  "taken.value": def({
    title: "Write down taken property to a lower value", who: LENDERS,
    input: z.strictObject({ property: z.string().regex(/^P-\d{5}$/, "A property number looks like P-00001."), value: money, why: text }),
    run: async (c, x) => {
      const t = await heldRow(c, x.property);
      if (x.value >= t.book) throw new RuleError("Write down only to a lower value.");
      const loss = t.book - x.value;
      const entry = await post(c, { kind: "taken-loss", memo: `Lower value of property ${t.id}: ${x.why}` }, [[GL.coLosses, loss], [t.id, -loss]]);
      await c.q.query("update taken set book = book - $2 where id = $1", [t.id, loss]);
      await c.q.query("insert into taken_move (property, day, kind, acct, amount, entry, memo) values ($1,$2,'writedown',$3,$4,$5,$6)", [t.id, c.day, -loss, loss, entry, x.why]);
      return { property: t.id, book: x.value, loss };
    },
  }),
  "taken.rent": def({
    title: "Record rent from taken property", who: LENDERS,
    input: z.strictObject({ property: z.string().regex(/^P-\d{5}$/, "A property number looks like P-00001."), amount: money }),
    run: async (c, x) => {
      const t = await heldRow(c, x.property);
      const entry = await post(c, { kind: "taken-rent", memo: `Rent from property ${t.id}` }, [[GL.fed, x.amount], [GL.inOther, -x.amount]]);
      await c.q.query("insert into taken_move (property, day, kind, acct, amount, entry, memo) values ($1,$2,'rent',0,$3,$4,$5)", [t.id, c.day, x.amount, entry, "Rent"]);
      return { property: t.id, entry };
    },
  }),
  "taken.sell": def({
    title: "Sell taken property", who: LENDERS,
    input: z.strictObject({ property: z.string().regex(/^P-\d{5}$/, "A property number looks like P-00001."), price: money, note: text.optional() }),
    second: () => "Selling taken property needs a second person.",
    run: async (c, x) => {
      const t = await heldRow(c, x.property);
      const gain = x.price - t.book;
      const lines: [string, Cents][] = [[GL.fed, x.price], [t.id, -t.book]];
      if (gain > 0) lines.push([GL.inGains, -gain]);
      if (gain < 0) lines.push([GL.coLosses, -gain]);
      const entry = await post(c, { kind: "taken-sale", memo: `Sold property ${t.id} for ${usd(x.price)}: ${gain >= 0 ? "gain" : "loss"} of ${usd(Math.abs(gain))}` }, lines);
      await c.q.query("update taken set status = 'sold', sold = $2, sold_price = $3, gain = $4, book = 0 where id = $1", [t.id, c.day, x.price, gain]);
      await c.q.query("insert into taken_move (property, day, kind, acct, amount, entry, memo) values ($1,$2,'sale',$3,$4,$5,$6)", [t.id, c.day, -t.book, x.price, entry, x.note ?? "Sale"]);
      await finishTask(c, "taken", t.id);
      return { property: t.id, gain, entry };
    },
  }),
};

export async function takenNight(c: Ctx): Promise<{ takenTasks: number }> {
  const r = await c.q.query(`insert into task (area, text, due, who, page, about, made)
    select 'taken', 'Sell property ' || t.id || ' by ' || t.limit_date, t.limit_date, 'lender', 'taken', t.id, $1::date
    from taken t where t.status = 'held' and not exists (select 1 from task x where x.area = 'taken' and x.about = t.id and x.done is null)`, [c.day]);
  return { takenTasks: r.rowCount ?? 0 };
}

/** Every taken-back property agrees with its ledger account, and nothing else sits in GL.takenBack. */
export async function takenProof(q: Q): Promise<string[]> {
  const bad: string[] = [];
  const rows = await many<{ id: string; status: string; book: Cents; balance: Cents; moved: Cents }>(q, `select t.id, t.status, t.book, a.balance,
      coalesce((select sum(m.acct) from taken_move m where m.property = t.id), 0)::bigint moved
    from taken t join acct a on a.id = t.id`);
  for (const t of rows) {
    const want = t.status === "held" ? t.book : 0;
    if (t.balance !== want) bad.push(`Property ${t.id}: the books say ${t.balance}, but the property says ${want}.`);
    if (t.balance !== t.moved) bad.push(`Property ${t.id}: the account is ${t.balance}, but its moves add up to ${t.moved}.`);
  }
  for (const r of await many<{ id: string }>(q, "select a.id from acct a where a.gl = $1 and not exists (select 1 from taken t where t.id = a.id)", [GL.takenBack])) bad.push(`Account ${r.id} is in taken-back property, but there is no property record.`);
  for (const r of await many<{ id: string; gl: string }>(q, "select t.id, a.gl from taken t join acct a on a.id = t.id where a.gl <> $1", [GL.takenBack])) bad.push(`Property ${r.id} has ledger line ${r.gl}, not taken-back property.`);
  return bad;
}

export { ruleOn };
