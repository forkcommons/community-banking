// What a signed-in customer can see. Only their own things, and no words or facts that are only for staff.
import type { Day } from "@cb/engine";
import { daysLate, nextDue, payoff } from "@cb/engine";
import { many, one } from "../../db.ts";
import type { Bank } from "../../db.ts";
import { BadRequest } from "../../define.ts";
import { DEFAULTS, page } from "../letters/core.ts";
import { consentOf, paperless, scanUser } from "./alerts.ts";
import { DISCLOSURE } from "./es.ts";
import { kindOf, onlineProducts, statusRow } from "./apply.ts";
import { commandOf, mine, RISKY_ABOVE, seen, today } from "./core.ts";
import { NEVER } from "./staff.ts";
import { CUSTOMER_LOCK } from "../cards/index.ts";
import type { User } from "./core.ts";
import { SIGN_BOTH, SIGN_WAIT } from "../checks/signing.ts";
import { spentToday } from "./act.ts";

const PLEASE = "Please call us about this.";
/** Entry words that are safe for the customer. Some words of staff stay inside the bank. */
export const memoFor = (kind: string, memo: string): string => kind === "undo" ? "A correction of an earlier entry" : /^(levy|fraud|unclear|sanction)/.test(kind) || /\b(case|court|order|levy|garnish\w*|sanction\w*|fraud|alert|seiz\w*)\b/i.test(memo) ? PLEASE : memo;
const nof = (): BadRequest => new BadRequest("There is no such thing.", 404);
const visible = async (b: Bank, u: User): Promise<string[]> => (await seen(b.pool, u)).deposits.map((d) => d.id);

/**
 * The language of this person's screens: their own choice, or else the customer's language of letters.
 * A person of a business does not take the business's letter language. Null when nobody chose.
 */
export async function languageOf(b: Bank, u: User): Promise<"en" | "es" | null> {
  if (u.language) return u.language;
  return u.role === "member" ? null : (await one<{ language: "en" | "es" }>(b.pool, "select language from letter_pref where customer = $1", [u.customer]))?.language ?? null;
}
export async function home(b: Bank, u: User): Promise<object> {
  await scanUser(b, u.id);
  const day = await today(b.pool), { deposits, loans } = await seen(b.pool, u), ids = deposits.map((d) => d.id);
  const rights = new Map((await many<{ account: string; may_pay: boolean; may_approve: boolean; top: number }>(b.pool, 'select account, may_pay, may_approve, top from online_right where "user" = $1', [u.id])).map((r) => [r.account, r]));
  const holds = await many<{ deposit: string; until: Day; amount: number }>(b.pool, "select deposit, until, sum(amount)::bigint amount from hold where deposit = any($1) and until > $2 group by deposit, until order by until", [ids, day]);
  const blocked = new Set((await many<{ deposit: string }>(b.pool, "select deposit from block where deposit = any($1) and lifted is null and from_day <= $2 and (until is null or until >= $2) and way <> 'in'", [ids, day])).map((r) => r.deposit));
  const what = (id: string): { pay: boolean; approve: boolean; top: number | null } => u.role === "member" ? { pay: !!rights.get(id)?.may_pay, approve: !!rights.get(id)?.may_approve, top: rights.get(id)?.top ?? 0 } : { pay: true, approve: u.role === "owner", top: null };
  const has = (type: string): boolean => !!commandOf(type);
  return {
    day, name: u.name, role: u.role, bank: b.cfg.name, language: await languageOf(b, u), riskyAbove: RISKY_ABOVE, dayLimit: u.day_limit, spent: await spentToday(b, u.id), second: u.second,
    accounts: deposits.map((d) => ({ id: d.id, number: d.number, name: d.product_name, type: d.type, owner: d.holder, balance: d.balance, free: d.balance - d.held, holds: holds.filter((h) => h.deposit === d.id).map((h) => ({ until: h.until === NEVER ? null : h.until, amount: h.amount })), notice: blocked.has(d.id) ? "Some money cannot leave this account now. Please call us." : null, ...what(d.id) })),
    loans: loans.map((l) => ({ id: l.id, purpose: l.purpose, owed: l.state ? payoff(l.state) : 0, next: l.state ? nextDue(l.state) ?? null : null, late: l.state ? daysLate(l.state, day) > 0 : false, started: l.status === "active", ...what(l.id) })),
    unread: (await one<{ n: number }>(b.pool, 'select count(*) n from online_msg where "user" = $1 and from_bank and not seen', [u.id]))!.n,
    requests: (await one<{ n: number }>(b.pool, "select count(*) n from online_request where customer = $1 and state = 'waiting' and account = any($2)", [u.customer, ids]))!.n,
    can: { own: has("move"), otherBank: has("transfer.send"), loanPay: has("loan.pay"), bills: has("payment.send") && has("payee.add"), cards: has("card.lock") && b.cfg.kind !== "city", stop: has("stop.add"), checkbook: has("checkbook.order"), picture: has("check.picture") },
  };
}

