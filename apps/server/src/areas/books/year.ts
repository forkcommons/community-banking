// Income tax, the month-end list, the budget and payments to owners.
import { add, addDays, GL, incomeTax, RuleError, ruleOn, yearOf } from "@cb/engine";
import type { Cents, Day, TaxOut } from "@cb/engine";
import { z } from "zod";
import { loadRules, many, one } from "../../db.ts";
import type { Q } from "../../db.ts";
import { BOSSES, date, def, id, money, OFFICE, text } from "../../define.ts";
import type { Commands } from "../../define.ts";
import { post } from "../../ledger.ts";
import type { Ctx } from "../../ledger.ts";
import type { Report } from "../../reports.ts";
import { addTask, finishTask } from "../../shared.ts";
import { code } from "./lines.ts";
import { staleUnclear } from "./suspense.ts";

const held = async (q: Q, gl: string): Promise<Cents> => (await one<{ balance: Cents }>(q, "select balance from acct where id = $1", [gl]))!.balance;
export const taxed = (kind: string): boolean => kind === "bank" || kind === "npo";
/** The days of the four payments of estimated tax (26 USC 6655(c)). */
export const DUE_DAYS = ["04-15", "06-15", "09-15", "12-15"];
export const nextDue = (d: Day): Day => { const x = DUE_DAYS.map((m) => `${yearOf(d)}-${m}`).find((v) => v >= d); return x ?? `${yearOf(d) + 1}-${DUE_DAYS[0]}`; };

/** What one line, or all income and costs, moved in a time. A plus is income. The move at the end of the year is not counted. */
const moved = async (q: Q, from: Day, to: Day, where: string, args: unknown[] = []): Promise<Cents> =>
  (await one<{ n: Cents }>(q, `select coalesce(-sum(l.amount), 0)::bigint n from line l join entry e on e.id = l.entry join acct a on a.id = l.acct join gl g on g.code = a.gl where e.day between $1 and $2 and e.kind <> 'year-end' and ${where}`, [from, to, ...args]))!.n;

export async function taxSoFar(q: Q, kind: "bank" | "cu" | "npo" | "city", day: Day): Promise<TaxOut> {
  const from = `${yearOf(day)}-01-01`, rules = await loadRules(q, kind), rate = (r: string): string => ruleOn(rules, r, kind, day)!.value;
  const result = await moved(q, from, day, "g.grp in ('income','cost') and g.code <> $3", [GL.coTax]);
  const lossLeft = (await one<{ n: Cents }>(q, "select coalesce(sum(amount - used), 0)::bigint n from tax_loss where year < $1", [yearOf(day)]))!.n;
  return incomeTax({ result, freeInterest: await moved(q, from, day, "g.code = $3", [GL.inLocal]), lossLeft, federalPercent: rate("tax-federal"), statePercent: rate("tax-state"), lossUsePercent: rate("tax-loss-use") });
}
/** Income tax already booked this year. */
const bookedTax = async (q: Q, day: Day): Promise<Cents> => -(await moved(q, `${yearOf(day)}-01-01`, day, "g.code = $3", [GL.coTax]));
/** Books the tax for the year so far, less what was booked before. So a bad month takes back tax of a good month. */
export async function bookTax(c: Ctx): Promise<Cents> {
  if (!taxed(c.bank.cfg.kind)) return 0;
  const t = await taxSoFar(c.q, c.bank.cfg.kind, c.day), more = t.total - (await bookedTax(c.q, c.day));
  if (more) await post(c, { kind: "tax", memo: `Income tax for ${c.day.slice(0, 7)}` }, [[GL.coTax, more], [GL.incomeTaxDue, -more]]);
  if (-(await held(c.q, GL.incomeTaxDue)) > 0) await addTask(c, { area: "books", text: "Pay the estimated income tax", who: "operations", page: "month", due: nextDue(addDays(c.day, 1)), about: "tax" });
  return more;
}
/** The end of a year keeps what the next years need: a tax loss, and the profit that was not paid out. */
export async function endBookYear(c: Ctx): Promise<void> {
  const year = yearOf(c.day);
  if (taxed(c.bank.cfg.kind)) {
    const t = await taxSoFar(c.q, c.bank.cfg.kind, c.day);
    let use = t.lossUsed;
    for (const l of await many<{ year: number; left: Cents }>(c.q, "select year, amount - used as \"left\" from tax_loss where year < $1 and used < amount order by year for update", [year])) { const v = Math.min(use, l.left); use -= v; await c.q.query("update tax_loss set used = used + $2 where year = $1", [l.year, v]); }
    if (t.taxable < 0) await c.q.query("insert into tax_loss (year, amount) values ($1, $2)", [year, -t.taxable]);
  }
  const kept = await moved(c.q, `${year}-01-01`, c.day, "g.grp in ('income','cost')") - (await held(c.q, GL.dividends));
  await c.q.query("insert into past_year values ($1, $2) on conflict (year) do update set retained = excluded.retained", [year, kept]);
}

