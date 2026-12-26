import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { many, one, tx } from "../src/db.ts";
import type { Bank } from "../src/db.ts";
import { coverFromLine } from "../src/areas/plans/lines.ts";
import { borrowerOther } from "../src/loans.ts";
import { buildServer } from "../src/server.ts";
import { sha256 } from "../src/secrets.ts";
import { act, bal, bank, clean, customer, deliver, ok, open, refused, until } from "./helpers.ts";

let b: Bank, lead: Bank, union: Bank, rates: Bank;
const news = (): Promise<number> => deliver(new Map([[lead.id, lead], [union.id, union]]));
before(async () => { [rates, b, lead, union] = await Promise.all([bank("prates", "bank", "2026-11-07"), bank("plans", "bank", "2026-10-01"), bank("plead", "bank", "2026-10-01", [{ id: "punion", name: "Union" }]), bank("punion", "cu", "2026-10-01", [{ id: "plead", name: "Lead" }])]); });
after(async () => { for (const x of [rates, b, lead, union]) { await clean(x); await x.pool.end(); } });

const q = <T extends object>(x: Bank, sql: string, p: unknown[] = []): Promise<T> => one<T>(x.pool, sql, p) as Promise<T>;
const state = async (x: Bank, id: string): Promise<{ principal: number; rate: string; owed: { due: string; amount: number; paid: number; io?: boolean }[]; interestPaid: number; fees: number }> => (await q<{ s: never }>(x, "select state || jsonb_build_object('owed', owed) s from loan where id = $1", [id])).s;
/** A loan that is paid out to a checking account. */
async function paid(x: Bank, name: string, more: object, before?: (l: string) => Promise<unknown>): Promise<{ who: string; acct: string; l: string }> {
  const who = await customer(x, name, "business"), acct = await open(x, who, "checking", 1_000_000);
  const l = (await ok<{ loan: string }>(x, "lender", "loan.ask", { customer: who, purpose: "Work", amount: 1_200_000, rate: "6", count: 12, dueDay: 5, ...more })).loan;
  await before?.(l);
  await ok(x, "boss", "loan.decide", { loan: l, yes: true });
  await ok(x, "lender", "loan.fund", { loan: l, to: acct });
  return { who, acct, l };
}

test("other payment plans: the dates and the bills", async () => {
  const io = await paid(b, "Io Shop", { plan: { kind: "interest-only", months: 3 } });
  const balloon = await paid(b, "Balloon Shop", { plan: { kind: "balloon", over: 60 } });
  const farm = await paid(b, "Farm Shop", { count: 4, plan: { kind: "seasons", months: [10, 11] } });
  const quarter = await paid(b, "Quarter Shop", { count: 4, plan: { kind: "every", months: 3 } });
  assert.deepEqual((await state(b, farm.l)).owed.map((o) => o.due), ["2026-11-05", "2027-10-05", "2027-11-05", "2028-10-05"]);
  assert.deepEqual((await state(b, quarter.l)).owed.map((o) => o.due), ["2027-01-05", "2027-04-05", "2027-07-05", "2027-10-05"]);
  const last = (await state(b, balloon.l)).owed.at(-1)!;
  assert.ok(last.amount > 900_000, "the last payment of a balloon loan is large");
  for (const x of [io, balloon, farm, quarter]) assert.match((await q<{ apr: string }>(b, "select apr from loan where id = $1", [x.l])).apr, /^(5\.[89]|6\.0)\d$/);
  await refused(b, "lender", "loan.ask", { customer: io.who, purpose: "Bad", amount: 100_000, rate: "6", count: 12, dueDay: 5, plan: { kind: "balloon", over: 12 } }, /balloon/);
  await ok(b, "teller", "loan.autopay", { loan: io.l, deposit: io.acct });
  await until(b, "2026-11-07");
  // October 1 to November 5 is 35 nights: 1,200,000 x 6% x 35 / 365 = 6,904.11 cents.
  const s = await state(b, io.l);
  assert.equal(s.owed[0]!.amount, 6904); assert.equal(s.owed[0]!.paid, 6904); assert.equal(s.principal, 1_200_000); assert.equal(s.interestPaid, 6904);
  await clean(b);
});

