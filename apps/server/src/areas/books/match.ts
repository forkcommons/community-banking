// Matching our lines with the statement of the Federal Reserve, another bank or the card network. All three are pretend.
import { add, addDays, GL, readStatement, RuleError, StatementError, writeStatement } from "@cb/engine";
import type { Cents, Day, OutsideStatement } from "@cb/engine";
import { z } from "zod";
import { many, one } from "../../db.ts";
import type { Q } from "../../db.ts";
import { BOSSES, def, OFFICE, text } from "../../define.ts";
import type { Commands } from "../../define.ts";
import { post } from "../../ledger.ts";
import type { Ctx } from "../../ledger.ts";

export const OUTSIDE: Record<string, string> = { [GL.fed]: "Federal Reserve", [GL.otherBanks]: "Other banks", [GL.cardsToSettle]: "Card network" };
const account = z.enum([GL.fed, GL.otherBanks, GL.cardsToSettle]);
const num = z.number().int().positive();

export interface Ours { entry: number; day: Day; memo: string; amount: Cents }
/** Our entries on one account that no statement line up to `upTo` matches, from the first statement day on. */
export const ourOpen = (q: Q, gl: string, from: Day, upTo: Day): Promise<Ours[]> => many<Ours>(q, `select e.id entry, e.day, e.memo, sum(l.amount)::bigint amount from line l join entry e on e.id = l.entry join acct a on a.id = l.acct
  where a.gl = $1 and e.day between $2 and $3 and not exists (select 1 from stmt_line s join stmt h on h.id = s.stmt where h.account = $1 and h.day <= $3 and s.entry = e.id)
  group by e.id having sum(l.amount) <> 0 order by e.id`, [gl, from, upTo]);
interface Theirs { stmt: number; n: number; day: Day; amount: Cents; kind: string; ref: string }
const theirOpen = (q: Q, gl: string, upTo: Day): Promise<Theirs[]> => many<Theirs>(q, "select s.stmt, s.n, h.day, s.amount, s.kind, s.ref from stmt_line s join stmt h on h.id = s.stmt where h.account = $1 and h.day <= $2 and s.entry is null order by h.day, s.n", [gl, upTo]);
const firstDay = async (q: Q, gl: string): Promise<Day | null> => (await one<{ d: Day | null }>(q, "select min(day) d from stmt where account = $1", [gl]))!.d;

/** Matches by amount and reference, and then by amount and day when only one entry fits. */
async function auto(c: Ctx, gl: string, upTo: Day): Promise<number> {
  const from = (await firstDay(c.q, gl))!, ours = await ourOpen(c.q, gl, from, upTo), used = new Set<number>();
  let n = 0;
  const take = async (t: Theirs, o: Ours | undefined): Promise<boolean> => {
    if (!o) return false;
    used.add(o.entry); n++;
    await c.q.query("update stmt_line set entry = $3, how = 'auto' where stmt = $1 and n = $2", [t.stmt, t.n, o.entry]);
    return true;
  };
  const rest: Theirs[] = [];
  for (const t of await theirOpen(c.q, gl, upTo)) if (!(await take(t, ours.find((o) => !used.has(o.entry) && o.amount === t.amount && t.ref === `E${o.entry}` && o.day <= t.day)))) rest.push(t);
  for (const t of rest) { const fit = ours.filter((o) => !used.has(o.entry) && o.amount === t.amount && o.day === t.day); if (fit.length === 1) await take(t, fit[0]); }
  return n;
}

async function openLine(c: Ctx, stmt: number, n: number): Promise<{ account: string; day: Day; amount: Cents; kind: string }> {
  const l = await one<{ account: string; day: Day; amount: Cents; kind: string; entry: number | null; reviewed_by: string | null }>(c.q, "select h.account, h.day, s.amount, s.kind, s.entry, h.reviewed_by from stmt_line s join stmt h on h.id = s.stmt where s.stmt = $1 and s.n = $2 for update of s", [stmt, n]);
  if (!l) throw new RuleError("There is no such statement line.");
  if (l.reviewed_by) throw new RuleError("This statement was reviewed. A manager can open the review again first.");
  if (l.entry) throw new RuleError("That line is matched already.");
  return l;
}

