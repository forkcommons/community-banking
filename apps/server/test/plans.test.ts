import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { addDays, checkAll, routing, writeAch } from "@cb/engine";
import { loadRules, many, one, tx } from "../src/db.ts";
import type { Bank } from "../src/db.ts";
import { coverFromLine } from "../src/areas/plans/lines.ts";
import { borrowerOther } from "../src/loans.ts";
import { buildServer } from "../src/server.ts";
import { sha256 } from "../src/secrets.ts";
import { standing } from "../src/standing.ts";
import { act, answer, bal, bank, clean, customer, dayOf, deliver, ok, open, refused, until, papersDone } from "./helpers.ts";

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
  await papersDone(x, l); await ok(x, "lender", "loan.fund", { loan: l, to: acct });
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
  await papersDone(b, l); await refused(b, "lender", "loan.fund", { loan: l, to: acct }, /budget/);
  await refused(b, "lender", "build.budget", { loan: l, items: [{ what: "All", amount: 4_000_000 }] }, /add up/);
  await ok(b, "lender", "build.budget", { loan: l, items: [{ what: "Floor", amount: 2_000_000 }, { what: "Roof", amount: 3_000_000 }] });
  await papersDone(b, l); await ok(b, "lender", "loan.fund", { loan: l, to: acct });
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
  await tx(b.pool, async (qq) => assert.equal(await borrowerOther({ q: qq, bank: b, day: "2027-02-02", staff: "system", command: null }, who), 0, "the unused promise ends when the building time ends"));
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
  await papersDone(b, R); await refused(b, "teller", "line.draw", { line: R, amount: 1_000_001, to: acct }, /limit/);
  await assert.rejects(act(b, "board", "line.draw", { line: R, amount: 100, to: acct }), /job/);
  await papersDone(b, R); await ok(b, "teller", "line.draw", { line: R, amount: 500_000, to: acct });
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
  await papersDone(b, R); await ok(b, "teller", "line.draw", { line: R, amount: 1000, to: acct });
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
  await ok(b, "boss", "line.decide", { line: od, yes: true }); await papersDone(b, od);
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
  // 3.5% of the first 1,000,000 dollars of the promised part, plus 3.75% of the rest (SBA notice 5000-881797).
  await refused(b, "lender", "loan.guarantee", { loan: l, program: "sba", percent: "75", number: "1234567001", firstFee: 5_375_001 }, /53,750/);
  await ok(b, "lender", "loan.guarantee", { loan: l, program: "sba", percent: "75", number: "1234567001", firstFee: 500_000, yearly: "0.55" });
  await ok(b, "boss", "loan.decide", { loan: l, yes: true });
  await papersDone(b, l); await ok(b, "lender", "loan.fund", { loan: l, to: acct });
  await ok(b, "lender", "gov.first-fee", { loan: l, charge: true, from: acct });
  const payout = (await q<{ day: string }>(b, "select day from bank_day")).day, month = payout.slice(0, 7);
  await until(b, "2027-11-02");
  const r = (await q<{ data: { closing: number; disbursed: number; fee: number; gp: string; status: string }; fee: number }>(b, "select data, fee from gov_report where loan = $1 and month = $2", [l, month]));
  assert.equal(r.data.gp, "1234567001"); assert.equal(r.data.closing, 150_000_000); assert.equal(r.data.disbursed, 200_000_000);
  const monthEnd = Number((await q<{ day: string }>(b, "select (date_trunc('month', $1::date) + interval '1 month - 1 day')::date::text as day", [`${month}-01`])).day.slice(8));
  const days = monthEnd - Number(payout.slice(8)) + 1;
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

