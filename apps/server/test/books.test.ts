import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { readStatement, routing, writeStatement } from "@cb/engine";
import { many, one } from "../src/db.ts";
import type { Bank } from "../src/db.ts";
import { exportAll } from "../src/portable.ts";
import { sha256 } from "../src/secrets.ts";
import { buildServer } from "../src/server.ts";
import { tx } from "../src/db.ts";
import { unclear } from "../src/unclear.ts";
import { post } from "../src/ledger.ts";
import { act, answer, bal, bank, clean, customer, dayOf, ok, open, refused, until } from "./helpers.ts";

let b: Bank, cu: Bank;
before(async () => { b = await bank("books", "bank", "2026-09-29"); cu = await bank("books_cu", "cu", "2026-09-29"); });
after(async () => { await b.pool.end(); await cu.pool.end(); });
const all = async (x: Bank): Promise<void> => clean(x);
const close = async (x: Bank): Promise<void> => { await ok(x, "boss", "day.close", { day: await dayOf(x) }); };

test("lines: a new line needs a second person, main lines stay, only unused lines turn off", async () => {
  const add = { code: "5999", name: "Bee keeping", under: "5120" };
  const o = await act(b, "office", "line.add", add); assert.equal(o.status, "waiting");
  assert.equal((await answer(b, "boss", o.key)).status, "done");
  await refused(b, "office", "line.add", add, /already/);
  await refused(b, "office", "line.add", { code: "4999", name: "Wrong group", under: "5120" }, /start with 5/);
  await refused(b, "office", "line.add", { code: "5998", name: "Below a sub line", under: "5999" }, /main lines/);
  await refused(b, "office", "line.set", { code: "5100", on: false }, /main line/);
  await ok(b, "office", "books.hand", { memo: "Hives", dept: "Operations", lines: [{ account: "5999", amount: 500 }, { account: "1005", amount: -500 }] });
  await refused(b, "office", "line.set", { code: "5999", on: false }, /never used/);
  await ok(b, "office", "line.set", { code: "5401", on: false });
  await refused(b, "boss", "books.hand", { memo: "x", lines: [{ account: "5401", amount: 1 }, { account: "1005", amount: -1 }] }, /cannot be changed by hand/);
  await assert.rejects(act(b, "teller", "line.add", add), /job does not include/);
  assert.equal((await one<{ dept: string }>(b.pool, "select dept from entry_dept"))!.dept, "Operations");
  await all(b);
});

test("unclear items: park, note, move with a second person, and no old item without a note", async () => {
  const c = await customer(b, "Una Clear"), a = await open(b, c, "savings", 100_000);
  const { item } = await ok<{ item: string }>(b, "office", "unclear.add", { side: "in", amount: 700, through: "fed", memo: "Who sent this" });
  assert.match(item, /^X-\d{6}$/); assert.equal(await bal(b, item), -700);
  const out = (await ok<{ item: string }>(b, "office", "unclear.add", { side: "out", amount: 300, through: "fed", memo: "Where did it go" })).item;
  assert.equal(await bal(b, out), 300);
  await refused(b, "office", "unclear.clear", { item, to: "1100", memo: "bonds" }, /cannot move to|not an account/);
  const w = await act(b, "office", "unclear.clear", { item, to: a, memo: "Found the owner" }); assert.equal(w.status, "waiting"); assert.equal(await bal(b, item), -700);
  await assert.rejects(answer(b, "office", w.key), /job does not include|second person/);
  assert.equal((await answer(b, "boss", w.key)).status, "done");
  assert.equal(await bal(b, item), 0); assert.equal(await bal(b, a), -100_700);
  await refused(b, "office", "unclear.clear", { item, to: a, memo: "again" }, /not an open/);
  // A module of another area uses the same two functions.
  const made = await tx(b.pool, async (q) => { const x = { q, bank: b, day: await dayOf(b), staff: "system", command: null }, id = await unclear(x, "in", 50, "From a check", "check 7"); await post(x, { kind: "test", memo: "test" }, [["1005", 50], [id, -50]]); return id; });
  await ok(b, "office", "unclear.clear", { item: made, to: "4210", memo: "keep" });
  // The item was made on September 29. It can be 30 days old, not 31, without a note.
  await until(b, "2026-10-29");
  const no = await act(b, "boss", "day.close", { day: "2026-10-29" }); assert.equal(no.status, "refused"); assert.match(no.error!, /30 days old/); assert.ok(no.error!.includes(out));
  assert.ok(await one(b.pool, "select 1 from task where about = $1 and done is null", [out]), "warned after 5 days");
  await refused(b, "boss", "unclear.note", { item, note: "x" }, /not an open/);
  await assert.rejects(act(b, "office", "unclear.note", { item: out, note: "x" }), /job does not include/);
  await ok(b, "boss", "unclear.note", { item: out, note: "The other bank searches" });
  await close(b);
  await all(b);
});

