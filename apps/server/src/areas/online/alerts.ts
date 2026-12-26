// Alerts that a customer chooses, and the yes to electronic statements and tax forms.
import { daysLate, usd } from "@cb/engine";
import type { Day } from "@cb/engine";
import { many, one, tx } from "../../db.ts";
import type { Bank, Q } from "../../db.ts";
import { BadRequest } from "../../define.ts";
import type { Ctx } from "../../ledger.ts";
import { sha256 } from "../../secrets.ts";
import { send as sendNow } from "../letters.ts";
import { code } from "./auth.ts";
import { note, notify, seen, today } from "./core.ts";
import type { User } from "./core.ts";

export const marks = async (q: Q): Promise<{ entry: number; auth: number }> => (await one<{ entry: number; auth: number }>(q, "select (select coalesce(max(id), 0) from entry) entry, (select coalesce(max(id), 0) from card_auth) auth"))!;

/** True one time for each key, so that an alert goes out one time. */
const first = async (q: Q, key: string, day: Day): Promise<boolean> => !!(await q.query("insert into online_told values ($1, $2) on conflict do nothing", [key, day])).rowCount;
interface Choice { user: string; low: number | null; large: number | null; card: boolean; late: boolean; entry_mark: number; auth_mark: number }

/** Looks for new things that each person asked to hear about. It runs at night and when the person opens the messages. */
export async function scan(q: Q, day: Day, only?: string): Promise<void> {
  const rows = await many<Choice & { customer: string; role: User["role"]; name: string; id: string; status: User["status"] }>(q,
    `select a.*, u.id, u.customer, u.role, u.name, u.status from online_alert a join online_user u on u.id = a."user" where u.status = 'active' and ($1::text is null or u.id = $1) order by u.id for update of a`, [only ?? null]);
  if (!rows.length) return;
  const m = await marks(q);
  for (const r of rows) {
    const mineNow = await seen(q, r as unknown as User), ids = mineNow.deposits.map((d) => d.id);
    for (const d of mineNow.deposits) {
      if (r.low !== null && d.balance - d.held < r.low && await first(q, `low:${r.id}:${d.id}:${day}`, day)) await notify(q, r.id, "A low balance", `Your account ending ${d.number.slice(-4)} has less than ${usd(r.low)} free.`);
    }
    if (r.large !== null && ids.length) {
      // Money that leaves a deposit is on the plus side of the books.
      for (const l of await many<{ last4: string; amount: number }>(q, "select right(d.number, 4) last4, l.amount from line l join entry e on e.id = l.entry join deposit d on d.id = l.acct where l.acct = any($1) and e.id > $2 and l.amount >= $3 order by e.id limit 20", [ids, r.entry_mark, r.large])) {
        await notify(q, r.id, "A large payment", `${usd(l.amount)} left your account ending ${l.last4}.`);
      }
    }
    if (r.card && ids.length) {
      for (const a of await many<{ merchant: string; amount: number; status: string; last4: string }>(q, "select a.merchant, a.amount, a.status, k.last4 from card_auth a join card k on k.id = a.card where a.deposit = any($1) and a.id > $2 order by a.id limit 20", [ids, r.auth_mark])) {
        await notify(q, r.id, "Your card was used", `Card ending ${a.last4}: ${usd(a.amount)} at ${a.merchant}${a.status === "declined" ? " was not allowed" : ""}.`);
      }
    }
    if (r.late) {
      for (const l of mineNow.loans) {
        const n = l.state ? daysLate(l.state, day) : 0;
        if (n > 0 && await first(q, `late:${r.id}:${l.id}:${day.slice(0, 7)}`, day)) await notify(q, r.id, "A loan payment is late", `Loan ${l.id} has a payment that is late. Please pay it, or call us.`);
      }
    }
    await q.query('update online_alert set entry_mark = $2, auth_mark = $3 where "user" = $1', [r.id, m.entry, m.auth]);
  }
}