test("autopay and an incoming transfer use an overdraft line, and a block never stops the close or the file", async () => {
  const x = await bank("pfix1", "bank", "2026-10-01");
  try {
    const make = async (name: string, block?: "in" | "out") => {
      const who = await customer(x, name, "business"), acct = await open(x, who, "checking", 10_000), save = await open(x, who, "savings", 10_000);
      const l = (await ok<{ loan: string }>(x, "lender", "loan.ask", { customer: who, purpose: "Work", amount: 1_200_000, rate: "6", count: 12, dueDay: 1 })).loan;
      await ok(x, "boss", "loan.decide", { loan: l, yes: true }); await papersDone(x, l); await ok(x, "lender", "loan.fund", { loan: l, to: save });
      const od = (await ok<{ line: string }>(x, "lender", "line.ask", { customer: who, kind: "overdraft", purpose: "Cover", limit: 300_000, rate: "14", months: 24, deposit: acct })).line;
      await ok(x, "boss", "line.decide", { line: od, yes: true }); await papersDone(x, od);
      await ok(x, "teller", "loan.autopay", { loan: l, deposit: acct });
      if (block) await x.pool.query("insert into block (deposit, way, kind, why, from_day) values ($1,$2,'test','A court order',(select day from bank_day))", [acct, block]);
      return { who, acct, l, od };
    };
    const inside = await make("Block In", "in"), outside = await make("Block Out", "out"), covered = await make("Covered");
    await until(x, "2026-11-02");
    const lineState = async (id: string): Promise<{ principal: number }> => (await q<{ s: { principal: number } }>(x, "select state s from credit_line where id = $1", [id])).s;
    assert.equal((await state(x, inside.l)).owed[0]!.paid, 0, "a block on money in stops the line, so there is not enough money");
    assert.equal((await state(x, outside.l)).owed[0]!.paid, 0, "a block on money out skips the automatic payment");
    assert.ok((await state(x, covered.l)).owed[0]!.paid > 0, "the overdraft line covers the automatic payment");
    assert.equal((await lineState(inside.od)).principal, 0); assert.equal((await lineState(outside.od)).principal, 0);
    assert.ok((await lineState(covered.od)).principal > 0);
    assert.equal((await q<{ n: number }>(x, "select count(*) n from task where area = 'lending' and text like 'Automatic payment%' and done is null")).n, 1, "the close notes the block on money out");
    const achWho = await customer(x, "Ach Block", "business"), achAcct = await open(x, achWho, "checking", 10_000);
    const aod = (await ok<{ line: string }>(x, "lender", "line.ask", { customer: achWho, kind: "overdraft", purpose: "Cover", limit: 300_000, rate: "14", months: 24, deposit: achAcct })).line;
    await ok(x, "boss", "line.decide", { line: aod, yes: true }); await papersDone(x, aod);
    await x.pool.query("insert into block (deposit, way, kind, why, from_day) values ($1,'in','test','A court order',(select day from bank_day))", [achAcct]);
    const payWho = await customer(x, "Ach Cover", "business"), payAcct = await open(x, payWho, "checking", 10_000);
    const pod = (await ok<{ line: string }>(x, "lender", "line.ask", { customer: payWho, kind: "overdraft", purpose: "Cover", limit: 300_000, rate: "14", months: 24, deposit: payAcct })).line;
    await ok(x, "boss", "line.decide", { line: pod, yes: true }); await papersDone(x, pod);
    const goodWho = await customer(x, "Ach Good", "business"), goodAcct = await open(x, goodWho, "checking", 10_000);
    const num = async (id: string): Promise<string> => (await q<{ number: string }>(x, "select number from deposit where id = $1", [id])).number;
    const day = await dayOf(x), far = routing("99000098");
    const content = writeAch({ to: x.cfg.routing, from: far, toName: "Us", fromName: "Far", day, modifier: "A", batches: [{ company: "Made Up", companyId: "990000001", kind: "PPD", what: "PAYROLL", effective: day, odfi: far.slice(0, 8), entries: [
      { code: 27, routing: x.cfg.routing, account: await num(achAcct), amount: 25_000, id: "1", name: "Block", trace: `${far.slice(0, 8)}0000001` },
      { code: 22, routing: x.cfg.routing, account: await num(goodAcct), amount: 5_000, id: "2", name: "Good", trace: `${far.slice(0, 8)}0000002` },
      { code: 27, routing: x.cfg.routing, account: await num(payAcct), amount: 25_000, id: "3", name: "Cover", trace: `${far.slice(0, 8)}0000003` },
    ] }] });
    const r = await ok<{ file: number; posted: number; sentBack: number; waiting: number }>(x, "office", "ach.receive", { content });
    assert.equal(r.posted, 2); assert.equal(r.sentBack, 0); assert.equal(r.waiting, 1, "a person decides about a payment without money");
    assert.equal((await q<{ result: string }>(x, "select result from ach_item where account = $1 and code = 27", [await num(achAcct)])).result, "decision");
    assert.equal((await lineState(pod)).principal, 15_000, "the line filled the account");
    await clean(x);
  } finally { await x.pool.end(); }
});