test("matching a statement: automatic, by hand, a fee from their side, proof and a second person", async () => {
  const day = await dayOf(b);
  const pay = async (memo: string, v: number): Promise<number> => (await ok<{ entry: number }>(b, "boss", "books.hand", { memo, lines: [{ account: "1005", amount: v }, { account: "4210", amount: -v }] })).entry;
  const e1 = await pay("one", 1000), e2 = await pay("two", 2000), e3 = await pay("three", 3000);
  await close(b);
  const opening = (await one<{ n: number }>(b.pool, "select coalesce(sum(l.amount), 0)::bigint n from line l join entry e on e.id = l.entry where l.acct = '1005' and e.day < $1", [day]))!.n;
  const items = [{ amount: 1000, kind: "in", ref: `E${e1}` }, { amount: 2000, kind: "in", ref: "their own number" }, { amount: -25, kind: "Fed fee", ref: "F1" }];
  const content = writeStatement({ day, opening, closing: opening + 2975, items });
  await refused(b, "office", "stmt.load", { account: "1005", content: content.replace("OPENING|", "OPENING|1") }, /closing balance/);
  const r = await ok<{ statement: number; matched: number }>(b, "office", "stmt.load", { account: "1005", content });
  assert.equal(r.matched, 2);
  await refused(b, "office", "stmt.load", { account: "1005", content }, /loaded already/);
  await refused(b, "office", "match.hand", { statement: r.statement, line: 3, entry: e3 }, /not the same/);
  await refused(b, "office", "match.hand", { statement: r.statement, line: 1, entry: e3 }, /matched already/);
  await ok(b, "office", "match.undo", { statement: r.statement, line: 2 });
  await ok(b, "boss", "match.hand", { statement: r.statement, line: 2, entry: e2 });
  await refused(b, "boss", "stmt.review", { statement: r.statement }, /second person/);
  await refused(b, "office", "stmt.review", { statement: r.statement }, /second person/);
  await ok(b, "boss", "match.book", { statement: r.statement, line: 3, to: "5120", memo: "Fed fee" });
  const app = buildServer(new Map([["books", b]]), { web: "/nowhere" }), token = randomUUID();
  await b.pool.query("insert into session (token_hash, staff, expires) values ($1, 'auditor', now() + interval '5 minutes')", [sha256(token)]);
  const get = async (p: string): Promise<{ code: number; body: string }> => { const x = await app.inject({ url: `/api/books/${p}`, headers: { cookie: `cb_books=${token}` } }); return { code: x.statusCode, body: x.body }; };
  const view = JSON.parse((await get("match?account=1005")).body) as { proof: { balance: number; ourOpen: number; theirOpen: number; difference: number }; ours: { entry: number }[]; theirs: unknown[] };
  assert.ok(view.ours.some((x) => x.entry === e3)); assert.equal(view.theirs.length, 0); assert.equal(view.proof.difference, 0);
  assert.equal(view.proof.ourOpen, 3000);
  await ok(b, "boss2", "stmt.review", { statement: r.statement });
  await refused(b, "office", "match.undo", { statement: r.statement, line: 1 }, /reviewed/);
  for (const p of ["lines", "unclear", "match", "match?account=2320", "bills", "month", "month?month=2026-09", "past", "past?day=2026-09-29&other=2026-10-29", "past?day=2000-01-01", "reports/books-on-day", "reports/budget", "reports/departments", "reports/dividend-forms"]) {
    const x = await get(p); assert.equal(x.code, 200, `${p}: ${x.body}`);
  }
  assert.equal((await get("past?day=nonsense")).code, 400);
  assert.equal((await get("match/pretend")).code, 403, "the auditor reads, and does not load statements");
  await app.close();
  assert.throws(() => readStatement("x"));
  await all(b);
});