export interface Room { profits: Cents; recent: Cents; most: Cents }
/** The most that the owners may get today: within the profit that was kept (12 USC 56), and within recent profit (12 USC 60). */
export async function dividendRoom(q: Q, day: Day, kind: "bank" | "cu" | "npo" | "city"): Promise<Room> {
  const year = yearOf(day), gross = -(await one<{ n: Cents }>(q, "select coalesce(sum(a.balance), 0)::bigint n from acct a join gl g on g.code = a.gl where g.grp in ('income','cost')"))!.n;
  // Tax is booked only at month end. The profit that the law looks at must already keep back what the year so far owes.
  const owed = taxed(kind) ? Math.max(0, (await taxSoFar(q, kind, day)).total - (await bookedTax(q, day))) : 0;
  const result = gross - owed, paid = await held(q, GL.dividends), past = (await one<{ n: Cents }>(q, "select coalesce(sum(retained), 0)::bigint n from past_year where year in ($1, $2)", [year - 1, year - 2]))!.n;
  const profits = -(await held(q, GL.kept)) + result - paid, recent = result + past - paid;
  return { profits, recent, most: Math.max(0, Math.min(profits, recent)) };
}

export const STEPS: [string, string][] = [
  ["statements", "Every outside statement of the month is reviewed"], ["unclear", "Unclear items are looked at"], ["bills", "The bills of the month are entered"],
  ["payroll", "The payroll of the month is entered"], ["assets", "Buildings, equipment and costs paid ahead are checked"], ["budget", "The report against the budget is read"],
];
const month = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, "Write a month like 2026-10.");
const over = (c: Ctx, m: string): void => { if (m >= c.day.slice(0, 7)) throw new RuleError("That month is not over yet."); };
const usd = (v: Cents): string => `$${(v / 100).toLocaleString("en-US", { minimumFractionDigits: 2 })}`;
const nextMonth = (m: string, n: number): string => { const all = Number(m.slice(0, 4)) * 12 + Number(m.slice(5)) - 1 + n; return `${Math.floor(all / 12)}-${String((all % 12) + 1).padStart(2, "0")}`; };

