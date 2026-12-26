// Who may do how much, whose account is whose, and the list of what changed. The core files and the area `access` share these.
import { GL, ruleOn, RuleError } from "@cb/engine";
import type { Cents, Day } from "@cb/engine";
import { loadRules, many, one } from "./db.ts";
import type { Q } from "./db.ts";
import { totals, trial } from "./ledger.ts";
import type { Ctx } from "./ledger.ts";
import { owes } from "./loans.ts";
import { usd } from "./work.ts";

export type What = "cash" | "move" | "transfer" | "loan" | "waive";
export const WHAT: Record<What, string> = { cash: "Cash out", move: "Money between owners", transfer: "Transfer to another bank", loan: "Yes to a loan", waive: "Late fee given back" };
/** The limits of each job until someone changes them. Cash and transfers without a row use the teller limit of the institution. */
export const JOB_LIMITS: [job: string, what: string, amount: Cents][] = [
  ["teller", "move", 100_000], ["lender", "move", 100_000], ["operations", "move", 100_000], ["manager", "move", 1_000_000],
  ["lender", "waive", 2_500], ["manager", "waive", 10_000], ["manager", "loan", 300_000_000],
  // Above this amount the board must vote too. It is not a job.
  ["board", "loan", 200_000_000],
];
const fallback = (c: Ctx, job: string, what: What): Cents => JOB_LIMITS.find(([j, w]) => j === job && w === what)?.[2] ?? (what === "cash" || what === "transfer" ? c.bank.cfg.tellerLimit : what === "move" ? 100_000 : 0);
/** The limit of one person: the person's own, or else that of the job. */
export async function limitOf(c: Ctx, what: What, staff = c.staff): Promise<Cents> {
  if (staff === "system") return Number.MAX_SAFE_INTEGER;
  const r = await one<{ job: string; own: Cents | null; job_amount: Cents | null }>(c.q, "select s.role job, (select amount from staff_limit where staff = s.id and what = $2) own, (select amount from job_limit where job = s.role and what = $2) job_amount from staff s where s.id = $1", [staff, what]);
  return r?.own ?? r?.job_amount ?? fallback(c, r?.job ?? "", what);
}
/** Money that goes from the account of one customer to another person needs a second person above a small limit. */
export async function otherOwner(c: Ctx, from: string, owner: string | undefined, amount: Cents): Promise<string | null> {
  if (from === "cash" || !owner) return null;
  const d = await one<{ customer: string }>(c.q, "select customer from deposit where id = $1", [from]);
  if (!d || d.customer === owner) return null;
  const top = await limitOf(c, "move");
  return amount > top ? `The money comes from the account of another customer. Above ${usd(top)} this needs a second person.` : null;
}
export async function boardAmount(c: Ctx): Promise<Cents> { return (await one<{ amount: Cents }>(c.q, "select amount from job_limit where job = 'board' and what = 'loan'"))?.amount ?? fallback(c, "board", "loan"); }

/** A customer is an insider by the person's own mark, or by the mark of the one that they count together with. */
export const INSIDER = "(c.insider or exists (select 1 from customer r where r.id = c.linked_to and r.insider))";
export async function isInsider(c: Ctx, customer: string): Promise<boolean> { return !!(await one(c.q, `select 1 from customer c where c.id = $1 and ${INSIDER}`, [customer])); }
/** Everything that all insiders owe, without one loan. */
export async function allInsidersOwe(c: Ctx, notLoan = ""): Promise<Cents> {
  let sum = 0;
  for (const r of await many<{ root: string }>(c.q, `select distinct coalesce(c.linked_to, c.id) root from customer c where ${INSIDER}`)) sum += await owes(c, r.root, notLoan);
  return sum;
}
/** Above this amount, all loans to one insider need a yes of the board first. */
export async function insiderBoardFrom(c: Ctx): Promise<Cents> {
  const kind = c.bank.cfg.kind, rules = await loadRules(c.q, kind), n = (id: string): number => Number(ruleOn(rules, id, kind, c.day)!.value);
  if (kind === "cu") return n("insider-board");
  const capital = totals(await trial(c.q)).ownersMoney;
  return Math.min(n("insider-board-top"), Math.max(n("insider-board-floor"), Math.floor((capital * n("insider-board-part")) / 100)));
}
/** Why the board must vote on this loan, or null when it need not. */
export async function needsBoard(c: Ctx, loan: { id: string; customer: string; own_part: Cents }): Promise<string | null> {
  const top = await boardAmount(c);
  if (loan.own_part > top) return `The loan is above ${usd(top)}, so the board must say yes.`;
  if (await isInsider(c, loan.customer)) {
    const from = await insiderBoardFrom(c);
    if ((await owes(c, loan.customer, loan.id)) + loan.own_part > from) return `The borrower is an insider and owes more than ${usd(from)} with this loan, so the board must say yes first.`;
  }
  return null;
}
/** More than half of the board members who work here now said yes. */
export async function boardSaidYes(c: Ctx, about: string): Promise<boolean> {
  const r = (await one<{ members: number; yes: number }>(c.q, "select count(*) members, count(y.\"by\") yes from staff s left join board_yes y on y.\"by\" = s.id and y.about = $1 where s.role = 'board' and s.active", [about]))!;
  return r.yes > 0 && r.yes * 2 > r.members;
}

