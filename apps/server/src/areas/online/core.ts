// What every part of online banking uses: the signed-in person, the one rights test `mine`, messages and plain words.
import { RuleError } from "@cb/engine";
import type { Cents, Day } from "@cb/engine";
import { many, one, tx } from "../../db.ts";
import type { Bank, Q } from "../../db.ts";
import { BadRequest } from "../../define.ts";
import type { Def } from "../../define.ts";
import { AREAS } from "../../registry.ts";
import type { Ctx } from "../../ledger.ts";
import { DEPOSIT } from "../../ledger.ts";
import type { DepositRow } from "../../ledger.ts";
import { LOAN } from "../../loans.ts";
import type { LoanRow } from "../../loans.ts";

/** A command of any part of the bank, if this bank has it. Areas cannot import commands.ts at the start, because it reads all areas. */
export const commandOf = (type: string): Def<object> | undefined => AREAS.map((a) => a.commands?.[type]).find((d) => d !== undefined) as Def<object> | undefined;
/** The staff row that commands of customers run under. Nobody can sign in as it. The customer is written in each command. */
export const ONLINE = "online";
// The bank's own choices, not the law. Above RISKY, the second step is asked again.
export const RISKY_ABOVE: Cents = 100_000, DAY_LIMIT: Cents = 250_000, MOST_LIMIT: Cents = 1_000_000;

export interface User { id: string; customer: string; name: string; role: "person" | "owner" | "member"; status: "invited" | "active" | "closed"; login: string | null; password: string | null; second: "app" | "text"; totp: string | null; phone: string | null; locked: Day | null; day_limit: Cents; person: number | null; checked: boolean; language: "en" | "es" | null }
export type Right = "see" | "pay" | "approve";

export const today = async (q: Q): Promise<Day> => (await one<{ day: Day }>(q, "select day from bank_day"))!.day;
export const userRow = (q: Q, id: string): Promise<User | undefined> => one<User>(q, "select * from online_user where id = $1", [id]);

/** A piece of work of the program itself, such as a letter at sign-in. */
export const system = <T>(b: Bank, work: (c: Ctx) => Promise<T>): Promise<T> => tx(b.pool, async (q) => work({ q, bank: b, day: await today(q), staff: "system", command: null }));

/**
 * Why this person can give no order about this account online, or null. The same cases as at the window need the window:
 * owners who must sign together, signers, and a guardian, conservator or representative payee of anyone concerned.
 * `takesMoney` is false for money that only comes in.
 */