test("a building loan pays out in steps, after an inspection and a second person", async () => {
  const who = await customer(b, "Builder", "business"), acct = await open(b, who, "checking", 100_000);
  const l = (await ok<{ loan: string }>(b, "lender", "loan.ask", { customer: who, purpose: "Barn", amount: 5_000_000, rate: "7", count: 24, dueDay: 1, plan: { kind: "build", months: 3 } })).loan;
  await ok(b, "boss", "loan.decide", { loan: l, yes: true });
  await refused(b, "lender", "loan.fund", { loan: l, to: acct }, /budget/);
  await refused(b, "lender", "build.budget", { loan: l, items: [{ what: "All", amount: 4_000_000 }] }, /add up/);
  await ok(b, "lender", "build.budget", { loan: l, items: [{ what: "Floor", amount: 2_000_000 }, { what: "Roof", amount: 3_000_000 }] });
  await ok(b, "lender", "loan.fund", { loan: l, to: acct });
  assert.equal(await bal(b, l), 0); assert.equal(await bal(b, acct), -100_000);
  await refused(b, "lender", "build.draw", { loan: l, n: 1, amount: 1, to: acct }, /inspection/);
  await ok(b, "lender", "build.inspect", { loan: l, note: "Floor poured", items: [{ n: 1, done: 1_000_000 }] });
  assert.equal((await act(b, "lender", "build.draw", { loan: l, n: 1, amount: 1_000_000, to: acct })).status, "waiting");
  await assert.rejects(act(b, "teller", "build.inspect", { loan: l, note: "x", items: [{ n: 1, done: 1 }] }), /job/);
  await ok(b, "lender", "build.draw", { loan: l, n: 1, amount: 1_000_000, to: acct });
  await refused(b, "lender", "build.draw", { loan: l, n: 1, amount: 1, to: acct }, /inspection/);
  assert.equal(await bal(b, l), 1_000_000); assert.equal(await bal(b, acct), -1_100_000);
  await tx(b.pool, async (qq) => assert.equal(await borrowerOther({ q: qq, bank: b, day: "2026-11-07", staff: "system", command: null }, who), 4_000_000));
  const start = (await state(b, l)).owed[0]!;
  await until(b, start.due);
  const bill = (await state(b, l)).owed[0]!;
  assert.ok(bill.amount > 0 && bill.amount < 10_000, "interest only on the money that is out");
  await until(b, "2027-02-02");
  const after = await state(b, l);
  assert.ok(after.owed[3]!.amount > 40_000 && after.owed[3]!.amount < 60_000, "equal payments are worked out from the 10,000 dollars that went out");
  await refused(b, "lender", "build.draw", { loan: l, n: 1, amount: 1, to: acct }, /./);
  await clean(b);
});

test("a rate follows a public rate, with caps, a second person and letters in time", async () => {
  const index = (await ok<{ index: string }>(rates, "lender", "index.add", { name: "Test rate", source: "Made up" })).index;
  const day = (await q<{ day: string }>(rates, "select day from bank_day")).day;
  assert.equal((await act(rates, "office", "index.value", { index, day, value: "5" })).status, "waiting");
  await ok(rates, "office", "index.value", { index, day, value: "5" });
  let l = "";
  const made = await paid(rates, "Home Owner", { amount: 20_000_000, rate: "6", count: 240, dueDay: 1 }, async (id) => {
    await refused(rates, "lender", "loan.float", { loan: id, index, margin: "1", firstChange: "2027-08-15", every: 12, home: true }, /highest rate/);
    await refused(rates, "lender", "loan.float", { loan: id, index, margin: "1", firstChange: day, every: 12, capLife: "5", home: true }, /letter/);
    await ok(rates, "lender", "loan.float", { loan: id, index, margin: "1", firstChange: "2027-08-15", every: 12, capEach: "1", capLife: "5", floor: "3", home: true });
  });
  l = made.l;
  await ok(rates, "office", "index.value", { index, day, value: "8.6" });
  const before = (await state(rates, l)).owed.find((o) => o.due === "2027-09-01")!.amount;
  // The first payment at the new level is due September 1. The early letter goes 225 days before, the other one 90 days before.
  await until(rates, "2027-01-19");
  assert.equal((await q<{ n: number }>(rates, "select count(*) n from letter where about = $1 and kind in ('rate','rate-first')", [l])).n, 1);
  assert.equal((await q<{ day: string }>(rates, "select day from letter where about = $1 and kind = 'rate-first'", [l])).day, "2027-01-18");
  await until(rates, "2027-06-05");
  assert.equal((await q<{ day: string }>(rates, "select day from letter where about = $1 and kind = 'rate'", [l])).day, "2027-06-02");
  await until(rates, "2027-08-16");
  const s = await state(rates, l);
  await refused(rates, "lender", "loan.rate", { loan: l, rate: "6" }, /public rate/);
  assert.equal(s.rate, "7", "8.6 plus 1 is 9.625 after rounding, but one change can move at most 1 point");
  assert.ok(s.owed.find((o) => o.due === "2027-09-01")!.amount > before);
  assert.equal((await q<{ n: number }>(rates, "select count(*) n from loan_event where loan = $1 and type = 'rate'", [l])).n, 1);
  assert.equal((await q<{ d: string }>(rates, "select next_change d from loan_float where loan = $1", [l])).d, "2028-08-15");
  await clean(rates);
});

