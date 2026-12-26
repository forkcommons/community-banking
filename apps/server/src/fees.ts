// Fees on deposit accounts. Every area that charges a customer uses takeFee, so that each fee is booked, listed and can be given back in one way.
import { GL, usd } from "@cb/engine";
import type { Cents, Day } from "@cb/engine";
import { one } from "./db.ts";
import type { Q } from "./db.ts";
import { DEPOSIT, post } from "./ledger.ts";
import type { Ctx, DepositRow } from "./ledger.ts";
import { blockOn } from "./shared.ts";

export interface FeeRow { product: string; kind: string; from_day: Day; amount: Cents; min_balance: Cents | null; avg_balance: Cents | null; direct_deposit: boolean; under_age: number | null; students: boolean; per_day: number | null }
export const feeNow = (q: Q, product: string, kind: string, day: Day): Promise<FeeRow | undefined> => one<FeeRow>(q, "select * from fee where product = $1 and kind = $2 and from_day <= $3 order by from_day desc limit 1", [product, kind, day]);
export const FEE_NAMES: Record<string, string> = { monthly: "Monthly fee", returned: "Returned item fee", overdraft: "Overdraft fee", statement: "Paper statement fee", copy: "Fee for copies", analysis: "Business account fee" };

/**
 * Takes one fee. The amount comes from the fee list of the kind of account, unless `amount` is given.
 * Gives the cents taken. It gives 0, and never throws, when there is no such fee, the account is closed, blocked or holds clients' money.
 * A monthly, statement or business fee never takes an account below zero. An overdraft or returned item fee can.
 */
export async function takeFee(c: Ctx, deposit: string, kind: string, about: string, amount?: Cents): Promise<Cents> {
  const d = await one<DepositRow & { trust: boolean }>(c.q, `select x.*, coalesce(i.trust, false) trust from (${DEPOSIT} where d.id = $1) x left join product_info i on i.product = x.product`, [deposit]);
  if (!d || d.status !== "open" || d.trust || d.type === "certificate" || (await blockOn(c, deposit, "out"))) return 0;
  let take = amount ?? (await feeNow(c.q, d.product, kind, c.day))?.amount ?? 0;
  if (kind === "monthly" || kind === "statement" || kind === "analysis") take = Math.min(take, Math.max(0, d.balance));
  if (take <= 0) return 0;
  // Returned item and overdraft fees share one daily limit.
  if (kind === "overdraft" || kind === "returned") {
    const od = await feeNow(c.q, d.product, "overdraft", c.day), ret = await feeNow(c.q, d.product, "returned", c.day);
    const limit = od?.per_day ?? ret?.per_day ?? null;
    if (limit !== null && (await one<{ n: number }>(c.q, "select count(*) n from fee_taken where deposit = $1 and kind in ('overdraft','returned') and day = $2 and back is null", [deposit, c.day]))!.n >= limit) return 0;
  }
  const name = FEE_NAMES[kind] ?? "Fee";
  const entry = await post(c, { kind: "fee", memo: `${name}: ${about}`, customer: d.customer, forced: true }, [[deposit, take], [GL.inAccountFees, -take]]);
  await c.q.query("insert into fee_taken (deposit, kind, about, day, amount, entry) values ($1,$2,$3,$4,$5,$6)", [deposit, kind, about, c.day, take, entry]);
  return take;
}

/** May the bank charge for an overdraft by card or cash machine? Only after the customer said yes (12 CFR 1005.17). */
export async function cardOverdraftOk(q: Q, deposit: string): Promise<boolean> {
  return (await one<{ yes: boolean }>(q, "select yes from od_consent where deposit = $1 order by id desc limit 1", [deposit]))?.yes ?? false;
}
/** After an item was paid and left the account below zero. `card` means a card or cash machine payment. Gives the fee taken. */
export async function overdraftFee(c: Ctx, deposit: string, about: string, card = false): Promise<Cents> {
  const d = await one<{ product: string; balance: Cents }>(c.q, "select d.product, -a.balance balance from deposit d join acct a on a.id = d.id where d.id = $1", [deposit]);
  if (!d || d.balance >= 0 || (card && !(await cardOverdraftOk(c.q, deposit)))) return 0;
  const f = await feeNow(c.q, d.product, "overdraft", c.day);
  if (!f) return 0;
  return takeFee(c, deposit, "overdraft", `${about} (the account is ${usd(-d.balance)} below zero)`);
}

export interface FeeTotals { overdraft: { period: Cents; year: Cents }; returned: { period: Cents; year: Cents } }
/** The totals that each statement must show (12 CFR 1030.11(a)): this period and this calendar year. Fees given back are not taken off here. */
export async function feeTotals(q: Q, deposit: string, from: Day, to: Day): Promise<FeeTotals> {
  const of = async (kind: string): Promise<{ period: Cents; year: Cents }> => (await one<{ period: Cents; year: Cents }>(q, "select coalesce(sum(amount) filter (where day >= $3), 0)::bigint period, coalesce(sum(amount) filter (where day >= $5), 0)::bigint \"year\" from fee_taken where deposit = $1 and kind = $2 and day <= $4", [deposit, kind, from, to, `${to.slice(0, 4)}-01-01`]))!;
  return { overdraft: await of("overdraft"), returned: await of("returned") };
}