test("a rate letter shows the balance after the payments before the change day and the new payment", async () => {
  const x = await bank("pfix2", "bank", "2026-10-01");
  try {
    const idx = (await ok<{ index: string }>(x, "lender", "index.add", { name: "Letter rate", source: "Made up" })).index;
    await ok(x, "office", "index.value", { index: idx, day: "2026-10-01", value: "6" });
    const who = await customer(x, "Letter Pay", "business"), acct = await open(x, who, "checking", 2_000_000);
    const l = (await ok<{ loan: string }>(x, "lender", "loan.ask", { customer: who, purpose: "Rate", amount: 1_200_000, rate: "6", count: 12, dueDay: 1 })).loan;
    await ok(x, "lender", "loan.float", { loan: l, index: idx, margin: "1", firstChange: "2027-04-15", every: 12, capEach: "5", floor: "0", round: "0" });
    await ok(x, "boss", "loan.decide", { loan: l, yes: true }); await papersDone(x, l); await ok(x, "lender", "loan.fund", { loan: l, to: acct });
    await ok(x, "teller", "loan.autopay", { loan: l, deposit: acct });
    await until(x, "2027-02-05");
    const row = await q<{ body: string; day: string }>(x, "select body, day from letter where about = $1 and kind = 'rate'", [l]);
    assert.equal(row.day, "2027-01-30");
    assert.match(row.body, /You will still owe \$6,089\.53 on 2027-04-15, if each payment comes on time\./);
    assert.match(row.body, /Payment now: \$1,032\.79\. New payment: \$1,033\.02\./);
    await clean(x);
  } finally { await x.pool.end(); }
});

test("an interest-only loan gets the rate letters and the new interest amount", async () => {
  const x = await bank("pfix3", "bank", "2026-10-01");
  try {
    const idx = (await ok<{ index: string }>(x, "lender", "index.add", { name: "IO rate", source: "Made up" })).index;
    await ok(x, "office", "index.value", { index: idx, day: "2026-10-01", value: "6" });
    const who = await customer(x, "IO Owner", "business"), acct = await open(x, who, "checking", 2_000_000);
    const l = (await ok<{ loan: string }>(x, "lender", "loan.ask", { customer: who, purpose: "Rate", amount: 1_200_000, rate: "6", count: 12, dueDay: 1, plan: { kind: "interest-only", months: 6 } })).loan;
    await ok(x, "lender", "loan.float", { loan: l, index: idx, margin: "1", firstChange: "2027-02-15", every: 12, capEach: "5", floor: "0", round: "0" });
    await ok(x, "boss", "loan.decide", { loan: l, yes: true }); await papersDone(x, l); await ok(x, "lender", "loan.fund", { loan: l, to: acct });
    await ok(x, "teller", "loan.autopay", { loan: l, deposit: acct });
    await until(x, "2027-03-02");
    const row = await q<{ body: string }>(x, "select body from letter where about = $1 and kind = 'rate'", [l]);
    assert.match(row.body, /Your first payment at the new level is due on 2027-03-01\./);
    assert.match(row.body, /Payment now: \$55\.23\. New payment: \$59\.84\./);
    const s = await state(x, l);
    assert.equal(s.rate, "7");
    const bill = s.owed.find((o) => o.due === "2027-03-01")!;
    assert.equal(bill.amount, 5984); assert.equal(bill.paid, 5984);
    await clean(x);
  } finally { await x.pool.end(); }
});

