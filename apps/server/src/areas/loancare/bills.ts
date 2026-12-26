// I7: bills, mortgage statements, yearly statements, payoff letters and letters for each change.
import { addDays, advance, daysBetween, daysLate, interestDue, payoff, RuleError, ruleOn, schedule } from "@cb/engine";
import type { Cents, Day, LoanState, LoanTerms } from "@cb/engine";
import { z } from "zod";
import { def, id, TELLERS, text, date } from "../../define.ts";
import { addLetter } from "../../shared.ts";
import { loadRules, many, one } from "../../db.ts";
import type { Ctx } from "../../ledger.ts";
import { usd } from "./common.ts";
import { ADDRESS, HUD_COUNSELOR, HUD_PHONE, PHONE, homeLoan, lateLoan, yearStart } from "./common.ts";

const BILL_KIND = "bill";

interface DueBill { id: string; customer: string; borrower: string; purpose: string; terms: LoanTerms; state: LoanState & { owed: LoanState["owed"] }; owed: LoanState["owed"]; due: Day; n: number; amount: Cents }

/** One SQL finds every loan that needs a bill today. Then each one gets a letter. */
export async function billsNight(c: Ctx): Promise<number> {
  const rows = await many<DueBill>(c.q, `select l.id, l.customer, c.name borrower, l.purpose, l.terms, l.owed,
      l.state || jsonb_build_object('owed', l.owed) state, b->>'due' due, (b->>'n')::int n,
      (b->>'amount')::bigint - (b->>'paid')::bigint amount
    from loan l join customer c on c.id = l.customer
    left join loan_opt o on o.loan = l.id
    cross join lateral jsonb_array_elements(coalesce(l.owed, '[]'::jsonb)) b
    where l.status = 'active' and l.state is not null and coalesce(o.bill_on, true)
      and (b->>'due')::date = $1::date + coalesce(o.bill_days, 15)
      and (b->>'paid')::bigint < (b->>'amount')::bigint
      and not exists (select 1 from loan_bill lb where lb.loan = l.id and lb.due = (b->>'due')::date)`, [c.day]);
  const rules = await loadRules(c.q, c.bank.cfg.kind);
  let made = 0;
  for (const r of rows) {
    const body = await billBody(c, r, rules);
    const letter = await addLetter(c, { customer: r.customer, about: r.id, kind: BILL_KIND, title: `Bill for loan ${r.id}, due ${r.due}`, body });
    await c.q.query("insert into loan_bill (loan, due, day, amount, letter) values ($1,$2,$3,$4,$5) on conflict (loan, due) do nothing", [r.id, r.due, c.day, r.amount, letter]);
    made++;
  }
  return made;
}