export async function account(b: Bank, u: User, id: string, find: string, skip: number): Promise<object> {
  const m = await mine(b.pool, u, id, "see");

  if (m.loan) {
    const rows = await many<{ entry: number; day: Day; memo: string; kind: string; amount: number }>(b.pool, "select e.id entry, e.day, e.memo, e.kind, l.amount from line l join entry e on e.id = l.entry where l.acct = $1 order by e.id desc limit 100 offset $2", [id, skip]);
    return { id, loan: true, rows: rows.map((r) => ({ ...r, memo: memoFor(r.kind, r.memo) })), more: rows.length === 100 };
  }
  // The search looks at the words that the customer sees, so that hidden words cannot be found by guessing.
  const all = await many<{ entry: number; day: Day; memo: string; kind: string; amount: number; balance: number }>(b.pool,
    "select entry, day, memo, kind, amount, sum(amount) over (order by entry)::bigint balance from (select e.id entry, e.day, e.memo, e.kind, -sum(l.amount)::bigint amount from line l join entry e on e.id = l.entry where l.acct = $1 group by e.id) x order by entry desc", [id]);
  const shown = all.map((r) => ({ ...r, memo: memoFor(r.kind, r.memo) }));
  const words = find.trim().toLowerCase();
  const found = words ? shown.filter((r) => r.memo.toLowerCase().includes(words) || r.day.includes(words) || (Math.abs(r.amount) / 100).toFixed(2).includes(words)) : shown;

  return { id, number: m.deposit!.number, name: m.deposit!.product_name, routing: b.cfg.routing, rows: found.slice(skip, skip + 100), more: found.length > skip + 100 };
}

export async function cards(b: Bank, u: User): Promise<object> {
  const rows = await many<{ id: string; last4: string; deposit: string; status: string; lock_why: string | null; ends: Day }>(b.pool, "select id, last4, deposit, status, lock_why, ends from card where deposit = any($1) and status in ('ordered','active','locked') order by id", [await visible(b, u)]);
  const mineCards = new Set((await many<{ id: string }>(b.pool, "select id from deposit where customer = $1", [u.customer])).map((d) => d.id));
  return { rows: rows.map((r) => ({ id: r.id, last4: r.last4, deposit: r.deposit, ends: r.ends, status: r.status, mine: r.status === "locked" && r.lock_why === CUSTOMER_LOCK && u.role !== "member" && !!mineCards.has(r.deposit) })) };
}
export async function checks(b: Bank, u: User): Promise<object> {
  const ids = await visible(b, u), day = await today(b.pool);
  const words: Record<string, string> = { taken: "Received", sent: "Being collected", cleared: "Paid", returned: "Came back unpaid", cancelled: "Taken back", paid: "Paid" };
  return {
    books: await many(b.pool, "select deposit, first_no, last_no, day from checkbook where deposit = any($1) order by id desc limit 20", [ids]),
    stops: await many(b.pool, "select deposit, check_no, check_from, check_to, company, end_day from check_stop where deposit = any($1) and cancelled is null order by id desc limit 40", [ids]),
    deposits: (await many<{ id: number; deposit: string; number: string; amount: number; state: string; day: Day; reviewed: Day | null; picture: boolean }>(b.pool, "select id, deposit, number, amount, state, day, reviewed, picture from check_item where deposit = any($1) and picture order by id desc limit 40", [ids]))
      .map((r) => ({ id: r.id, deposit: r.deposit, number: r.number, amount: r.amount, day: r.day, state: words[r.state] ?? "Received", looked: !!r.reviewed })),
    lists: await many(b.pool, `select m.day, right(d.number, 4) last4, jsonb_array_length(m.items) n, m.sent_by from check_match m join deposit d on d.id = m.deposit
      where m.deposit = any($1) and ($2 or exists (select 1 from online_right r where r."user" = $3 and r.account = m.deposit and r.may_pay)) order by m.id desc limit 20`, [ids, u.role !== "member", u.id]),
    // Checks of this account that the bank has still to decide, with the reason in a short word for the screen.
    waiting: await many(b.pool, `select right(d.number, 4) last4, o.check_no, o.amount, case o.reason when $4 then 'sign' when $5 then 'both' when 'Not enough money' then 'money' else 'other' end why
      from on_us o join deposit d on d.id = o.deposit where o.deposit = any($1) and o.state = 'decision' and ($2 or exists (select 1 from online_right r where r."user" = $3 and r.account = o.deposit and r.may_pay)) order by o.id`, [ids, u.role !== "member", u.id, SIGN_WAIT, SIGN_BOTH]),
    matches: await many(b.pool, `select o.id, o.deposit, right(d.number, 4) last4, o.check_no, o.amount, o.payee, o.warning, coalesce(c.choice, 'return') choice
      from on_us o join deposit d on d.id = o.deposit left join check_choice c on c.deposit = o.deposit
      where o.deposit = any($1) and o.state = 'match' and coalesce(o.answer_day, o.day) >= $2
        and ($3 or exists (select 1 from online_right r where r."user" = $4 and r.account = o.deposit and r.may_pay)) order by o.id`, [ids, day, u.role !== "member", u.id]),
    matchHour: (await one<{ match_hour: number }>(b.pool, "select match_hour from check_setting where one"))?.match_hour ?? 14,
  };
}
/** The picture of a check, for the person whose account it went into. */
export async function checkImage(b: Bank, u: User, check: number, side: string): Promise<{ type: string; data: Buffer }> {
  const d = Number.isInteger(check) && (side === "front" || side === "back") ? await one<{ deposit: string; type: string; data: Buffer }>(b.pool, `select i.deposit, doc.type, doc.data from check_item i join document doc on doc.id = i.${side === "front" ? "front_doc" : "back_doc"} where i.id = $1 and i.picture`, [check]) : undefined;
  if (!d) throw nof();
  await mine(b.pool, u, d.deposit, "see").catch(() => { throw nof(); });
  return d;
}
export async function bills(b: Bank, u: User): Promise<object> {
  const ids = await visible(b, u);
  const pays = u.role !== "member" || !!(await one(b.pool, 'select 1 from online_right where "user" = $1 and may_pay', [u.id]));
  return {
    payees: pays ? await many(b.pool, "select id, name, address, right(account, 4) last4, status from pay_payee where customer = $1 and status = 'active' order by name", [u.customer]) : [],
    payments: await many(b.pool, "select x.id, x.deposit, p.name, x.amount, x.way, x.status, x.go_day, x.done_day from pay_payment x join pay_payee p on p.id = x.payee where x.deposit = any($1) order by x.day desc, x.id desc limit 60", [ids]),
  };
}