export const yearCommands: Commands = {
  "tax.pay": def({
    title: "Pay income tax (pretend)", who: OFFICE, input: z.strictObject({ amount: money }), second: () => "Sending money needs a second person.",
    run: async (c, x) => {
      const owed = -(await held(c.q, GL.incomeTaxDue));
      if (x.amount > owed) throw new RuleError("That is more than the income tax that is booked and not paid.");
      const entry = await post(c, { kind: "tax-pay", memo: "Estimated income tax paid (pretend)" }, [[GL.incomeTaxDue, x.amount], [GL.fed, -x.amount]]);
      if (x.amount === owed) await finishTask(c, "books", "tax");
      return { entry };
    },
  }),
  "month.step": def({
    title: "Mark a month-end step as done", who: OFFICE, input: z.strictObject({ month, step: z.enum(STEPS.map((s) => s[0]) as [string, ...string[]]) }),
    run: async (c, x) => {
      over(c, x.month);
      if (x.step === "statements" && (await one(c.q, "select 1 from stmt where to_char(day, 'YYYY-MM') = $1 and reviewed_by is null", [x.month]))) throw new RuleError("A statement of this month is not reviewed yet. See Match with outside.");
      if (!(await c.q.query("insert into month_step values ($1,$2,$3,$4) on conflict do nothing", [x.month, x.step, c.day, c.staff])).rowCount) throw new RuleError("That step is done already.");
      return { month: x.month };
    },
  }),
  "month.close": def({
    title: "Close a month", who: BOSSES, input: z.strictObject({ month }),
    run: async (c, x) => {
      over(c, x.month);
      const done = new Set((await many<{ step: string }>(c.q, "select step from month_step where month = $1", [x.month])).map((s) => s.step));
      const open = STEPS.filter((s) => !done.has(s[0]));
      if (open.length) throw new RuleError(`${open.length} steps are open, so the month cannot be closed. The first one: ${open[0]![1]}.`);
      if (await one(c.q, "select 1 from stmt where to_char(day, 'YYYY-MM') = $1 and reviewed_by is null", [x.month])) throw new RuleError("A statement of this month is not reviewed yet. See Match with outside.");
      const end = addDays(`${nextMonth(x.month, 1)}-01`, -1), stale = await staleUnclear(c.q, addDays(end, 1));
      if (stale.length) throw new RuleError(`Unclear item ${stale[0]!.id} is more than 30 days old without a recent note. Clear it or write a manager's note before the month can close.`);
      if (!(await c.q.query("insert into month_close values ($1,$2,$3) on conflict do nothing", [x.month, c.day, c.staff])).rowCount) throw new RuleError("That month is closed already.");
      await finishTask(c, "books", x.month);
      return { month: x.month };
    },
  }),
  "budget.set": def({
    title: "Set the budget of a line", who: OFFICE, input: z.strictObject({ line: code, month, months: z.number().int().min(1).max(24).default(1), amount: z.number().int().min(0).max(100_000_000_000) }), second: () => "A budget needs a second person.",
    run: async (c, x) => {
      if (!(await one(c.q, "select 1 from gl where code = $1 and grp in ('income','cost') and active", [x.line]))) throw new RuleError("A budget is for a line of income or of costs.");
      for (let i = 0; i < x.months; i++) await c.q.query("insert into budget values ($1,$2,$3) on conflict (month, line) do update set amount = excluded.amount", [nextMonth(x.month, i), x.line, x.amount]);
      return { line: x.line };
    },
  }),
  "dividend.declare": def({
    title: "Declare a payment to the owners", who: OFFICE, second: () => "A payment to owners needs a second person.",
    input: z.strictObject({ vote: text, voteDay: date, payees: z.array(z.strictObject({ customer: id, amount: money })).min(1).max(200) }),
    run: async (c, x) => {
      const kind = c.bank.cfg.kind;
      if (kind === "cu") throw new RuleError("A credit union has no owners outside its members. It pays no dividend of this kind.");
      if (x.voteDay > c.day) throw new RuleError("The board's vote must have happened already.");
      if (new Set(x.payees.map((p) => p.customer)).size !== x.payees.length) throw new RuleError("Use each owner once.");
      for (const p of x.payees) {
        const who = await one<{ is_owner: boolean }>(c.q, "select is_owner from customer where id = $1", [p.customer]);
        if (!who) throw new RuleError(`There is no customer ${p.customer}.`);
        if (kind === "npo" && !who.is_owner) throw new RuleError("This bank has one owner, the nonprofit. Only the nonprofit can get this payment.");
      }
      const total = add(x.payees.map((p) => p.amount)), room = await dividendRoom(c.q, c.day, kind);
      if (total > room.profits) throw new RuleError(`The law does not allow this. The profit that the bank kept is ${usd(Math.max(0, room.profits))} (12 USC 56, C.R.S. 11-103-406).`);
      if (total > room.recent) throw new RuleError(`This needs the regulator's yes. This year's profit and the two years before allow ${usd(Math.max(0, room.recent))} (12 USC 60).`);
      const d = `N-${String((await one<{ n: number }>(c.q, "select nextval('dividend_no') n"))!.n).padStart(4, "0")}`;
      await c.q.query("insert into dividend (id, day, vote, vote_day, total) values ($1,$2,$3,$4,$5)", [d, c.day, x.vote, x.voteDay, total]);
      for (const p of x.payees) await c.q.query("insert into dividend_payee (dividend, customer, amount) values ($1,$2,$3)", [d, p.customer, p.amount]);
      await post(c, { kind: "dividend", memo: `Payment to owners ${d}, board vote ${x.vote}` }, [[GL.dividends, total], [GL.dividendsDue, -total]]);
      return { dividend: d };
    },
  }),
  "dividend.pay": def({
    title: "Pay the owners", who: OFFICE, input: z.strictObject({ dividend: z.string().regex(/^N-\d{4,10}$/, "A number here looks like N-0001.") }), second: () => "Paying the owners needs a second person.",
    run: async (c, x) => {
      if (!(await c.q.query("update dividend set paid = $2 where id = $1 and paid is null", [x.dividend, c.day])).rowCount) throw new RuleError("There is no such payment that waits.");
      // Into the owner's own account here. An owner without one gets the money from our Fed account (pretend transfer).
      const rows = await many<{ customer: string; amount: Cents; acct: string | null }>(c.q, "select p.customer, p.amount, (select min(d.id) from deposit d join product k on k.id = d.product where d.customer = p.customer and d.status = 'open' and k.type <> 'certificate') acct from dividend_payee p where p.dividend = $1 order by p.customer", [x.dividend]);
      for (const p of rows) {
        const entry = await post(c, { kind: "dividend-pay", memo: `Payment to owners ${x.dividend}`, customer: p.customer }, [[GL.dividendsDue, p.amount], [p.acct ?? GL.fed, -p.amount]]);
        await c.q.query("update dividend_payee set entry = $3 where dividend = $1 and customer = $2", [x.dividend, p.customer, entry]);
      }
      return { dividend: x.dividend };
    },
  }),
};