test("paying out a loan later moves the first rate change so the letters can go out in time", async () => {
  const x = await bank("pfix4", "bank", "2026-10-01");
  try {
    const idx = (await ok<{ index: string }>(x, "lender", "index.add", { name: "Late pay rate", source: "Made up" })).index;
    await ok(x, "office", "index.value", { index: idx, day: "2026-10-01", value: "6" });
    const who = await customer(x, "Later Payout", "business"), acct = await open(x, who, "checking", 100);
    const l = (await ok<{ loan: string }>(x, "lender", "loan.ask", { customer: who, purpose: "Home", amount: 1_200_000, rate: "6", count: 120, dueDay: 1 })).loan;
    await ok(x, "lender", "loan.float", { loan: l, index: idx, margin: "1", firstChange: addDays("2026-10-01", 130), every: 12, capLife: "5", floor: "0", round: "0", home: true });
    await ok(x, "boss", "loan.decide", { loan: l, yes: true });
    const payDay = addDays("2026-10-01", 120);
    await until(x, payDay);
    await papersDone(x, l); await ok(x, "lender", "loan.fund", { loan: l, to: acct });
    const next = (await q<{ d: string }>(x, "select next_change d from loan_float where loan = $1", [l])).d;
    assert.ok(next >= addDays(payDay, 225), `the first change is ${next}, which leaves time for the early letter`);
    await clean(x);
  } finally { await x.pool.end(); }
});

test("a frozen credit line counts its full limit, and unfreezing needs a second person and a new limit test", async () => {
  const x = await bank("pfix5", "bank", "2026-10-01");
  try {
    const who = await customer(x, "Frozen Line", "business");
    const R = (await ok<{ line: string }>(x, "lender", "line.ask", { customer: who, kind: "business", purpose: "Stock", limit: 50_000_000, rate: "7", months: 12 })).line;
    await ok(x, "boss", "line.decide", { line: R, yes: true });
    await ok(x, "lender", "line.freeze", { line: R, on: true });
    const l = (await ok<{ loan: string }>(x, "lender", "loan.ask", { customer: who, purpose: "Work", amount: 140_000_000, rate: "6", count: 60, dueDay: 1 })).loan;
    await refused(x, "boss", "loan.decide", { loan: l, yes: true }, /one borrower/i);
    const o = await act(x, "lender", "line.freeze", { line: R, on: false });
    assert.equal(o.status, "waiting", "unfreezing needs a second person");
    assert.equal((await answer(x, "boss2", o.key)).status, "done");
    const s = await q<{ s: { frozen: boolean } }>(x, "select state s from credit_line where id = $1", [R]);
    assert.equal(s.s.frozen, false);
    await clean(x);
  } finally { await x.pool.end(); }
});

test("a sale of a part can be taken back, offered again, and closes on the day's balance", async () => {
  const leadX = await bank("pfixle", "bank", "2026-10-01", [{ id: "pfixun", name: "Union" }]);
  const unionX = await bank("pfixun", "cu", "2026-10-01", [{ id: "pfixle", name: "Lead" }]);
  const news = (): Promise<number> => deliver(new Map([[leadX.id, leadX], [unionX.id, unionX]]));
  try {
    const { l, acct } = await paid(leadX, "Sale Farm", { amount: 12_000_000, count: 60 });
    await until(leadX, "2026-10-16"); await until(unionX, "2026-10-16");
    await ok(leadX, "lender", "loan.sell", { loan: l, lender: "pfixun", amount: 3_000_000 });
    await news();
    const part = (await q<{ id: string }>(unionX, "select id from bought where loan = $1", [l])).id;
    await ok(unionX, "boss", "part.answer", { part, yes: true });
    await news();
    await refused(leadX, "lender", "loan.rate", { loan: l, rate: "7" }, /sale|offer/i);
    await ok(leadX, "lender", "loan.sell.cancel", { loan: l });
    await news();
    assert.equal((await q<{ status: string }>(unionX, "select status from bought where loan = $1", [l])).status, "declined", "taking the offer back frees the buyer's limit");
    await ok(leadX, "lender", "loan.sell", { loan: l, lender: "pfixun", amount: 3_000_000 });
    await news();
    const part1 = (await q<{ id: string }>(unionX, "select id from bought where loan = $1", [l])).id;
    await ok(unionX, "boss", "part.answer", { part: part1, yes: false });
    await news();
    await ok(leadX, "lender", "loan.sell", { loan: l, lender: "pfixun", amount: 3_000_000 });
    await news();
    assert.equal((await q<{ status: string }>(unionX, "select status from bought where loan = $1", [l])).status, "offered", "a new offer reaches a partner after a no");
    const part2 = (await q<{ id: string }>(unionX, "select id from bought where loan = $1", [l])).id;
    await ok(unionX, "boss", "part.answer", { part: part2, yes: true });
    await news();
    await ok(leadX, "teller", "loan.pay", { loan: l, amount: 10_000_000, principalOnly: true, from: acct });
    const out = await ok<{ paidToUs: number }>(leadX, "lender", "loan.sell.close", { loan: l });
    assert.ok(out.paidToUs >= 2_000_000, "the sale closes for the balance of that day");
    await news();
    assert.deepEqual((await q<{ weights: number[] }>(leadX, "select weights from loan where id = $1", [l])).weights, [0, 2_000_000]);
    await clean(leadX); await clean(unionX);
  } finally { await leadX.pool.end(); await unionX.pool.end(); }
});