/** Which letters this person may open: sent ones of their own, and for a member of a business only those about their accounts. */
async function letterRows(b: Bank, u: User, one_?: number): Promise<{ id: number; title: string; day: Day; sent: Day; way: string }[]> {
  const ids = [...await visible(b, u), ...(await seen(b.pool, u)).loans.map((l) => l.id)];
  return many(b.pool, `select id, title, day, sent, way from letter where customer = $1 and sent is not null and kind <> 'online-code' and ($2 or coalesce(about, '') = any($3) or body ~ $4) and ($5::bigint is null or id = $5) order by id desc limit 100`,
    [u.customer, u.role !== "member", ids, ids.length ? `\\m(${ids.join("|")})\\M` : "^$a", one_ ?? null]);
}
interface Facts { accounts: { id: string; product: string; number: string }[]; [k: string]: unknown }
async function statementRows(b: Bank, u: User, only?: number): Promise<{ id: number; from_day: Day; to_day: Day; facts: Facts }[]> {
  const ids = await visible(b, u);
  const rows = await many<{ id: number; from_day: Day; to_day: Day; facts: Facts }>(b.pool, "select s.id, s.from_day, s.to_day, s.facts from statement s where exists (select 1 from statement_account a where a.statement = s.id and a.deposit = any($1)) and ($2::bigint is null or s.id = $2) order by s.id desc limit 36", [ids, only ?? null]);
  return rows.map((r) => ({ ...r, facts: { ...r.facts, accounts: r.facts.accounts.filter((a) => ids.includes(a.id)) } }));
}
export async function papers(b: Bank, u: User): Promise<object> {
  const c = u.role === "member" ? undefined : await consentOf(b.pool, u.customer);
  return {
    letters: await letterRows(b, u),
    statements: (await statementRows(b, u)).map((s) => ({ id: s.id, from: s.from_day, to: s.to_day, accounts: s.facts.accounts.map((a) => ({ id: a.id, name: a.product, number: a.number })) })),
    electronic: u.role === "member" ? null : { on: await paperless(b.pool, u.customer), asked: c?.state === "asked", disclosure: DISCLOSURE },
  };
}
export async function letter(b: Bank, u: User, id: number): Promise<object> {
  if (!Number.isInteger(id) || !(await letterRows(b, u, id)).length) throw nof();
  const p = (await page(b.pool, b, id))!;
  return { id: p.id, title: p.title, day: p.day, bank: p.bank, bankAddress: p.bankAddress, name: p.name, address: p.address, opening: p.opening, body: p.body, closing: p.closing, insured: p.insured, unchecked: p.note || (p.lang === "es" ? DEFAULTS.es.unchecked : ""), lang: p.lang, english: p.english };
}
export async function statement(b: Bank, u: User, id: number): Promise<object> {
  const s = Number.isInteger(id) ? (await statementRows(b, u, id))[0] : undefined;
  if (!s) throw nof();
  const accounts = (s.facts.accounts as { id: string; lines?: { kind: string; memo: string }[] }[]).map((a) => ({ ...a, lines: (a.lines ?? []).map((l) => ({ ...l, memo: memoFor(l.kind, l.memo) })) }));
  return { id: s.id, facts: { ...s.facts, accounts } };
}