export async function dividendForms(q: Q, kind: "bank" | "cu" | "npo" | "city", to: Day): Promise<Report> {
  const min = Number(ruleOn(await loadRules(q, kind), "dividend-form", kind, to)?.value ?? 1000);
  const rows = await many<{ id: string; name: string; last4: string | null; amount: Cents }>(q, "select c.id, c.name, c.tax_last4 last4, sum(p.amount)::bigint amount from dividend_payee p join dividend d on d.id = p.dividend join customer c on c.id = p.customer where extract(year from d.paid) = $1 and c.kind = 'person' group by c.id having sum(p.amount) >= $2 order by c.id", [yearOf(to), min]);
  return { title: `Dividend tax forms (1099-DIV) for ${yearOf(to)}`, note: "Only people are on this list. A person must file the real forms.", heads: ["Customer", "Name", "Tax number ends in", "$Dividends"], rows: rows.map((r) => [r.id, r.name, r.last4, r.amount]) };
}
export interface BudgetLine { code: string; name: string; group: string; budget: Cents; actual: Cents }
export async function budgetLines(q: Q, from: Day, to: Day): Promise<BudgetLine[]> {
  return many<BudgetLine>(q, `with a as (select a.gl, sum(l.amount)::bigint n from line l join entry e on e.id = l.entry join acct a on a.id = l.acct where e.day between $1 and $2 and e.kind <> 'year-end' group by a.gl),
    b as (select line, sum(amount)::bigint n from budget where month between to_char($1::date, 'YYYY-MM') and to_char($2::date, 'YYYY-MM') group by line)
    select g.code, g.name, g.grp "group", coalesce(b.n, 0)::bigint budget, (coalesce(a.n, 0) * case when g.grp = 'income' then -1 else 1 end)::bigint actual
    from gl g left join a on a.gl = g.code left join b on b.line = g.code where g.grp in ('income','cost') and (coalesce(a.n, 0) <> 0 or coalesce(b.n, 0) <> 0) order by g.code`, [from, to]);
}
export async function monthView(q: Q, kind: "bank" | "cu" | "npo" | "city", day: Day, asked: string | undefined): Promise<object> {
  const now = day.slice(0, 7), m = asked && /^\d{4}-(0[1-9]|1[0-2])$/.test(asked) ? asked : nextMonth(now, -1);
  const done = new Map((await many<{ step: string; staff: string; day: Day }>(q, "select step, staff, day from month_step where month = $1", [m])).map((s) => [s.step, s]));
  const end = addDays(`${nextMonth(m, 1)}-01`, -1);
  return {
    month: m, over: m < now, closed: (await one(q, "select staff, day from month_close where month = $1", [m])) ?? null,
    steps: STEPS.map(([step, what]) => ({ step, what, done: done.get(step) ?? null })), budget: await budgetLines(q, `${m}-01`, end),
    tax: taxed(kind) ? { soFar: await taxSoFar(q, kind, day), owed: -(await held(q, GL.incomeTaxDue)), due: nextDue(day) } : null,
    owners: kind === "cu" ? null : { room: await dividendRoom(q, day, kind), dividends: await many(q, "select d.id, d.day, d.vote, d.vote_day, d.total, d.paid, (select count(*) from dividend_payee p where p.dividend = d.id) owners from dividend d order by d.id desc limit 30") },
  };
}
export async function yearProof(q: Q): Promise<string[]> {
  const books = await held(q, GL.dividendsDue), list = (await one<{ n: Cents }>(q, "select coalesce(-sum(total), 0)::bigint n from dividend where paid is null"))!.n;
  const off = await many<{ id: string }>(q, "select d.id from dividend d join dividend_payee p on p.dividend = d.id group by d.id having sum(p.amount) <> d.total");
  return [...(books === list ? [] : [`Payments to owners: the books say ${books}, but the list says ${list}.`]), ...off.map((r) => `Payment ${r.id}: the parts do not add up to the total.`)];
}