test("the first government fee can charge only the borrower's account, and needs a second person above the teller limit", async () => {
  const x = await bank("pfix7", "bank", "2026-10-01");
  try {
    const who = await customer(x, "Fee Borrower", "business"), acct = await open(x, who, "checking", 5_000_000);
    const other = await customer(x, "Fee Other", "business"), otherAcct = await open(x, other, "checking", 5_000_000);
    const l = (await ok<{ loan: string }>(x, "lender", "loan.ask", { customer: who, purpose: "Fee", amount: 200_000_000, rate: "8", count: 120, dueDay: 1 })).loan;
    await ok(x, "lender", "loan.guarantee", { loan: l, program: "sba", percent: "75", number: "1234567001", firstFee: 600_000, yearly: "0.55" });
    await ok(x, "boss", "loan.decide", { loan: l, yes: true }); await papersDone(x, l); await ok(x, "lender", "loan.fund", { loan: l, to: acct });
    await refused(x, "lender", "gov.first-fee", { loan: l, charge: true, from: otherAcct }, /own/);
    const o = await act(x, "lender", "gov.first-fee", { loan: l, charge: true, from: acct });
    assert.equal(o.status, "waiting", "above the teller limit needs a second person");
    assert.equal((await answer(x, "boss2", o.key)).status, "done");
    await clean(x);
  } finally { await x.pool.end(); }
});

test("the yearly government fee starts on the payout day and is not lost after a month with no payout", async () => {
  const x = await bank("pfix8", "bank", "2026-10-20");
  try {
    const who = await customer(x, "Fee Days", "business"), acct = await open(x, who, "checking", 1_000);
    const l = (await ok<{ loan: string }>(x, "lender", "loan.ask", { customer: who, purpose: "Fee", amount: 100_000_000, rate: "8", count: 60, dueDay: 1 })).loan;
    await ok(x, "lender", "loan.guarantee", { loan: l, program: "sba", percent: "75", number: "1234567010", yearly: "0.55" });
    await ok(x, "boss", "loan.decide", { loan: l, yes: true });
    await until(x, "2026-11-01");
    const oct = await q<{ fee: number; data: { closing: number } }>(x, "select fee, data from gov_report where loan = $1 and month = '2026-10'", [l]);
    assert.equal(oct.fee, 0); assert.equal(oct.data.closing, 0);
    await until(x, "2026-11-02");
    await papersDone(x, l); await ok(x, "lender", "loan.fund", { loan: l, to: acct });
    await until(x, "2026-12-01");
    const nov = await q<{ fee: number }>(x, "select fee from gov_report where loan = $1 and month = '2026-11'", [l]);
    assert.equal(nov.fee, Math.round((75_000_000 * 0.55 * 29) / 36500), "29 days from November 2 to November 30");
    await clean(x);
  } finally { await x.pool.end(); }
});