export async function messages(b: Bank, u: User): Promise<object> {
  await scanUser(b, u.id);
  return { rows: await many(b.pool, 'select id, from_bank, kind, subject, text, day, seen from online_msg where "user" = $1 order by id desc limit 100', [u.id]) };
}
export async function settings(b: Bank, u: User): Promise<object> {
  return {
    alerts: (await one(b.pool, 'select low, large, signin, card, late from online_alert where "user" = $1', [u.id])) ?? { low: null, large: null, signin: false, card: false, late: false },
    address: u.role === "member" ? null : (await one<{ address: string }>(b.pool, "select address from customer where id = $1", [u.customer]))!.address,
    // Asked changes of the address, and what became of them.
    changes: u.role === "member" ? [] : await many(b.pool, "select input->>'address' address, day, case status when 'done' then 'Changed' when 'waiting' then 'Waiting for the bank' else 'Not changed. Please call us.' end state from command where type = 'my.address' and input->>'customer' = $1 order by made_at desc limit 3", [u.customer]),
    applications: u.role === "member" ? [] : (await many<{ id: number; kind: string; day: string; state: string; note: string | null; amount: number }>(b.pool, "select id, kind, day, state, note, amount from online_apply where customer = $1 order by id desc limit 10", [u.customer])).map(statusRow),
    products: await onlineProducts(b, await kindOf(b, u)),
  };
}
export async function requests(b: Bank, u: User): Promise<object> {
  if (u.role === "person") throw nof();
  const ids = await visible(b, u);
  return {
    companies: await many(b.pool, `select o.id, o.name, o.pays, o.collects, o.deposit from ach_company o where o.customer = $1 and o.stopped is null and o.deposit = any($2)
      and ($3 or exists (select 1 from online_right r where r."user" = $4 and r.account = o.deposit and r.may_pay))`, [u.customer, ids, u.role === "owner", u.id]),
    rows: (await many<{ id: number; what: string; amount: number; account: string; state: string; day: Day; who: string; user: string; result: string | null; approve: boolean }>(b.pool,
      `select r.id, r.what, r.amount, r.account, r.state, r.day, m.name who, r."user", c.status result, coalesce((select may_approve from online_right x where x."user" = $3 and x.account = r.account), false) approve
       from online_request r join online_user m on m.id = r."user" left join command c on c.key = r.command where r.customer = $1 and r.account = any($2) order by r.state <> 'waiting', r.id desc limit 40`, [u.customer, ids, u.id]))
      .map((r) => ({ id: r.id, what: r.what, amount: r.amount, account: r.account, day: r.day, who: r.who,
        state: r.state === "waiting" ? "Waiting for a second person" : r.state === "declined" ? "Not paid" : r.result === "waiting" ? "Waiting for the bank" : r.result === "done" ? "Paid" : "Not paid",
        canYes: r.state === "waiting" && r.user !== u.id && (u.role === "owner" || (r.approve && u.checked)), canNo: r.state === "waiting" && (r.user === u.id || u.role === "owner" || r.approve) })),
  };
}
export async function users(b: Bank, u: User): Promise<object> {
  if (u.role !== "owner") throw nof();
  const { deposits, loans } = await seen(b.pool, u);
  const people = await many<{ id: string; name: string; status: string; role: string }>(b.pool, "select id, name, status, role from online_user where customer = $1 and status <> 'closed' order by id", [u.customer]);
  return {
    people, accounts: [...deposits.map((d) => ({ id: d.id, name: `${d.product_name} ${d.number.slice(-4)}` })), ...loans.map((l) => ({ id: l.id, name: `Loan: ${l.purpose}` }))],
    rights: await many(b.pool, 'select r."user", r.account, r.may_see see, r.may_pay, r.may_approve approve, r.top from online_right r join online_user u on u.id = r."user" where u.customer = $1', [u.customer]),
    twoAbove: (await one<{ two_above: number }>(b.pool, "select two_above from online_business where customer = $1", [u.customer]))?.two_above ?? null,
  };
}