async function noPay(q: Q, deposit: DepositRow, person: User, need: Right, takesMoney: boolean): Promise<string | null> {
  if (deposit.status !== "open") return "This account is closed.";
  if (deposit.type === "certificate") return "Money in a certificate must stay until it ends.";
  if (!takesMoney) return null;
  if (await one(q, "select 1 from cust_account where deposit = $1 and together", [deposit.id])) return "The owners of this account must act together. Please come to us with all owners.";
  // An account with signers: money leaves on the order of a signer, up to that signer's limit.
  if (need === "pay" && await hasSigners(q, deposit.id) && (await signerLimit(q, person, deposit.id)) === null) return "Only a person who signs for this account can pay from it. Please come to us with all owners who must sign.";
  const acting = await one(q, `select 1 from cust_actor a, bank_day d where a.role in ('guardian','conservator','payee') and a.ended is null and a.from_day <= d.day and (a.until is null or a.until >= d.day)
    and a.customer in (select $2 union select $3 union select customer from deposit_owner where deposit = $1 and role = 'joint')`, [deposit.id, deposit.customer, person.customer]);
  const trust = await one(q, "select 1 from product_info where product = $1 and (trust or ira is not null or payout is not null)", [deposit.product]);
  return acting || trust ? "This account cannot send money online. Please call us." : null;
}
export const hasSigners = async (q: Q, deposit: string): Promise<boolean> => !!(await one(q, "select 1 from signer where deposit = $1 and active", [deposit]));
/** How much this person may sign for on the account, or null. Only a person whom the bank has checked can be a signer online. */
export async function signerLimit(q: Q, u: User, deposit: string): Promise<Cents | null> {
  if (!u.checked || !u.person) return null;
  return (await one<{ n: Cents }>(q, "select s.limit_amount n from signer s join online_person p on lower(trim(p.name)) = lower(trim(s.name)) where p.id = $1 and s.deposit = $2 and s.active order by s.limit_amount desc limit 1", [u.person, deposit]))?.n ?? null;
}
/** Above the account's "two must sign" amount, both people of a business must be signers. */
export const needsTwoSigners = async (q: Q, deposit: string, amount: Cents): Promise<boolean> => !!(await one(q, "select 1 from sign_rule where deposit = $1 and two_above < $2", [deposit, amount])) && await hasSigners(q, deposit);
/** For the window rule of signers: an online order of signers counts as their signature, and is written down as one. */
export async function signedOnline(c: Ctx, deposit: string, amount: Cents, kind: string): Promise<boolean> {
  const k = c.command ? await one<{ u: string | null }>(c.q, "select input->>'online' u from command where key = $1 and made_by = $2", [c.command, ONLINE]) : undefined;
  const maker = k?.u ? await userRow(c.q, k.u) : undefined;
  // The fee for a stop or for new checks, which anyone who may act orders without a signature.
  if (maker && (kind === "stop-fee" || kind === "checkbook-fee")) return true;
  if (!maker || ((await signerLimit(c.q, maker, deposit)) ?? -1) < amount) return false;
  const names = [maker];
  if (await needsTwoSigners(c.q, deposit, amount)) {
    const r = await one<{ second: string }>(c.q, "select second from online_request where run = $1", [c.command]);
    const second = r ? await userRow(c.q, r.second) : undefined;
    if (!second || second.person === maker.person || ((await signerLimit(c.q, second, deposit)) ?? -1) < amount) return false;
    names.push(second);
  }
  await c.q.query("insert into slip (deposit, day, amount, signers, used) values ($1,$2,$3,$4,$2)", [deposit, c.day, amount, `${names.map((u) => u.name).join(" and ")} (online banking)`]);
  return true;
}
const right = async (q: Q, u: User, account: string): Promise<{ see: boolean; pay: boolean; approve: boolean; top: Cents } | null> => {
  const r = await one<{ may_see: boolean; may_pay: boolean; may_approve: boolean; top: Cents }>(q, 'select may_see, may_pay, may_approve, top from online_right where "user" = $1 and account = $2', [u.id, account]);
  return r ? { see: r.may_see, pay: r.may_pay, approve: r.may_approve, top: r.top } : null;
};
export interface Mine { id: string; deposit: DepositRow | null; loan: LoanRow | null; top: Cents | null }
/**
 * The one test of rights. Gives the account or loan only if it belongs to this person and the person may do this.
 * An account of someone else looks the same as one that does not exist.
 */
export async function mine(q: Q, person: User, account: string, need: Right, takesMoney = true): Promise<Mine> {
  const none = new BadRequest("There is no such account.", 404);
  if (person.status !== "active" || person.locked) throw none;
  let out: Mine;
  if (/^A-\d+$/.test(account)) {
    const d = await one<DepositRow>(q, `${DEPOSIT} where d.id = $1`, [account]);
    if (!d) throw none;
    const joint = person.role === "person" && !!(await one(q, "select 1 from deposit_owner where deposit = $1 and customer = $2 and role = 'joint'", [d.id, person.customer]));
    if (d.customer !== person.customer && !joint) throw none;
    out = { id: d.id, deposit: d, loan: null, top: null };
  } else if (/^L-\d+$/.test(account)) {
    const l = await one<LoanRow>(q, `${LOAN} where l.id = $1 and l.status in ('approved','active','paid')`, [account]);
    if (!l || l.customer !== person.customer) throw none;
    out = { id: l.id, deposit: null, loan: l, top: null };
  } else throw none;
  if (person.role === "member") {
    const r = await right(q, person, account);
    if (!r?.see) throw none;
    if (need !== "see" && !r[need]) throw new BadRequest("Your business did not give you this right.", 403);
    if (need === "approve" && !person.checked) throw new BadRequest("The bank has not said yes to this person yet.", 403);
    out.top = r.top;
  }
  if (need !== "see" && out.deposit) {
    const why = await noPay(q, out.deposit, person, need, takesMoney);
    if (why) throw new BadRequest(why, 403);
    const signs = need === "pay" && takesMoney && await hasSigners(q, out.deposit.id) ? await signerLimit(q, person, out.deposit.id) : null;
    if (signs !== null) out.top = out.top === null ? signs : Math.min(out.top, signs);
  }
  return out;
}
/**
 * At the bank's yes: is what was asked still allowed? Rights can be taken away while a request waits.
 * Returns why not, or null.
 */
