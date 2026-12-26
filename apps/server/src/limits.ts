// Who may do how much, whose account is whose, and the list of what changed. The core files and the area `access` share these.
import { AchError, GL, readAch, ruleOn, RuleError } from "@cb/engine";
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
/** The most that this person may say yes to. Cash and transfers have no such top until someone sets one: a manager is the one who says yes above the teller limit. */
export async function yesLimit(c: Ctx, what: What, staff: string): Promise<Cents> {
  if (what === "cash" || what === "transfer") return (await one<{ n: Cents | null }>(c.q, "select coalesce((select amount from staff_limit where staff = s.id and what = $2), (select amount from job_limit where job = s.role and what = $2)) n from staff s where s.id = $1", [staff, what]))?.n ?? Number.MAX_SAFE_INTEGER;
  return limitOf(c, what, staff);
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
  // All open loans of the borrower count together, so that two halves do not pass where the whole would not.
  const all = (await owes(c, loan.customer, loan.id)) + loan.own_part;
  if (all > top) return `The borrower's loans are above ${usd(top)} with this one, so the board must say yes.`;
  if (await isInsider(c, loan.customer)) {
    const from = await insiderBoardFrom(c);
    if (all > from) return `The borrower is an insider and owes more than ${usd(from)} with this loan, so the board must say yes first.`;
  }
  return null;
}
/** More than half of the board members who work here now said yes. */
export async function boardSaidYes(c: Ctx, about: string): Promise<boolean> {
  const r = (await one<{ members: number; yes: number }>(c.q, "select count(*) members, count(y.\"by\") yes from staff s left join board_yes y on y.\"by\" = s.id and y.about = $1 where s.role = 'board' and s.active", [about]))!;
  return r.yes > 0 && r.yes * 2 > r.members;
}

