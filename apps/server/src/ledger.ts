import { add, GL, RuleError } from "@cb/engine";
import type { Cents, Day, Posting } from "@cb/engine";
import type pg from "pg";
import { many, one } from "./db.ts";
import type { Bank, Q } from "./db.ts";
import { AREAS, guard } from "./registry.ts";

/** What a piece of work can see: one open transaction, the bank, its day and who asked. */
export interface Ctx { q: pg.PoolClient; bank: Bank; day: Day; staff: string; command: string | null }
/** `forced` is for money that must move even from a blocked account, such as a court order. */
export interface Note { kind: string; memo: string; customer?: string | null; undoes?: number; forced?: boolean }

/** The ledger account for paper money that this person uses now: the person's own drawer, or the vault. */
export async function cashOf(c: Ctx): Promise<string> { for (const a of AREAS) { const x = await a.cash?.(c); if (x) return x; } return GL.cash; }
const QUIET = new Set(["interest", "deposit-interest", "interest-fix", "start"]);

/** Writes one entry. The database checks again that it adds up to zero. */
export async function post(c: Ctx, note: Note, lines: Posting | [string, Cents][]): Promise<number> {
  const list = [...lines].filter(([, v]) => v !== 0);
  if (!list.length) throw new Error(`${note.memo}: there is nothing to write`);
  if (add(list.map(([, v]) => v)) !== 0) throw new Error(`${note.memo}: the lines do not add up to zero`);
  if (new Set(list.map(([a]) => a)).size !== list.length) throw new Error(`${note.memo}: an account is there twice`);
  if (!note.forced && !QUIET.has(note.kind)) {
    // Some entries touch paper money. Tell the areas, so that the large-cash count sees every kind of cash move.
    const cash = list.some(([a]) => a === GL.cash || /^[TM]-/.test(a));
    for (const [a, v] of list) {
      if (a.startsWith("L-")) await guard(c, { what: "loan", loan: a });
      else if (a.startsWith("A-")) { const d = await getDeposit(c, a, note.kind === "cash-in"); await guard(c, { what: v > 0 ? "out" : "in", deposit: d, amount: Math.abs(v), kind: note.kind, cash, customer: note.customer ?? null }); }
      else if (a === GL.cash || /^[TM]-/.test(a)) await guard(c, { what: "cash", acct: a, amount: Math.abs(v), way: v > 0 ? "in" : "out", kind: note.kind });
    }
  }
  // Lock accounts in one fixed order, so two pieces of work cannot wait for each other.
  await c.q.query("select 1 from acct where id = any($1) order by id for update", [list.map(([a]) => a)]);
  const { rows } = await c.q.query<{ id: number }>("insert into entry (day, kind, memo, customer, command, undoes, branch) values ($1,$2,$3,$4,$5,$6,home_branch($7::text[], $8::bigint[])) returning id", [c.day, note.kind, note.memo, note.customer ?? null, c.command, note.undoes ?? null, list.map(([a]) => a), list.map(([, v]) => v)]);
  const id = rows[0]!.id;
  await c.q.query("insert into line (entry, acct, amount) select $1, a, v from unnest($2::text[], $3::bigint[]) as x(a, v)", [id, list.map(([a]) => a), list.map(([, v]) => v)]);
  // Paper money is real. A drawer or a vault cannot hold less than nothing.
  if (list.some(([a, v]) => v < 0 && (a === GL.cash || a.startsWith("T-"))) && (await one(c.q, "select 1 from acct where gl = '1000' and balance < 0 and id = any($1)", [list.map(([a]) => a)]))) throw new RuleError("There is not that much cash here. Get cash from the vault first.");
  return id;
}
export const sumPostings = (ps: Iterable<Posting>): Posting => {
  const out: Posting = new Map();
  for (const p of ps) for (const [k, v] of p) { const n = (out.get(k) ?? 0) + v; if (n === 0) out.delete(k); else out.set(k, n); }
  return out;
};
export const balance = async (q: Q, acct: string): Promise<Cents> => (await one<{ balance: number }>(q, "select balance from acct where id = $1", [acct]))?.balance ?? 0;