export async function stillMay(q: Q, key: string, type: string, input: Record<string, unknown>, user: string): Promise<string | null> {
  const no = "The person who asked, or who said yes for the business, may not do this now.";
  const u = await userRow(q, user);
  if (!u || u.status !== "active" || u.locked || await one(q, "select 1 from cust_death where customer = $1", [u.customer])) return "The customer's online banking is closed or locked now.";
  const r = await one<{ user: string; second: string; account: string; amount: Cents }>(q, 'select "user", second, account, amount from online_request where command = $1 or id = $2', [key, type === "my.batch" ? Number(input["request"]) : null]);
  const account = r?.account ?? input["from"] ?? input["deposit"];
  if (typeof account !== "string") return null;
  try {
    // A stop, new checks and money coming in do not send money out.
    const m = await mine(q, u, account, "pay", !["my.check", "stop.add", "checkbook.order"].includes(type));
    const amount = r?.amount ?? Number(input["amount"] ?? 0);
    if (m.top !== null && amount > m.top) return no;
    if (r) { const second = await userRow(q, r.second); if (!second) return no; await mine(q, second, account, "approve"); }
  } catch (e) { if (e instanceof BadRequest) return no; throw e; }
  return null;
}
/** The accounts and loans that this person may see. */
export async function seen(q: Q, u: User): Promise<{ deposits: DepositRow[]; loans: LoanRow[] }> {
  if (u.status !== "active") return { deposits: [], loans: [] };
  const member = u.role === "member";
  const deposits = await many<DepositRow>(q, `${DEPOSIT} where d.status = 'open' and ((d.customer = $1 and not $2) or ($3 and d.id in (select deposit from deposit_owner where customer = $1 and role = 'joint'))
    or ($2 and d.id in (select account from online_right where "user" = $4 and may_see) and d.customer = $1)) order by d.id`, [u.customer, member, u.role === "person", u.id]);
  const loans = await many<LoanRow>(q, `${LOAN} where l.status in ('approved','active') and l.customer = $1 and (not $2 or l.id in (select account from online_right where "user" = $3 and may_see)) order by l.id`, [u.customer, member, u.id]);
  return { deposits, loans };
}
/** The people who may see one account or loan. */
export async function watchers(q: Q, customer: string, account: string | null): Promise<User[]> {
  const all = await many<User>(q, `select u.* from online_user u where u.status = 'active' and (u.customer = $1 or (u.role = 'person' and $2::text in (select deposit from deposit_owner where customer = u.customer and role = 'joint')))`, [customer, account]);
  const out: User[] = [];
  for (const u of all) if (u.role !== "member" || (account && (await right(q, u, account))?.see)) out.push(u);
  return out;
}
/** Puts a message in the box of one person. Alerts also count as a pretend text and a pretend email. */
export async function notify(q: Q, user: string, subject: string, text: string, kind: "alert" | "message" = "alert", staff: string | null = null): Promise<void> {
  await q.query('insert into online_msg ("user", from_bank, kind, subject, text, day, staff) values ($1, true, $2, $3, $4, (select day from bank_day), $5)', [user, kind, subject, text, staff]);
}
export const note = async (b: Bank, user: string, what: string): Promise<void> => { await b.pool.query("insert into log (staff, what, about) values ($1, $2, $3)", [ONLINE, what, user]); };

/** Messages of the bank's rules that are about the person's own money, and safe to show as they are. */
const PLAIN: RegExp[] = [
  /^Not enough money\. [\d.]+ can leave this account today\.$/, /^One picture deposit can be at most /, /^Picture deposits for one customer are limited /, /^This check was deposited before\.$/,
  /^One same-day transfer can be /, /^Banks do not work today/, /^That is not a good routing number\.$/, /^One bill payment can be at most /, /^Bill payments for that day would pass /, /^That payee is stopped\.$/,
  /^Read the fraud warning/, /^Only a card that is on can be locked\.$/, /^This card is (locked already|not locked|not open for changes)\.$/, /^This card has ended\./, /^These numbers overlap a checkbook/, /^A check number is only digits\.$/,
  /^You cannot add money to a certificate\.$/, /^That is more than the borrower owes\. /, /^Money in a certificate/, /^Choose two different accounts\.$/, /^The name, password or code/, /^One transfer can hold at most /,
  /^There is no such account\.$/, /^This account is closed\.$/, /^Your business did not give you this right\.$/, /^A list of checks is for a business account\.$/, /^There is no such check waiting for an answer\.$/, /^The time to answer ended at /, /^Your business lets you pay up to /,
  /^The account is closed\. Send the check back instead\.$/, /^A check cannot be paid from a certificate account\. Send it back instead\.$/, /^The customer stopped this check\. Send it back instead\.$/,
];
export const FAILED = "This did not work. Please call us.";
/** A staff message can hold staff facts, so only the ones on the list go to the customer. The rest is written in the log. */
export function plain(b: Bank, message: string | null | undefined, user: string): string {
  if (message && PLAIN.some((p) => p.test(message))) return message;
  console.warn(`${b.id}: online request of ${user} did not work: ${message ?? "unknown"}`);
  return FAILED;
}
export { RuleError };
