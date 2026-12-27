// Quarterly reports, community lending proof, owner company reports, and moving from an old system.
import { addDays, ruleOn } from "@cb/engine";
import { fingerprint } from "../secrets.ts";
import type { Day } from "@cb/engine";
import { z } from "zod";
import { addTask, finishTask } from "../shared.ts";
import { BOSSES, date, def, id, LENDERS, longText, RuleError, text } from "../define.ts";
import { loadRules, many, one } from "../db.ts";
import type { Q } from "../db.ts";
import { area } from "../registry.ts";
import type { Tools } from "../registry.ts";
import { draftCsv, formFor, homePlaces, loanGroup, typedLoanTotals } from "./returns/form.ts";
import { draftOf, makeDraft, quarterRead, noteCheck, setTyped, signReport, xbrlOf } from "./returns/quarter.ts";
import { communityRead, INCOME_OPTIONS, isPlace, REVENUE_OPTIONS } from "./returns/community.ts";
import { EVENT_KINDS, eventLabel, ownerCompanyOnly, parentFill, parentRead, parentSend, parentSendEvent } from "./returns/parent.ts";
import { columnsOf, movingRead, parseCsv } from "./returns/moving.ts";

const incomeValues = INCOME_OPTIONS.map(([k]) => k) as [string, ...string[]], revenueValues = REVENUE_OPTIONS.map(([k]) => k) as [string, ...string[]];
const fileValues = ["customers", "accounts", "balances", "loans", "holds", "history", "daily"] as const;
const eventValues = EVENT_KINDS.map(([k]) => k) as [string, ...string[]];
const SEE = ["teller", "lender", "manager", "operations", "compliance", "auditor"] as const;
const BOARD = ["manager", "operations", "compliance", "auditor", "board"] as const;

/** True for a home loan, our part of a partner's home loan, or a home equity line. */
async function homePurpose(q: Q, loan: string): Promise<boolean> {
  const r = await one<{ purpose: string; line: boolean }>(q, "select purpose, false line from loan where id = $1 union all select purpose, false from bought where id = $1 union all select purpose, true from credit_line where id = $1 and kind = 'home'", [loan]);
  return !!r && (r.line || loanGroup(r.purpose) === "home");
}