/** A loan above the person's limit needs a committee: two other managers who voted yes. */
export async function committee(c: Ctx, about: string, total: Cents, askedBy: string | null): Promise<void> {
  const top = await limitOf(c, "loan");
  if (total <= top) return;
  const votes = (await one<{ n: number }>(c.q, "select count(*) n from loan_vote v join staff s on s.id = v.\"by\" where v.loan = $1 and s.active and s.role = 'manager' and s.id <> $2 and s.id is distinct from $3", [about, c.staff, askedBy]))!.n;
  if (votes < 2) throw new RuleError(`This is above your limit of ${usd(top)}. A loan committee must say yes first: two other managers. ${votes} did so far.`);
}
/** What the borrower of a bought part has with us in bought parts, with this one. */
export async function boughtTotal(q: Q, b: { id: string; borrower: string; amount: Cents }): Promise<Cents> {
  return b.amount + (await one<{ n: Cents }>(q, "select coalesce(sum(case when status = 'active' then (part->>'principal')::bigint else amount end), 0)::bigint n from bought where lower(borrower) = lower($1) and status in ('accepted','active') and id <> $2", [b.borrower, b.id]))!.n;
}
/** What this person did alone today: cash that left, transfers or fees given back. A second command of the same person waits its turn. */
export async function doneToday(c: Ctx, what: "cash" | "transfer" | "waive"): Promise<Cents> {
  // Customers of online banking share one name here. Each of them has a daily limit in that area.
  if (c.staff === "online") return 0;
  await c.q.query("select pg_advisory_xact_lock(2, hashtext($1))", [c.staff]);
  const types = { cash: ["cash.out", "loan.fund", "visit.do"], transfer: ["transfer.send"], waive: ["loan.waive", "line.waive"] }[what];
  return (await one<{ n: Cents }>(c.q, `select coalesce(sum(case when x.type = 'loan.fund' then (select (l.terms->>'principal')::bigint from loan l where l.id = x.input->>'loan') when x.type = 'visit.do' then (select coalesce(sum(case s->>'type' when 'cash.out' then (s->>'amount')::bigint when 'cashback' then (s->>'back')::bigint else 0 end), 0) from jsonb_array_elements(x.input->'steps') s) else (x.input->>'amount')::bigint end), 0)::bigint n
    from command x where x.made_by = $1 and x.day = $2 and x.type = any($3) and x.status = 'done' and x.decided_by is null and x.key is distinct from $4 and (x.type <> 'loan.fund' or x.input->>'to' = 'cash')`, [c.staff, c.day, types, c.command]))!.n;
}
/** Says why a second person is needed, when this amount with today's earlier ones is above the limit. */
export async function overToday(c: Ctx, what: "cash" | "transfer" | "waive", amount: Cents, words: string): Promise<string | null> {
  const top = await limitOf(c, what);
  return (await doneToday(c, what)) + amount > top ? `More than ${usd(top)} ${words} by one person in one day needs a second person.` : null;
}
/** The limit that the second person needs for a waiting command, and the amount. */
export async function neededBy(q: Q, type: string, x: Record<string, unknown>): Promise<{ what: What; amount: Cents } | null> {
  const amount = Number(x["amount"] ?? 0);
  if (type === "cash.out") return { what: "cash", amount };
  if (type === "visit.do") {
    const cash = ((x["steps"] ?? []) as { type: string; amount?: number; back?: number }[]).reduce((t, s) => t + (s.type === "cash.out" ? s.amount ?? 0 : s.type === "cashback" ? s.back ?? 0 : 0), 0);
    return cash > 0 ? { what: "cash", amount: cash } : null;
  }
  if (type === "transfer.send") return { what: "transfer", amount };
  if (type === "loan.waive") return { what: "waive", amount };
  if (type === "move" || type === "loan.pay" || type === "deposit.open") return { what: "move", amount };
  if (type === "loan.fund" && x["to"] === "cash") return { what: "cash", amount: (await one<{ n: Cents }>(q, "select (terms->>'principal')::bigint n from loan where id = $1", [x["loan"]]))?.n ?? 0 };
  if (type === "part.answer") { const b = await one<{ id: string; borrower: string; amount: Cents }>(q, "select id, borrower, amount from bought where id = $1", [x["part"]]); return b ? { what: "loan", amount: await boughtTotal(q, b) } : null; }
  return null;
}
/** True when a transfer file moves money on an account of this person, or of someone who counts together with them. */
export async function ownInFile(q: Q, staff: string, content: string): Promise<boolean> {
  let entries;
  try { entries = readAch(content).batches.flatMap((b) => b.entries); } catch (e) { if (e instanceof AchError) return false; throw e; }
  return !!(await one(q, `select 1 from staff s join customer k on k.id = s.customer join customer c on coalesce(c.linked_to, c.id) = coalesce(k.linked_to, k.id)
    join deposit d on d.customer = c.id or exists (select 1 from deposit_owner o where o.deposit = d.id and o.customer = c.id)
    where s.id = $1 and (d.number = any($2) or d.id in (select deposit from transfer where trace = any($3)))`, [staff, entries.map((e) => e.account), entries.flatMap((e) => e.returns?.trace ?? [])]));
}

/** The customer records of staff, with everyone that counts together with them. */
export const staffAccounts = async (q: Q): Promise<{ id: string; name: string }[]> => many(q, "select c.id, c.name from customer c where coalesce(c.linked_to, c.id) in (select coalesce(k.linked_to, k.id) from staff s join customer k on k.id = s.customer)");
/** Stops a person from working on their own money. It looks for customer, account, loan and entry numbers in the input. */
export async function notOwn(q: Q, staff: string, input: unknown): Promise<void> {
  const mine = await one<{ root: string }>(q, "select coalesce(k.linked_to, k.id) root from staff s join customer k on k.id = s.customer where s.id = $1", [staff]);
  if (!mine) return;
  const ids: string[] = [], entries: number[] = [];
  const walk = (x: unknown, key = ""): void => {
    if (typeof x === "string") { const found = /^([CAL]-\d{4,10})(\s|$)/.exec(x); if (found) ids.push(found[1]!); }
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