// ---------- electronic statements and tax forms (15 USC 7001(c)) ----------
/** Change this when the list of what a phone or computer needs changes in a way that matters. Then each customer is asked again. */
export const NEEDS_VERSION = 1;
export const DISCLOSURE = [
  "You may get your statements, tax forms and some notices here in online banking instead of on paper. You do not have to. If you say no, they come by mail.",
  "This yes covers: account statements, tax forms, notices about your account, and the yearly papers. It does not cover notices that the law says must come on paper.",
  "You may take your yes back at any time, free. Press 'Go back to paper' on this page, or tell us at the window or by phone. Taking it back costs nothing and closes no account. It works from the next paper on.",
  "If your mail address or your phone number changes, change it here or tell us at the window.",
  "You can still ask for any paper on paper. A paper copy is free.",
  "You need: a phone or computer with a current web browser that can show a web page, a screen on which you can read it, and a way to save or print it if you want to keep it. You keep your own copy: print or save each paper.",
];
/** The kinds of letter that may come online instead of by mail. Letters with their own mail deadline are not here. */
const ONLINE_KINDS = ["general", "tax-form", "certificate-end", "checkbook", "yearly", "online-device"];

export interface Consent { state: "asked" | "yes" | "no"; version: number; day: Day; code_hash: string | null }
export const consentOf = async (q: Q, customer: string): Promise<Consent | undefined> => one<Consent>(q, "select state, version, day, code_hash from online_consent where customer = $1 order by id desc limit 1", [customer]);
export const paperless = async (q: Q, customer: string): Promise<boolean> => { const c = await consentOf(q, customer); return c?.state === "yes" && c.version === NEEDS_VERSION; };
const add = (q: Q, u: User, day: Day, state: Consent["state"], hash: string | null = null): Promise<unknown> => q.query('insert into online_consent (customer, "user", day, state, version, code_hash) values ($1,$2,$3,$4,$5,$6)', [u.customer, u.id, day, state, NEEDS_VERSION, hash]);

/** Step one: the person reads what they agree to. */
export async function consentAsk(b: Bank, u: User): Promise<{ disclosure: string[] }> {
  await add(b.pool, u, await today(b.pool), "asked");
  return { disclosure: DISCLOSURE };
}
/** Step two: a test paper in the same form as the real ones. Only a person who can open it can read its code. */
export async function consentPaper(b: Bank, u: User): Promise<string> {
  if ((await consentOf(b.pool, u.customer))?.state !== "asked") throw new BadRequest("Read what you agree to first.");
  const word = code(6);
  await add(b.pool, u, await today(b.pool), "asked", sha256(word));
  return word;
}
export async function consentYes(b: Bank, u: User, given: string): Promise<void> {
  const c = await consentOf(b.pool, u.customer);
  if (c?.state !== "asked" || !c.code_hash || c.code_hash !== sha256(given.trim().toUpperCase())) throw new BadRequest("That code is not right. Open the test paper and type the code that it shows.");
  await add(b.pool, u, await today(b.pool), "yes");
  await note(b, u.id, "said yes to electronic papers");
  await notify(b.pool, u.id, "Electronic papers are on", "Your statements and tax forms come here now. You can go back to paper at any time, free.");
}
export async function consentOff(b: Bank, u: User): Promise<void> {
  await add(b.pool, u, await today(b.pool), "no");
  await note(b, u.id, "went back to paper");
  await notify(b.pool, u.id, "Back to paper", "Your papers will come by mail again.");
}

/** Sends what waits for customers who said yes: letters of the allowed kinds, and statements. */
export async function deliverPapers(c: Ctx): Promise<number> {
  const yes = `select customer from (select distinct on (customer) customer, state, version from online_consent order by customer, id desc) x where x.state = 'yes' and x.version = ${NEEDS_VERSION}
    and exists (select 1 from online_user u where u.customer = x.customer and u.status = 'active' and u.role <> 'member' and u.locked is null)
    and not exists (select 1 from cust_death d where d.customer = x.customer)`;
  let n = 0;
  for (const l of await many<{ id: number }>(c.q, `select id from letter where sent is null and day <= $1 and kind = any($2) and customer in (${yes}) order by id for update`, [c.day, ONLINE_KINDS])) {
    // A letter that another rule holds back stays in the pile of the staff.
    await c.q.query("savepoint online_paper");
    try { await sendNow(c, l.id, "online"); await c.q.query("release savepoint online_paper"); n++; }
    catch (e) { await c.q.query("rollback to savepoint online_paper"); if ((e as Error).name !== "RuleError") throw e; }
  }
  n += (await c.q.query(`insert into statement_sent select s.id, $1, 'online', null from statement s where s.customer in (${yes}) and not exists (select 1 from statement_sent x where x.statement = s.id)`, [c.day])).rowCount ?? 0;
  return n;
}
/** For the step of the program that runs after an online command. */
export const scanUser = (b: Bank, user: string): Promise<void> => tx(b.pool, async (q) => scan(q, await today(q), user));
