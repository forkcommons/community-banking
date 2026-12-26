// Complaints: how they came, who answers, by when, and what happened. The board sees them by month, without names.
import { addDays, RuleError } from "@cb/engine";
import { z } from "zod";
import { BOSSES, def, id, longText, text } from "../../define.ts";
import type { Role } from "../../define.ts";
import { many, one } from "../../db.ts";
import type { Q } from "../../db.ts";
import type { Ctx } from "../../ledger.ts";
import { addTask, finishTask } from "../../shared.ts";
import type { Report } from "../../reports.ts";
import { by, langOf, next, num, write } from "./core.ts";

export const ABOUT = ["account", "loan", "card", "payment", "fee", "staff", "other"] as const;
const WRITERS: Role[] = ["teller", "lender", "manager", "operations", "compliance"], HANDLERS: Role[] = ["manager", "operations", "compliance"];
const complaintId = z.string().regex(/^Q-\d{4,10}$/, "A complaint number looks like Q-0001.");
interface Row { id: string; customer: string | null; name: string; due: string; longest: string; closed: string | null }
async function open(c: Ctx, cid: string): Promise<Row> {
  const r = await one<Row>(c.q, "select * from complaint where id = $1 for update", [cid]);
  if (!r) throw new RuleError(`There is no complaint ${cid}.`);
  if (r.closed) throw new RuleError("This complaint is closed already.");
  return r;
}
const staffOk = async (c: Ctx, who: string): Promise<void> => { if (!(await one(c.q, "select 1 from staff where id = $1 and active and role <> 'system'", [who]))) throw new RuleError(`There is no staff member ${who}.`); };
const task = (c: Ctx, cid: string, due: string): Promise<void> => addTask(c, { area: "letters", text: "Answer a complaint", due, who: "compliance", page: "complaints", about: cid });