test("vendors, bills, checks, buildings, wear, costs paid ahead and payroll", async () => {
  const v = { name: "Pretend Power", routing: routing("99000021"), account: "123456789" };
  const { vendor } = await ok<{ vendor: string }>(b, "office", "vendor.add", v);
  const own = (await ok<{ vendor: string }>(b, "boss", "vendor.add", { ...v, name: "Own Ask" })).vendor;
  await refused(b, "boss", "vendor.ok", { vendor: own }, /second person/);
  const bill = { vendor, number: "A-1", amount: 90_000, line: "5120", due: "2026-12-01", dept: "Operations" };
  await refused(b, "office", "bill.add", bill, /not approved/);
  await refused(b, "boss", "vendor.add", { ...v, routing: "990000210" === v.routing ? "990000211" : "990000210" }, /check digit/);
  await ok(b, "boss", "vendor.ok", { vendor });
  await refused(b, "boss", "vendor.ok", { vendor }, /Nothing waits/);
  await ok(b, "office", "vendor.bank", { vendor, routing: v.routing, account: "999888777", callNote: "Called the number on file" });
  await assert.rejects(act(b, "office", "vendor.ok", { vendor }), /job does not include/);
  assert.equal((await one<{ account_last4: string }>(b.pool, "select account_last4 from vendor"))!.account_last4, "6789", "old details stay until a yes");
  await ok(b, "boss", "vendor.ok", { vendor });
  assert.equal((await one<{ n: number }>(b.pool, "select count(*) n from command where input::text like '%999888777%' or input::text like '%123456789%'"))!.n, 0);
  const o = await act(b, "office", "bill.add", bill); assert.equal(o.status, "waiting");
  const done = await answer(b, "boss", o.key), id = (done.result as { bill: string }).bill;
  assert.equal(await bal(b, "2350"), -90_000);
  await refused(b, "office", "bill.add", { ...bill, number: "a-1" }, /already/);
  await ok(b, "office", "bill.pay", { bill: id, how: "check" });
  await refused(b, "office", "bill.pay", { bill: id, how: "check" }, /paid already/);
  assert.equal(await bal(b, "2350"), 0); assert.equal(await bal(b, "2355"), -90_000);
  await ok(b, "office", "bill.cashed", { bill: id }); assert.equal(await bal(b, "2355"), 0);
  await ok(b, "office", "bill.add", { ...bill, number: "INS-1", amount: 120_001, months: 12 });
  assert.equal(await bal(b, "1320"), 120_001);
  const { asset } = await ok<{ asset: string }>(b, "office", "asset.buy", { name: "Van", kind: "equipment", cost: 100_000, months: 3 });
  for (const p of [["P-01", "Teller", 2_400_000], ["P-02", "Manager", 4_800_000]] as const) await ok(b, "office", "payroll.person", { id: p[0], title: p[1], yearly: p[2], heldPercent: "20" });
  const pay = await ok<{ total: number; held: number }>(b, "office", "payroll.run", { period: "2026-10-2" });
  assert.deepEqual(pay, { total: 300_000, held: 60_000 }); assert.equal(await bal(b, "2340"), -60_000);
  await refused(b, "office", "payroll.run", { period: "2026-10-2" }, /already/);
  await refused(b, "office", "payroll.taxpay", { amount: 60_001 }, /more than/);
  await ok(b, "office", "payroll.taxpay", { amount: 60_000 });
  await ok(b, "office", "budget.set", { line: "5130", month: "2026-10", months: 2, amount: 30_000 });
  await until(b, "2026-11-01");
  assert.equal(await bal(b, "1315"), -33_334); assert.equal(await bal(b, "1320"), 120_001 - 10_001);
  const sold = await ok<{ gain: number }>(b, "office", "asset.sell", { asset, price: 70_000 });
  assert.equal(sold.gain, 70_000 - (100_000 - 33_334)); assert.equal(await bal(b, "1310"), 0); assert.equal(await bal(b, "1315"), 0);
  await all(b);
});