export default area({
  id: "returns",
  tables: [
    ["quarter_report", "id"], ["quarter_typed", "id"], ["quarter_note", "id"], ["community_service", "id"], ["community_comment", "id"], ["community_income", "customer"], ["home_place", "id"],
    ["parent_event", "id"], ["parent_typed", "id"], ["parent_filed", "form, period"], ["moving_map", "file, theirs"], ["moving_run", "id"], ["moving_history", "run, account, day, memo"], ["moving_id", "kind, old"]
  ],
  sequences: ["quarter_report_id_seq", "quarter_typed_id_seq", "quarter_note_id_seq", "parent_typed_id_seq", "community_service_id_seq", "community_comment_id_seq", "parent_event_id_seq", "moving_run_id_seq"],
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
    "quarter.explain": def({
      title: "Explain a warning of the quarterly report", who: ["operations", "manager", "compliance"], input: z.strictObject({ report: z.number().int().positive(), check: text, code: z.number().int().min(1).max(8).optional(), explanation: z.string().trim().min(10, "Write the explanation in a sentence.").max(2000) }),
      run: async (c, x) => noteCheck(c, x.report, x.check, x.explanation, "explained", x.code ?? null),
    }),
    "quarter.pass": def({
      title: "Pass a failed check of the quarterly report by hand", who: BOSSES, input: z.strictObject({ report: z.number().int().positive(), check: text, reason: z.string().trim().min(10, "Write the reason in a sentence.").max(2000) }),
      second: () => "Passing a failed check by hand needs a second officer.",
      run: async (c, x) => noteCheck(c, x.report, x.check, x.reason, "passed"),
    }),
    "quarter.charter": def({
      title: "Record the kind of credit union charter", who: ["manager", "compliance", "admin"], input: z.strictObject({ charter: z.enum(["FCU", "FISCU", "NFICU"]), lowIncome: z.boolean().default(false) }),
      run: async (c, x) => {
        if (c.bank.cfg.kind !== "cu") throw new RuleError("Only a credit union has this kind of charter.");
        await c.q.query("insert into setting (key, value) values ('cu.charter', $1) on conflict (key) do update set value = excluded.value", [JSON.stringify(x)]);
        return x;
      },
    }),
    "quarter.cert": def({
      title: "Record the FDIC certificate number", who: ["manager", "compliance", "admin"], input: z.strictObject({ cert: z.number().int().min(1).max(999_999) }),
      run: async (c, x) => {
        if (c.bank.cfg.kind === "cu") throw new RuleError("A credit union has no FDIC certificate number.");
        await c.q.query("insert into setting (key, value) values ('fdic.cert', $1) on conflict (key) do update set value = excluded.value", [JSON.stringify(x.cert)]);
        return x;
      },
    }),
    "quarter.typed": def({
      title: "Type a line of the quarterly report", who: ["operations", "manager", "compliance"],
      input: z.strictObject({ period: date, code: text, value: z.union([z.number(), z.string().max(500)]) }),
      run: async (c, x) => setTyped(c, x.period, x.code.trim(), x.value),
    }),
    "home.place": def({
      title: "Write down if a home loan is first or junior", who: [...LENDERS, "operations"],
      input: z.strictObject({ loan: id, place: z.enum(["first", "junior"]) }),
      run: async (c, x) => {
        if (!(await homePurpose(c.q, x.loan))) throw new RuleError(`${x.loan} is not a home loan.`);
        await c.q.query("insert into home_place (id, place, day, made_by) values ($1,$2,$3,$4) on conflict (id) do update set place = excluded.place, day = excluded.day, made_by = excluded.made_by", [x.loan, x.place === "first" ? 1 : 2, c.day, c.staff]);
        return { loan: x.loan, place: x.place };
      },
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
        await parentSendEvent(c, x.event);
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
    t.read("returns/home-place/:id", [...SEE], async (b, _w, r) => {
      const loan = r.params["id"] ?? "", home = await homePurpose(b.pool, loan), place = home ? (await homePlaces(b.pool)).get(loan) : undefined;
      return { home, place: place === 1 ? "first" : place === 2 ? "junior" : null };
    });
    t.read("returns/quarter", [...BOARD], async (b, _w, r) => {
      const d = await t.today(b), x = await quarterRead(b.pool, b, d, r.query["period"] as Day | undefined);
      return {
        period: x.period, form: x.form, title: x.title, preview: x.preview, lastEnded: x.lastEnded, due: x.due, unit: x.unit, officialChecks: x.officialChecks, xbrl: x.xbrl, sendFormat: x.sendFormat, periods: x.periods,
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
    t.read("returns/quarter/:id/draft.xbrl", ["manager", "operations", "compliance", "auditor"], async (b, w, r, reply) => {
      const out = await xbrlOf(b.pool, t.skip(r.params["id"]));
      if (!out) t.need(undefined, "XBRL draft: the program has no FFIEC taxonomy for this report");
      await t.log(b, w.id, "took a quarterly draft file", r.params["id"]!);
      return reply.type("application/xml").header("content-disposition", `attachment; filename="quarterly-draft-${t.skip(r.params["id"])}-STAND-IN-RSSD.xbrl"`).send(out);
    });
    t.read("returns/community", [...SEE], async (b, w) => {
      const out = await communityRead(b.pool, b, await t.today(b)) as { small: { rows: object[] } };
      await t.hide(b, w, [out.small.rows, (x) => [x.id, x.customer], "owed original purpose"]);
      return out;
    });
    t.read("returns/parent", [...BOARD], async (b, w, r) => {
      // FR Y-6 shows the names of shareholders and insiders, so the look is written down.
      await t.log(b, w.id, "looked at a list", "owner company forms");
      return parentRead(b.pool, b, await t.today(b), r.query["period"]);
    });
    t.read("returns/moving", ["operations", "manager", "admin", "auditor", "compliance"], async (b, w) => movingRead(b.pool, b.id, await t.today(b), w.role === "admin"));
  },
  practice: {
    // Staff write down the place of the home loans that came without one. The nonprofit-owned bank leaves them for a visitor to do.
    end: async (k) => {
      if (k.b.cfg.kind === "npo") return;
      // The credit union types the loan splits that the books cannot know, for the quarter that ended during the run. All made up.
      const period = "2026-09-30";
      if (k.b.cfg.kind === "cu" && k.day > period) {
        const t = await typedLoanTotals(k.b.pool, k.b, k.day, period), fresh = Math.round(t.vehicle * 0.4);
        // Its kind of charter is made up too.
        await k.act("demo-compliance", "quarter.charter", { charter: "FISCU", lowIncome: false });
        // It works out money for bad loans the CECL way, so the official checks ask for the day it began.
        await k.act("demo-operations", "quarter.typed", { period, code: "NW0001", value: "2023-01-01" });
        for (const [code, cents] of [["385", fresh], ["370", t.vehicle - fresh], ["698C", t.other], ["718A5", 0]] as const) await k.act("demo-operations", "quarter.typed", { period, code, value: (cents / 100).toFixed(2) });
      }
      const known = await homePlaces(k.b.pool);
      const rows = await many<{ id: string; purpose: string }>(k.b.pool, "select id, purpose from loan where status = 'active' union all select id, purpose from bought where status = 'active' order by id");
      for (const [i, l] of rows.filter((r) => loanGroup(r.purpose) === "home" && !known.has(r.id)).entries()) await k.act("demo-lender", "home.place", { loan: l.id, place: i % 4 === 3 ? "junior" : "first" });
    },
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
