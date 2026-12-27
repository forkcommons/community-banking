// Government-backed loans: the promised part, the fees and the monthly report to the government.
import { olderLoans } from "../origination/core.ts";
import { add, addMonths, GL, isMonthEnd, maturity, nextDue, RuleError, ruleOn, usd as money } from "@cb/engine";
import type { Cents, Day, Kind, LoanState, Rule } from "@cb/engine";
import { z } from "zod";
import { BOSSES, def, from, id, LENDERS, money as amountIn, rate, text } from "../../define.ts";
import type { Commands } from "../../define.ts";
import { loadRules, many, one } from "../../db.ts";
import { getDeposit, post } from "../../ledger.ts";
import type { Ctx } from "../../ledger.ts";
import { getLoan, LOAN } from "../../loans.ts";
import type { LoanRow } from "../../loans.ts";
import { addTask, finishTask } from "../../shared.ts";
import { source } from "../../work.ts";
import { otherOwner } from "../../limits.ts";

export interface GovRow { loan: string; program: "sba" | "fsa"; percent: string; number: string; first_fee: Cents; yearly: string; first_paid: Day | null }
export interface ReportLine { gp: string; lender: string; nextDue: Day | null; status: string; disbursed: Cents; undisbursed: Cents; rate: string; interest: Cents; principal: Cents; fee: Cents; from: Day | null; to: Day | null; days: number; basis: string; closing: Cents; paidInterest: Cents; paidPrincipal: Cents; lent: Cents }

const part = (x: Cents, percent: string): Cents => Math.round((x * Number(percent)) / 100);
const limit = (rules: Rule[], rule: string, kind: Kind, day: Day): number => Number(ruleOn(rules, rule, kind, day)!.value);

/** The most that the upfront SBA fee can be: a part of the promised amount, by the size of the loan. 13 CFR 120.220(a)(1). */
export function mostFirstFee(rules: Rule[], kind: Kind, day: Day, amount: Cents, promised: Cents, short = false): Cents {
  if (short) return Math.floor((promised * limit(rules, "sba-fee-short", kind, day)) / 100);
  const tier = amount <= limit(rules, "sba-small-loan", kind, day) ? "sba-fee-small" : amount <= limit(rules, "sba-middle-loan", kind, day) ? "sba-fee-middle" : "sba-fee-large";
  const step = limit(rules, "sba-jumbo-loan", kind, day);
  const extra = amount > step ? Math.floor((Math.max(0, promised - step) * limit(rules, "sba-fee-jumbo", kind, day)) / 100) : 0;
  return Math.floor((promised * limit(rules, tier, kind, day)) / 100) + extra;
}

