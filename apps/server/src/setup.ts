// Makes a new, empty institution. The practice data uses it, the tests use it, and a real start would use it too.
import { addMonths, CHART, openLoan, RULES, schedule } from "@cb/engine";
import type { Cents, Day, LoanState, LoanTerms } from "@cb/engine";
import type { Bank, Config } from "./db.ts";
import { createDatabase, one, tx } from "./db.ts";
import { post } from "./ledger.ts";
import { JOB_LIMITS } from "./limits.ts";
import type { Ctx } from "./ledger.ts";
import { getLoan, moveLoan } from "./loans.ts";
import "./areas/index.ts";
import { AREAS } from "./registry.ts";

export interface Product { id: string; name: string; type: "checking" | "savings" | "certificate"; months?: number; penaltyDays?: number; min?: Cents; rate: string }
export async function newBank(id: string, cfg: Config, day: Day, products: Product[], start: { capital: Cents; kept: Cents; vault?: Cents }, replace = false): Promise<Bank> {
  const vault = start.vault ?? Math.min(200_000_000, start.capital), pool = await createDatabase(id, replace), bank: Bank = { id, pool, cfg };
  await tx(pool, async (q) => {
    await q.query("insert into setting values ('config', $1)", [cfg]);
    await q.query("insert into bank_day (day) values ($1)", [day]);
    await q.query("insert into staff (id, name, role) values ('system', 'The program', 'system')");
    for (const a of CHART) { await q.query("insert into gl (code, name, grp, detail, by_hand) values ($1, $2, $3, $4, $5)", [a.code, a.name, a.group, a.detail, a.byHand]); if (a.code !== "1200" && a.code !== "2000") await q.query("insert into acct (id, gl) values ($1, $1)", [a.code]); }
    for (const r of RULES) if (r.kinds.includes(cfg.kind)) await q.query("insert into rule values ($1,$2,$3,$4,$5,$6,$7,$8,$9)", [r.id, r.from, r.to, r.value, r.name, r.plain, r.unit, r.cite, r.url]);
    for (const l of JOB_LIMITS) await q.query("insert into job_limit values ($1, $2, $3)", l);
    for (const p of products) { await q.query("insert into product (id, name, type, months, penalty_days, min_balance) values ($1,$2,$3,$4,$5,$6)", [p.id, p.name, p.type, p.months ?? null, p.penaltyDays ?? 0, p.min ?? 0]); await q.query("insert into product_rate values ($1, '2026-01-01', $2)", [p.id, p.rate]); }
    await post({ q, bank, day, staff: "system", command: null }, { kind: "start", memo: "Owners' money on the first day" }, [["1000", vault], ["1005", start.capital + start.kept - vault], ["3000", -start.capital], ["3100", -start.kept]]);
    for (const a of AREAS) await a.seed?.(q);
  });
  return bank;
}

/** Brings in a loan that another system ran before. It starts here with what the borrower owes on this day. */
export async function bringLoan(c: Ctx, x: { customer: string; purpose: string; principal: Cents; rate: string; count: number; firstDue: Day; dueDay: number; autopay: string | null; accrued?: Cents; fees?: Cents; payment?: Cents | null }): Promise<string> {
  const { no } = (await one<{ no: number }>(c.q, "select nextval('loan_no') no"))!, id = `L-${String(no).padStart(4, "0")}`;
  const terms: LoanTerms = { principal: x.principal, rate: x.rate, basis: "actual/365", start: c.day, firstDue: x.firstDue, count: x.count, dueDay: x.dueDay, lateFee: 2500, graceDays: 15, order: ["interest", "principal", "fees"], ...(x.payment ? { payment: x.payment } : {}) };
  // A loan whose next due date is on or before the move day is already late. Its past bills stay in the schedule.
  let state: LoanState;
  if (x.firstDue > c.day) state = openLoan(terms);
  else {
    const prev = addMonths(x.firstDue, -1, x.dueDay), sched = schedule({ ...terms, start: prev }, x.payment ?? undefined);
    state = openLoan({ ...terms, start: prev, payment: sched.payment });
    state.day = c.day;
    for (const o of state.owed) if (o.due < c.day && o.amount > o.paid) o.late = true;
  }
  if (x.accrued) state.accrued = String(x.accrued);
  if (x.fees) state.fees = x.fees;
  await c.q.query("insert into acct (id, gl) values ($1, '1200')", [id]);
  await c.q.query("insert into loan (id, customer, purpose, status, terms, apr, autopay, asked, own_part, weights) values ($1,$2,$3,'approved',$4,$5,$6,$7,$8,$9)", [id, x.customer, x.purpose, terms, x.rate, x.autopay, c.day, x.principal, JSON.stringify([x.principal])]);
  await moveLoan(c, await getLoan(c, id), state, "1005", { kind: "loan-in", memo: `Loan ${id} came from the old system` });
  return id;
}
export async function buyBond(c: Ctx, x: { issuer: string; what: string; safe: boolean; amount: Cents; rate: string; matures: Day }, n: number): Promise<void> {
  const gl = x.safe ? "1100" : "1110";
  await c.q.query("insert into bond (id, issuer, what, gl, amount, cost, rate, matures, book, bought) values ($1,$2,$3,$4,$5,$6,$7,$8,'hold',$9)", [`B-${String(n).padStart(3, "0")}`, x.issuer, x.what, gl, x.amount, x.amount, x.rate, x.matures, c.day]);
  await post(c, { kind: "bonds", memo: `Bought: ${x.issuer}, ${x.what}` }, [[gl, x.amount], ["1005", -x.amount]]);
}