async function billBody(c: Ctx, r: DueBill, rules: Awaited<ReturnType<typeof loadRules>>): Promise<string[]> {
  const t = r.terms, s = r.state, row = schedule(t).rows.find((x) => x.n === r.n);
  const principal = row?.principal ?? r.amount, interest = row?.interest ?? 0;
  const lateDays = daysLate(s, c.day), past = s.owed.filter((o) => o.due < c.day).reduce((sum, o) => sum + (o.amount - o.paid), 0);
  const esc = await one<{ id: string; monthly: Cents }>(c.q, "select id, monthly from escrow where loan = $1 and status = 'open'", [r.id]);
  const lateFee = t.lateFee, lateDate = addDays(r.due, t.graceDays + 1);
  const out: string[] = [];
  if (!homeLoan(r.purpose)) {
    out.push(`${c.bank.cfg.name}`);
    out.push(`Loan ${r.id} for ${r.borrower}`);
    out.push(`Payment due: ${r.due}`);
    out.push(`Amount due: ${usd(r.amount)}`);
    out.push(`Of this, principal is ${usd(principal)} and interest is ${usd(interest)}${esc ? `. The escrow part of ${usd(esc.monthly)} is collected separately from your account each month.` : "."}`);
    if (past > 0) out.push(`Past due now: ${usd(past)}`);
    out.push(lateFee > 0 ? `If we do not receive this payment by ${lateDate}, we add a late fee of ${usd(lateFee)}.` : "There is no late fee on this loan.");
    out.push(`Questions? Call ${PHONE} or write to ${ADDRESS}.`);
    return out;
  }
  // Home loan: the parts of the periodic statement in 12 CFR 1026.41(d).
  const small = ruleOn(rules, "small-servicer-loans", c.bank.cfg.kind, c.day)?.value ?? "5000";
  const delinquent = Number(ruleOn(rules, "mortgage-delinquent-days", c.bank.cfg.kind, c.day)?.value ?? "45");
  const prev = await one<{ last_day: Day | null }>(c.q, "select max(day) as last_day from loan_bill where loan = $1 and due < $2", [r.id, r.due]);
  const since = prev?.last_day ?? t.start;
  const pays = await many<{ day: Day; amount: Cents; memo: string }>(c.q, `select e.day, (e.data->>'amount')::bigint amount, 'Payment' memo from loan_event e
    where e.loan = $1 and e.type = 'pay' and e.day > $2 and e.day <= $3 and not exists (select 1 from loan_event u where u.loan = e.loan and u.undoes = e.n) order by e.n`, [r.id, since, c.day]);
  const yearPaid = await one<{ total: Cents }>(c.q, `select coalesce(sum((e.data->>'amount')::bigint), 0)::bigint total from loan_event e
    where e.loan = $1 and e.type = 'pay' and e.day >= $2 and e.day <= $3 and not exists (select 1 from loan_event u where u.loan = e.loan and u.undoes = e.n)`, [r.id, yearStart(c.day), c.day]);
  out.push(`${c.bank.cfg.name} — periodic statement for a mortgage loan`);
  out.push(`Loan ${r.id} for ${r.borrower}. ${ADDRESS}. Phone ${PHONE}.`);
  out.push(`AMOUNT DUE on ${r.due}: ${usd(r.amount)}.`);
  out.push(lateFee > 0 ? `Late payment fee: ${usd(lateFee)} if we do not receive payment by ${lateDate}.` : "No late payment fee.");
  out.push(`Explanation of amount due: monthly payment ${usd(r.amount)} = principal ${usd(principal)} + interest ${usd(interest)}${esc ? ` + escrow ${usd(esc.monthly)} collected separately from your account` : ""}. Past due now: ${usd(past)}. Fees charged since the last statement: ${usd(s.fees)}.`);
  out.push(`Past payment breakdown: payments received since the last statement ${usd(pays.reduce((a, p) => a + p.amount, 0))}. Payments received this calendar year ${usd(yearPaid?.total ?? 0)}. The loan's own record shows the split of principal, interest and fees for each payment.`);
  out.push(pays.length ? `Transaction activity since the last statement:\n${pays.map((p) => `${p.day}  ${p.memo}  ${usd(p.amount)}`).join("\n")}` : "Transaction activity since the last statement: none.");
  out.push(`Account information: outstanding principal ${usd(s.principal)}. Interest rate ${Number(s.rate).toFixed(2)}% for one year. The rate will not change before the next statement. No prepayment penalty. For free help from a housing counselor, see ${HUD_COUNSELOR} or call the HUD housing counselor line at ${HUD_PHONE}.`);
  if (lateDays > Number(delinquent)) {
    const history = s.owed.slice(0, 6).map((o) => `${o.due}: ${usd(o.amount - o.paid)} unpaid`);
    const need = s.owed.filter((o) => o.due <= c.day).reduce((a, o) => a + (o.amount - o.paid), 0) + interestDue(s) + s.fees;
    out.push(`Delinquency: you are ${lateDays} days late. If this is not cured, we may start foreclosure, and you may have to pay extra costs. History: ${history.join("; ") || "none"}. To bring the account current, pay ${usd(need)}. See ${HUD_COUNSELOR} or call ${HUD_PHONE}.`);
  }
  out.push(`Small servicer note: 12 CFR 1026.41(e)(4) excuses a small servicer from the periodic statement rule. A small servicer with ${Number(small).toLocaleString()} or fewer mortgage loans, all owned by it, qualifies. This prototype is a small servicer. We send this statement as good practice.`);
  return out;
}

/** Records the start of each year for every loan, so the yearly statement knows what was paid in that year. */
export async function yearRowsNight(c: Ctx): Promise<void> {
  await c.q.query(`insert into loan_year (loan, year, paid_start, principal_start)
    select l.id, $1::int,
      case when (l.terms->>'start')::date >= make_date($1::int, 1, 1) then 0 else coalesce((l.state->>'interestPaid')::bigint, 0) end,
      case when (l.terms->>'start')::date >= make_date($1::int, 1, 1) then 0 else coalesce((l.state->>'principalPaid')::bigint, 0) end
    from loan l where l.state is not null
    on conflict (loan, year) do nothing`, [Number(c.day.slice(0, 4))]);
}

/** On the last day of a year: a statement with the interest and principal paid in that year. */
export async function yearlyNight(c: Ctx): Promise<number> {
  const year = Number(c.day.slice(0, 4));
  const rows = await many<{ loan: string; customer: string; borrower: string; purpose: string; state: LoanState & { owed: LoanState["owed"] }; terms: LoanTerms; paid_start: Cents; principal_start: Cents }>(c.q, `select y.loan, l.customer, c.name borrower, l.purpose, l.terms, l.owed,
      l.state || jsonb_build_object('owed', l.owed) state, y.paid_start, y.principal_start
    from loan_year y join loan l on l.id = y.loan join customer c on c.id = l.customer
    where y.year = $1 and y.statement_letter is null`, [year]);
  let n = 0;
  for (const r of rows) {
    const s = r.state;
    const interest = Math.max(0, s.interestPaid - r.paid_start), principal = Math.max(0, s.principalPaid - r.principal_start);
    const body = [
      `${c.bank.cfg.name}`,
      `Yearly statement for loan ${r.loan} for ${r.borrower}, year ${year}.`,
      `Interest paid in ${year}: ${usd(interest)}. Principal paid in ${year}: ${usd(principal)}.`,
      `Still owed after this year: principal ${usd(s.principal)}, accrued interest ${usd(interestDue(s))}${s.fees ? `, late fees ${usd(s.fees)}` : ""}.`,
      `Rate: ${Number(s.rate).toFixed(2)}% for one year. Purpose: ${r.purpose}.`,
      `Questions? Call ${PHONE} or write to ${ADDRESS}.`,
    ];
    const letter = await addLetter(c, { customer: r.customer, about: r.loan, kind: "yearly", title: `Yearly statement ${year} for loan ${r.loan}`, body });
    await c.q.query("update loan_year set statement_letter = $3 where loan = $1 and year = $2", [r.loan, year, letter]);
    n++;
  }
  return n;
}