/** The customer records of staff, with everyone that counts together with them. */
export const staffAccounts = async (q: Q): Promise<{ id: string; name: string }[]> => many(q, "select c.id, c.name from customer c where coalesce(c.linked_to, c.id) in (select coalesce(k.linked_to, k.id) from staff s join customer k on k.id = s.customer)");
/** Stops a person from working on their own money. It looks for customer, account, loan and entry numbers in the input. */
export async function notOwn(q: Q, staff: string, input: unknown): Promise<void> {
  const mine = await one<{ root: string }>(q, "select coalesce(k.linked_to, k.id) root from staff s join customer k on k.id = s.customer where s.id = $1", [staff]);
  if (!mine) return;
  const ids: string[] = [], entries: number[] = [];
  const walk = (x: unknown, key = ""): void => {
    if (typeof x === "string") { if (/^[CAL]-\d{4,10}$/.test(x)) ids.push(x); }
    else if (typeof x === "number") { if (key === "entry") entries.push(x); }
    else if (x && typeof x === "object") for (const [k, v] of Object.entries(x)) walk(v, k);
  };
  walk(input);
  if (!ids.length && !entries.length) return;
  const hit = await one(q, `select 1 from customer c where coalesce(c.linked_to, c.id) = $1 and c.id in (
    select unnest($2::text[]) union select customer from deposit where id = any($2) union select customer from deposit_owner where deposit = any($2)
    union select customer from loan where id = any($2) union select customer from entry where id = any($3::bigint[]))`, [mine.root, ids, entries]);
  if (hit) throw new RuleError("This is your own money, or money that counts together with it. Another person must do this.");
}

/** One lock for a customer's out-money checks and one for the bank's Fed account. Always in this order. */
export async function lockMoneyChecks(c: Ctx, customer: string): Promise<void> {
  await c.q.query("select 1 from customer where id = $1 for update", [customer]);
  await c.q.query("select 1 from acct where id = $1 for update", [GL.fed]);
}
/** Money that leaves one customer on one bank day: wires sent, instant payments, bill pay and core transfers. */
export async function outOn(c: Ctx, customer: string, day: Day): Promise<Cents> {
  return (await one<{ n: Cents }>(c.q, `select
    coalesce((select sum(amount) from pay_wire where customer = $1 and sent_day = $2 and status = 'sent'), 0)::bigint
    + coalesce((select sum(amount) from pay_instant where customer = $1 and direction = 'out' and day = $2 and status in ('sent','notsure','settled')), 0)::bigint
    + coalesce((select sum(amount) from pay_payment where customer = $1 and go_day = $2 and status in ('sent','scheduled') and way in ('transfer','check')), 0)::bigint
    + coalesce((select sum(l.amount) from entry e join line l on l.entry = e.id where e.customer = $1 and e.day = $2 and e.kind = 'transfer-out' and l.amount > 0 and l.acct like 'A-%'), 0)::bigint as n`, [customer, day]))!.n;
}

/** Writes one changed detail. The second person is the one who said yes to the command. */
export async function noteChange(c: Ctx, what: string, id: string, field: string, old: unknown, next: unknown): Promise<void> {
  const text = (x: unknown): string | null => (x === null || x === undefined ? null : String(x));
  if (text(old) === text(next)) return;
  await c.q.query("insert into change (what, id, field, old, new, day, who, second) values ($1,$2,$3,$4,$5,$6,$7,(select decided_by from command where key = $8))", [what, id, field, text(old), text(next), c.day, c.staff === "system" ? null : c.staff, c.command]);
}
