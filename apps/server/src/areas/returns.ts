// Quarterly reports, community lending proof, owner company reports, and moving from an old system.
import { addDays, ruleOn } from "@cb/engine";
import { fingerprint } from "../secrets.ts";
import type { Day } from "@cb/engine";
import { z } from "zod";
import { addTask, finishTask } from "../shared.ts";
import { BOSSES, date, def, id, longText, RuleError, text } from "../define.ts";
import { loadRules, many, one } from "../db.ts";
import { area } from "../registry.ts";
import type { Tools } from "../registry.ts";
import { draftCsv, formFor } from "./returns/form.ts";
import { draftOf, makeDraft, quarterRead, setTyped, signReport } from "./returns/quarter.ts";
import { communityRead, INCOME_OPTIONS, isPlace, REVENUE_OPTIONS } from "./returns/community.ts";
import { EVENT_KINDS, eventLabel, ownerCompanyOnly, parentFill, parentRead, parentSend } from "./returns/parent.ts";
import { columnsOf, movingRead, parseCsv } from "./returns/moving.ts";

const incomeValues = INCOME_OPTIONS.map(([k]) => k) as [string, ...string[]], revenueValues = REVENUE_OPTIONS.map(([k]) => k) as [string, ...string[]];
const fileValues = ["customers", "accounts", "balances", "loans", "holds", "history", "daily"] as const;
const eventValues = EVENT_KINDS.map(([k]) => k) as [string, ...string[]];
const SEE = ["teller", "lender", "manager", "operations", "compliance", "auditor"] as const;
const BOARD = ["manager", "operations", "compliance", "auditor", "board"] as const;

