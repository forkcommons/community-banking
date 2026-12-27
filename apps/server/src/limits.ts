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
// One rule for money that goes from a person's account to somebody else at the bank's counter: moves, loan and line payments,
// retirement and trust money, escrow, fees, bank checks. Above a small limit for one person in one day it needs a second person.
// Payments that a customer sends out (wire, instant, bill pay, transfer) keep their own daily limits for each customer.
type In = Record<string, unknown>;
export interface Move { type: string; input: object }
/** Who gets the money of each command that may take it from an account, and how much. */
const RECEIVERS: Record<string, (q: Q, x: In, owner: { id: string; name: string }) => Promise<{ to: unknown; amount: unknown } | null>> = {
  "move": async (q, x) => ({ to: await customerAt(q, "select customer id from deposit where id = $1", x["to"]), amount: x["amount"] }),
  "deposit.open": async (_q, x) => ({ to: x["customer"], amount: x["amount"] }),
  "ira.open": async (_q, x) => ({ to: x["customer"], amount: x["amount"] }),
  "trust.open": async (_q, x) => ({ to: x["customer"], amount: x["amount"] }),
  "ira.put": async (q, x) => ({ to: await customerAt(q, "select customer id from deposit where id = $1", x["deposit"]), amount: x["amount"] }),
  "trust.in": async (q, x) => ({ to: await customerAt(q, "select d.customer id from trust_client t join deposit d on d.id = t.deposit where t.id = $1", x["client"]), amount: x["amount"] }),
  "loan.pay": async (q, x) => ({ to: await customerAt(q, "select customer id from loan where id = $1", x["loan"]), amount: x["amount"] }),
  "line.pay": async (q, x) => ({ to: await customerAt(q, "select customer id from credit_line where id = $1", x["line"]), amount: x["amount"] }),
  "escrow.pay": async (q, x) => ({ to: await customerAt(q, "select customer id from escrow where id = $1", x["escrow"]), amount: x["amount"] }),
  "overdraft.recover": async (q, x) => ({ to: await customerAt(q, "select d.customer id from od_loss l join deposit d on d.id = l.deposit where l.id = $1", x["loss"]), amount: x["amount"] }),
  // Box rent is owed by the renters. Money of anybody else is another person's money.
  "box.rent": async (q, x) => {
    const own = await one(q, "select 1 from box_renter r join deposit d on d.customer = r.customer where r.box = $1 and d.id = $2", [x["box"], x["from"]]);
    const box = await one<{ rent: Cents; renter: string | null }>(q, "select rent, renter from box where id = $1", [x["box"]]);
    return box ? { to: own ? await customerAt(q, "select customer id from deposit where id = $1", x["from"]) : box.renter, amount: box.rent } : null;
  },
  "gov.first-fee": async (q, x) => (x["charge"] ? { to: await customerAt(q, "select customer id from loan where id = $1", x["loan"]), amount: (await one<{ first_fee: Cents }>(q, "select first_fee from gov_loan where loan = $1", [x["loan"]]))?.first_fee } : null),
  // A bank check goes to the person named on it. It is the owner's own money only when that name is the owner's.
  "bankcheck.sell": async (q, x, owner) => ({ to: String(x["payee"] ?? "").trim().toLowerCase() === owner.name.trim().toLowerCase() ? await customerAt(q, "select customer id from deposit where id = $1", x["from"]) : "payee", amount: x["amount"] }),
};
const customerAt = async (q: Q, sql: string, key: unknown): Promise<string | null> => (await one<{ id: string | null }>(q, sql, [key]))?.id ?? null;
/** What these steps take from accounts of people who do not receive it. */
export async function otherMoney(q: Q, steps: Move[]): Promise<Cents> {
  let sum = 0;
  for (const s of steps) {
    const x = s.input as In, from = x["from"];
    if (typeof from !== "string" || from === "cash" || from === "fed" || !Object.hasOwn(RECEIVERS, s.type)) continue;
    const owner = await one<{ id: string; name: string }>(q, "select c.id, c.name from deposit d join customer c on c.id = d.customer where d.id = $1", [from]);
    const m = owner && await RECEIVERS[s.type]!(q, x, owner);
    if (m && m.to && m.to !== owner.id) sum += Number(m.amount ?? 0);
  }
  return sum;
}
/** A visit is its steps. */
const stepsOf = (type: string, input: object): Move[] => (type === "visit.do" ? ((input as In)["steps"] as ({ type: string } & In)[] ?? []).map((s) => ({ type: s.type, input: s })) : [{ type, input }]);
/** What this person moved alone today from one customer's account to somebody else, so that parts do not pass where the whole would not. */
async function movedToday(c: Ctx): Promise<Cents> {
  if (c.staff === "online" || c.staff === "system") return 0;
  await c.q.query("select pg_advisory_xact_lock(2, hashtext($1))", [c.staff]);
  const done = await many<{ type: string; input: object }>(c.q, "select type, input from command where made_by = $1 and day = $2 and status = 'done' and decided_by is null and key is distinct from $3 and type = any($4)",
    [c.staff, c.day, c.command, [...Object.keys(RECEIVERS), "visit.do"]]);
  return otherMoney(c.q, done.flatMap((d) => stepsOf(d.type, d.input)));
}
/** Why a second person is needed for this command, or for all the steps of a visit together, or null. */
export async function otherOwner(c: Ctx, type: string, input: object): Promise<string | null> {
  const now = await otherMoney(c.q, stepsOf(type, input));
  if (!now) return null;
  const top = await limitOf(c, "move");
  return now + (await movedToday(c)) > top ? `The money comes from the account of another customer. Above ${usd(top)} by one person in one day this needs a second person.` : null;
}
export async function boardAmount(c: Ctx): Promise<Cents> { return (await one<{ amount: Cents }>(c.q, "select amount from job_limit where job = 'board' and what = 'loan'"))?.amount ?? fallback(c, "board", "loan"); }

