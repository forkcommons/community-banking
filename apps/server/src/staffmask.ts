// What a teller or lender sees of a colleague's accounts on any list or page that was not opened with a reason.
// A row about a colleague keeps the record's number (so that it can be opened, with a reason), its days and its state,
// and says "Staff account" for names and words. Its amounts are left out.
import { many } from "./db.ts";
import type { Q } from "./db.ts";
import { staffAccounts } from "./limits.ts";

export const STAFF_NAME = "Staff account";
const TABLES = ["deposit", "loan", "credit_line", "escrow", "taken", "dispute", "complaint", "card_dispute", "card_credit_app", "pay_payee", "pay_plan", "pay_wire", "pay_instant", "pay_payment", "online_user"];
export interface Marks { exact: Set<string>; names: Set<string>; inText: RegExp }

/** The names and record numbers of the colleagues' customer records, or null when there are none. */
export async function staffMarks(q: Q): Promise<Marks | null> {
  const people = await staffAccounts(q);
  if (!people.length) return null;
  const ids = people.map((p) => p.id);
  const sql = [
    ...TABLES.map((t) => `select id::text v from ${t} where customer = any($1)`),
    "select number v from deposit where customer = any($1) or id in (select deposit from deposit_owner where customer = any($1))",
    "select deposit v from deposit_owner where customer = any($1)", "select loan v from app_party where customer = any($1)",
    "select id v from card where deposit in (select id from deposit where customer = any($1) union select deposit from deposit_owner where customer = any($1))",
  ].join(" union ");
  const exact = new Set([...ids, ...(await many<{ v: string }>(q, sql, [ids])).map((r) => r.v).filter((v) => /^([A-Z]{1,3}-\d+|\d{6,})$/.test(v))]);
  // Where they live, their telephone, and what a loan or line is for are typed words. Words that only colleagues have name
  // them in the figures by place and by purpose.
  const theirs = await many<{ v: string }>(q, `select v from (select customer, purpose v from loan union all select customer, purpose from credit_line
      union all select id, address from customer union all select id, phone from customer) x where v <> '' group by v having bool_and(customer = any($1))`, [ids]);
  const names = new Set([...people.map((p) => p.name), ...theirs.map((r) => r.v)]);
  const words = [...exact, ...names].sort((a, b) => b.length - a.length).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return { exact, names, inText: new RegExp(`(?<![A-Za-z0-9])(${words.join("|")})(?![A-Za-z0-9])`) };
}

/** Keys under which a name means the customer. Elsewhere it may be the colleague at work, whose work is shown. */
const PERSON = /^(name|holder|borrower|customer|payee|customer_?[Nn]ame|buyer_name|purpose|address|phone)$/;
const RECORD = /^[A-Z]{1,3}-\d+$/, PLAIN = /^([a-z][a-z0-9_-]*|\d{4}-\d\d-\d\d([T ][0-9:.+Z-]*)?|\d\d:\d\d)?$/, NUMBER_OF_ROW = /^(id|n|auth|entry|file|letter|paper|statement)$/;
/** "theirs": the row is the colleague's own record. "quoted": words in it name the colleague. */
type Row = "theirs" | "quoted" | null;

export function hideStaff(x: unknown, m: Marks, row: Row = null, key = ""): unknown {
  if (typeof x === "string") {
    if (m.names.has(x)) return STAFF_NAME;
    if (row === "theirs") return RECORD.test(x) || PLAIN.test(x) ? x : STAFF_NAME;
    return m.inText.test(x) && !RECORD.test(x) ? STAFF_NAME : x;
  }
  if (typeof x === "number") return row && !NUMBER_OF_ROW.test(key) ? null : x;
  const list = Array.isArray(x);
  if (!x || typeof x !== "object" || (!list && Object.getPrototypeOf(x) !== Object.prototype)) return x;
  const entries = Object.entries(x), flat = !list || (x as unknown[]).every((v) => v === null || typeof v !== "object");
  let here = row;
  if (flat && here !== "theirs") {
    if (entries.some(([k, v]) => typeof v === "string" && (m.exact.has(v) || (m.names.has(v) && (list || PERSON.test(k)))))) here = "theirs";
    else if (entries.some(([, v]) => typeof v === "string" && m.inText.test(v))) here = "quoted";
  }
  if (list) return (x as unknown[]).map((v) => hideStaff(v, m, here, key));
  return Object.fromEntries(entries.map(([k, v]) => [k, hideStaff(v, m, here, k)]));
}
