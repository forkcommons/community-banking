// Loan plans: rates that move, credit lines, shared loans after the start, building loans and government loans.
import { addDays, daysLate, lineDaysLate, lineFree, lineInterest, linePayoff, planDates } from "@cb/engine";
import type { Role } from "../define.ts";
import { many, one } from "../db.ts";
import { area } from "../registry.ts";
import { buildCommands } from "./plans/build.ts";
import { govCommands, nightOnGov } from "./plans/gov.ts";
import type { GovRow, ReportLine } from "./plans/gov.ts";
import { HOME_REASONS, KIND_WORD, LINE, lineCommands, nightOnLines, proveLines, statementOf } from "./plans/lines.ts";
import type { LineRow } from "./plans/lines.ts";
import { partnerCommands } from "./plans/partners.ts";
import { practice } from "./plans/practice.ts";
import { floatOf, nightOnRates, openFloats, rateCommands } from "./plans/rates.ts";

const SEE: Role[] = ["teller", "lender", "manager", "operations", "compliance", "auditor"];
const lineLine = (l: LineRow): object => { const s = l.state; return { id: l.id, customer: l.customer, borrower: l.borrower, kind: KIND_WORD[l.kind], purpose: l.purpose, status: l.status, limit: s?.limit ?? l.terms.limit, used: s?.principal ?? 0, rate: s?.rate ?? l.terms.rate, daysLate: s ? lineDaysLate(s) : 0, frozen: s?.frozen ?? false, stopped: s?.stopped ?? false }; };