export const govCommands: Commands = {
  "loan.guarantee": def({
    title: "Put a government promise on a loan", who: LENDERS, second: () => "This changes the limit. It needs a second person.",
    input: z.strictObject({ loan: id, program: z.enum(["sba", "fsa"]), percent: rate, number: text, firstFee: z.number().int().min(0).max(1_000_000_000).default(0), yearly: rate.default("0") }),
    run: async (c, x) => {
      const l = await getLoan(c, x.loan), kind = c.bank.cfg.kind, rules = await loadRules(c.q, kind);
      // After new terms the loan is paid out already. Its guarantee can be written again when an older loan of the chain had one.
      const again = l.status === "active" && !!(await one(c.q, "select 1 from gov_loan where loan = any($1)", [await olderLoans(c.q, l.id)]));
      if (!again && !["asked", "approved"].includes(l.status)) throw new RuleError("Put the promise on the loan before it is paid out.");
      if (l.weights.length > 1) throw new RuleError("A shared loan cannot have a government promise here.");
      if (x.program === "sba") {
        if (!/^\d{10}$/.test(x.number)) throw new RuleError("The SBA number of a loan has 10 digits.");
        const maxLoan = limit(rules, "sba-max-loan", kind, c.day);
        if (l.terms.principal > maxLoan) throw new RuleError(`The SBA does not guarantee a loan above ${money(maxLoan)}.`);
        const most = limit(rules, l.terms.principal <= limit(rules, "sba-small-loan", kind, c.day) ? "sba-share-small" : "sba-share-large", kind, c.day);
        if (Number(x.percent) > most) throw new RuleError(`The SBA promises at most ${most}% of a loan of this size.`);
        if (Number(x.yearly) > limit(rules, "sba-yearly-fee", kind, c.day)) throw new RuleError(`The yearly SBA fee is at most ${limit(rules, "sba-yearly-fee", kind, c.day)}%.`);
        const promise = part(l.terms.principal, x.percent), cap = limit(rules, "sba-max-guarantee", kind, c.day);
        const used = (await one<{ total: Cents }>(c.q, `with root as (select coalesce(linked_to, id) id from customer where id = $1), grp as (select x.id from customer x, root where x.id = root.id or x.linked_to = root.id)
          select coalesce(sum(round((case when l.status in ('asked','approved') then l.own_part else (l.state->>'principal')::numeric end) * g.percent / 100)), 0)::bigint total
          from gov_loan g join loan l on l.id = g.loan join grp on grp.id = l.customer where l.status in ('asked','approved','active') and l.id <> $2`, [l.customer, l.id]))!.total;
        if (used + promise > cap) throw new RuleError(`The SBA promises at most ${money(cap)} to one borrower. ${money(used)} is promised already.`);
        const short = maturity(l.terms) <= addMonths(l.terms.start, 12);
        const top = mostFirstFee(rules, kind, c.day, l.terms.principal, promise, short);
        if (x.firstFee > top) throw new RuleError(`The first SBA fee for this loan is at most ${money(top)}.`);
      } else if (Number(x.percent) > limit(rules, "fsa-share", kind, c.day)) throw new RuleError(`A farm guarantee covers at most ${limit(rules, "fsa-share", kind, c.day)}% here.`);
      if (Number(x.percent) <= 0) throw new RuleError("The promised part must be more than zero.");
      await c.q.query("insert into gov_loan (loan, program, percent, number, first_fee, yearly) values ($1,$2,$3,$4,$5,$6) on conflict (loan) do update set program = excluded.program, percent = excluded.percent, number = excluded.number, first_fee = excluded.first_fee, yearly = excluded.yearly",
        [x.loan, x.program, x.percent, x.number, x.firstFee, x.yearly]);
      await finishTask(c, "plans", `${x.loan}-guarantee`);
      return { loan: x.loan };
    },
  }),
  "gov.first-fee": def({
    title: "Pay the first guarantee fee", who: LENDERS, input: z.strictObject({ loan: id, charge: z.boolean().default(false), from: from.default("cash") }),
    second: async (c, x) => {
      if (!x.charge) return null;
      const others = await otherOwner(c, "gov.first-fee", x);
      if (others) return others;
      const g = await one<{ first_fee: Cents }>(c.q, "select first_fee from gov_loan where loan = $1", [x.loan]);
      return g && g.first_fee > c.bank.cfg.tellerLimit ? `Charging ${money(g.first_fee)} to the borrower is above the teller limit of ${money(c.bank.cfg.tellerLimit)}. It needs a second person.` : null;
    },
    run: async (c, x) => {
      const l = await getLoan(c, x.loan), g = await one<GovRow>(c.q, "select * from gov_loan where loan = $1 for update", [x.loan]);
      if (!g || l.status !== "active") throw new RuleError("This is for a paid-out loan with a government promise.");
      if (g.first_paid || !g.first_fee) throw new RuleError("There is no first fee to pay.");
      await post(c, { kind: "fee", memo: `Guarantee fee paid to the government, loan ${l.id}` }, [[GL.coOther, g.first_fee], [GL.fed, -g.first_fee]]);
      if (x.charge) {
        if (x.from !== "cash") {
          const d = await getDeposit(c, x.from);
          if (d.customer !== l.customer) throw new RuleError("The money must come from the borrower's own account.");
          if (d.type === "certificate") throw new RuleError("Choose a checking or savings account.");
        }
        await post(c, { kind: "fee", memo: `Guarantee fee charged, loan ${l.id}`, customer: l.customer }, [[await source(c, x.from, g.first_fee), g.first_fee], [GL.inFees, -g.first_fee]]);
      }
      await c.q.query("update gov_loan set first_paid = $2 where loan = $1", [l.id, c.day]);
      await finishTask(c, "plans", `${l.id}-fee`);
      return { loan: l.id };
    },
  }),
  "gov.send": def({
    title: "Send the monthly report and pay the yearly fee", who: BOSSES, second: () => "A report to the government and a payment need a second person.", input: z.strictObject({ month: z.string().regex(/^\d{4}-\d\d$/) }),
    run: async (c, x) => {
      const rows = await many<{ fee: Cents }>(c.q, "update gov_report set sent = $2 where month = $1 and sent is null returning fee", [x.month, c.day]);
      if (!rows.length) throw new RuleError("There is no report for that month, or it went already.");
      const total = add(rows.map((r) => r.fee));
      if (total > 0) await post(c, { kind: "fee", memo: `Yearly guarantee fee, part for ${x.month}` }, [[GL.coOther, total], [GL.fed, -total]]);
      await finishTask(c, "plans", x.month);
      return { month: x.month, paid: total };
    },
  }),
};