test("credit lines: borrow, pay back, borrow again, bill, late fee, freeze and close", async () => {
  await until(b, "2027-08-16");
  const who = await customer(b, "Line Person"), acct = await open(b, who, "checking", 1_000_000), day = (await q<{ day: string }>(b, "select day from bank_day")).day;
  const ask = { customer: who, kind: "business", purpose: "Stock", limit: 1_000_000, rate: "7.3", months: 12 };
  const R = (await ok<{ line: string }>(b, "lender", "line.ask", ask)).line;
  await refused(b, "teller", "line.draw", { line: R, amount: 100, to: "cash" }, /not open/);
  const own = (await ok<{ line: string }>(b, "boss", "line.ask", ask)).line;
  await refused(b, "boss", "line.decide", { line: own, yes: true }, /second person/);
  await ok(b, "boss", "line.decide", { line: R, yes: true });
  await refused(b, "teller", "line.draw", { line: R, amount: 1_000_001, to: acct }, /limit/);
  await assert.rejects(act(b, "board", "line.draw", { line: R, amount: 100, to: acct }), /job/);
  await ok(b, "teller", "line.draw", { line: R, amount: 500_000, to: acct });
  assert.equal(await bal(b, R), 500_000); assert.equal(await bal(b, acct), -1_500_000);
  await tx(b.pool, async (qq) => assert.equal(await borrowerOther({ q: qq, bank: b, day, staff: "system", command: null }, who), 1_000_000, "the unused part counts"));
  await until(b, "2027-09-01");
  const s1 = (await q<{ s: { owed: { due: string; amount: number }[] } }>(b, "select state s from credit_line where id = $1", [R])).s;
  // 500,000 cents at 7.3% is exactly 100 cents each night. August 16 to September 1 is 16 nights. Plus 2% of the money in use.
  assert.deepEqual(s1.owed.map((o) => [o.due, o.amount]), [["2027-09-25", 11_600]]);
  assert.equal((await q<{ n: number }>(b, "select count(*) n from letter where about = $1 and kind = 'statement'", [R])).n, 1);
  await until(b, "2027-10-20");
  const late = (await q<{ s: { fees: number } }>(b, "select state s from credit_line where id = $1", [R])).s;
  assert.equal(late.fees, 2500);
  await refused(b, "teller", "line.draw", { line: R, amount: 100, to: acct }, /late/);
  const owe = (await q<{ n: number }>(b, "select ((state->>'principal')::bigint + round((state->>'accrued')::numeric) + (state->>'fees')::bigint)::bigint n from credit_line where id = $1", [R])).n;
  await ok(b, "teller", "line.pay", { line: R, amount: owe, from: acct });
  assert.equal(await bal(b, R), 0);
  await ok(b, "teller", "line.draw", { line: R, amount: 1000, to: acct });
  await ok(b, "lender", "line.freeze", { line: R, on: true });
  await refused(b, "teller", "line.draw", { line: R, amount: 1000, to: acct }, /frozen/);
  await refused(b, "lender", "line.close", { line: R }, /paid/);
  await ok(b, "teller", "line.pay", { line: R, amount: 1000, from: "cash" });
  await ok(b, "lender", "line.close", { line: R });
  await clean(b);
});

