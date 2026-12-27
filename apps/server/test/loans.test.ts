import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { LoanState } from "@cb/engine";
import { payoff } from "@cb/engine";
import { many, one, tx } from "../src/db.ts";
import { receive, testPart } from "../src/loans.ts";
import type { Notice } from "../src/loans.ts";
import type { Bank } from "../src/db.ts";
import { act, answer, bal, bank, clean, customer, deliver, loan, ok, open, refused, until } from "./helpers.ts";

const names = [{ id: "lead", name: "Lead" }, { id: "union", name: "Union" }, { id: "third", name: "Third" }];
let lead: Bank, union: Bank, third: Bank, banks: Map<string, Bank>;
before(async () => { [lead, union, third] = await Promise.all([bank("lead", "bank", "2026-10-01", names.slice(1)), bank("union", "cu", "2026-10-01", [names[0]!]), bank("third", "npo", "2026-10-01", [names[0]!])]); banks = new Map([["lead", lead], ["union", union], ["third", third]]); });
after(async () => { for (const b of banks.values()) { await clean(b); await b.pool.end(); } });
const state = async (b: Bank, id: string): Promise<LoanState> => (await one<{ s: LoanState }>(b.pool, "select state || jsonb_build_object('owed', owed) s from loan where id = $1", [id]))!.s;

test("a loan that breaks a limit cannot be approved, also when it is split in two", async () => {
  const big = await customer(lead, "Big Farm", "business"), kid = await customer(lead, "Big Farm Shop", "business", { linkedTo: big });
  const ask = async (who: string, amount: number): Promise<string> => (await ok<{ loan: string }>(lead, "lender", "loan.ask", { customer: who, purpose: "Barn", amount, rate: "6", count: 60, dueDay: 1 })).loan;
  await refused(lead, "boss", "loan.decide", { loan: await ask(big, 150_000_001), yes: true }, /The law does not allow this/);
  const one1 = await ask(big, 100_000_000), two = await ask(kid, 60_000_000);
  await ok(lead, "boss", "loan.decide", { loan: one1, yes: true });
  await refused(lead, "boss", "loan.decide", { loan: two, yes: true }, /one borrower/);
  await ok(lead, "lender", "loan.cancel", { loan: one1, why: "Test" });
  await refused(lead, "lender", "loan.fund", { loan: one1, to: "cash" }, /not approved/);
  await refused(lead, "boss", "loan.decide", { loan: two, yes: false }, /why/);
});
test("the person who wrote the application cannot approve it", async () => {
  const c = await customer(lead, "Cy"), l = (await ok<{ loan: string }>(lead, "boss", "loan.ask", { customer: c, purpose: "Car", amount: 1_000_000, rate: "6", count: 36, dueDay: 1 })).loan;
  await refused(lead, "boss", "loan.decide", { loan: l, yes: true }, /second person/);
});
test("a credit union lends to members and not above 18%", async () => {
  const c = await customer(union, "Di");
  await refused(union, "lender", "loan.ask", { customer: c, purpose: "Car", amount: 1_000_000, rate: "6", count: 36, dueDay: 1 }, /member/);
  await refused(union, "teller", "deposit.open", { customer: c, product: "checking", amount: 1000 }, /member/);
  await open(union, c, "share", 500);
  const l = (await ok<{ loan: string }>(union, "lender", "loan.ask", { customer: c, purpose: "Car", amount: 1_000_000, rate: "18.01", count: 36, dueDay: 1 })).loan;
  await refused(union, "boss", "loan.decide", { loan: l, yes: true }, /Highest loan rate/);
  const city = await customer(union, "City", "government"); await refused(union, "teller", "deposit.open", { customer: city, product: "share", amount: 500 }, /city money/);
});