test("a credit union line that follows a public rate never goes above the legal top rate", async () => {
  const x = await bank("pfix9", "cu", "2026-11-07");
  try {
    const who = await customer(x, "Line Member", "person"), acct = await open(x, who, "share", 5_000);
    const idx = (await ok<{ index: string }>(x, "lender", "index.add", { name: "Cap rate", source: "Made up" })).index;
    await ok(x, "office", "index.value", { index: idx, day: "2026-11-07", value: "10" });
    const r = (await ok<{ line: string }>(x, "lender", "line.ask", { customer: who, kind: "business", purpose: "Stock", limit: 100_000, index: idx, margin: "1", months: 12 })).line;
    await ok(x, "boss", "line.decide", { line: r, yes: true });
    await ok(x, "office", "index.value", { index: idx, day: "2026-11-07", value: "17.8" });
    await until(x, "2026-12-02");
    const s = await q<{ s: { rate: string } }>(x, "select state s from credit_line where id = $1", [r]);
    assert.equal(s.s.rate, "18");
    assert.ok(acct.length > 0);
    await clean(x);
  } finally { await x.pool.end(); }
});

test("SBA fee and promise limits follow 13 CFR 120.220 and 120.151", async () => {
  const x = await bank("pfix10", "bank", "2026-10-01");
  try {
    const shortWho = await customer(x, "Sba Short", "business");
    const s = (await ok<{ loan: string }>(x, "lender", "loan.ask", { customer: shortWho, purpose: "Short", amount: 100_000_000, rate: "8", count: 12, dueDay: 1 })).loan;
    await refused(x, "lender", "loan.guarantee", { loan: s, program: "sba", percent: "75", number: "1234567002", firstFee: 187_501 }, /1,875/);
    await ok(x, "lender", "loan.guarantee", { loan: s, program: "sba", percent: "75", number: "1234567002", firstFee: 187_500 });
    const bigWho = await customer(x, "Sba Big", "business");
    const big = (await ok<{ loan: string }>(x, "lender", "loan.ask", { customer: bigWho, purpose: "Big", amount: 500_000_000, rate: "8", count: 120, dueDay: 1 })).loan;
    await ok(x, "lender", "loan.guarantee", { loan: big, program: "sba", percent: "75", number: "1234567003" });
    const more = (await ok<{ loan: string }>(x, "lender", "loan.ask", { customer: bigWho, purpose: "More", amount: 10_000_000, rate: "8", count: 120, dueDay: 1 })).loan;
    await refused(x, "lender", "loan.guarantee", { loan: more, program: "sba", percent: "75", number: "1234567004" }, /3,750,000/);
    const hugeWho = await customer(x, "Sba Huge", "business");
    const huge = (await ok<{ loan: string }>(x, "lender", "loan.ask", { customer: hugeWho, purpose: "Huge", amount: 500_000_001, rate: "8", count: 120, dueDay: 1 })).loan;
    await refused(x, "lender", "loan.guarantee", { loan: huge, program: "sba", percent: "75", number: "1234567005" }, /5,000,000/);
    await clean(x);
  } finally { await x.pool.end(); }
});

test("an outside lender is told about a new rate and a write-off", async () => {
  const x = await bank("pfix11", "bank", "2026-10-01");
  try {
    const { l } = await paid(x, "Outside News", { amount: 6_000_000, count: 60 });
    await ok(x, "lender", "outside.add", { name: "Letter Lender", routing: "990000556", account: "123456789" });
    await ok(x, "lender", "loan.sell", { loan: l, lender: "Letter Lender", amount: 2_000_000 });
    await ok(x, "boss", "part.outside", { loan: l, lender: "Letter Lender", yes: true });
    await ok(x, "lender", "loan.sell.close", { loan: l });
    const count = async (): Promise<number> => (await q<{ n: number }>(x, "select count(*) n from letter where about = $1 and kind = 'lender'", [l])).n;
    const before = await count();
    await ok(x, "lender", "loan.rate.ask", { loan: l, rate: "7" });
    await ok(x, "boss", "part.outside", { loan: l, lender: "Letter Lender", yes: true });
    assert.ok(await count() > before, "the outside lender gets a letter about the new rate");
    const rate = await q<{ title: string; body: string }>(x, "select title, body from letter where about = $1 and kind = 'lender' order by id desc limit 1", [l]);
    assert.match(rate.title + rate.body, /rate/i); assert.match(rate.body, /7%/);
    const mid = await count();
    await ok(x, "lender", "loan.lose", { loan: l, why: "Shop closed" });
    assert.ok(await count() > mid, "the outside lender gets a letter about the write-off");
    const lost = await q<{ title: string; body: string }>(x, "select title, body from letter where about = $1 and kind = 'lender' order by id desc limit 1", [l]);
    assert.match(lost.title + lost.body, /written off/i);
    await clean(x);
  } finally { await x.pool.end(); }
});

