import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { routing } from "@cb/engine";
import type { Kind } from "@cb/engine";
import { decide, run } from "../src/commands.ts";
import type { Outcome, Role } from "../src/commands.ts";
import { closeDay, proof } from "../src/close.ts";
import { many, one } from "../src/db.ts";
import type { Bank } from "../src/db.ts";
import { deliver } from "../src/deliver.ts";
import { newBank } from "../src/setup.ts";
import type { Product } from "../src/setup.ts";

process.env["CB_SECRET_KEY"] ??= "ab".repeat(32); // for tests only
export const PRODUCTS: Product[] = [
  { id: "share", name: "Share account", type: "savings", min: 500, rate: "0.5" }, { id: "checking", name: "Checking", type: "checking", rate: "0" },
  { id: "savings", name: "Savings", type: "savings", rate: "3.65" }, { id: "cd12", name: "12-month certificate", type: "certificate", months: 12, penaltyDays: 90, min: 50_000, rate: "3.65" },
];
let n = 10;
export async function bank(id: string, kind: Kind, day: string, partners: { id: string; name: string }[] = [], capital = 1_000_000_000): Promise<Bank> {
  const b = await newBank(`test_${id}`, { id, kind, name: `Test ${id}`, what: "", people: { one: "Customer", many: "customers" }, tellerLimit: 500_000, reservePercent: "1.25", demo: true, routing: routing(`990000${n++}`), partners }, day, PRODUCTS, { capital, kept: 0 }, true);
  b.id = id;
  for (const [who, role] of Object.entries(STAFF)) await b.pool.query("insert into staff (id, name, role) values ($1, $1, $2)", [who, role]);
  return b;
}
export const STAFF = { teller: "teller", lender: "lender", boss: "manager", boss2: "manager", office: "operations", watch: "compliance", board: "board", admin: "admin", admin2: "admin", auditor: "auditor" } as const satisfies Record<string, Role>;
export type Name = keyof typeof STAFF;
export const act = (b: Bank, who: Name, type: string, input: object, key: string = randomUUID()): Promise<Outcome> => run(b, { id: who, role: STAFF[who] }, key, type, input);
export const answer = (b: Bank, who: Name, key: string, yes = true): Promise<Outcome> => decide(b, { id: who, role: STAFF[who] }, key, yes);
/** Must work. If it waits for a second person, boss2 says yes. */
export async function ok<T = Record<string, never>>(b: Bank, who: Name, type: string, input: object): Promise<T> {
  let o = await act(b, who, type, input);
  if (o.status === "waiting") o = await answer(b, "boss2", o.key);
  assert.equal(o.status, "done", `${type}: ${o.error}`);
  return o.result as T;
}
export async function refused(b: Bank, who: Name, type: string, input: object, why: RegExp): Promise<void> { const o = await act(b, who, type, input); assert.equal(o.status, "refused", `${type} should be refused`); assert.match(o.error ?? "", why); }
export const dayOf = async (b: Bank): Promise<string> => (await one<{ day: string }>(b.pool, "select day from bank_day"))!.day;
export async function until(b: Bank, day: string, each?: () => Promise<void>): Promise<void> { for (let d = await dayOf(b); d < day; d = await dayOf(b)) { await ok(b, "boss", "day.close", { day: d }); await each?.(); } }
export const customer = async (b: Bank, name: string, kind = "person", more: object = {}): Promise<string> => (await ok<{ customer: string }>(b, "teller", "customer.add", { name, kind, ...more })).customer;
export const open = async (b: Bank, who: string, product: string, amount: number): Promise<string> => (await ok<{ deposit: string }>(b, "teller", "deposit.open", { customer: who, product, amount })).deposit;
export const bal = async (b: Bank, id: string): Promise<number> => (await one<{ balance: number }>(b.pool, "select balance from acct where id = $1", [id]))!.balance;
export const clean = async (b: Bank): Promise<void> => assert.deepEqual(await proof(b.pool, true), []);
/**
 * Before money goes out: the cost paper of the law is given (where there is one) and the note or agreement is recorded as signed.
 * Takes a loan or a credit line that has its yes. Does nothing when it was signed already.
 */
export const papersDone = async (b: Bank, id: string): Promise<void> => {
  // A line whose limit went past what was signed for has a change to sign.
  if (await one(b.pool, "select 1 from app_file f left join credit_line l on l.id = f.loan where f.loan = $1 and f.signed is not null and (f.signed_limit is null or coalesce((l.state->>'limit')::bigint, 0) <= f.signed_limit)", [id])) return;
  // Signing a change needs no other paper first. Notices of a right to cancel are left for the test to give.
  const change = await one(b.pool, "select 1 from app_file where loan = $1 and signed is not null", [id]);
  const papers = change ? [] : await many<{ id: number }>(b.pool, "select id from letter where about = $1 and sent is null and kind in ('truth-in-lending','closing-disclosure','right-to-cancel','loan-estimate','line-application','line-opening') order by id", [id]);
  for (const x of papers) await ok(b, "lender", "papers.give", { letter: x.id, way: "window" });
  const signers = (await many<{ customer: string }>(b.pool, "select customer from loan where id = $1 union select customer from credit_line where id = $1 union select customer from app_party where loan = $1", [id])).map((x) => x.customer);
  await ok(b, "lender", "papers.sign", { loan: id, signers });
};
export const loan = async (b: Bank, who: string, more: object = {}): Promise<string> => {
  const l = (await ok<{ loan: string }>(b, "lender", "loan.ask", { customer: who, purpose: "Shop", amount: 10_000_000, rate: "6", count: 60, dueDay: 1, ...more })).loan;
  await ok(b, "boss", "loan.decide", { loan: l, yes: true });
  await papersDone(b, l);
  return l;
};
export { closeDay, deliver };
/** Writes an explanation for every warning of a saved quarterly draft, as an officer must before it can be signed. */
export async function explainWarnings(b: Bank, report: number): Promise<void> {
  const r = (await one<{ checks: { id: string; pass: boolean | null; kind?: string }[] }>(b.pool, "select checks from quarter_report where id = $1", [report]))!;
  for (const c of r.checks) if (c.pass === false && c.kind === "warning") await ok(b, "office", "quarter.explain", { report, check: c.id, explanation: "Made-up books of a test bank." });
}