test("home equity and overdraft lines", async () => {
  const who = await customer(b, "Owner Two"), acct = await open(b, who, "checking", 10_000), index = (await ok<{ index: string }>(b, "lender", "index.add", { name: "Home rate", source: "Made up" })).index;
  await ok(b, "office", "index.value", { index, day: "2027-01-01", value: "6" });
  await refused(b, "lender", "line.ask", { customer: who, kind: "home", purpose: "Repairs", limit: 1_000_000, rate: "7", months: 120 }, /public rate/);
  const home = (await ok<{ line: string }>(b, "lender", "line.ask", { customer: who, kind: "home", purpose: "Repairs", limit: 1_000_000, index, margin: "0.5", maxRate: "12", months: 120, drawMonths: 60 })).line;
  await ok(b, "boss", "line.decide", { line: home, yes: true });
  await refused(b, "lender", "line.freeze", { line: home, on: true, reason: "because" }, /law allows/);
  await refused(b, "lender", "line.rate", { line: home, rate: "8" }, /public rate/);
  await ok(b, "lender", "line.freeze", { line: home, on: true, reason: "value" });
  const od = (await ok<{ line: string }>(b, "lender", "line.ask", { customer: who, kind: "overdraft", purpose: "Cover", limit: 50_000, rate: "14", months: 24, deposit: acct })).line;
  await ok(b, "boss", "line.decide", { line: od, yes: true });
  await tx(b.pool, async (qq) => {
    const c = { q: qq, bank: b, day: (await one<{ day: string }>(qq, "select day from bank_day"))!.day, staff: "system", command: null };
    assert.equal(await coverFromLine(c, acct, 90_000), 0, "more than the line can cover");
    assert.equal(await coverFromLine(c, acct, 25_000), 15_000);
    assert.equal(await coverFromLine(c, acct, 25_000), 0);
  });
  assert.equal(await bal(b, acct), -25_000); assert.equal(await bal(b, od), 15_000);
  await clean(b);
});

test("government loans: the promised part, the limit, the fees and the monthly report", async () => {
  const who = await customer(b, "Brewer", "business"), acct = await open(b, who, "checking", 2_000_000);
  // Owners' money is 10,000,000 dollars, so the limit for one borrower is 1,500,000.
  const l = (await ok<{ loan: string }>(b, "lender", "loan.ask", { customer: who, purpose: "Brewery", amount: 200_000_000, rate: "8", count: 120, dueDay: 1 })).loan;
  await refused(b, "boss", "loan.decide", { loan: l, yes: true }, /one borrower/);
  await refused(b, "lender", "loan.guarantee", { loan: l, program: "sba", percent: "80", number: "1234567001" }, /75%/);
  await refused(b, "lender", "loan.guarantee", { loan: l, program: "sba", percent: "75", number: "1234567001", yearly: "0.6" }, /0\.55/);
  // 3.5% plus 0.25% of the promised 1,500,000 dollars is 56,250.
  await refused(b, "lender", "loan.guarantee", { loan: l, program: "sba", percent: "75", number: "1234567001", firstFee: 5_625_001 }, /56,250/);
  await ok(b, "lender", "loan.guarantee", { loan: l, program: "sba", percent: "75", number: "1234567001", firstFee: 500_000, yearly: "0.55" });
  await ok(b, "boss", "loan.decide", { loan: l, yes: true });
  await ok(b, "lender", "loan.fund", { loan: l, to: acct });
  await ok(b, "lender", "gov.first-fee", { loan: l, charge: true, from: acct });
  const month = (await q<{ day: string }>(b, "select day from bank_day")).day.slice(0, 7);
  await until(b, "2027-11-02");
  const r = (await q<{ data: { closing: number; disbursed: number; fee: number; gp: string; status: string }; fee: number }>(b, "select data, fee from gov_report where loan = $1 and month = $2", [l, month]));
  assert.equal(r.data.gp, "1234567001"); assert.equal(r.data.closing, 150_000_000); assert.equal(r.data.disbursed, 200_000_000);
  const days = Number((await q<{ day: string }>(b, "select (date_trunc('month', $1::date) + interval '1 month - 1 day')::date::text as day", [`${month}-01`])).day.slice(8));
  assert.equal(r.fee, Math.round((150_000_000 * 0.55 * days) / 36500));
  const fed = await bal(b, "1005");
  await ok(b, "boss", "gov.send", { month });
  assert.equal(await bal(b, "1005"), fed - r.fee);
  await clean(b);
});

