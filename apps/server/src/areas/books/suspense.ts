// The screens' side of unclear items: add, give an owner, write a note, move to the right account.
import { addDays, daysBetween, GL, RuleError } from "@cb/engine";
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
const STALE = `An unclear item waits more than ${NOTE_DAYS} days`;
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
    second: (_c, x) => (x.side === "out" ? "Money out to an unclear line needs a second person." : null),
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
    run: async (c, x) => {
      await open(c, x.item);
      await c.q.query("insert into unclear_note (item, day, staff, note) values ($1,$2,$3,$4)", [x.item, c.day, c.staff, x.note]);
      // A fresh note answers the late task. When the note is 30 days old, a new task comes.
      await c.q.query("update task set done = $2, done_by = $3 where area = 'books' and about = $1 and text = $4 and done is null", [x.item, c.day, c.staff, STALE]);
      return { item: x.item };
    },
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
  // Open items oldest first (to show age), cleared items newest first (to show what just happened).
  const rows = await many<Unclear & { note: string | null; note_day: Day | null }>(q, `select u.*, n.note, n.day note_day from unclear u left join lateral (select note, day from unclear_note x where x.item = u.id order by x.id desc limit 1) n on true
    order by u.cleared is not null, case when u.cleared is null then u.day end asc nulls last, u.cleared desc nulls last, u.id desc limit 200`);
  return rows.map((r) => {
    const age = daysBetween(r.day, r.cleared ?? day), recent = r.note_day !== null && daysBetween(r.note_day, r.cleared ?? day) <= NOTE_DAYS;
    return { ...r, note: r.note, age, warn: !r.cleared && age > WARN_DAYS, needsNote: !r.cleared && age > NOTE_DAYS && !recent };
  });
}
/** Open items older than the limit at a day, with no note from the 30 days before that day. */
export async function staleUnclear(q: Q, at: Day): Promise<{ id: string; day: Day }[]> {
  const rows = await many<{ id: string; day: Day; note_day: Day | null }>(q, `select u.id, u.day, (select max(n.day) from unclear_note n where n.item = u.id) note_day from unclear u where u.cleared is null order by u.id`);
  return rows.filter((x) => daysBetween(x.day, at) > NOTE_DAYS && (x.note_day === null || daysBetween(x.note_day, at) > NOTE_DAYS)).map(({ id, day }) => ({ id, day }));
}
/** The day close never stops for an old unclear item. Old items give a late task to the manager. */
export async function unclearBeforeClose(c: Ctx, next: Day): Promise<void> {
  const rows = await many<{ id: string; day: Day; note_day: Day | null }>(c.q, `select u.id, u.day, (select max(n.day) from unclear_note n where n.item = u.id) note_day from unclear u where u.cleared is null order by u.id`);
  for (const x of rows) {
    if (x.note_day === null && daysBetween(x.day, next) > WARN_DAYS) await addTask(c, { area: "books", text: `An unclear item waits more than ${WARN_DAYS} days`, who: "operations", page: "unclear", about: x.id });
    if (daysBetween(x.day, next) > NOTE_DAYS && (x.note_day === null || daysBetween(x.note_day, next) > NOTE_DAYS)) await addTask(c, { area: "books", text: STALE, who: "manager", page: "unclear", about: x.id, due: addDays(x.day, NOTE_DAYS) });
  }
}
export async function unclearProof(q: Q): Promise<string[]> {
  const rows = await many<{ id: string }>(q, "select u.id from unclear u join acct a on a.id = u.id where a.balance <> case when u.cleared is not null then 0 when u.side = 'in' then -u.amount else u.amount end order by u.id");
  return rows.map((r) => `Unclear item ${r.id} does not agree with the books.`);
}