export default area({
  id: "plans",
  commands: { ...lineCommands, ...rateCommands, ...partnerCommands, ...buildCommands, ...govCommands },
  tables: [["rate_index", "id"], ["index_value", "idx, day"], ["loan_float", "loan"], ["credit_line", "id"], ["line_event", "line, n"], ["line_service", "line"], ["line_right", "line, n"], ["line_right_notice", "letter"], ["build_item", "loan, n"], ["build_check", "loan, n"], ["outside_lender", "name"], ["outside_payment", "id"], ["rate_ask", "id"], ["rate_offer", "id"], ["gov_loan", "loan"], ["gov_report", "month, loan"]],
  sequences: ["line_no", "index_no", "rate_offer_no", "outside_payment_id_seq", "rate_ask_id_seq"],
  secrets: { outside_lender: { account_secret: "account_number" } },
  fixed: ["line_event"],
  night: async (c, n) => {
    const lateLines = await nightOnLines(c, n.next), rateChanges = await nightOnRates(c);
    await nightOnGov(c, c.day);
    return { lateLines, rateChanges };
  },
  proof: proveLines,
  reads: (t) => {
    t.read("lines", SEE, async (b, w, { query }) => {
      const rows = await many<LineRow>(b.pool, `${LINE} where (c.name ilike $1 or l.id ilike $1)
        and ($3 = '' or lower(l.id) = lower($3) or not (l.customer = any($2) or exists (select 1 from app_party p where p.loan = l.id and p.customer = any($2)))) order by l.status = 'asked' desc, l.id limit 200`, [t.like(query["find"]), await t.hidden(b, w), (query["find"] ?? "").trim()]);
      const out = { rows: rows.map(lineLine), indexes: await many(b.pool, "select id, name from rate_index order by id") };
      await t.hide(b, w, [out.rows, (x) => [x.id, x.customer], "borrower purpose limit used rate"]);
      return out;
    });
    t.read("lines/:id", SEE, async (b, w, { params, query }) => {
      const l = t.need(await one<LineRow>(b.pool, `${LINE} where l.id = $1`, [params["id"]]), "credit line"), s = l.state;
      await t.staffGate(b, w, [l.customer, ...(await many<{ customer: string }>(b.pool, "select customer from app_party where loan = $1", [l.id])).map((x) => x.customer)], query, `credit line ${l.id}`);
      await t.log(b, w.id, "looked at a credit line", l.id);
      const events = await many(b.pool, "select n, day, type, data, entry from line_event where line = $1 order by n desc limit 100", [l.id]);
      const month = query["month"] ?? (s ? addDays(`${s.day.slice(0, 7)}-01`, -1).slice(0, 7) : "");
      const statement = s && /^\d{4}-(0[1-9]|1[0-2])$/.test(month) && `${month}-31` >= l.terms.start ? await statementOf(b.pool, l, month) : null;
      // The numbers the decider sees. A teller sees none, as on a loan.
      const numbers = l.kind === "home" && w.role !== "teller" ? await one(b.pool, `select income, debts, value, house_debt "houseDebt", payment, ours, dti::text, day, (100.0 * ((terms->>'limit')::numeric + house_debt) / value)::numeric(10,2)::text cltv from line_file f join credit_line c on c.id = f.line where f.line = $1`, [l.id]) : null;
      return { ...lineLine(l), coBorrower: !!(await one(b.pool, "select 1 from app_party where loan = $1 and role = 'co'", [l.id])), numbers: numbers ?? null, terms: l.terms, checks: l.checks, deposit: l.deposit, follows: l.idx, margin: l.margin, maxRate: l.max_rate, askedBy: l.asked_by, events, statement,
        interest: s ? lineInterest(s) : 0, fees: s?.fees ?? 0, payoff: s ? linePayoff(s) : 0, free: s ? lineFree(l.terms, s) : 0,
        bills: (s?.owed ?? []).filter((o) => o.amount > o.paid).map((o) => ({ due: o.due, amount: o.amount - o.paid })), reasons: l.kind === "home" ? HOME_REASONS : null };
    });
    t.read("rates", SEE, async (b, w) => {
      const indexes = await many(b.pool, "select i.id, i.name, i.source, v.value, v.day from rate_index i left join lateral (select value, day from index_value where idx = i.id order by day desc limit 1) v on true order by i.id");
      const floats = (await openFloats(b.pool)).map((f) => ({ loan: f.loan, borrower: f.borrower, rate: f.state?.rate ?? f.terms.rate, idx: f.idx, margin: f.margin, nextChange: f.next_change, every: f.every, pending: f.pending?.rate ?? null }));
      const out = { indexes, floats, offers: await many(b.pool, "select o.* from rate_offer o order by o.id desc limit 50"), outside: await many(b.pool, "select name, routing, account_last4 from outside_lender order by name"),
        reports: await many(b.pool, "select month, count(*) loans, sum(fee)::bigint fee, min(sent) sent from gov_report group by month order by month desc limit 12") };
      await t.hide(b, w, [out.floats, (x) => [x.loan], "borrower rate margin nextChange pending"], [out.offers, (x) => [x.loan, x.id], "rate"]);
      return out;
    });
    t.read("plans/loan/:id", SEE, async (b, w, { params, query }) => {
      const l = t.need(await one<{ id: string; customer: string; status: string; terms: import("@cb/engine").LoanTerms; state: import("@cb/engine").LoanState | null; weights: number[] }>(b.pool, "select l.id, l.customer, l.status, l.terms, l.state || jsonb_build_object('owed', l.owed) state, l.weights from loan l where l.id = $1", [params["id"]]), "loan");
      await t.staffGate(b, w, [l.customer], query, `loan plan ${l.id}`);
      await t.log(b, w.id, "looked at a loan plan", l.id);
      const s = l.state;
      return { status: l.status, plan: l.terms.plan ?? null, amount: l.terms.principal, dates: l.terms.plan ? planDates(l.terms).slice(0, 12) : [], lent: s?.lent ?? 0, daysLate: s ? daysLate(s) : 0, shared: l.weights.length > 1,
        items: await many(b.pool, "select n, what, budget, done, drawn from build_item where loan = $1 order by n", [l.id]), checks: await many(b.pool, "select n, day, staff, note from build_check where loan = $1 order by n desc", [l.id]),
        float: (await floatOf(b.pool, l.id)) ?? null, gov: (await one<GovRow>(b.pool, "select * from gov_loan where loan = $1", [l.id])) ?? null,
        sale: await many(b.pool, "select lender, amount, status, paid_over from loan_part where loan = $1 order by n", [l.id]), asks: await many(b.pool, "select lender, rate, answer, day, closed from rate_ask where loan = $1 order by id desc limit 10", [l.id]) };
    });
  },
  reports: {
    "sba-1502": { title: "Government loans (SBA form 1502)", run: async (q, _bank, from, to) => {
      const rows = await many<{ month: string; data: ReportLine }>(q, "select month, data from gov_report where month between $1 and $2 order by month desc, loan", [from.slice(0, 7), to.slice(0, 7)]);
      return { own: { of: rows.map((r) => [r.data.lender]), blank: "3 4 5 6 7 8 9 10 11 12 13 14 15" }, title: "Government loans, the columns of SBA form 1502", note: "A draft with the columns of the form. Money columns are the promised part. Status 5 is being collected, 6 paid in full, 9 not paid out yet. Farm loans use the same list. Nothing is sent to any government.", heads: ["Month", "SBA number", "Our loan", "Next due", "Status", "$Paid out in month", "$Not paid out yet", "Rate", "$Interest", "$Principal", "$Fee", "From", "To", "Days", "Calendar", "$Still owed"],
        rows: rows.map(({ month, data: d }) => [month, d.gp, d.lender, d.nextDue, d.status, d.disbursed, d.undisbursed, d.rate, d.interest, d.principal, d.fee, d.from, d.to, d.days, d.basis, d.closing]) };
    } },
  },
  todo: async (q) => {
    const n = await one<{ lines: number; offers: number; sales: number }>(q, "select (select count(*) from credit_line where status = 'asked') lines, (select count(*) from rate_offer where answer is null) offers, (select count(*) from loan_part p join loan l on l.id = p.loan where l.status = 'active' and jsonb_array_length(l.weights) = 1 and p.status <> 'declined') sales");
    return [
      ...(n!.lines ? [{ text: `${n!.lines} credit line${n!.lines > 1 ? "s wait" : " waits"} for a yes`, page: "lines", who: ["manager", "auditor"] as Role[] }] : []),
      ...(n!.offers ? [{ text: "A partner asks for a new rate", page: "rates", who: ["manager", "auditor"] as Role[] }] : []),
      ...(n!.sales ? [{ text: "A sale of a part of a loan is not finished", page: "loans", who: ["lender", "manager", "auditor"] as Role[] }] : []),
    ];
  },
  practice,
});
