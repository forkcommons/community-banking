// I6: escrow for home loan taxes and insurance (12 CFR 1024.17). Each escrow account is an acct row
// E-00001 at GL.escrow. The monthly part is collected with the loan payment from the same autopay
// account in its own entry. Bills are paid on their day. Once a year the account is checked, with a
// surplus refund (50 dollars or more within 30 days) or a shortage spread over 12 months.
import { addMonths, daysLate, escrowAnalysis, escrowMonthly, GL, RuleError, usd } from "@cb/engine";
import type { Cents, Day, LoanState } from "@cb/engine";
import { z } from "zod";
import { date, def, id, LENDERS, money, text } from "../../define.ts";
import { addLetter, blockOn } from "../../shared.ts";
import { many, one } from "../../db.ts";
import type { Q } from "../../db.ts";
import type { Ctx, DepositRow } from "../../ledger.ts";
import { DEPOSIT, available, balance, getDeposit, mustHave, post } from "../../ledger.ts";
import { activeLoan } from "../../loans.ts";
import { no } from "../../work.ts";
import { homeLoan } from "./common.ts";

interface EscrowRow { id: string; loan: string; customer: string; monthly: Cents; cushion_months: number; opened: Day; closed: Day | null; status: string }

export const escrowCommands = {
  "escrow.open": def({
    title: "Open an escrow account for a home loan", who: LENDERS,
    input: z.strictObject({ loan: id, cushionMonths: z.number().int().min(0).max(2).default(2), first: money.optional() }),
    run: async (c, x) => {
      const l = await activeLoan(c, x.loan);
      if (l.status !== "active") throw new RuleError("Escrow accounts are for active home loans.");
      if (!homeLoan(l.purpose)) throw new RuleError("Escrow accounts here are for home loans. 12 CFR 1024.17 is for home loans.");
      if (await one(c.q, "select 1 from escrow where loan = $1 and status = 'open'", [l.id])) throw new RuleError("This loan has an escrow account already.");
      if (x.first && !l.autopay) throw new RuleError("Set automatic payments first, so we know which account pays the escrow part.");
      const n = (await one<{ n: number }>(c.q, "select nextval('escrow_no') n"))!.n, escId = no(n, "E", 5);
      await c.q.query("insert into acct (id, gl) values ($1,$2)", [escId, GL.escrow]);
      await c.q.query("insert into escrow (id, loan, customer, monthly, cushion_months, opened) values ($1,$2,$3,0,$4,$5)", [escId, l.id, l.customer, x.cushionMonths, c.day]);
      if (x.first && l.autopay) {
        const d = await getDeposit(c, l.autopay); mustHave(d, x.first);
        const entry = await post(c, { kind: "escrow-first", memo: `First money into escrow ${escId} for loan ${l.id}`, customer: l.customer }, [[d.id, x.first], [escId, -x.first]]);
        await c.q.query("insert into escrow_move (escrow, day, kind, amount, entry, memo) values ($1,$2,'first',$3,$4,$5)", [escId, c.day, -x.first, entry, `First deposit from ${d.id}`]);
      }
      return { escrow: escId };
    },
  }),
  "escrow.item": def({
    title: "Add a tax or insurance bill to an escrow account", who: LENDERS,
    input: z.strictObject({ escrow: z.string().regex(/^E-\d{5}$/, "An escrow number looks like E-00001."), what: text, payee: text, amount: money, due: date }),
    run: async (c, x) => {
      const e = await one<EscrowRow>(c.q, "select * from escrow where id = $1 for update", [x.escrow]);
      if (!e) throw new RuleError("There is no such escrow account.");
      if (e.status !== "open") throw new RuleError("That escrow account is closed.");
      if (x.due <= c.day) throw new RuleError("Choose a due date after today.");
      if (x.due > addMonths(c.day, 12)) throw new RuleError("Choose a due date in the next 12 months.");
      const item = await one<{ id: number }>(c.q, "insert into escrow_item (escrow, what, payee, amount, due) values ($1,$2,$3,$4,$5) returning id", [e.id, x.what, x.payee, x.amount, x.due]);
      const annual = (await one<{ n: Cents }>(c.q, "select coalesce(sum(amount), 0)::bigint n from escrow_item where escrow = $1 and active", [e.id]))!.n;
      const monthly = escrowMonthly(annual, e.cushion_months);
      await c.q.query("update escrow set monthly = $2 where id = $1", [e.id, monthly]);
      return { item: item!.id, monthly, annual };
    },
  }),
};