/** A customer is an insider by the person's own mark, or by the mark of the one that they count together with. */
export const INSIDER = "(c.insider or exists (select 1 from customer r where r.id = c.linked_to and r.insider))";
export async function isInsider(c: Ctx, customer: string): Promise<boolean> { return !!(await one(c.q, `select 1 from customer c where c.id = $1 and ${INSIDER}`, [customer])); }
/** The insiders on one loan or line: the borrower, and each co-borrower and guarantor (12 CFR 215.3: a guarantee is credit to the one who gives it). */
export async function insidersOn(c: Ctx, customer: string, id = ""): Promise<string[]> {
  return (await many<{ id: string }>(c.q, `select c.id from customer c where (c.id = $1 or c.id in (select customer from app_party where loan = $2)) and ${INSIDER} order by (c.id = $1) desc, c.id`, [customer, id])).map((x) => x.id);
}
/** What an insider owes us, and what the insider promised to pay for others, without one loan or line. */
export async function insiderOwes(c: Ctx, customer: string, notId = ""): Promise<Cents> {
  const promised = (await one<{ n: Cents }>(c.q, `with root as (select coalesce(linked_to, id) id from customer where id = $1), grp as (select x.id from customer x, root where x.id = root.id or x.linked_to = root.id)
    select coalesce(sum(d.ours), 0)::bigint n from debt d where d.status in ('approved','active') and d.id <> $2 and d.customer not in (select id from grp) and exists (select 1 from app_party a where a.loan = d.id and a.customer in (select id from grp))`, [customer, notId]))!.n;
  return (await owes(c, customer, notId)) + promised;
}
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
  for (const who of await insidersOn(c, loan.customer, loan.id)) {
    const from = await insiderBoardFrom(c), his = who === loan.customer ? all : (await insiderOwes(c, who, loan.id)) + loan.own_part;
    if (his > from) return `${who === loan.customer ? "The borrower is an insider and owes" : "An insider borrows too or guarantees this, and owes"} more than ${usd(from)} with this loan, so the board must say yes first.`;
  }
  return null;
}
/** More than half of the board members who work here now said yes. */
export async function boardSaidYes(c: Ctx, about: string, since: Day | null = null): Promise<boolean> {
  const r = (await one<{ members: number; yes: number }>(c.q, "select count(distinct s.id) members, count(distinct y.\"by\") yes from staff s left join board_yes y on y.\"by\" = s.id and (y.about = $1 or ($2::date is not null and y.about like $1 || ' limit %')) and ($2::date is null or y.day >= $2) where s.role = 'board' and s.active", [about, since]))!;
  return r.yes > 0 && r.yes * 2 > r.members;
}