test("a building loan with no draws ends when the building time ends", async () => {
  const x = await bank("pfix12", "bank", "2026-10-01");
  try {
    const who = await customer(x, "No Draw Builder", "business"), acct = await open(x, who, "checking", 100_000);
    const l = (await ok<{ loan: string }>(x, "lender", "loan.ask", { customer: who, purpose: "Barn", amount: 2_000_000, rate: "7", count: 24, dueDay: 1, plan: { kind: "build", months: 2 } })).loan;
    await ok(x, "lender", "build.budget", { loan: l, items: [{ what: "All", amount: 2_000_000 }] });
    await ok(x, "boss", "loan.decide", { loan: l, yes: true }); await papersDone(x, l); await ok(x, "lender", "loan.fund", { loan: l, to: acct });
    await until(x, "2026-12-02");
    assert.equal((await q<{ status: string }>(x, "select status from loan where id = $1", [l])).status, "paid");
    await clean(x);
  } finally { await x.pool.end(); }
});

test("the rules page counts a government guarantee and unused credit lines as approval does", async () => {
  const x = await bank("pfix13", "bank", "2026-10-01");
  try {
    const a = await customer(x, "Gov Limit", "business"), aAcct = await open(x, a, "checking", 1_000_000);
    const l = (await ok<{ loan: string }>(x, "lender", "loan.ask", { customer: a, purpose: "Big", amount: 200_000_000, rate: "8", count: 120, dueDay: 1 })).loan;
    await ok(x, "lender", "loan.guarantee", { loan: l, program: "sba", percent: "75", number: "1234567020" });
    await ok(x, "boss", "loan.decide", { loan: l, yes: true }); await papersDone(x, l); await ok(x, "lender", "loan.fund", { loan: l, to: aAcct });
    const day = await dayOf(x), rules = await loadRules(x.pool, "bank");
    let s = await standing(x.pool);
    assert.equal(s.topBorrower.cents, 50_000_000, "the 75% promise covers 150,000,000 of the 200,000,000 loan");
    assert.notEqual(checkAll(rules, "bank", day, s).find((f) => f.id === "one-borrower")!.status, "fail");
    const bWho = await customer(x, "Line Limit", "business");
    const R = (await ok<{ line: string }>(x, "lender", "line.ask", { customer: bWho, kind: "business", purpose: "Stock", limit: 100_000_000, rate: "7", months: 12 })).line;
    await ok(x, "boss", "line.decide", { line: R, yes: true });
    s = await standing(x.pool);
    assert.equal(s.topBorrower.cents, 100_000_000, "the unused credit line counts with its whole limit");
    assert.notEqual(checkAll(rules, "bank", day, s).find((f) => f.id === "one-borrower")!.status, "fail");
    await clean(x);
  } finally { await x.pool.end(); }
});