export const complaintCommands = {
  "complaint.add": def({
    title: "Write down a complaint", who: WRITERS,
    input: z.strictObject({ customer: id.optional(), name: text.optional(), how: z.enum(["person", "phone", "writing", "online", "regulator"]), about: z.enum(ABOUT), what: longText, owner: text.optional(), fair: z.boolean().default(false), fairWhy: text.optional(), note: z.number().int().positive().optional() }),
    run: async (c, x) => {
      const who = x.customer ? await one<{ name: string }>(c.q, "select name from customer where id = $1", [x.customer]) : undefined;
      if (x.customer && !who) throw new RuleError(`There is no customer ${x.customer}.`);
      const name = who?.name ?? x.name;
      if (!name) throw new RuleError("Give the customer number, or the name of the person.");
      if (x.owner) await staffOk(c, x.owner);
      // The complaint note that this entry is about, so that the two count once: the one named, or else one of the same person from today.
      const free = "n.kind = 'complaint' and n.customer = $1 and not exists (select 1 from complaint q where q.note = n.id)";
      const note = !x.customer ? null : x.note !== undefined
        ? (await one<{ id: number }>(c.q, `select n.id from cust_note n where ${free} and n.id = $2`, [x.customer, x.note]))?.id
        : (await one<{ id: number }>(c.q, `select n.id from cust_note n where ${free} and n.day = $2 order by n.id limit 1`, [x.customer, c.day]))?.id ?? null;
      if (x.note !== undefined && !note) throw new RuleError("That is not a complaint note of this customer, or it is in the log already.");
      const cid = `Q-${String(await next(c.q, "complaint_no")).padStart(4, "0")}`, due = addDays(c.day, await num(c, "complaint-days")), longest = addDays(c.day, await num(c, "complaint-long"));
      await c.q.query("insert into complaint (id, customer, name, day, how, about, what, owner, due, longest, fair, fair_why, made_by, note) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)", [cid, x.customer ?? null, name, c.day, x.how, x.about, x.what, x.owner ?? by(c), due, longest, x.fair, x.fairWhy ?? null, by(c), note]);
      await task(c, cid, due);
      return { complaint: cid, due };
    },
  }),
  "complaint.assign": def({
    title: "Give a complaint to a person", who: HANDLERS, input: z.strictObject({ complaint: complaintId, owner: text }),
    run: async (c, x) => { await open(c, x.complaint); await staffOk(c, x.owner); await c.q.query("update complaint set owner = $2 where id = $1", [x.complaint, x.owner]); return { complaint: x.complaint }; },
  }),
  "complaint.longer": def({
    title: "Say that a complaint needs more time", who: HANDLERS, input: z.strictObject({ complaint: complaintId, why: text }),
    run: async (c, x) => {
      const r = await open(c, x.complaint);
      if (r.due === r.longest) throw new RuleError("This complaint has the longest time already.");
      await c.q.query("update complaint set due = longest, longer_why = $2 where id = $1", [r.id, x.why]);
      await finishTask(c, "letters", r.id); await task(c, r.id, r.longest);
      if (r.customer) { const lang = await langOf(c.q, r.customer), es = lang === "es";
        await write(c, { customer: r.customer, kind: "complaint-longer", about: r.id, title: es ? "Seguimos trabajando en su queja" : "We are still working on your complaint", body: es ? [`Sobre su queja ${r.id}: necesitamos más tiempo. ${x.why}`, `Responderemos a más tardar el ${r.longest}.`] : [`About your complaint ${r.id}: we need more time. ${x.why}`, `We will answer by ${r.longest}.`] }, lang); }
      return { complaint: r.id, due: r.longest };
    },
  }),
  "complaint.fair": def({
    title: "Mark a complaint about fair treatment", who: [...BOSSES, "compliance"], input: z.strictObject({ complaint: complaintId, fair: z.boolean(), why: text }),
    run: async (c, x) => {
      if (!(await c.q.query("update complaint set fair = $2, fair_why = $3 where id = $1", [x.complaint, x.fair, x.why])).rowCount) throw new RuleError(`There is no complaint ${x.complaint}.`);
      return { complaint: x.complaint };
    },
  }),
  "complaint.close": def({
    title: "Answer and close a complaint", who: HANDLERS, input: z.strictObject({ complaint: complaintId, outcome: z.enum(["agreed", "partly", "not agreed"]), answer: longText }),
    run: async (c, x) => {
      const r = await open(c, x.complaint);
      await c.q.query("update complaint set closed = $2, outcome = $3, answer = $4 where id = $1", [r.id, c.day, x.outcome, x.answer]);
      await finishTask(c, "letters", r.id);
      const lang = r.customer ? await langOf(c.q, r.customer) : "en", es = lang === "es";
      const letter = r.customer ? await write(c, { customer: r.customer, kind: "complaint-answer", about: r.id, title: es ? "Nuestra respuesta a su queja" : "Our answer to your complaint", body: es ? [`Sobre su queja ${r.id}:`, x.answer] : [`About your complaint ${r.id}:`, x.answer] }, lang) : null;
      return { complaint: r.id, letter };
    },
  }),
};

/** Patterns for the board: complaints by month and by what they are about. No names. */
export async function complaintReport(q: Q, day: string): Promise<Report> {
  const rows = await many<{ month: string; about: string; n: number; fair: number; open: number; late: number; agreed: number }>(q, `select to_char(day, 'YYYY-MM') "month", about, count(*) n, count(*) filter (where fair) fair, count(*) filter (where closed is null) "open",
    count(*) filter (where coalesce(closed, $1::date) > due) late, count(*) filter (where outcome in ('agreed','partly')) agreed from complaint group by 1, 2 order by 1 desc, 3 desc, 2`, [day]);
  return { title: "Complaints by month", note: "Each line counts the complaints of one month about one thing. Late means answered after the answer day, or still open after it.", heads: ["Month", "About", "Complaints", "Fair treatment", "Still open", "Late", "Customer was right, all or part"], rows: rows.map((r) => [r.month, r.about, r.n, r.fair, r.open, r.late, r.agreed]) };
}
