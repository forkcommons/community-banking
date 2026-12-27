// The books behind the day's work: more lines, unclear items, outside statements, bills, buildings, payroll, tax, month end and owners.
import { add, day as asDay, monthStart, RuleError } from "@cb/engine";
import { many } from "../db.ts";
import { BadRequest } from "../define.ts";
import type { Role } from "../define.ts";
import { area } from "../registry.ts";
import type { Report } from "../reports.ts";
import { billCommands, billProof, billsView, monthCosts } from "./books/bills.ts";
import { booksOn, DEPTS, lineCommands, MAIN, sumOf } from "./books/lines.ts";
import { matchCommands, matchView, OUTSIDE, pretendStatement } from "./books/match.ts";
import { practiceDay, practiceEnd, practiceStart } from "./books/practice.ts";
import { suspenseCommands, unclearBeforeClose, unclearList, unclearProof } from "./books/suspense.ts";
import { bookTax, budgetLines, dividendForms, endBookYear, monthView, yearCommands, yearProof } from "./books/year.ts";

const OFFICE_SEE: Role[] = ["operations", "manager", "compliance", "auditor"];
const real = (x: string): string => { try { return asDay(x); } catch { throw new BadRequest("That is not a real date."); } };

export default area({
  id: "books",
  commands: { ...lineCommands, ...suspenseCommands, ...matchCommands, ...billCommands, ...yearCommands },
  tables: [["gl_more", "code"], ["entry_dept", "entry"], ["unclear", "id"], ["unclear_note", "id"], ["stmt", "id"], ["stmt_line", "stmt, n"], ["vendor", "id"], ["bill", "id"], ["asset", "id"], ["payee_staff", "id"], ["payroll", "period"], ["pay_request", "id"], ["payrun_request", "id"],
    ["tax_loss", "year"], ["month_step", "month, step"], ["month_close", "month"], ["budget", "month, line"], ["past_year", "year"], ["dividend", "id"], ["dividend_payee", "dividend, customer"]],
  sequences: ["unclear_no", "unclear_note_id_seq", "stmt_id_seq", "vendor_no", "vendor_req_no", "pay_request_no", "payrun_request_no", "bill_no", "asset_no", "dividend_no"],
  secrets: { vendor: { account_secret: "account", new_secret: "new_account" } },
  reads: (t) => {
    t.read("book-lines", "all", async (b) => ({ depts: DEPTS, rows: (await many<{ code: string }>(b.pool, "select g.code, g.name, g.grp \"group\", g.by_hand, g.active, m.under, a.balance, exists (select 1 from line l where l.acct = a.id) used from gl g left join gl_more m on m.code = g.code left join acct a on a.id = g.code order by g.code")).map((r) => ({ ...r, main: MAIN.has(r.code) })) }));
    t.read("unclear", OFFICE_SEE.concat("teller"), async (b, w) => {
      const out = { items: await unclearList(b.pool, await t.today(b)), staff: await many(b.pool, "select id, name from staff where active and role <> 'system' order by id"), targets: await many(b.pool, "select code, name from gl where by_hand and active and code not in ('1400','2380') order by code") };
      await t.hide(b, w, [out.items, (x) => [x.about, x.id], "memo amount"]);
      return out;
    });
    t.read("match", OFFICE_SEE, async (b, _w, { query }) => {
      const account = Object.hasOwn(OUTSIDE, query["account"] ?? "") ? query["account"]! : "1005";
      return { ...(await matchView(b.pool, account)), outside: OUTSIDE, targets: await many(b.pool, "select code, name from gl where by_hand and active and code <> $1 order by code", [account]) };
    });
    t.read("match/pretend", ["operations", "manager"], async (b, _w, { query }) => pretendStatement(b.pool, Object.hasOwn(OUTSIDE, query["account"] ?? "") ? query["account"]! : "1005", await t.today(b)));
    t.read("bills", OFFICE_SEE, async (b) => ({ ...(await billsView(b.pool)), depts: DEPTS, lines: await many(b.pool, "select code, name from gl where grp = 'cost' and active and code <> '5300' order by code") }));
    t.read("month", OFFICE_SEE.concat("board"), async (b, _w, { query }) => monthView(b.pool, b.cfg.kind, await t.today(b), query["month"]));
    t.read("past", "all", async (b, _w, { query }) => {
      const days = (await many<{ day: string }>(b.pool, "select day from close_log order by day desc limit 800")).map((d) => d.day), day = query["day"] ? real(query["day"]) : days[0];
      if (!day) return { days, books: null, why: "No day is closed yet." };
      try {
        const books = await booksOn(b.pool, day, query["other"] ? real(query["other"]) : null);
        return { days, books, why: null, totals: (["asset", "debt", "equity", "income", "cost"] as const).map((g) => [g, sumOf(books.rows, g)]) };
      } catch (e) { if (e instanceof RuleError) return { days, books: null, why: e.message }; throw e; }
    });
  },
  reports: {
    "books-on-day": { title: "The books on a past day", nobody: "Totals for each line of the books.", run: async (q, _b, _from, to): Promise<Report> => {
      // The last closed day up to the chosen one.
      const d = (await many<{ day: string | null }>(q, "select max(day) as day from close_log where day <= $1", [to]))[0]!.day;
      if (!d) return { title: "The books on a past day", note: "No day is closed yet.", heads: ["Code", "Name", "$Amount"], rows: [] };
      return { title: `The books at the end of ${d}`, note: "These totals were saved when the day closed.", heads: ["Code", "Name", "$Amount"], rows: (await booksOn(q, d)).rows.map((r) => [r.code, r.name, r.amount]) };
    } },
    budget: { title: "Actual against budget", nobody: "Totals for each line of the books.", run: async (q, _b, from, to): Promise<Report> => ({ title: "Actual against budget", note: "The budget counts whole months. The actual numbers count the days that you chose.", heads: ["Code", "Line", "$Budget", "$Actual", "$Actual less budget"], rows: (await budgetLines(q, monthStart(from), to)).map((r) => [r.code, r.name, r.budget, r.actual, r.actual - r.budget]) }) },
    departments: { title: "Entries by department", nobody: "Totals of costs for each department.", run: async (q, _b, from, to): Promise<Report> => {
      const rows = await many<{ dept: string; code: string; name: string; amount: number }>(q, "select d.dept, g.code, g.name, sum(l.amount)::bigint amount from entry_dept d join entry e on e.id = d.entry join line l on l.entry = e.id join acct a on a.id = l.acct join gl g on g.code = a.gl where g.grp = 'cost' and e.day between $1 and $2 group by 1, 2, 3 order by 1, 2", [from, to]);
      return { title: "Costs by department", note: "Only entries and bills that have a department. It is a tag, not a second set of books.", heads: ["Department", "Code", "Line", "$Amount"], rows: [...rows.map((r) => [r.dept, r.code, r.name, r.amount]), ["All", "", "", add(rows.map((r) => r.amount))]] };
    } },
    "dividend-forms": { title: "Dividend tax forms (1099-DIV)", who: ["operations", "manager", "compliance", "auditor"], run: (q, bank, _from, to) => dividendForms(q, bank.cfg.kind, to) },
  },
  early: (c, n) => unclearBeforeClose(c, n.next),
  night: async (c, n) => {
    const out: Record<string, number> = {};
    if (n.monthEnd) {
      Object.assign(out, await monthCosts(c));
      out["incomeTax"] = await bookTax(c);
      const month = c.day.slice(0, 7);
      await c.q.query("insert into task (area, text, due, who, page, about, made) select 'books', $1, $2::date + 10, 'operations', 'month', $3, $2 where not exists (select 1 from task where area = 'books' and about = $3)", [`Month-end list for ${month}`, c.day, month]);
    }
    if (n.yearEnd) await endBookYear(c);
    return out;
  },
  proof: async (q) => [...(await unclearProof(q)), ...(await billProof(q)), ...(await yearProof(q))],
  todo: async (q, day) => {
    const n = async (sql: string, args: unknown[] = []): Promise<number> => (await many<{ n: number }>(q, sql, args))[0]!.n;
    const out: { text: string; page: string; bad?: boolean; who?: Role[] }[] = [];
    const add_ = (count: number, one: string, page: string, who: Role[], bad = false): void => { if (count) out.push({ text: `${one} (${count})`, page, who, bad }); };
    add_(await n("select count(*) n from stmt where reviewed_by is null"), "Outside statements wait for review", "match", ["manager", "operations"]);
    add_(await n("select count(*) n from vendor where not ok or new_secret is not null"), "Vendors wait for a second person", "bills", ["manager"]);
    add_(await n("select count(*) n from bill where paid is null and due <= $1", [day]), "Bills are due", "bills", ["operations", "manager"], true);
    add_(await n("select count(*) n from dividend where paid is null"), "A payment to owners is declared and not paid", "month", ["operations", "manager"]);
    return out;
  },
  practice: { start: practiceStart, day: practiceDay, end: practiceEnd },
});