/** Takes the monthly escrow part from the same account as the loan's autopay, on the day the payment is due. */
export async function escrowCollectNight(c: Ctx): Promise<number> {
  const month = c.day.slice(0, 7);
  const rows = await many<{ id: string; loan: string; customer: string; monthly: Cents; autopay: string }>(c.q, `select e.id, e.loan, e.customer, e.monthly, l.autopay
    from escrow e join loan l on l.id = e.loan
    where e.status = 'open' and l.status = 'active' and l.autopay is not null and e.monthly > 0
      and exists (select 1 from jsonb_array_elements(coalesce(l.owed, '[]'::jsonb)) o where o->>'due' = $1)
      and not exists (select 1 from escrow_month m where m.escrow = e.id and m.month = $2)`, [c.day, month]);
  let n = 0;
  for (const e of rows) {
    const d = await one<DepositRow>(c.q, `${DEPOSIT} where d.id = $1`, [e.autopay]);
    if (d?.status !== "open" || d.type === "certificate") continue;
    if (await blockOn(c, d.id, "out")) continue;
    if (available(d) < e.monthly) continue;
    const entry = await post(c, { kind: "escrow-collect", memo: `Escrow for loan ${e.loan}, ${month}`, customer: e.customer }, [[d.id, e.monthly], [e.id, -e.monthly]]);
    await c.q.query("insert into escrow_month (escrow, month, day, amount, deposit, entry) values ($1,$2,$3,$4,$5,$6) on conflict do nothing", [e.id, month, c.day, e.monthly, d.id, entry]);
    await c.q.query("insert into escrow_move (escrow, day, kind, amount, entry, memo) values ($1,$2,'collect',$3,$4,$5)", [e.id, c.day, -e.monthly, entry, `Collected from ${d.id}`]);
    n++;
  }
  return n;
}

/** Pays each tax or insurance bill on its due day, and moves its due date one year later. */
export async function escrowBillNight(c: Ctx): Promise<number> {
  const rows = await many<{ id: number; escrow: string; what: string; payee: string; amount: Cents; due: Day; loan: string; customer: string }>(c.q, `select i.id, i.escrow, i.what, i.payee, i.amount, i.due, e.loan, e.customer
    from escrow_item i join escrow e on e.id = i.escrow where i.active and e.status = 'open' and i.due <= $1 order by i.due, i.id`, [c.day]);
  let n = 0;
  for (const b of rows) {
    const entry = await post(c, { kind: "escrow-bill", memo: `Escrow paid ${b.what} to ${b.payee} for loan ${b.loan}`, customer: b.customer }, [[b.escrow, b.amount], [GL.fed, -b.amount]]);
    await c.q.query("insert into escrow_paid (item, escrow, due, paid, amount, entry) values ($1,$2,$3,$4,$5,$6)", [b.id, b.escrow, b.due, c.day, b.amount, entry]);
    await c.q.query("update escrow_item set due = $2 where id = $1", [b.id, addMonths(b.due, 12)]);
    await c.q.query("insert into escrow_move (escrow, day, kind, amount, entry, memo) values ($1,$2,'bill',$3,$4,$5)", [b.escrow, c.day, b.amount, entry, `${b.what} to ${b.payee}`]);
    n++;
  }
  return n;
}