export default area({
  id: "returns",
  tables: [
    ["quarter_report", "id"], ["quarter_typed", "id"], ["community_service", "id"], ["community_comment", "id"], ["community_income", "customer"],
    ["parent_event", "id"], ["parent_typed", "id"], ["parent_filed", "form, period"], ["moving_map", "file, theirs"], ["moving_run", "id"], ["moving_history", "run, account, day, memo"], ["moving_id", "kind, old"]
  ],
  sequences: ["quarter_report_id_seq", "quarter_typed_id_seq", "parent_typed_id_seq", "community_service_id_seq", "community_comment_id_seq", "parent_event_id_seq", "moving_run_id_seq"],
  commands: {
    "quarter.make": def({
      title: "Make the quarterly report draft", who: ["operations", "manager", "compliance"],
      input: z.strictObject({ period: date }),
      run: async (c, x) => makeDraft(c, x.period),
    }),
    "quarter.sign": def({
      title: "Sign the quarterly report", who: BOSSES, input: z.strictObject({ report: z.number().int().positive(), fingerprint: text }),
      second: () => "Signing a quarterly report needs a second person.",
      run: async (c, x) => signReport(c, x.report, x.fingerprint),
    }),
    "quarter.typed": def({
      title: "Type a line of the quarterly report", who: ["operations", "manager", "compliance"],
      input: z.strictObject({ period: date, code: text, value: z.union([z.number(), z.string().max(500)]) }),
      run: async (c, x) => setTyped(c, x.period, x.code.trim(), x.value),
    }),
    "community.income": def({
      title: "Set a borrower's income level", who: ["teller", "lender", "manager", "operations", "compliance"],
      input: z.strictObject({ customer: id, income: z.enum(incomeValues), revenue: z.enum(revenueValues).default("unknown") }),
      run: async (c, x) => {
        if (!(await one(c.q, "select 1 from customer where id = $1", [x.customer]))) throw new RuleError(`There is no customer ${x.customer}.`);
        await c.q.query("insert into community_income (customer, income, revenue, set_by, set_day) values ($1,$2,$3,$4,$5) on conflict (customer) do update set income = excluded.income, revenue = excluded.revenue, set_by = excluded.set_by, set_day = excluded.set_day", [x.customer, x.income, x.revenue, c.staff, c.day]);
        return { customer: x.customer };
      },
    }),
    "community.service": def({
      title: "Add a community service", who: ["teller", "lender", "manager", "operations"],
      input: z.strictObject({ kind: z.enum(["branch", "class", "counseling", "volunteer", "other"]), name: text, place: text, note: text.optional() }),
      run: async (c, x) => {
        if (!isPlace(x.place)) throw new RuleError("Choose a place from the made-up map, or outside.");
        const r = await one<{ id: number }>(c.q, "insert into community_service (kind, name, place, day, note, made_by) values ($1,$2,$3,$4,$5,$6) returning id", [x.kind, x.name, x.place, c.day, x.note ?? null, c.staff]);
        return { service: r!.id };
      },
    }),
    "community.comment": def({
      title: "Add a public comment", who: ["teller", "lender", "manager", "operations", "compliance"],
      input: z.strictObject({ who: text, text: longText, about: text.optional() }),
      run: async (c, x) => {
        const r = await one<{ id: number }>(c.q, "insert into community_comment (day, who, text, about, made_by) values ($1,$2,$3,$4,$5) returning id", [c.day, x.who, x.text, x.about ?? null, c.staff]);
        return { comment: r!.id };
      },
    }),
    "community.answer": def({
      title: "Answer a public comment", who: ["operations", "manager", "compliance"],
      input: z.strictObject({ comment: z.number().int().positive(), answer: longText }),
      run: async (c, x) => {
        const r = await c.q.query("update community_comment set answer = $2, answered = $3, answered_by = $4 where id = $1 and answer is null", [x.comment, x.answer, c.day, c.staff]);
        if (!r.rowCount) throw new RuleError("There is no such comment, or it has an answer already.");
        return { comment: x.comment };
      },
    }),
    "parent.event": def({
      title: "Record a change in the owner company", who: ["operations", "manager", "compliance"],
      input: z.strictObject({ kind: z.enum(eventValues), name: text, day: date, note: text.optional() }),
      run: async (c, x) => {
        ownerCompanyOnly(c.bank);
        if (x.day > c.day) throw new RuleError("An event can only be recorded on or before the bank day.");
        const rule = ruleOn(await loadRules(c.q, c.bank.cfg.kind), "y10-days", c.bank.cfg.kind, c.day);
        if (!rule) throw new RuleError("This institution has no FR Y-10 clock.");
        const due = addDays(x.day, Number(rule.value));
        const r = await one<{ id: number }>(c.q, "insert into parent_event (kind, name, day, due, note, made_day, made_by) values ($1,$2,$3,$4,$5,$6,$7) returning id", [x.kind, x.name, x.day, due, x.note ?? null, c.day, c.staff]);
        await addTask(c, { area: "returns", text: `File FR Y-10: ${eventLabel(x.kind)}`, due, who: "compliance", page: "parent", about: `parent-event-${r!.id}` });
        return { event: r!.id, due };
      },
    }),
    "parent.filed": def({
      title: "Mark the FR Y-10 as sent", who: ["operations", "manager", "compliance"],
      input: z.strictObject({ event: z.number().int().positive() }),
      run: async (c, x) => {
        ownerCompanyOnly(c.bank);
        const r = await c.q.query("update parent_event set filed = $2, filed_by = $3 where id = $1 and filed is null", [x.event, c.day, c.staff]);
        if (!r.rowCount) throw new RuleError("There is no such event, or it was marked as sent already.");
        await finishTask(c, "returns", `parent-event-${x.event}`);
        return { event: x.event, filed: true };
      },
    }),
    "parent.fill": def({
      title: "Fill the owner company form", who: ["operations", "manager", "compliance"],
      input: z.strictObject({ form: z.enum(["Y-6", "Y-9SP", "Y-10"]), period: text, values: z.record(z.string(), z.string().trim().max(5000)) }),
      // The values hold names and addresses of owners. The log outside the database gets the item names and a fingerprint.
      outside: (x) => ({ form: x.form, period: x.period, items: Object.keys(x.values), fingerprint: fingerprint(JSON.stringify(x.values)) }),
      run: async (c, x) => parentFill(c, x.form, x.period, x.values),
    }),
    "parent.send": def({
      title: "Mark an owner company paper as filed", who: ["operations", "manager", "compliance"],
      input: z.strictObject({ form: z.enum(["Y-6", "Y-9SP"]), period: date }),
      run: async (c, x) => parentSend(c, x.form, x.period),
    }),
    "moving.map": def({
      title: "Set a column name from the old system", who: ["operations", "manager", "admin"],
      input: z.strictObject({ file: z.enum(fileValues), theirs: text, ours: text }),
      run: async (c, x) => {
        if (!columnsOf(x.file).includes(x.ours)) throw new RuleError(`Our name for this file is one of: ${columnsOf(x.file).join(", ")}.`);
        await c.q.query("delete from moving_map where file = $1 and ours = $2 and theirs <> $3", [x.file, x.ours, x.theirs]);
        await c.q.query("insert into moving_map (file, theirs, ours) values ($1,$2,$3) on conflict (file, theirs) do update set ours = excluded.ours", [x.file, x.theirs, x.ours]);
        return { file: x.file, theirs: x.theirs, ours: x.ours };
      },
    }),
  },
  reads: (t: Tools) => {
    t.read("returns/quarter", [...BOARD], async (b, _w, r) => {
      const d = await t.today(b), x = await quarterRead(b.pool, b, d, r.query["period"] as Day | undefined);
      return {
        period: x.period, form: x.form, title: x.title, preview: x.preview, lastEnded: x.lastEnded, due: x.due, unit: x.unit, officialChecks: x.officialChecks, sendFormat: x.sendFormat, periods: x.periods,
        versions: x.versions, report: x.report, saved: x.saved, id: x.id, signed_by: x.signed_by, signed_day: x.signed_day, second_by: x.second_by, amends: x.amends, fingerprint: x.fingerprint,
        formTitle: formFor(b.cfg.kind) === "5300" ? "NCUA 5300" : "FFIEC 051"
      };
    });
    t.read("returns/quarter/:id/draft.csv", ["manager", "operations", "compliance", "auditor"], async (b, w, r, reply) => {
      const csv = await draftOf(b.pool, t.skip(r.params["id"]));
      if (!csv) t.need(undefined, "quarterly report");
      await t.log(b, w.id, "took a quarterly draft file", r.params["id"]!);
      return reply.type("text/csv").header("content-disposition", `attachment; filename="quarterly-draft-${t.skip(r.params["id"])}.csv"`).send(csv);
    });
    t.read("returns/community", [...SEE], async (b) => communityRead(b.pool, b, await t.today(b)));
    t.read("returns/parent", [...BOARD], async (b, _w, r) => parentRead(b.pool, b, await t.today(b), r.query["period"]));
    t.read("returns/moving", ["operations", "manager", "admin", "auditor", "compliance"], async (b, w) => movingRead(b.pool, b.id, await t.today(b), w.role === "admin"));
  },
  practice: {
    start: async (k) => {
      if (k.b.cfg.kind === "city") return;
      await k.act("demo-operations", "community.service", { kind: "class", name: "First-time home buyer class", place: "school", note: "Saturday morning, free." });
      await k.act("demo-operations", "community.service", { kind: "counseling", name: "Small business advice desk", place: "main", note: "Two hours each week." });
      const biz = await many<{ id: string }>(k.b.pool, "select id from customer where kind = 'business' order by id limit 3");
      const revs = ["under250k", "250k_to_1m", "over1m"] as const;
      for (const [i, b] of biz.entries()) await k.act("demo-lender", "community.income", { customer: b.id, income: "unknown", revenue: revs[i] ?? "under250k" });
      await k.act("demo-teller", "community.comment", { who: "School Hill Neighbors", text: "We need small loans for home repairs on School Hill.", about: "Home repair loans" });
      if (k.b.cfg.kind === "bank" || k.b.cfg.kind === "npo") await k.act("demo-compliance", "parent.event", { kind: "domestic-branch", name: "Main office service hours changed", day: k.day, note: "A made-up example of a change that needs FR Y-10." });
    }
  }
});
export { parseCsv, draftCsv };