/** A letter for each change of a loan (new rate, fee taken off, write-off, interest resumed). */
export async function changesNight(c: Ctx): Promise<number> {
  const rows = await many<{ loan: string; n: number; day: Day; type: string; data: Record<string, unknown>; customer: string }>(c.q, `select e.loan, e.n, e.day, e.type, e.data, l.customer
    from loan_event e join loan l on l.id = e.loan
    where e.type in ('rate','waive','lose','resume') and e.day <= $1 and not exists (select 1 from loan_change_letter x where x.loan = e.loan and x.n = e.n)
      and not exists (select 1 from loan_event u where u.loan = e.loan and u.undoes = e.n) order by e.loan, e.n`, [c.day]);
  let made = 0;
  for (const r of rows) {
    const what = r.type === "rate" ? `The interest rate changed to ${String(r.data["rate"])}% .`
      : r.type === "waive" ? `We took ${usd(Number(r.data["amount"] ?? 0))} off your late fees.`
        : r.type === "lose" ? "We wrote off this loan. You still owe the unpaid balance, and we may still collect it."
          : "We started counting interest on this loan as income again.";
    const letter = await addLetter(c, { customer: r.customer, about: r.loan, kind: "change", title: `Change to loan ${r.loan} on ${r.day}`, body: [`${c.bank.cfg.name}`, `Loan ${r.loan}. On ${r.day}: ${what}`, `Questions? Call ${PHONE} or write to ${ADDRESS}.`] });
    await c.q.query("insert into loan_change_letter (loan, n, letter) values ($1,$2,$3) on conflict do nothing", [r.loan, r.n, letter]);
    made++;
  }
  return made;
}

export const billCommands = {
  "bill.set": def({
    title: "Set when a loan's bill is made", who: TELLERS, input: z.strictObject({ loan: id, days: z.number().int().min(1).max(60) }),
    run: async (c, x) => {
      const l = await lateLoan(c, x.loan);
      await c.q.query("insert into loan_opt (loan, bill_days) values ($1,$2) on conflict (loan) do update set bill_days = excluded.bill_days", [l.id, x.days]);
      return { loan: l.id, days: x.days };
    },
  }),
  "loan.payoffLetter": def({
    title: "Write a payoff letter for a later day", who: TELLERS, input: z.strictObject({ loan: id, on: date }),
    run: async (c, x) => {
      const l = await lateLoan(c, x.loan);
      if (x.on < c.day) throw new RuleError("Choose today or a later day.");
      if (daysBetween(c.day, x.on) > 366) throw new RuleError("Choose a day within one year.");
      const today = payoff(l.state), daily: { day: Day; total: Cents }[] = [{ day: c.day, total: today }];
      let prev = l.state;
      for (let d = addDays(c.day, 1); d <= x.on; d = addDays(d, 1)) {
        const s = advance(l.terms, prev, d);
        daily.push({ day: d, total: payoff(s) });
        prev = s;
      }
      const step = daily.length > 1 ? daily[1]!.total - daily[0]!.total : 0;
      const add = step !== 0 ? Math.round(step) : 0;
      const body = [
        `${c.bank.cfg.name}`,
        `Payoff letter for loan ${l.id} for ${l.borrower}.`,
        `Amount to pay on ${c.day}: ${usd(today)}. That is principal ${usd(l.state.principal)}, accrued interest ${usd(interestDue(l.state))}${l.state.fees ? ` and late fees ${usd(l.state.fees)}` : ""}.`,
        `The interest grows by about ${usd(Math.max(0, add))} for each day after ${c.day} (rate ${Number(l.state.rate).toFixed(2)}% a year on the principal).`,
        `Payoff on each day:\n${daily.map((d) => `${d.day}: ${usd(d.total)}`).join("\n")}`,
        `This letter is good through ${x.on}. After that day, interest keeps growing and late fees may be added. Questions? Call ${PHONE}.`,
      ];
      const letter = await addLetter(c, { customer: l.customer, about: l.id, kind: "payoff", title: `Payoff letter for loan ${l.id} on ${x.on}`, body });
      return { letter, today, chosen: daily[daily.length - 1]!.total, perDay: Math.max(0, add) };
    },
  }),
};
