// Statements and draft reports. They only read. Every number comes from the ledger.
import { add, addDays, CHART, daysLate, GL, interestDue, payoff, ruleOn, sign, yearOf } from "@cb/engine";
import type { Cents, Day, LoanState } from "@cb/engine";
import { loadRules, many, one } from "./db.ts";
import type { Bank, Q } from "./db.ts";
import type { Role } from "./define.ts";
import { overdrawn, totals, trial } from "./ledger.ts";

/** `own` says whose record each row is (in the order of the rows), and which columns to hide from a teller or lender when it is a colleague's. */
export interface Report { title: string; note: string; heads: string[]; rows: (string | number | null)[][]; own?: { of: string[][]; blank: string } }
/** Names of money columns start with "$". Their numbers are in cents. */
/** `who` is for reports that show customers. */
const NAMES: Role[] = ["manager", "operations", "compliance", "auditor"];
/** Interest paid to each person in a year, for those who get a form. `also` are people who get one at any amount. */
export async function interestFor(q: Q, bank: Bank, year: number, also: string[] = []): Promise<{ id: string; name: string; last4: string | null; amount: Cents }[]> {
  const min = Number(ruleOn(await loadRules(q, bank.cfg.kind), "tax-form", bank.cfg.kind, `${year}-12-31`)?.value ?? 1000);
  return many(q, "select c.id, c.name, c.tax_last4 last4, sum(p.amount)::bigint amount from interest_paid p join deposit d on d.id = p.deposit join customer c on c.id = d.customer where p.year = $1 and c.kind = 'person' group by c.id having sum(p.amount) >= $2 or c.id = any($3) order by c.id", [year, min, also]);
}
export const REPORTS: Record<string, { title: string; who?: Role[]; nobody?: string; run: (q: Q, bank: Bank, from: Day, to: Day) => Promise<Report> }> = {
  "trial-balance": { title: "All lines of the books", nobody: "Totals for each line of the books.", run: async (q) => {
    const t = await trial(q), gl = await many<{ code: string; name: string }>(q, "select code, name from gl order by code");
    return { title: "All lines of the books", note: "The plus side and the minus side must be equal.", heads: ["Code", "Name", "$Plus side", "$Minus side"], rows: gl.map((a) => { const v = t.get(a.code) ?? 0; return [a.code, a.name, v > 0 ? v : 0, v < 0 ? -v : 0]; }) };
  } },
  "call-report": { title: "Draft of the quarterly report", nobody: "Totals of the whole institution.", run: async (q, bank) => {
    const t = await trial(q), over = await overdrawn(q), s = totals(t, over), v = (c: string): Cents => t.get(c) ?? 0, cu = bank.cfg.kind === "cu", tax = v(GL.coTax);
    const loans = await many<{ state: LoanState; weights: number[]; own: Cents }>(q, "select l.state || jsonb_build_object('owed', l.owed) state, l.weights from loan l where status = 'active'");
    const late = (a: number, b: number): Cents => add(loans.filter((l) => { const n = daysLate(l.state); return n >= a && n <= b; }).map((l) => Math.round((l.state.principal * l.weights[0]!) / add(l.weights))));
    return { title: `Draft of the ${cu ? "NCUA 5300 report" : "bank Call Report"}`, note: "This is a draft with the main lines only. The real form has many more lines. The form numbers are not in it yet.", heads: ["Line", "$Amount"], rows: [
      ["Cash", v("1000")], ["Money at the Federal Reserve and other banks", v("1005") + v("1006") + v("1008")], ["US government bonds", v("1100")], ["Local government bonds", v("1110")], ["Loans that we own", s.loans], ["Of these loans: accounts below zero", over], ["Set aside for bad loans", v("1290")], ["All assets", s.assets],
      [cu ? "Shares and deposits" : "Deposits", s.deposits], [cu ? "Net worth" : "Owners' money", s.ownersMoney], ["Income this year", s.income], ["Costs this year, before tax", s.costs - tax], ["Income tax this year", tax], ["Result this year, before tax", s.result + tax],
      ["Loans 30 to 89 days late", late(30, 89)], ["Loans 90 days late or more", late(90, 99999)],
    ] };
  } },
  "late-loans": { title: "Late loans", who: [...NAMES, "lender"], run: async (q) => {
    const rows = await many<{ id: string; borrower: string; state: LoanState }>(q, "select l.id, c.name borrower, l.state || jsonb_build_object('owed', l.owed) state from loan l join customer c on c.id = l.customer where l.status = 'active' order by l.id");
    return { title: "Late loans", note: "A loan stops counting its interest as income when it is 90 days late.", own: { of: rows.map((r) => [r.id]), blank: "1 3 4 5" }, heads: ["Loan", "Borrower", "Days late", "$Full payoff", "$Unpaid interest", "$Late fees", "Interest counts"], rows: rows.map((l) => ({ l, n: daysLate(l.state) })).filter((x) => x.n > 0).sort((a, b) => b.n - a.n).map(({ l, n }) => [l.id, l.borrower, n, payoff(l.state), interestDue(l.state), l.state.fees, l.state.stopped ? "No" : "Yes"]) };
  } },
  "large-cash": { title: "Large cash", who: NAMES, run: async (q, bank, from, to) => {
    const rules = await loadRules(q, bank.cfg.kind), rows: Report["rows"] = [];
    const cash = await many<{ day: Day; id: string | null; name: string; way: string; amount: Cents }>(q, `select e.day, c.id as id, coalesce(c.name, bc.buyer_name) as name, case when l.amount > 0 then 'Cash in' else 'Cash out' end way, sum(abs(l.amount))::bigint amount
      from entry e join line l on l.entry = e.id join acct a on a.id = l.acct and a.gl = '1000'
        left join bank_check bc on bc.sale_entry = e.id or bc.void_entry = e.id
        left join deposit dp on dp.id = (select l2.acct from line l2 where l2.entry = e.id and exists (select 1 from deposit d where d.id = l2.acct) order by l2.acct limit 1)
        left join customer c on c.id = coalesce(e.customer, dp.customer, bc.buyer)
      where e.day between $1 and $2 and e.kind not in ('undo', 'loan-undo') and not exists (select 1 from entry u where u.undoes = e.id)
        and not exists (select 1 from loan_event v join loan_event u on u.loan = v.loan and u.undoes = v.n where v.entry = e.id)
        and (c.id is not null or bc.buyer_name is not null)
      group by 1, 2, 3, 4 order by 1, 2 nulls first, 3`, [from, to]);
    for (const x of cash) if (x.amount > Number(ruleOn(rules, "cash-report", bank.cfg.kind, x.day)?.value ?? Infinity)) rows.push([x.day, x.id, x.name, x.way, x.amount]);
    return { title: "Large cash", note: "People with more than $10,000 in cash in one day. All cash in counts together, and all cash out counts together. A person must file the real report.", heads: ["Day", "Customer", "Name", "Way", "$Amount"], rows };
  } },
  "interest-forms": { title: "Interest tax forms (1099-INT)", who: NAMES, run: async (q, bank, _from, to) => {
    const rows = await interestFor(q, bank, yearOf(to));
    return { title: `Interest tax forms for ${yearOf(to)}`, note: "Only people get this form. We show the last four digits of the tax number.", heads: ["Customer", "Name", "Tax number ends in", "$Interest"], rows: rows.map((r) => [r.id, r.name, r.last4, r.amount]) };
  } },
  "closed-days": { title: "Closed days", nobody: "Totals of each closed day.", run: async (q, _b, from, to) => {
    const rows = await many<{ day: Day; facts: { assets: Cents; deposits: Cents; loans: Cents; result: Cents } }>(q, "select day, facts from close_log where day between $1 and $2 order by day desc", [from, to]);
    return { title: "Closed days", note: "The program checked the books at the end of each of these days.", heads: ["Day", "$All assets", "$Deposits", "$Loans", "$Result this year"], rows: rows.map((r) => [r.day, r.facts.assets, r.facts.deposits, r.facts.loans, r.facts.result]) };
  } },
};
export const toCsv = (r: Report): string => [r.heads.map((h) => h.replace(/^\$/, "")), ...r.rows.map((row) => row.map((v, i) => (r.heads[i]!.startsWith("$") && typeof v === "number" ? (v / 100).toFixed(2) : v)))]
  .map((row) => row.map((v) => { const s = String(v ?? ""), safe = typeof v === "string" && /^[=+@\t\r-]/.test(s) ? `'${s}` : s; return /[",\n\r]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe; }).join(",")).join("\r\n") + "\r\n";

export interface Statement { from: Day; to: Day; opening: Cents; closing: Cents; lines: { entry: number; day: Day; memo: string; kind: string; amount: Cents; balance: Cents }[] }
/** One account, one time. The balance runs from the first line to the last. */
export async function statement(q: Q, deposit: string, from: Day, to: Day): Promise<Statement> {
  const start = (await one<{ n: Cents }>(q, "select coalesce(sum(-l.amount), 0)::bigint n from line l join entry e on e.id = l.entry where l.acct = $1 and e.day < $2", [deposit, from]))!.n;
  let balance = start;
  const lines = (await many<{ entry: number; day: Day; memo: string; kind: string; amount: Cents }>(q, "select e.id entry, e.day, e.memo, e.kind, -l.amount amount from line l join entry e on e.id = l.entry where l.acct = $1 and e.day between $2 and $3 order by e.id", [deposit, from, to])).map((l) => ({ ...l, balance: (balance += l.amount) }));
  return { from, to, opening: start, closing: balance, lines };
}
/** The result of each month, without the lines that move the year's result to the owners. */
export const months = (q: Q, day: Day): Promise<{ month: string; result: Cents }[]> =>
  many(q, "select to_char(e.day, 'YYYY-MM') \"month\", sum(-l.amount)::bigint result from entry e join line l on l.entry = e.id join acct a on a.id = l.acct join gl g on g.code = a.gl where g.grp in ('income','cost') and e.kind <> 'year-end' and e.day > $1 group by 1 order by 1", [addDays(day, -366)]);
export { sign };