test("income tax at month end; a loss gives none; paid with a second person; none for a credit union", async () => {
  const tax = async (): Promise<number> => 0 - (await bal(b, "2360"));
  const before = await tax();
  await ok(b, "boss", "books.hand", { memo: "Fees", lines: [{ account: "1005", amount: 10_000_000 }, { account: "4100", amount: -10_000_000 }] });
  await ok(b, "boss", "books.hand", { memo: "Local bond interest", lines: [{ account: "1005", amount: 1 }, { account: "4210", amount: -1 }] });
  await until(b, "2026-12-01");
  const result = -(await one<{ n: number }>(b.pool, "select coalesce(sum(a.balance), 0)::bigint n from acct a join gl g on g.code = a.gl where g.grp in ('income','cost') and g.code <> '5300'"))!.n;
  const state = Math.round(result * 0.044), due = state + Math.round((result - state) * 0.21);
  assert.ok(Math.abs((await tax()) - due) <= 2, `${await tax()} against ${due}`); assert.ok((await tax()) > before);
  assert.equal(await bal(b, "5300"), await tax());
  await refused(b, "office", "tax.pay", { amount: (await tax()) + 1 }, /more than/);
  const w = await act(b, "office", "tax.pay", { amount: await tax() }); assert.equal(w.status, "waiting"); await answer(b, "boss", w.key); assert.equal(await tax(), 0);
  // A large loss takes back the tax of the year, and no more than that.
  await ok(b, "boss", "books.hand", { memo: "Fire", lines: [{ account: "5150", amount: 50_000_000 }, { account: "1005", amount: -50_000_000 }] });
  await until(b, "2027-01-01");
  assert.equal(await bal(b, "5300"), 0);
  assert.ok((await one<{ amount: number }>(b.pool, "select amount from tax_loss where year = 2026"))!.amount > 0);
  await ok(cu, "boss", "books.hand", { memo: "Fees", lines: [{ account: "1005", amount: 1_000_000 }, { account: "4100", amount: -1_000_000 }] });
  await until(cu, "2026-10-01"); assert.equal(await bal(cu, "2360"), 0);
  await all(b); await all(cu);
});

test("month end: open steps and unreviewed statements stop the close of a month", async () => {
  await refused(b, "office", "month.step", { month: "2027-01", step: "bills" }, /not over/);
  await refused(b, "boss", "month.close", { month: "2026-12" }, /steps are open/);
  await ok(b, "office", "stmt.load", { account: "1008", content: writeStatement({ day: "2026-12-31", opening: 0, closing: 0, items: [] }) });
  await refused(b, "office", "month.step", { month: "2026-12", step: "statements" }, /not reviewed/);
  const s = (await one<{ id: number }>(b.pool, "select id from stmt where account = '1008'"))!.id;
  await ok(b, "boss", "stmt.review", { statement: s });
  for (const step of ["statements", "unclear", "bills", "payroll", "assets", "budget"]) await ok(b, "office", "month.step", { month: "2026-12", step });
  await ok(b, "boss", "month.close", { month: "2026-12" });
  await refused(b, "boss", "month.close", { month: "2026-12" }, /already/);
});

test("payments to owners: the legal limits, a second person, payment and the tax list", async () => {
  const c = await customer(b, "Owen Er"), a = await open(b, c, "savings", 10_000), d = await dayOf(b);
  const declare = (amount: number): object => ({ vote: "2027-1", voteDay: d, payees: [{ customer: c, amount }] });
  await refused(cu, "office", "dividend.declare", declare(100), /no owners/);
  await refused(b, "office", "dividend.declare", declare(900_000_000_00), /12 USC 56/);
  // A good new year after a bad one: the kept profit is enough, but the recent profit is small.
  await ok(b, "boss", "books.hand", { memo: "Fees", lines: [{ account: "1005", amount: 60_000_000 }, { account: "4100", amount: -60_000_000 }] });
  await b.pool.query("insert into past_year values (2025, 40000) on conflict do nothing");
  await b.pool.query("update past_year set retained = -59990000 where year = 2026");
  await refused(b, "office", "dividend.declare", declare(60_000), /12 USC 60/);
  const w = await act(b, "office", "dividend.declare", declare(5_000)); assert.equal(w.status, "waiting");
  const id = ((await answer(b, "boss", w.key)).result as { dividend: string }).dividend;
  assert.equal(await bal(b, "2390"), -5_000); assert.equal(await bal(b, "3200"), 5_000);
  await ok(b, "office", "dividend.pay", { dividend: id });
  await refused(b, "office", "dividend.pay", { dividend: id }, /no such payment/);
  assert.equal(await bal(b, "2390"), 0); assert.equal(await bal(b, a), -15_000);
  const { dividendForms } = await import("../src/areas/books/year.ts");
  assert.deepEqual((await dividendForms(b.pool, "bank", await dayOf(b))).rows.map((r) => [r[0], r[3]]), [[c, 5_000]]);
  await all(b);
});

test("the full copy has the books area, and no vendor account number in secret form", async () => {
  const text = (await Array.fromAsync(exportAll(b.pool))).join("");
  assert.ok(text.includes('"account":"999888777"') && !text.includes("account_secret"));
  assert.ok((await many(b.pool, "select 1 from day_balance where gl = '5999'")).length > 0);
  assert.ok(text.includes('"table":"unclear"'));
});
