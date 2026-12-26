// More lines of the books below the main ones, hand entries with a department, and the books on a past day.
import { add, GL, groupOf, RuleError, sign } from "@cb/engine";
import type { Day, Group } from "@cb/engine";
import { z } from "zod";
import { many, one } from "../../db.ts";
import type { Q } from "../../db.ts";
import { BOSSES, def, OFFICE, text } from "../../define.ts";
import type { Commands } from "../../define.ts";
import office from "../office.ts";

export const DEPTS = ["Branch services", "Lending", "Operations", "Management", "Compliance"] as const;
export const dept = z.enum(DEPTS);
/** The main lines. The program writes in them, so they stay as they are. */
export const MAIN = new Set<string>(Object.values(GL));
export const code = z.string().regex(/^[1-5]\d{3}$/, "A code has four digits and starts with 1 to 5.");

export const lineCommands: Commands = {
  "line.add": def({
    title: "Add a line to the books", who: OFFICE, input: z.strictObject({ code, name: text, under: code }), second: () => "A new line of the books needs a second person.",
    run: async (c, x) => {
      if (!MAIN.has(x.under)) throw new RuleError("A new line goes below one of the main lines.");
      if (groupOf(x.code) !== groupOf(x.under)) throw new RuleError(`The code must start with ${x.under[0]}, like the main line above it.`);
      if (!(await c.q.query("insert into gl (code, name, grp, by_hand) values ($1,$2,$3,true) on conflict (code) do nothing", [x.code, x.name, groupOf(x.code)])).rowCount) throw new RuleError(`There is a line ${x.code} already.`);
      await c.q.query("insert into acct (id, gl) values ($1, $1)", [x.code]);
      await c.q.query("insert into gl_more values ($1,$2,$3)", [x.code, x.under, c.day]);
      return { line: x.code };
    },
  }),
  "line.set": def({
    title: "Turn a line of the books off or on", who: OFFICE, input: z.strictObject({ code, on: z.boolean() }), second: () => "Turning a line off or on needs a second person.",
    run: async (c, x) => {
      if (MAIN.has(x.code)) throw new RuleError("This is a main line. It cannot change.");
      const g = await one<{ active: boolean; balance: number; used: boolean }>(c.q, "select g.active, a.balance, exists (select 1 from line l where l.acct = a.id) used from gl g join acct a on a.id = g.code where g.code = $1", [x.code]);
      if (!g) throw new RuleError(`There is no line ${x.code}.`);
      if (!x.on && (g.balance !== 0 || g.used)) throw new RuleError("Only a line that was never used can be turned off.");
      await c.q.query("update gl set active = $2 where code = $1", [x.code, x.on]);
      return { line: x.code };
    },
  }),
  "books.hand": def({
    title: "Write in the books by hand, for a department", who: BOSSES.concat("operations"), second: () => "An entry by hand needs a second person.",
    input: z.strictObject({ memo: text, dept: dept.optional(), lines: z.array(z.strictObject({ account: z.string(), amount: z.number().int().min(-100_000_000_000).max(100_000_000_000) })).min(2).max(20) }),
    // The same rules as every hand entry. The department is only a tag beside it.
    run: async (c, x) => {
      const out = (await office.commands!["books.journal"]!.run(c, { memo: x.memo, lines: x.lines })) as { entry: number };
      if (x.dept) await c.q.query("insert into entry_dept values ($1,$2)", [out.entry, x.dept]);
      return out;
    },
  }),
};

export interface PastRow { code: string; name: string; group: Group; amount: number; other: number | null }
/** The books at the end of a closed day, and of a second day if asked. Plus is what the line normally holds. */
export async function booksOn(q: Q, day: Day, other?: Day | null): Promise<{ day: Day; other: Day | null; rows: PastRow[] }> {
  const read = async (d: Day): Promise<Map<string, number>> => {
    const rows = await many<{ gl: string; balance: number }>(q, "select gl, balance from day_balance where day = $1", [d]);
    if (!rows.length) throw new RuleError(`The day ${d} is not closed in this program, so it has no saved totals.`);
    return new Map(rows.map((r) => [r.gl, r.balance]));
  };
  const a = await read(day), b = other ? await read(other) : null;
  const gl = await many<{ code: string; name: string; group: Group }>(q, 'select code, name, grp "group" from gl order by code');
  return { day, other: other ?? null, rows: gl.filter((g) => (a.get(g.code) ?? 0) !== 0 || (b?.get(g.code) ?? 0) !== 0).map((g) => ({ ...g, amount: (a.get(g.code) ?? 0) * sign(g.group), other: b ? (b.get(g.code) ?? 0) * sign(g.group) : null })) };
}
export const sumOf = (rows: PastRow[], group: Group): number => add(rows.filter((r) => r.group === group).map((r) => r.amount));