/** At the end of a month: one report line for each government loan, with the columns of SBA form 1502. */
export async function nightOnGov(c: Ctx, day: Day): Promise<void> {
  for (const g of await many<GovRow>(c.q, "select g.* from gov_loan g join loan l on l.id = g.loan where l.status = 'active' and g.first_fee > 0 and g.first_paid is null")) await addTask(c, { area: "plans", text: "Pay the first guarantee fee", who: "lender", page: "loans", about: `${g.loan}-fee` });
  if (!isMonthEnd(day)) return;
  const month = day.slice(0, 7), first = `${month}-01`;
  for (const g of await many<GovRow>(c.q, "select g.* from gov_loan g join loan l on l.id = g.loan where l.status in ('approved','active','paid','lost') order by g.loan")) {
    const l = (await one<LoanRow>(c.q, `${LOAN} where l.id = $1`, [g.loan]))!, s: LoanState | null = l.state;
    const before = (await one<{ data: ReportLine }>(c.q, "select data from gov_report where loan = $1 order by month desc limit 1", [g.loan]))?.data;
    if (before && (before.status === "6" || before.status === "5")) continue; // paid in full or in liquidation: reported once
    const interest = (s?.interestPaid ?? 0) - (before?.paidInterest ?? 0), principal = (s?.principalPaid ?? 0) - (before?.paidPrincipal ?? 0), lent = s?.lent ?? 0;
    const disbursed = lent - (before?.lent ?? 0), closing = part(s?.principal ?? 0, g.percent), opening = before ? before.closing : part(Math.min(lent, l.terms.principal), g.percent);
    const days = Number(day.slice(8)), late = s?.owed.find((o) => o.due < s.day && o.paid < o.amount)?.due;
    const status = !s || lent === 0 ? "9" : s.status === "paid" ? "6" : s.status === "lost" ? "5" : "";
    // The yearly fee runs by calendar days at actual/365, from the payout day (12 CFR 120.220(f) and SBA notice 5000-881797).
    const payout = l.terms.start, feeDays = lent === 0 || payout > day ? 0 : Number(day.slice(8)) - (payout >= first ? Number(payout.slice(8)) : 1) + 1;
    const feeBase = payout >= first ? part(lent, g.percent) : opening;
    const fee = g.program === "sba" && s && s.status === "active" && feeDays > 0 ? Math.round((feeBase * Number(g.yearly) * feeDays) / 36500) : 0;
    const line: ReportLine = {
      gp: g.number, lender: l.id, nextDue: status ? null : late ?? (s ? nextDue(s)?.due ?? null : null), status, disbursed, undisbursed: l.terms.principal - lent, rate: s?.rate ?? l.terms.rate,
      interest: part(interest, g.percent), principal: part(principal, g.percent), fee, from: interest ? first : null, to: interest ? day : null, days: interest ? days : 0,
      basis: l.terms.basis, closing, paidInterest: s?.interestPaid ?? 0, paidPrincipal: s?.principalPaid ?? 0, lent,
    };
    await c.q.query("insert into gov_report (month, loan, data, fee) values ($1,$2,$3,$4) on conflict do nothing", [month, g.loan, line, fee]);
  }
  if (await one(c.q, "select 1 from gov_report where month = $1 and sent is null", [month])) await addTask(c, { area: "plans", text: "Send the monthly government loan report", who: "manager", page: "rates", about: month });
}