test("a written-off line moves on, a stopped line needs a resume, and a late building loan pays no more out", async () => {
  const x = await bank("pfix14", "bank", "2026-10-01");
  try {
    const who = await customer(x, "Lost Line", "business"), acct = await open(x, who, "checking", 100_000);
    const R = (await ok<{ line: string }>(x, "lender", "line.ask", { customer: who, kind: "business", purpose: "Stock", limit: 500_000, rate: "7", months: 12 })).line;
    await ok(x, "boss", "line.decide", { line: R, yes: true }); await papersDone(x, R); await ok(x, "teller", "line.draw", { line: R, amount: 200_000, to: acct });
    await ok(x, "lender", "line.lose", { line: R, why: "Shop closed" });
    const lostDay = (await q<{ d: string }>(x, "select state->>'day' d from credit_line where id = $1", [R])).d;
    await until(x, "2026-10-11");
    await ok(x, "teller", "line.pay", { line: R, amount: 10_000, from: "cash" });
    const last = await q<{ day: string; type: string }>(x, "select day, type from line_event where line = $1 order by n desc limit 1", [R]);
    assert.equal(last.type, "pay"); assert.equal(last.day, await dayOf(x)); assert.notEqual(last.day, lostDay);
    const w2 = await customer(x, "Stop Line", "business"), a2 = await open(x, w2, "checking", 100_000);
    const R2 = (await ok<{ line: string }>(x, "lender", "line.ask", { customer: w2, kind: "business", purpose: "Stock", limit: 500_000, rate: "7", months: 12, dueDay: 25 })).line;
    await ok(x, "boss", "line.decide", { line: R2, yes: true }); await papersDone(x, R2); await ok(x, "teller", "line.draw", { line: R2, amount: 400_000, to: a2 });
    await until(x, "2027-04-01");
    const lineS = async (id: string): Promise<{ day: string; stopped: boolean; principal: number; owed: { due: string; amount: number; paid: number }[] }> => (await q<{ s: { day: string; stopped: boolean; principal: number; owed: { due: string; amount: number; paid: number }[] } }>(x, "select state s from credit_line where id = $1", [id])).s;
    let s2 = await lineS(R2);
    assert.equal(s2.stopped, true);
    const late = s2.owed.filter((o) => o.due < s2.day && o.amount > o.paid).reduce((t, o) => t + o.amount - o.paid, 0);
    await ok(x, "teller", "line.pay", { line: R2, amount: late, from: "cash" });
    s2 = await lineS(R2);
    assert.equal(s2.stopped, true, "catching up does not restart interest by itself");
    assert.ok(s2.principal > 0);
    await refused(x, "teller", "line.draw", { line: R2, amount: 1_000, to: a2 }, /stopped/i);
    const o = await act(x, "lender", "line.resume", { line: R2 });
    assert.equal(o.status, "waiting", "turning interest back on needs a second person");
    assert.equal((await answer(x, "boss2", o.key)).status, "done");
    s2 = await lineS(R2); assert.equal(s2.stopped, false);
    await papersDone(x, R2); await ok(x, "teller", "line.draw", { line: R2, amount: 1_000, to: a2 });
    const bWho = await customer(x, "Late Builder", "business"), bAcct = await open(x, bWho, "checking", 100_000);
    const bl = (await ok<{ loan: string }>(x, "lender", "loan.ask", { customer: bWho, purpose: "Barn", amount: 5_000_000, rate: "7", count: 24, dueDay: 15, plan: { kind: "build", months: 3 } })).loan;
    await ok(x, "lender", "build.budget", { loan: bl, items: [{ what: "Floor", amount: 2_000_000 }, { what: "Roof", amount: 3_000_000 }] });
    await ok(x, "boss", "loan.decide", { loan: bl, yes: true }); await papersDone(x, bl); await ok(x, "lender", "loan.fund", { loan: bl, to: bAcct });
    await ok(x, "lender", "build.inspect", { loan: bl, note: "Floor poured", items: [{ n: 1, done: 1_000_000 }] });
    await ok(x, "lender", "build.draw", { loan: bl, n: 1, amount: 1_000_000, to: bAcct });
    const due = (await state(x, bl)).owed[0]!.due;
    await until(x, addDays(due, 20));
    await ok(x, "lender", "build.inspect", { loan: bl, note: "Roof seen", items: [{ n: 2, done: 1_000_000 }] });
    await refused(x, "lender", "build.draw", { loan: bl, n: 2, amount: 100_000, to: bAcct }, /behind|late/i);
    await clean(x);
  } finally { await x.pool.end(); }
});