let L = "", acct = "", P = "", Q = "";
test("a shared loan: partners say yes, pay their part, and the borrower gets all of it", async () => {
  const c = await customer(lead, "Prairie Foods", "business"); acct = await open(lead, c, "checking", 1_000_000);
  L = await loan(lead, c, { amount: 30_000_000, parts: [{ lender: "union", amount: 10_000_000 }, { lender: "third", amount: 5_000_001 }] });
  await deliver(banks); await refused(lead, "lender", "loan.fund", { loan: L, to: acct }, /Not every partner/);
  P = (await one<{ id: string }>(union.pool, "select id from bought"))!.id; Q = (await one<{ id: string }>(third.pool, "select id from bought"))!.id;
  await ok(union, "boss", "part.answer", { part: P, yes: true }); await ok(third, "boss", "part.answer", { part: Q, yes: true }); await deliver(banks);
  const cash = await bal(lead, "1005"), theirs = await bal(union, "1005");
  await ok(lead, "lender", "loan.fund", { loan: L, to: acct }); await deliver(banks);
  assert.equal(await bal(lead, acct), -31_000_000); assert.equal(await bal(lead, "1005"), cash + 30_000_000 - 14_999_999);
  assert.equal(await bal(union, "1005"), theirs - 10_000_000); assert.equal(await bal(union, "1210"), 10_000_000);
  await ok(lead, "lender", "loan.autopay", { loan: L, deposit: acct });
});
/** What the lead says about each part must be what each partner has in its own books. */
async function agree(): Promise<void> {
  await deliver(banks);
  const own = await Promise.all([union, third].map((b) => one<{ p: number; due: number; interest: number }>(b.pool, "select sum((part->>'principal')::bigint)::bigint p, sum((part->>'collected')::bigint - paid_over)::bigint due, sum((part->>'income')::bigint - (part->>'interestPaid')::bigint)::bigint interest from bought where part is not null")));
  for (const [code, k] of [["1205", "p"], ["2200", "due"], ["2210", "interest"]] as const) assert.equal((await bal(lead, code)) + own[0]![k] + own[1]![k], 0, code);
}
test("each night, the books of all three lenders agree", async () => {
  await agree();
  await until(lead, "2026-12-10", async () => { await agree(); });
  for (const b of [union, third]) await until(b, "2026-12-10");
  assert.ok((await state(lead, L)).principalPaid > 0); assert.equal((await many(lead.pool, "select 1 from loan_event where loan = $1", [L])).length, 2);
});
test("the same notice twice, or an old one late, changes nothing", async () => {
  const before = [await bal(union, "1210"), await bal(union, "1005")];
  await lead.pool.query("update notice_out set sent = null"); await deliver(banks);
  const first = await one<{ seq: number; body: Notice }>(lead.pool, "select seq, body from notice_out where partner = 'union' and body->>'type' = 'state' order by seq limit 1");
  await tx(union.pool, (q) => receive({ q, bank: union, day: "2026-12-10", staff: "system", command: null }, "lead", first!.seq, first!.body));
  assert.deepEqual([await bal(union, "1210"), await bal(union, "1005")], before);
});
test("undo a payment: the loan is as if it never came, and the partners follow", async () => {
  const twin = await customer(lead, "Twin"), a = await loan(lead, twin), z = await loan(lead, twin);
  await ok(lead, "lender", "loan.fund", { loan: a, to: "cash" }); await ok(lead, "lender", "loan.fund", { loan: z, to: "cash" });
  await ok(lead, "teller", "loan.pay", { loan: a, amount: 500_000, from: "cash" });
  await until(lead, "2026-12-20"); await ok(lead, "teller", "loan.pay", { loan: a, amount: 12_345, from: "cash" }); await ok(lead, "teller", "loan.pay", { loan: z, amount: 12_345, from: "cash" });
  await ok(lead, "lender", "loan.undo", { loan: a, n: 1, why: "Wrong loan" }); await refused(lead, "lender", "loan.undo", { loan: a, n: 1, why: "Again" }, /before/);
  assert.deepEqual(await state(lead, a), await state(lead, z));
  await ok(lead, "lender", "loan.undo", { loan: L, n: 2, why: "Test" }); await agree();
  await assert.rejects(lead.pool.query("delete from loan_event"), /cannot be changed/);
});
test("a partner in a loan does not raise a credit union's limit for its own loans", async () => {
  const c = await customer(union, "Gus"); await open(union, c, "share", 500);
  const l = (await ok<{ loan: string }>(union, "lender", "loan.ask", { customer: c, purpose: "Shop", amount: 120_000_100, rate: "6", count: 60, dueDay: 1, parts: [{ lender: "lead", amount: 100 }] })).loan;
  await refused(union, "boss", "loan.decide", { loan: l, yes: true }, /10% of the owners/);
});
test("the limit for the owner counts linked customers and parts of partners' loans", async () => {
  const boss = await customer(third, "Fund"), shop = await customer(third, "Fund Shop", "business", { linkedTo: boss }); await third.pool.query("update customer set is_owner = true where id = $1", [boss]);
  const ask = (await ok<{ loan: string }>(third, "lender", "loan.ask", { customer: shop, purpose: "Shop", amount: 110_000_000, rate: "6", count: 60, dueDay: 1 })).loan;
  await refused(third, "boss", "loan.decide", { loan: ask, yes: true }, /owner/);
  const c = await tx(third.pool, (q) => testPart({ q, bank: third, day: "2026-12-10", staff: "system", command: null }, { borrower: "Fund Shop", amount: 110_000_000, rate: "6" }));
  assert.equal(c.find((f) => f.id === "owner-loans")?.status, "fail");
});
test("two yeses at the same moment cannot pass the limit together, and each needs two people", async () => {
  for (const n of [901, 902]) await third.pool.query("insert into bought (id, lender, loan, borrower, purpose, rate, matures, whole, amount, status) values ($1, 'lead', $2, 'Both Barns', 'Barn', '6', '2030-01-01', 200000000, 80000000, 'offered')", [`P-0${n}`, `L-0${n}`]);
  const asked = await Promise.all(["P-0901", "P-0902"].map((part) => act(third, "boss", "part.answer", { part, yes: true }))); assert.ok(asked.every((o) => o.status === "waiting"));
  const got = await Promise.all(asked.map((o) => answer(third, "boss2", o.key))); assert.deepEqual(got.map((o) => o.status).sort(), ["done", "refused"]);
  await third.pool.query("update notice_out set sent = now() where sent is null"); // the lead has no such loans
});
test("a shared loan keeps its rate", async () => refused(lead, "lender", "loan.rate", { loan: L, rate: "25" }, /Partner lenders/));
test("a signed fixed-rate note: the rate can go down or come back to the note's rate, not above it", async () => {
  const c = await customer(lead, "Note Nia"), l = await loan(lead, c, { amount: 1_000_000, rate: "6" });
  await ok(lead, "lender", "loan.fund", { loan: l, to: "cash" });
  await refused(lead, "lender", "loan.rate", { loan: l, rate: "6.5" }, /signed note says 6%/);
  await ok(lead, "lender", "loan.rate", { loan: l, rate: "5" });
  await ok(lead, "lender", "loan.rate", { loan: l, rate: "6" });
  assert.equal(Number((await state(lead, l)).rate), 6);
});
test("trouble at one partner does not stop the others", async () => {
  await lead.pool.query("insert into notice_out (partner, body) values ('union', '{\"type\":\"answer\",\"loan\":\"L-9999\",\"yes\":true}')");
  const bad: string[] = []; await deliver(banks, (_e, from, to) => { bad.push(`${from}/${to}`); }); assert.deepEqual(bad, ["lead/union"]);
  await lead.pool.query("update notice_out set sent = now() where sent is null and body->>'loan' = 'L-9999'");
});
test("an automatic payment takes a late fee one time", async () => {
  const c = await customer(lead, "Auto Al"), a = await open(lead, c, "checking", 100), l = await loan(lead, c, { amount: 1_000_000 }); await ok(lead, "lender", "loan.fund", { loan: l, to: "cash" }); await ok(lead, "lender", "loan.autopay", { loan: l, deposit: a });
  const due = (await state(lead, l)).owed; assert.equal(due[0]!.due, "2027-02-01");
  await until(lead, "2027-02-18"); await ok(lead, "teller", "cash.in", { deposit: a, amount: 100_000 }); await until(lead, "2027-02-27");
  assert.equal(await bal(lead, a), -(100_100 - due[0]!.amount), "only the late bill"); await until(lead, "2027-03-02");
  assert.equal(await bal(lead, a), -(100_100 - 2 * due[0]!.amount - 2_500)); assert.equal((await state(lead, l)).fees, 0);
});
test("late: a fee, then no income after 90 days, then a loss and money that comes back", async () => {
  const c = await customer(lead, "Late Lee"), l = await loan(lead, c, { amount: 2_000_000 });
  await ok(lead, "lender", "loan.fund", { loan: l, to: "cash" }); // first bill on April 1
  await until(lead, "2027-04-17"); assert.equal((await state(lead, l)).fees, 0);
  await until(lead, "2027-04-18"); assert.equal((await state(lead, l)).fees, 2_500);
  await ok(lead, "lender", "loan.waive", { loan: l, amount: 500 });
  await until(lead, "2027-07-05"); assert.equal((await state(lead, l)).stopped, true);
  await ok(lead, "lender", "loan.lose", { loan: l, why: "Shop closed" }); assert.equal(await bal(lead, l), 0);
  await ok(lead, "teller", "loan.pay", { loan: l, amount: 100_000, from: "cash" }); assert.equal((await state(lead, l)).recovered, 100_000);
  await clean(lead);
});
test("pay in full: the loan is over", async () => {
  await until(lead, "2027-07-06"); await agree();
  const s = await state(lead, L), all = payoff(s); await refused(lead, "teller", "loan.pay", { loan: L, amount: all + 1, from: "cash" }, /more than/);
  await ok(lead, "teller", "loan.pay", { loan: L, amount: all, from: "cash" }); await agree();
  assert.equal((await one<{ status: string }>(union.pool, "select status from bought"))!.status, "paid"); assert.equal(await bal(union, "1210"), 0);
  assert.equal((await act(lead, "teller", "loan.pay", { loan: L, amount: 1, from: "cash" })).status, "refused");
});
