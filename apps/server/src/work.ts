// Pieces of work that more than one command needs.
import { addMonths, apply, checkAll, GL, loanApr, RuleError } from "@cb/engine";
import type { Cents, Day, LoanEvent, LoanTerms } from "@cb/engine";
import { loadRules, one } from "./db.ts";
import { cashOf, getDeposit, mustHave, post } from "./ledger.ts";
import type { Ctx, DepositRow } from "./ledger.ts";
import { activeLoan, addEvent, moveLoan, mustPass } from "./loans.ts";
import { guard } from "./registry.ts";
import { standing } from "./standing.ts";

export const no = (n: number, prefix: string, size: number): string => `${prefix}-${String(n).padStart(size, "0")}`;
export const usd = (c: Cents): string => `$${(c / 100).toLocaleString("en-US", { minimumFractionDigits: 2 })}`;
export const nextNo = async (c: Ctx, seq: "customer_no" | "deposit_no" | "loan_no"): Promise<number> => (await one<{ n: number }>(c.q, "select nextval($1::regclass) n", [seq]))!.n;

/** Takes money from cash or from an account. Gives the ledger account to use. */
export async function source(c: Ctx, x: string, amount: Cents): Promise<string> {
  if (x === "cash") return cashOf(c);
  if (x === "fed") return GL.fed; // only the program itself uses this, for money that comes from another bank
  mustHave(await getDeposit(c, x), amount);
  return x;
}
/** Government money above the insured amount needs safe bonds. Stops a deposit that would break that. */
export async function publicMoneyOk(c: Ctx, d: DepositRow): Promise<void> {
  if (d.owner_kind !== "government") return;
  const bad = checkAll(await loadRules(c.q, c.bank.cfg.kind), c.bank.cfg.kind, c.day, await standing(c.q)).filter((f) => (f.id === "public-cover" || f.id === "no-public-money") && f.status === "fail");
  mustPass(bad);
}
export function canDeposit(d: DepositRow): void {
  if (d.type === "certificate") throw new RuleError("You cannot add money to a certificate.");
}
export const into = async (c: Ctx, d: DepositRow, amount: Cents, kind: string, memo: string): Promise<number> => { canDeposit(d); const e = await post(c, { kind, memo, customer: d.customer }, [[kind === "cash-in" ? await cashOf(c) : GL.checksOut, amount], [d.id, -amount]]); await publicMoneyOk(c, d); return e; };
export const isMember = async (c: Ctx, customer: string): Promise<boolean> => !!(await one(c.q, "select 1 from deposit where customer = $1 and product = 'share' and status = 'open'", [customer]));

export async function openDeposit(c: Ctx, x: { customer: string; product: string; amount: Cents; from: string; moved?: boolean; opened?: Day; matures?: Day; rate?: string }): Promise<string> {
  const who = await one<{ kind: string }>(c.q, "select kind from customer where id = $1", [x.customer]);
  if (!who) throw new RuleError(`There is no customer ${x.customer}.`);
  const p = await one<{ id: string; name: string; type: string; months: number | null; min_balance: Cents; min_open: Cents | null; active: boolean }>(c.q, "select * from product where id = $1", [x.product]);
  if (!p?.active) throw new RuleError("That kind of account is not offered.");
  const kind = c.bank.cfg.kind;
  if (kind === "city" && who.kind !== "government") throw new RuleError("This bank holds only the city's money.");
  if (kind === "cu" && who.kind === "government") throw new RuleError("The law does not allow this. A Colorado credit union cannot hold city money (24-75-603).");
  if (kind === "cu" && p.id !== "share" && !(await isMember(c, x.customer))) throw new RuleError("This person is not a member yet. Open a share account first.");
  const least = p.min_open ?? p.min_balance;
  if (!x.moved && x.amount < least) throw new RuleError(`This account needs at least ${usd(least)}.`);
  await guard(c, { what: "open", customer: x.customer, product: x.product });
  const n = await nextNo(c, "deposit_no"), acct = no(n, "A", 5), src = await source(c, x.from, x.amount), opened = x.opened ?? c.day;
  const prodRate = p.type === "certificate" ? (await one<{ rate: string }>(c.q, "select rate from product_rate where product = $1 and from_day <= $2 order by from_day desc limit 1", [p.id, c.day]))?.rate ?? "0" : null;
  const r = x.rate ?? prodRate, matures = x.matures ?? (p.months ? addMonths(opened, p.months) : null);
  await c.q.query("insert into acct (id, gl) values ($1, $2)", [acct, GL.deposits]);
  await c.q.query("insert into deposit (id, number, customer, product, opened, matures, rate, term_start) values ($1,$2,$3,$4,$5,$6,$7,$5)", [acct, `7${String(n).padStart(9, "0")}`, x.customer, x.product, opened, matures, r]);
  if (r !== null) await c.q.query("insert into deposit_term values ($1, $2, $3)", [acct, opened, r]);
  // The home branch: that of the person who opens it, or else that of the customer.
  await c.q.query("insert into deposit_branch select $1, b from coalesce((select branch from staff_branch where staff = $2), (select branch from customer_branch where customer = $3)) b where b is not null", [acct, c.staff, x.customer]);
  if (x.amount !== 0) await post(c, { kind: x.from === "cash" ? "cash-in" : "move", memo: `First deposit, ${p.name}`, customer: x.customer }, [[src, x.amount], [acct, -x.amount]]);
  await publicMoneyOk(c, await getDeposit(c, acct));
  return acct;
}
export const aprOf = (t: LoanTerms, fee: Cents): string => loanApr(t, fee);
export async function change(c: Ctx, loan: string, e: LoanEvent, memo: string): Promise<object> {
  const l = await activeLoan(c, loan), entry = await moveLoan(c, l, apply(l.state, l.terms, e), GL.fed, { kind: "loan-change", memo: `${memo}, loan ${loan}` });
  await addEvent(c, loan, e, null, entry);
  return { loan, entry };
}
export async function payLoan(c: Ctx, loan: string, amount: Cents, src: string, principalOnly = false, memo = "Loan payment"): Promise<number | null> {
  const l = await activeLoan(c, loan), cash = await source(c, src, amount), e: LoanEvent = { type: "pay", day: c.day, amount, ...(principalOnly ? { principalOnly } : {}) };
  if (l.state.status === "lost") {
    const forgiven = (await one<{ n: Cents }>(c.q, "select coalesce(sum(amount), 0)::bigint n from forgiven_debt where loan = $1", [loan]))!.n, left = l.state.lost - l.state.recovered - forgiven;
    if (forgiven > 0 && amount > left) throw new RuleError(left <= 0 ? "This debt was forgiven. There is nothing left to collect." : `This debt was forgiven in part. At most ${usd(left)} is still owed.`);
  }
  const entry = await moveLoan(c, l, apply(l.state, l.terms, e), cash, { kind: src === "cash" ? "loan-cash" : "loan-pay", memo: `${memo}, loan ${loan}` });
  await addEvent(c, loan, e, cash, entry);
  return entry;
}