test("a shared loan: a part is sold, the rate changes with a yes, and an outside lender is paid", async () => {
  const { l, acct } = await paid(lead, "Shared Farm", { amount: 12_000_000, count: 60 });
  await until(lead, "2026-10-16"); await until(union, "2026-10-16");
  await ok(lead, "lender", "loan.sell", { loan: l, lender: "punion", amount: 3_000_000 });
  await news();
  await refused(lead, "lender", "loan.sell.close", { loan: l }, /did not answer/);
  const part = (await q<{ id: string }>(union, "select id from bought where loan = $1", [l])).id;
  await ok(union, "boss", "part.answer", { part, yes: true });
  await news();
  // 15 nights at 6% on 120,000 dollars is 295.89. The buyer's quarter of it is 73.97.
  assert.equal((await ok<{ paidToUs: number }>(lead, "lender", "loan.sell.close", { loan: l })).paidToUs, 3_007_397);
  await news();
  await clean(lead); await clean(union);
  await refused(lead, "lender", "loan.rate", { loan: l, rate: "7" }, /Ask them/);
  await ok(lead, "lender", "loan.rate.ask", { loan: l, rate: "7" });
  await news();
  assert.equal((await state(lead, l)).rate, "6");
  const offer = (await q<{ id: string }>(union, "select id from rate_offer where loan = $1", [l])).id;
  await ok(union, "boss", "part.rate.answer", { offer, yes: true });
  await news();
  assert.equal((await state(lead, l)).rate, "7");
  await ok(lead, "teller", "loan.autopay", { loan: l, deposit: acct });
  await until(lead, "2026-12-02"); await news();
  assert.equal((await q<{ r: string }>(union, "select rate r from bought where loan = $1", [l])).r, "7");
  await clean(lead); await clean(union);

  const x = await paid(lead, "Outside Farm", { amount: 6_000_000, count: 60 });
  await ok(lead, "lender", "outside.add", { name: "Far Lender", routing: "990000555", account: "123456789" });
  await ok(lead, "lender", "loan.sell", { loan: x.l, lender: "Far Lender", amount: 2_000_000 });
  await ok(lead, "boss", "part.outside", { loan: x.l, lender: "Far Lender", yes: true });
  await ok(lead, "lender", "loan.sell.close", { loan: x.l });
  await ok(lead, "teller", "loan.autopay", { loan: x.l, deposit: x.acct });
  await until(lead, "2027-02-02"); await news();
  assert.ok((await q<{ n: number }>(lead, "select coalesce(sum(amount), 0)::bigint n from outside_payment")).n > 0);
  assert.ok((await q<{ n: number }>(lead, "select count(*) n from letter where kind = 'lender'")).n >= 2);
  await clean(lead);
});

test("the pages of the area open, and the board does not see names", async () => {
  const app = buildServer(new Map([["plans", { ...b, id: "plans" }]]), { web: "/nowhere" });
  const cookie = async (staff: string): Promise<string> => { const t = randomUUID(); await b.pool.query("insert into session (token_hash, staff, expires) values ($1, $2, now() + interval '5 minutes')", [sha256(t), staff]); return `cb_plans=${t}`; };
  const auditor = await cookie("auditor"), R = (await q<{ id: string }>(b, "select id from credit_line order by id limit 1")).id;
  const ids = await many<{ id: string }>(b.pool, "select id from loan order by id");
  for (const p of ["lines", `lines/${R}`, "rates", ...ids.map((x) => `plans/loan/${x.id}`), "reports/sba-1502?from=2027-01-01&to=2027-12-31"]) {
    const r = await app.inject({ url: `/api/plans/${p}`, headers: { cookie: auditor } });
    assert.equal(r.statusCode, 200, `${p}: ${r.body}`);
  }
  assert.equal((await app.inject({ url: "/api/plans/lines", headers: { cookie: await cookie("board") } })).statusCode, 403);
  await app.close();
});