export const matchCommands: Commands = {
  "stmt.load": def({
    title: "Load an outside statement", who: OFFICE, input: z.strictObject({ account, content: z.string().min(1).max(1_000_000) }),
    run: async (c, x) => {
      let s: OutsideStatement;
      try { s = readStatement(x.content); } catch (e) { if (e instanceof StatementError) throw new RuleError(e.message); throw e; }
      if (s.account !== x.account) throw new RuleError(`This statement names account ${s.account}, not ${x.account}. Choose the matching account.`);
      if (s.day >= c.day) throw new RuleError("A statement is for a day that is over.");
      const last = await one<{ day: Day; closing: Cents }>(c.q, "select day, closing from stmt where account = $1 order by day desc limit 1", [x.account]);
      if (last && s.day <= last.day) throw new RuleError(`The statements up to ${last.day} are loaded already.`);
      if (last && s.opening !== last.closing) throw new RuleError("This statement does not start where the last one ended. One may be missing.");
      const { id } = (await one<{ id: number }>(c.q, "insert into stmt (account, day, opening, closing, made_by) values ($1,$2,$3,$4,$5) returning id", [x.account, s.day, s.opening, s.closing, c.staff]))!;
      for (const [i, t] of s.items.entries()) await c.q.query("insert into stmt_line (stmt, n, amount, kind, ref) values ($1,$2,$3,$4,$5)", [id, i + 1, t.amount, t.kind, t.ref]);
      return { statement: id, matched: await auto(c, x.account, s.day), items: s.items.length };
    },
  }),
  "match.hand": def({
    title: "Match a statement line by hand", who: OFFICE, input: z.strictObject({ statement: num, line: num, entry: num }),
    run: async (c, x) => {
      const l = await openLine(c, x.statement, x.line), from = (await firstDay(c.q, l.account))!;
      const last = (await one<{ d: Day }>(c.q, "select max(day) d from stmt where account = $1", [l.account]))!.d;
      const o = (await ourOpen(c.q, l.account, from, last)).find((e) => e.entry === x.entry);
      if (!o) throw new RuleError(`Entry ${x.entry} is not an open item on this account.`);
      if (o.amount !== l.amount) throw new RuleError("The two amounts are not the same, so they cannot be a match.");
      await c.q.query("update stmt_line set entry = $3, how = 'hand', matched_by = $4 where stmt = $1 and n = $2", [x.statement, x.line, x.entry, c.staff]);
      return { statement: x.statement };
    },
  }),
  "match.undo": def({
    title: "Take a match apart", who: OFFICE, input: z.strictObject({ statement: num, line: num }),
    run: async (c, x) => {
      const r = await c.q.query("update stmt_line s set entry = null, how = null, matched_by = null from stmt h where h.id = s.stmt and h.reviewed_by is null and s.stmt = $1 and s.n = $2 and s.entry is not null", [x.statement, x.line]);
      if (!r.rowCount) throw new RuleError("That line has no match, or its statement was reviewed.");
      return { statement: x.statement };
    },
  }),
  "match.book": def({
    title: "Write a statement line in our books", who: OFFICE, input: z.strictObject({ statement: num, line: num, to: z.string().regex(/^[1-5]\d{3}$/), memo: text }), second: () => "An entry from a statement needs a second person.",
    run: async (c, x) => {
      const l = await openLine(c, x.statement, x.line);
      if (l.account === x.to || !(await one(c.q, "select 1 from gl where code = $1 and by_hand and active", [x.to]))) throw new RuleError("Choose another line, one that people may write in.");
      const entry = await post(c, { kind: "statement", memo: x.memo }, [[l.account, l.amount], [x.to, -l.amount]]);
      await c.q.query("update stmt_line set entry = $3, how = 'hand', matched_by = $4 where stmt = $1 and n = $2", [x.statement, x.line, entry, c.staff]);
      return { entry };
    },
  }),
  "stmt.review": def({
    title: "Review the matching of a statement", who: OFFICE, input: z.strictObject({ statement: num }),
    run: async (c, x) => {
      const s = await one<{ made_by: string; reviewed_by: string | null; matched: boolean }>(c.q, "select h.made_by, h.reviewed_by, exists (select 1 from stmt_line l where l.stmt = h.id and l.matched_by = $2) matched from stmt h where h.id = $1 for update", [x.statement, c.staff]);
      if (!s) throw new RuleError("There is no such statement.");
      if (s.reviewed_by) throw new RuleError("This statement was reviewed already.");
      if (s.made_by === c.staff || s.matched) throw new RuleError("A second person must review it. You worked on this statement.");
      await c.q.query("update stmt set reviewed_by = $2, reviewed = $3 where id = $1", [x.statement, c.staff, c.day]);
      return { statement: x.statement };
    },
  }),
  "stmt.reopen": def({
    title: "Open a reviewed statement again", who: BOSSES, input: z.strictObject({ statement: num }), second: () => "Opening a reviewed statement again needs a second person.",
    run: async (c, x) => {
      if (!(await c.q.query("update stmt set reviewed_by = null, reviewed = null where id = $1 and reviewed_by is not null", [x.statement])).rowCount) throw new RuleError("This statement is not reviewed.");
      return { statement: x.statement };
    },
  }),
  "stmt.remove": def({
    title: "Remove a statement that has no match", who: OFFICE, input: z.strictObject({ statement: num }), second: () => "Removing a statement needs a second person.",
    run: async (c, x) => {
      const s = await one<{ account: string; day: Day }>(c.q, "select account, day from stmt where id = $1 for update", [x.statement]);
      if (!s) throw new RuleError("There is no such statement.");
      if (await one(c.q, "select 1 from stmt_line where stmt = $1 and entry is not null", [x.statement])) throw new RuleError("This statement has a match. Take the matches apart first.");
      if (await one(c.q, "select 1 from stmt where account = $1 and day > $2", [s.account, s.day])) throw new RuleError("A later statement is loaded. Remove the later statement first.");
      await c.q.query("delete from stmt_line where stmt = $1", [x.statement]);
      await c.q.query("delete from stmt where id = $1", [x.statement]);
      return { statement: x.statement };
    },
  }),
};

