// The screens' side of unclear items: add, give an owner, write a note, move to the right account.
import { daysBetween, GL, RuleError } from "@cb/engine";
import type { Day } from "@cb/engine";
import { z } from "zod";
import { many, one } from "../../db.ts";
import type { Q } from "../../db.ts";
import { BOSSES, def, id, money, OFFICE, text } from "../../define.ts";
import type { Commands } from "../../define.ts";
import { cashOf, post } from "../../ledger.ts";
import type { Ctx } from "../../ledger.ts";
import { addTask, finishTask } from "../../shared.ts";
import { clearItem, unclear } from "../../unclear.ts";
import type { Unclear } from "../../unclear.ts";

/** The bank's own limits, not the law's. */
export const WARN_DAYS = 5, NOTE_DAYS = 30;
const item = z.string().regex(/^X-\d{6,10}$/, "An item number looks like X-000001.");

const open = async (c: Ctx, x: string): Promise<void> => { if (!(await one(c.q, "select 1 from unclear where id = $1 and cleared is null", [x]))) throw new RuleError(`${x} is not an open unclear item.`); };
/** The account that an item may move to: a customer's account, cash, or a line that people may write in. */
async function target(c: Ctx, to: string): Promise<string> {
  if (to === "cash") return cashOf(c);
  const ok = id.safeParse(to).success ? await one(c.q, "select 1 from deposit where id = $1 and status = 'open'", [to]) : await one(c.q, "select 1 from gl where code = $1 and by_hand and active and not (code = any($2))", [to, [GL.unclearIn, GL.unclearOut]]);
  if (!ok) throw new RuleError(`${to} is not an account that an item can move to. Use a customer's account, cash, or a line that people may write in.`);
  return to;
}

export const suspenseCommands: Commands = {
  "unclear.add": def({
    title: "Park money that is not clear yet", who: OFFICE, input: z.strictObject({ side: z.enum(["in", "out"]), amount: money, through: z.enum(["fed", "cash"]), memo: text }),
    run: async (c, x) => {
      const n = await unclear(c, x.side, x.amount, x.memo), other = x.through === "fed" ? GL.fed : await cashOf(c), v = x.side === "in" ? x.amount : -x.amount;
      await post(c, { kind: "unclear", memo: `Unclear item ${n}: ${x.memo}` }, [[other, v], [n, -v]]);
      return { item: n };
    },
  }),
  "unclear.assign": def({
    title: "Give an unclear item to a person", who: OFFICE, input: z.strictObject({ item, staff: text }),
    run: async (c, x) => {
      await open(c, x.item);
      if (!(await one(c.q, "select 1 from staff where id = $1 and active and role <> 'system'", [x.staff]))) throw new RuleError("There is no such staff member.");
      await c.q.query("update unclear set owner = $2 where id = $1", [x.item, x.staff]);
      return { item: x.item };
    },
  }),
  "unclear.note": def({
    title: "Write a manager's note on an unclear item", who: BOSSES, input: z.strictObject({ item, note: text }),
    run: async (c, x) => { await open(c, x.item); await c.q.query("insert into unclear_note (item, day, staff, note) values ($1,$2,$3,$4)", [x.item, c.day, c.staff, x.note]); return { item: x.item }; },
  }),
  "unclear.clear": def({
    title: "Move an unclear item to its right account", who: OFFICE, input: z.strictObject({ item, to: text, memo: text }), second: () => "Moving unclear money needs a second person.",
    run: async (c, x) => {
      const entry = await clearItem(c, x.item, await target(c, x.to), `Unclear item ${x.item}: ${x.memo}`);
      await finishTask(c, "books", x.item);
      return { entry };
    },
  }),
};

export interface UnclearLine extends Unclear { age: number; note: string | null; warn: boolean; needsNote: boolean }
export async function unclearList(q: Q, day: Day): Promise<UnclearLine[]> {
  const rows = await many<Unclear & { note: string | null }>(q, "select u.*, (select n.note from unclear_note n where n.item = u.id order by n.id desc limit 1) note from unclear u order by u.cleared is not null, u.day, u.id limit 200");
  return rows.map((r) => { const age = daysBetween(r.day, r.cleared ?? day); return { ...r, age, warn: !r.cleared && age > WARN_DAYS, needsNote: !r.cleared && age > NOTE_DAYS - 5 && !r.note }; });
}
/** No item gets older than the limit unless a manager wrote why. */
export async function unclearBeforeClose(c: Ctx, next: Day): Promise<void> {
  const old = await many<{ id: string; day: Day }>(c.q, "select id, day from unclear u where cleared is null and not exists (select 1 from unclear_note n where n.item = u.id) order by id");
  const bad = old.filter((x) => daysBetween(x.day, next) > NOTE_DAYS);
  if (bad.length) throw new RuleError(`Unclear item ${bad.map((x) => x.id).join(", ")} is ${NOTE_DAYS} days old. A manager must write a note on it, or move it, before the day can close.`);
  for (const x of old) if (daysBetween(x.day, next) > WARN_DAYS) await addTask(c, { area: "books", text: `An unclear item waits more than ${WARN_DAYS} days`, who: "operations", page: "unclear", about: x.id });
}
export async function unclearProof(q: Q): Promise<string[]> {
  const rows = await many<{ id: string }>(q, "select u.id from unclear u join acct a on a.id = u.id where a.balance <> case when u.cleared is not null then 0 when u.side = 'in' then -u.amount else u.amount end order by u.id");
  return rows.map((r) => `Unclear item ${r.id} does not agree with the books.`);
}