/** The total of each ledger code. Deposits and loans add up their own accounts. */
export async function trial(q: Q): Promise<Map<string, Cents>> {
  const rows = await many<{ code: string; total: number }>(q, "select g.code, coalesce(sum(a.balance), 0)::bigint total from gl g left join acct a on a.gl = g.code group by g.code order by g.code");
  return new Map(rows.map((r) => [r.code, r.total]));
}
export interface Totals { assets: Cents; deposits: Cents; loans: Cents; reserve: Cents; ownersMoney: Cents; income: Cents; costs: Cents; result: Cents }
/** Money that customers owe because their accounts are below zero. In the books it sits in the deposit line, with a plus. */
export const overdrawn = async (q: Q): Promise<Cents> => (await one<{ n: Cents }>(q, "select coalesce(sum(balance), 0)::bigint n from acct where gl = '2000' and balance > 0"))!.n;
/** `over` is shown as a loan, and not as a smaller debt to depositors. The books do not change. */
export function totals(t: Map<string, Cents>, over: Cents = 0): Totals {
  const of = (digit: string): Cents => add([...t].filter(([code]) => code.startsWith(digit)).map(([, v]) => v));
  const income = -of("4"), costs = of("5"), v = (c: string): Cents => t.get(c) ?? 0;
  return { assets: of("1") + over, deposits: -v("2000") + over, loans: v("1200") + v("1205") + v("1210") + v("1240") + over, reserve: v("1290"), ownersMoney: -of("3") + income - costs, income, costs, result: income - costs };
}

export interface DepositRow { id: string; number: string; customer: string; holder: string; product: string; product_name: string; type: "checking" | "savings" | "certificate"; status: string; opened: Day; matures: Day | null; term_start: Day | null; at_end: "renew" | "move" | "wait"; end_to: string | null; rate: string | null; accrued: string; paid_year: Cents; balance: Cents; min_balance: Cents; penalty_days: number; months: number | null; held: Cents; owner_kind: string; od_limit: Cents }
/** Money in a deposit account is a debt of the bank, so the ledger has it as a minus. Here it is a plus. */
export const DEPOSIT = `select d.*, c.name holder, c.kind owner_kind, p.name product_name, p.type, p.min_balance, p.penalty_days, p.months, -a.balance balance,
  coalesce((select sum(h.amount) from hold h where h.deposit = d.id and h.until > (select day from bank_day)), 0)::bigint held
  from deposit d join acct a on a.id = d.id join customer c on c.id = d.customer join product p on p.id = d.product`;
export async function getDeposit(c: Ctx, id: string, allowClosed = false): Promise<DepositRow> {
  await c.q.query("select 1 from acct where id = $1 for update", [id]);
  const d = await one<DepositRow>(c.q, `${DEPOSIT} where d.id = $1`, [id]);
  if (!d) throw new RuleError(`There is no account ${id}.`);
  if (d.status !== "open" && !allowClosed) throw new RuleError(`Account ${id} is closed.`);
  return d;
}
/** Money that can leave today: not on hold, and not part of the lowest balance that the account must keep. */
export const available = (d: DepositRow): Cents => Math.max(0, d.balance - d.held - d.min_balance);
/** `overdraft` lets a bill or a card go below zero, down to the limit of the account. Cash at the window never does. */
export const canPay = (d: DepositRow, amount: Cents, overdraft = false): boolean => amount <= available(d) || (overdraft && d.od_limit > 0 && amount <= d.balance - d.held + d.od_limit);
export function mustHave(d: DepositRow, amount: Cents, overdraft = false): void {
  if (d.type === "certificate") throw new RuleError("Money in a certificate must stay until it ends. You can close it early for a penalty.");
  if (!canPay(d, amount, overdraft)) throw new RuleError(`Not enough money. ${(available(d) / 100).toFixed(2)} can leave this account today.`);
}
/** Tax that is held and not yet sent to the IRS: the part from pay, and the part from interest and retirement money. */
export async function taxHeld(q: Q): Promise<{ pay: Cents; customers: Cents }> {
  const r = (await one<{ pay: Cents; all: Cents }>(q, "select coalesce(-sum(l.amount) filter (where e.kind in ('payroll', 'payroll-tax')), 0)::bigint pay, coalesce(-sum(l.amount), 0)::bigint \"all\" from line l join entry e on e.id = l.entry where l.acct = $1", [GL.taxHeld]))!;
  return { pay: r.pay, customers: r.all - r.pay };
}