/** Once a year: the escrow account statement, the surplus refund or the shortage plan. */
export async function escrowCheckNight(c: Ctx, next: Day): Promise<number> {
  const year = Number(c.day.slice(0, 4));
  const rows = await many<{ id: string; loan: string; customer: string; borrower: string; monthly: Cents; cushion_months: number; autopay: string | null; state: LoanState & { owed: LoanState["owed"] } }>(c.q, `select e.id, e.loan, e.customer, c.name borrower, e.monthly, e.cushion_months, l.autopay,
      l.state || jsonb_build_object('owed', l.owed) state
    from escrow e join loan l on l.id = e.loan join customer c on c.id = e.customer
    where e.status = 'open' and l.status = 'active' and l.state is not null order by e.id`);
  let n = 0;
  for (const e of rows) {
    const items = await many<{ id: number; what: string; payee: string; amount: Cents; due: Day }>(c.q, "select id, what, payee, amount, due from escrow_item where escrow = $1 and active order by id", [e.id]);
    const funds = -(await balance(c.q, e.id));
    const res = escrowAnalysis({ from: next, start: funds, monthly: e.monthly, cushionMonths: e.cushion_months, bills: items.map((i) => ({ amount: i.amount, due: i.due })) });
    const current = daysLate(e.state) <= 30;
    const refund = res.surplus >= 5000 && current ? res.surplus : 0;
    let newMonthly = res.newMonthly;
    if (res.surplus >= 5000 && !current) newMonthly = Math.ceil(Math.max(0, res.annual - res.surplus) / 12);
    let refundTo = "";
    if (refund > 0) {
      const d = e.autopay ? await one<{ status: string; type: string }>(c.q, "select d.status, p.type from deposit d join product p on p.id = d.product where d.id = $1", [e.autopay]) : undefined;
      const useAccount = d?.status === "open" && d.type !== "certificate";
      const dest = useAccount ? e.autopay! : GL.fed;
      const entry = await post(c, { kind: "escrow-refund", memo: `Escrow surplus refund for loan ${e.loan}`, customer: e.customer }, [[e.id, refund], [dest, -refund]]);
      await c.q.query("insert into escrow_move (escrow, day, kind, amount, entry, memo) values ($1,$2,'refund',$3,$4,$5)", [e.id, c.day, refund, entry, useAccount ? `Refund to ${dest}` : "Refund by check"]);
      refundTo = useAccount ? `We put it in your account ${dest}.` : "We are sending it to you by check.";
    }
    const paidIn = (await one<{ n: Cents }>(c.q, "select coalesce(sum(amount), 0)::bigint n from escrow_month where escrow = $1 and month like $2", [e.id, `${year}-%`]))!.n;
    const paidOut = await many<{ what: string; total: Cents }>(c.q, `select i.what, sum(p.amount)::bigint total from escrow_paid p join escrow_item i on i.id = p.item where p.escrow = $1 and extract(year from p.paid) = $2 group by i.what order by i.what`, [e.id, year]);
    const pastMonthly = e.monthly;
    const body = [
      `${c.bank.cfg.name} — yearly escrow account statement`,
      `Loan ${e.loan} for ${e.borrower}, escrow account ${e.id}, year ${year}.`,
      `Monthly mortgage payment: the loan payment plus ${usd(newMonthly)} for escrow. Last year the escrow part was ${usd(pastMonthly)}.`,
      `Paid into the escrow account in ${year}: ${usd(paidIn)}.`,
      `Paid out of the escrow account in ${year}: ${paidOut.length ? paidOut.map((p) => `${p.what} ${usd(p.total)}`).join("; ") : "nothing"}.`,
      `Balance at the end of ${year}: ${usd(funds)}.`,
      res.surplus >= 5000
        ? (refund > 0 ? `Surplus: ${usd(res.surplus)}. We sent it back on ${c.day}, within 30 days (12 CFR 1024.17(f)(2)). ${refundTo}` : `Surplus: ${usd(res.surplus)}. Your loan is more than 30 days late, so we kept it in the escrow account for now.`)
        : res.surplus > 0 ? `Small surplus of ${usd(res.surplus)} stays in the account and lowers next year's payments.` : "Surplus: none.",
      res.shortage > 0
        ? `Shortage: ${usd(res.shortage)}. We spread it over 12 monthly payments. Your new monthly escrow part is ${usd(newMonthly)}.`
        : `Shortage: none. Your new monthly escrow part is ${usd(newMonthly)}.`,
      `The cushion is at most two months of the bills. This account uses ${e.cushion_months} month(s). Questions? Call us.`,
    ];
    const letter = await addLetter(c, { customer: e.customer, about: e.loan, kind: "escrow-check", title: `Yearly escrow statement ${year} for loan ${e.loan}`, body });
    if (refund > 0) await addLetter(c, { customer: e.customer, about: e.loan, kind: "escrow-surplus", title: `Escrow surplus refund for loan ${e.loan}`, body: [`${c.bank.cfg.name}`, `Your escrow account ${e.id} had a surplus of ${usd(refund)} at the yearly check on ${c.day}.`, `We sent it back within 30 days, as 12 CFR 1024.17(f)(2) requires for $50 or more. ${refundTo}`] });
    if (res.shortage > 0) await addLetter(c, { customer: e.customer, about: e.loan, kind: "escrow-shortage", title: `Escrow shortage for loan ${e.loan}`, body: [`${c.bank.cfg.name}`, `Your escrow account ${e.id} is short ${usd(res.shortage)} at the yearly check on ${c.day}.`, `We will collect it over 12 monthly payments. Your monthly escrow part goes from ${usd(e.monthly)} to ${usd(newMonthly)}. 12 CFR 1024.17(f)(3).`] });
    await c.q.query("insert into escrow_check (escrow, day, year, start_balance, target, surplus, shortage, refund, new_monthly, letter) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)", [e.id, c.day, year, funds, res.target, res.surplus, res.shortage, refund, newMonthly, letter]);
    await c.q.query("update escrow set monthly = $2 where id = $1", [e.id, newMonthly]);
    n++;
  }
  return n;
}