/** A loan above the person's limit needs a committee: two other managers who voted yes. */
export async function committee(c: Ctx, about: string, total: Cents, askedBy: string | null): Promise<void> {
  const top = await limitOf(c, "loan");
  if (total <= top) return;
  const votes = (await one<{ n: number }>(c.q, "select count(*) n from loan_vote v join staff s on s.id = v.\"by\" where v.loan = $1 and s.active and s.role = 'manager' and s.id <> $2 and s.id is distinct from $3", [about, c.staff, askedBy]))!.n;
  if (votes < 2) throw new RuleError(`This is above your limit of ${usd(top)}. A loan committee must say yes first: two other managers. ${votes} did so far.`);
}
/** A large loan or line needs a committee of managers, and a very large one or an insider's one needs the board. `about` is what they vote on. */
export async function mayApprove(c: Ctx, l: { id: string; customer: string; own_part: Cents; asked_by: string | null }, about = l.id): Promise<void> {
  await committee(c, about, (await owes(c, l.customer, l.id)) + l.own_part, l.asked_by);
  const why = await needsBoard(c, l);
  if (why && !(await boardSaidYes(c, about))) throw new RuleError(`${why} The board did not say yes yet${about === l.id ? "" : ` (${about})`}.`);
}
/** True when an insider asks and no loan to another person can show what the usual rate is. */
export const noPeer = (checks: { id: string; status: string }[]): boolean => checks.some((f) => f.id === "insider-terms" && f.status === "watch");
export async function reasonAndBoard(c: Ctx, loan: string, about: string, why: string | undefined): Promise<void> {
  const need = "There is no loan to compare with, so write the reason for this rate, and the board must say yes.";
  if (!why) throw new RuleError(need);
  if (!(await boardSaidYes(c, about))) throw new RuleError(`${need} The board did not say yes yet (${about}).`);
  await noteChange(c, "insider loan", loan, "reason for the rate", null, why);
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
  const types = { cash: ["cash.out", "loan.fund", "line.draw", "visit.do"], transfer: ["transfer.send"], waive: ["loan.waive", "line.waive"] }[what];
  return (await one<{ n: Cents }>(c.q, `select coalesce(sum(case when x.type = 'loan.fund' then (select (l.terms->>'principal')::bigint from loan l where l.id = x.input->>'loan') when x.type = 'visit.do' then (select coalesce(sum(case s->>'type' when 'cash.out' then (s->>'amount')::bigint when 'cashback' then (s->>'back')::bigint else 0 end), 0) from jsonb_array_elements(x.input->'steps') s) else (x.input->>'amount')::bigint end), 0)::bigint n
    from command x where x.made_by = $1 and x.day = $2 and x.type = any($3) and x.status = 'done' and x.decided_by is null and x.key is distinct from $4 and (x.type not in ('loan.fund', 'line.draw') or x.input->>'to' = 'cash')`, [c.staff, c.day, types, c.command]))!.n;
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
    if (cash > 0) return { what: "cash", amount: cash };
    const other = await otherMoney(q, stepsOf(type, x));
    return other > 0 ? { what: "move", amount: other } : null;
  }
  if (type === "line.draw" && x["to"] === "cash") return { what: "cash", amount };
  if (type === "transfer.send") return { what: "transfer", amount };
  if (type === "loan.waive" || type === "line.waive") return { what: "waive", amount };
  if (type === "fee.back") return { what: "waive", amount: (await one<{ amount: Cents }>(q, "select amount from fee_taken where id = $1", [x["fee"]]))?.amount ?? 0 };
  if (type === "move" || type === "loan.pay" || type === "line.pay" || type === "deposit.open") return { what: "move", amount };
  if (type === "loan.fund" && x["to"] === "cash") return { what: "cash", amount: (await one<{ n: Cents }>(q, "select (terms->>'principal')::bigint n from loan where id = $1", [x["loan"]]))?.n ?? 0 };
  if (type === "part.answer") { const b = await one<{ id: string; borrower: string; amount: Cents }>(q, "select id, borrower, amount from bought where id = $1", [x["part"]]); return b ? { what: "loan", amount: await boughtTotal(q, b) } : null; }
  const other = await otherMoney(q, [{ type, input: x }]);
  return other > 0 ? { what: "move", amount: other } : null;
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
/** What a teller or lender reads in place of a colleague's name and words. */
export const STAFF_NAME = "Staff account";
/** One list: its rows, the record numbers of a row (customer, account, loan, line, card), and the names of the fields to replace. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Hide = [rows: readonly any[], who: (row: any) => unknown[], blank: string];
/** Which of these record numbers belong to a colleague: by the staff link, as joint owner, or as co-borrower. */
export async function theirNumbers(q: Q, numbers: string[]): Promise<Set<string>> {
  // An unclear item belongs to the records that were written down with it.
  const items = await many<{ id: string; whose: string[] }>(q, "select id, whose from unclear where id = any($1) and whose <> '{}'", [numbers]);
  const by = (table: string, key = "id", owner = "customer"): string => `select ${key}::text from ${table}, s where ${owner} = any(s.ids)`;
  const sql = [
    "select unnest(ids) from s", "select id from d", "select number from d",
    ...["loan", "credit_line", "escrow", "taken", "dispute", "complaint", "card_dispute", "card_credit_app", "pay_payee", "pay_plan", "pay_wire", "pay_instant", "pay_payment", "online_user"].map((t) => by(t)),
    by("pay_wire", "unclear_acct"), by("pay_instant", "unclear_acct"), by("app_party", "loan"), by("box", "id", "renter"), by("box_renter", "box"),
    "select id from card where deposit in (select id from d)", "select number from bank_check where from_account in (select id from d)", by("bank_check", "number", "buyer"),
    "select r.id from rate_offer r join loan l on l.id = r.loan, s where l.customer = any(s.ids)",
  ].join(" union all ");
  const found = new Set((await many<{ n: string }>(q, `with s as (select coalesce(array_agg(c.id), '{}') ids from customer c where coalesce(c.linked_to, c.id) in (select coalesce(k.linked_to, k.id) from staff st join customer k on k.id = st.customer)),
    d as (select d.id, d.number from deposit d, s where d.customer = any(s.ids) or d.id in (select o.deposit from deposit_owner o where o.customer = any(s.ids)))
    select n from unnest($1::text[]) n where n in (${sql})`, [[...numbers, ...items.flatMap((i) => i.whose)]])).map((r) => r.n));
  for (const i of items) if (i.whose.some((n) => found.has(n))) found.add(i.id);
  return found;
}
/** Replaces the named fields in the rows of colleagues: names and words say "Staff account", amounts, rates and days are empty, lists have nothing in them. One query for all the lists. */
export async function hideRows(q: Q, lists: Hide[]): Promise<void> {
  const of = (who: Hide[1], row: unknown): string[] => who(row).flat().filter((n) => n !== null && n !== undefined && n !== "").map(String);
  const numbers = [...new Set(lists.flatMap(([rows, who]) => rows.flatMap((r) => of(who, r))))];
  if (!numbers.length) return;
  const theirs = await theirNumbers(q, numbers);
  for (const [rows, who, blank] of lists) for (const row of rows) {
    if (!of(who, row).some((n) => theirs.has(n))) continue;
    for (const f of blank.split(" ")) {
      const v = row[f];
      if (v === null || v === undefined || v === "" || typeof v === "boolean") continue;
      // A list stays a list, so that a page can still walk it. A day must not become words that look like a broken day.
      row[f] = Array.isArray(v) ? [] : typeof v === "string" && !/^(-?\d+(\.\d+)?%?|\d{4}-\d\d-\d\d.*)$/.test(v) ? STAFF_NAME : null;
    }
  }
}
/** Every table whose own number is written like X-00012, with the customers it belongs to. $2 is the list of numbers in the input. */
const OWNED_BY_NUMBER = [
  "select unnest($2::text[])",
  ...["deposit", "loan", "credit_line", "escrow", "taken", "dispute", "complaint", "card_dispute", "card_credit_app", "pay_payee", "pay_plan", "pay_wire", "pay_instant", "pay_payment", "online_user"].map((t) => `select customer from ${t} where id = any($2)`),
  "select customer from deposit_owner where deposit = any($2)",
  "select customer from app_party where loan = any($2)",
  "select d.customer from card k join deposit d on d.id = k.deposit where k.id = any($2)",
  "select o.customer from card k join deposit_owner o on o.deposit = k.deposit where k.id = any($2)",
  "select renter from box where id = any($2)", "select customer from box_renter where box = any($2)",
  "select l.customer from rate_offer r join loan l on l.id = r.loan where r.id = any($2)",
];
/** The customers of the accounts that a query names: the holder and the other owners. */
const owners = (accounts: string): string => `select customer from deposit where id in (${accounts}) union select customer from deposit_owner where deposit in (${accounts})`;
const ofLoan = (loans: string): string => `select customer from loan where id in (${loans}) union select customer from credit_line where id in (${loans}) union select customer from app_party where loan in (${loans})`;
const byAccount = (table: string): string => owners(`select deposit from ${table} where id = any($1)`);
const column = (table: string): string => `select customer from ${table} where id = any($1)`;
/** Inputs that name a thing by a plain number: the name of the field, or "command:field" where one name means several things. $1 is the numbers. */
const OWNED_BY_FIELD: Record<string, string> = {
  entry: column("entry"),
  collateral: `select owner from collateral where id = any($1) union ${ofLoan("select loan from pledge where collateral = any($1)")}`,
  client: byAccount("trust_client"), signer: byAccount("signer"), repeat: byAccount("ach_repeat"), permission: byAccount("ach_auth"), stop: byAccount("check_stop"),
  transfer: byAccount("transfer"), auth: byAccount("card_auth"), auths: byAccount("card_auth"), final: byAccount("card_auth"),
  apply: column("online_apply"), company: column("ach_company"), letter: column("letter"), paper: column("document"), check: column("check_item"), alert: column("alert"), ctr: column("ctr"), sar: column("sar"),
  fraud: `${column("fraud")} union ${byAccount("fraud")}`,
  drop: `${column("night_drop")} union ${byAccount("night_drop")}`,
  actor: `${column("cust_actor")} union select agent from cust_actor where id = any($1)`,
  "check.decide:item": byAccount("on_us"), "payment.decide:item": byAccount("ach_decision"),
  "escrow.item.edit:item": "select e.customer from escrow_item i join escrow e on e.id = i.escrow where i.id = any($1)",
  "escrow.item.end:item": "select e.customer from escrow_item i join escrow e on e.id = i.escrow where i.id = any($1)",
  "paper.get:paper": ofLoan("select loan from loan_paper where id = any($1)"),
  "bureau.resolve:dispute": ofLoan("select loan from bureau_dispute where id = any($1)"),
  "case.decide:case": column("case_file"),
  "hold.release:hold": byAccount("hold"), "block.release:block": byAccount("block"), "order.lift:order": byAccount("cust_order"), "order.notice:order": byAccount("cust_order"), "order.pay:order": byAccount("cust_order"),
  "statement.send:statement": column("statement"), "batch.send:batch": "select c.customer from ach_batch b join ach_company c on c.id = b.company where b.id = any($1)",
  "batch.cancel:batch": "select c.customer from ach_batch b join ach_company c on c.id = b.company where b.id = any($1)",
};
/** Stops a person from working on their own money. It looks for every number in the input that belongs to a customer. */
export async function notOwn(q: Q, staff: string, input: unknown, type = ""): Promise<void> {
  const mine = await one<{ root: string }>(q, "select coalesce(k.linked_to, k.id) root from staff s join customer k on k.id = s.customer where s.id = $1", [staff]);
  if (mine && await touches(q, [mine.root], input, type)) throw new RuleError("This is your own money, or money that counts together with it. Another person must do this.");
}
/** True when a command's input names a thing that belongs to one of these customers, or to a record that counts together with them. */
export async function touches(q: Q, roots: string[], input: unknown, type = ""): Promise<boolean> {
  const ids: string[] = [], accounts: string[] = [], numbers = new Map<string, number[]>(), inFile: [number, number][] = [];
  const walk = (x: unknown, key = ""): void => {
    if (typeof x === "string") {
      const found = /^([A-Z]{1,3}-\d{1,10})(\s|$)/.exec(x); if (found) ids.push(found[1]!);
      // The number of an account, and the number of a bank check.
      if (key === "account" || key === "number") accounts.push(x);
    } else if (typeof x === "number") {
      const sql = OWNED_BY_FIELD[`${type}:${key}`] ?? OWNED_BY_FIELD[key];
      if (sql) numbers.set(sql, [...(numbers.get(sql) ?? []), x]);
    } else if (Array.isArray(x)) { for (const v of x) walk(v, key); } else if (x && typeof x === "object") {
      const o = x as Record<string, unknown>;
      if (typeof o["file"] === "number" && typeof o["n"] === "number") inFile.push([o["file"], o["n"]]);
      for (const [k, v] of Object.entries(o)) walk(v, k);
    }
  };
  walk(input);
  const own = async (sql: string, list: unknown[]): Promise<boolean> => !!(await one(q, `select 1 from customer c where coalesce(c.linked_to, c.id) = any($2) and c.id in (${sql}) limit 1`, [list, roots]));
  let hit = false;
  if (ids.length) hit = !!(await one(q, `select 1 from customer c where coalesce(c.linked_to, c.id) = any($1) and c.id in (${OWNED_BY_NUMBER.join(" union ")}) limit 1`, [roots, ids]));
  for (const [sql, list] of numbers) hit ||= await own(sql, list);
  if (accounts.length) hit ||= await own(`${owners("select id from deposit where number = any($1)")} union select buyer from bank_check where number = any($1) union ${owners("select from_account from bank_check where number = any($1)")}`, accounts);
  for (const [file, n] of inFile) hit ||= !!(await one(q, `select 1 from customer c where coalesce(c.linked_to, c.id) = any($1) and c.id in (${owners("select d.id from ach_item i join deposit d on d.number = i.account where i.file = $2 and i.n = $3")}) limit 1`, [roots, file, n]));
  return hit;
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