/** The statement that the pretend other side would send for yesterday: all of our open entries of that day. So a visitor can try the matching. */
export async function pretendStatement(q: Q, gl: string, today: Day): Promise<{ content: string | null }> {
  const day = addDays(today, -1), last = await one<{ day: Day; closing: Cents }>(q, "select day, closing from stmt where account = $1 order by day desc limit 1", [gl]);
  if (last && last.day >= day) return { content: null };
  const items = (await ourOpen(q, gl, day, day)).map((e) => ({ amount: e.amount, kind: e.memo, ref: `E${e.entry}` }));
  const opening = last?.closing ?? (await one<{ n: Cents }>(q, "select coalesce(sum(l.amount), 0)::bigint n from line l join entry e on e.id = l.entry join acct a on a.id = l.acct where a.gl = $1 and e.day < $2", [gl, day]))!.n;
  return { content: writeStatement({ account: gl, day, opening, closing: opening + add(items.map((i) => i.amount)), items }) };
}
/** Where one account stands on its newest statement: our balance, less our open items, plus theirs, against their balance. */
export async function matchView(q: Q, gl: string): Promise<object> {
  const statements = await many(q, "select h.id, h.day, h.opening, h.closing, h.made_by, h.reviewed_by, (select count(*) from stmt_line l where l.stmt = h.id) items, (select count(*) from stmt_line l where l.stmt = h.id and l.entry is null) open from stmt h where account = $1 order by day desc limit 30", [gl]);
  const last = await one<{ day: Day; closing: Cents }>(q, "select day, closing from stmt where account = $1 order by day desc limit 1", [gl]);
  if (!last) return { account: gl, statements, proof: null, ours: [], theirs: [], matched: [] };
  const from = (await firstDay(q, gl))!, ours = await ourOpen(q, gl, from, last.day), theirs = await theirOpen(q, gl, last.day);
  const balance = (await one<{ n: Cents }>(q, "select coalesce(sum(l.amount), 0)::bigint n from line l join entry e on e.id = l.entry join acct a on a.id = l.acct where a.gl = $1 and e.day <= $2", [gl, last.day]))!.n;
  // A line that we booked only after that day was still missing in our books on that day.
  const ourSum = add(ours.map((o) => o.amount)), theirSum = (await one<{ n: Cents }>(q, "select coalesce(sum(s.amount), 0)::bigint n from stmt_line s join stmt h on h.id = s.stmt left join entry e on e.id = s.entry where h.account = $1 and h.day <= $2 and (s.entry is null or e.day > $2)", [gl, last.day]))!.n;
  const matched = await many(q, "select s.stmt, s.n, h.day, s.amount, s.ref, s.entry, s.how, h.reviewed_by from stmt_line s join stmt h on h.id = s.stmt where h.account = $1 and s.entry is not null order by h.day desc, s.n limit 30", [gl]);
  return { account: gl, statements, ours: ours.slice(0, 100), theirs: theirs.slice(0, 100), matched, proof: { day: last.day, balance, ourOpen: ourSum, theirOpen: theirSum, theirs: last.closing, difference: last.closing - (balance - ourSum + theirSum) } };
}