export async function escrowNight(c: Ctx, n: { next: Day; yearEnd: boolean }): Promise<{ escrowCollected: number; escrowBills: number; escrowChecks: number }> {
  const escrowCollected = await escrowCollectNight(c);
  const escrowBills = await escrowBillNight(c);
  const escrowChecks = n.yearEnd ? await escrowCheckNight(c, n.next) : 0;
  return { escrowCollected, escrowBills, escrowChecks };
}

/** Every escrow account agrees with its ledger account, and nothing else sits in GL.escrow. */
export async function escrowProof(q: Q): Promise<string[]> {
  const bad: string[] = [];
  const rows = await many<{ id: string; balance: Cents; gl: string; moved: Cents }>(q, `select e.id, a.balance, a.gl, coalesce((select sum(m.amount) from escrow_move m where m.escrow = e.id), 0)::bigint moved
    from escrow e join acct a on a.id = e.id`);
  for (const e of rows) {
    if (e.gl !== GL.escrow) bad.push(`Escrow ${e.id} has ledger line ${e.gl}, not escrow money.`);
    if (e.balance !== e.moved) bad.push(`Escrow ${e.id}: the books say ${e.balance}, but its moves add up to ${e.moved}.`);
  }
  for (const r of await many<{ id: string }>(q, "select a.id from acct a where a.gl = $1 and a.id <> a.gl and not exists (select 1 from escrow e where e.id = a.id)", [GL.escrow])) bad.push(`Account ${r.id} is in escrow money, but there is no escrow record.`);
  return bad;
}

export async function escrowPanel(q: Q, loan: string): Promise<{ row: EscrowRow | null; balance: Cents; items: { id: number; what: string; payee: string; amount: Cents; due: Day; active: boolean }[]; paid: { what: string; due: Day; paid: Day; amount: Cents }[]; months: { month: string; day: Day; amount: Cents; deposit: string; entry: number }[]; checks: { day: Day; year: number; start_balance: Cents; target: Cents; surplus: Cents; shortage: Cents; refund: Cents; new_monthly: Cents }[] }> {
  const row = await one<EscrowRow>(q, "select * from escrow where loan = $1 order by opened desc limit 1", [loan]) ?? null;
  if (!row) return { row: null, balance: 0, items: [], paid: [], months: [], checks: [] };
  return {
    row, balance: await balance(q, row.id),
    items: await many(q, "select id, what, payee, amount, due, active from escrow_item where escrow = $1 order by due", [row.id]),
    paid: await many(q, "select i.what, p.due, p.paid, p.amount from escrow_paid p join escrow_item i on i.id = p.item where p.escrow = $1 order by p.paid desc, p.id desc limit 24", [row.id]),
    months: await many(q, "select month, day, amount, deposit, entry from escrow_month where escrow = $1 order by month desc limit 24", [row.id]),
    checks: await many(q, "select day, year, start_balance, target, surplus, shortage, refund, new_monthly from escrow_check where escrow = $1 order by year desc limit 5", [row.id]),
  };
}
