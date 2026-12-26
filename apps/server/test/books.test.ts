import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { readStatement, routing, writeStatement } from "@cb/engine";
import { many, one, tx } from "../src/db.ts";
import type { Bank } from "../src/db.ts";
import { exportAll } from "../src/portable.ts";
import { sha256 } from "../src/secrets.ts";
import { buildServer } from "../src/server.ts";
import { post, totals, trial } from "../src/ledger.ts";
import { REPORTS } from "../src/reports.ts";
import booksArea from "../src/areas/books.ts";
import { billsView } from "../src/areas/books/bills.ts";
import { taxSoFar } from "../src/areas/books/year.ts";
import { unclear } from "../src/unclear.ts";
import { act, answer, bal, bank, clean, customer, dayOf, ok, open, refused, until } from "./helpers.ts";
import type { Name } from "./helpers.ts";

let b: Bank, cu: Bank;
before(async () => { b = await bank("books", "bank", "2026-09-29"); cu = await bank("books_cu", "cu", "2026-09-29"); });
after(async () => { await b.pool.end(); await cu.pool.end(); });
const all = async (x: Bank): Promise<void> => clean(x);
const close = async (x: Bank): Promise<void> => { await ok(x, "boss", "day.close", { day: await dayOf(x) }); };
/** The action must wait for a second person, and a no changes nothing. */
const second = async (x: Bank, who: Name, type: string, input: object): Promise<void> => {
  const o = await act(x, who, type, input);
  assert.equal(o.status, "waiting", `${type} must wait for a second person`);
  assert.equal((await answer(x, "boss2", o.key, false)).status, "declined", `${type} can be declined`);
};
const cookieFor = async (x: Bank, staff: string): Promise<string> => { const t = randomUUID(); await x.pool.query("insert into session (token_hash, staff, expires) values ($1, $2, now() + interval '5 minutes')", [sha256(t), staff]); return `cb_${x.id}=${t}`; };
const vendorsOf = async (x: Bank): Promise<{ id: string; routing: string | null; account: string | null; new_routing: string | null; new_account: string | null; new_last4: string | null; req: string | null }[]> => ((await billsView(x.pool)) as { vendors: { id: string; routing: string | null; account: string | null; new_routing: string | null; new_account: string | null; new_last4: string | null; req: string | null }[] }).vendors;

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
  await second(b, "office", "line.set", { code: "5401", on: false });
  await ok(b, "office", "line.set", { code: "5401", on: false });
  await refused(b, "boss", "books.hand", { memo: "x", lines: [{ account: "5401", amount: 1 }, { account: "1005", amount: -1 }] }, /cannot be changed by hand/);
  await assert.rejects(act(b, "teller", "line.add", add), /job does not include/);
  assert.equal((await one<{ dept: string }>(b.pool, "select dept from entry_dept"))!.dept, "Operations");
  await all(b);
});

test("unclear items: park, note, move with a second person, and an old item warns the manager", async () => {
  const c = await customer(b, "Una Clear"), a = await open(b, c, "savings", 100_000);
  // Money in does not need a second person. Money out to an unclear line does.
  const inAsk = await act(b, "office", "unclear.add", { side: "in", amount: 700, through: "fed", memo: "Who sent this" });
  assert.equal(inAsk.status, "done");
  const item = (inAsk.result as { item: string }).item;
  assert.match(item, /^X-\d{6}$/); assert.equal(await bal(b, item), -700);
  const outAsk = await act(b, "office", "unclear.add", { side: "out", amount: 300, through: "fed", memo: "Where did it go" });
  assert.equal(outAsk.status, "waiting"); assert.match(outAsk.why ?? "", /second person/);
  assert.equal((await one<{ n: number }>(b.pool, "select count(*) n from unclear"))!.n, 1);
  const outDone = await answer(b, "boss2", outAsk.key); assert.equal(outDone.status, "done");
  const out = (outDone.result as { item: string }).item; assert.equal(await bal(b, out), 300);
  // Clearing money out to a customer's account cannot overdraw it.
  const big = (await ok<{ item: string }>(b, "office", "unclear.add", { side: "out", amount: 10_000_000, through: "fed", memo: "Too big" })).item;
  const over = await act(b, "office", "unclear.clear", { item: big, to: a, memo: "Try the account" });
  assert.equal(over.status, "refused"); assert.match(over.error ?? "", /Not enough money/);
  assert.equal(await bal(b, a), -100_000); assert.ok(await one(b.pool, "select 1 from unclear where id = $1 and cleared is null", [big]));
  await ok(b, "office", "unclear.clear", { item: big, to: "1005", memo: "Return it to our Fed account" });
  await refused(b, "office", "unclear.clear", { item, to: "1100", memo: "bonds" }, /cannot move to|not an account/);
  const w = await act(b, "office", "unclear.clear", { item, to: a, memo: "Found the owner" }); assert.equal(w.status, "waiting"); assert.equal(await bal(b, item), -700);
  await assert.rejects(answer(b, "office", w.key), /job does not include|second person/);
  assert.equal((await answer(b, "boss", w.key)).status, "done");
  assert.equal(await bal(b, item), 0); assert.equal(await bal(b, a), -100_700);
  await refused(b, "office", "unclear.clear", { item, to: a, memo: "again" }, /not an open/);
  // A module of another area uses the same two functions.
  const made = await tx(b.pool, async (q) => { const x = { q, bank: b, day: await dayOf(b), staff: "system", command: null }, id = await unclear(x, "in", 50, "From a check", "check 7"); await post(x, { kind: "test", memo: "test" }, [["1005", 50], [id, -50]]); return id; });
  await ok(b, "office", "unclear.clear", { item: made, to: "4210", memo: "keep" });
  // The item was made on September 29. The day close no longer stops for it on October 29; the manager gets a late task.
  await until(b, "2026-10-29");
  const closed = await act(b, "boss", "day.close", { day: "2026-10-29" }); assert.equal(closed.status, "done", closed.error ?? "");
  const task = await one<{ who: string; due: string; done: string | null }>(b.pool, "select who, due, done from task where area = 'books' and about = $1 and text like '%30 days%'", [out]);
  assert.ok(task, "a late task for the manager"); assert.equal(task!.who, "manager"); assert.ok(task!.due < "2026-10-30"); assert.equal(task!.done, null);
  assert.ok(await one(b.pool, "select 1 from task where about = $1 and done is null and who = 'operations'", [out]), "warned after 5 days");
  await refused(b, "boss", "unclear.note", { item, note: "x" }, /not an open/);
  await assert.rejects(act(b, "office", "unclear.note", { item: out, note: "x" }), /job does not include/);
  await ok(b, "boss", "unclear.note", { item: out, note: "The other bank searches" });
  assert.ok(await one(b.pool, "select 1 from task where about = $1 and text like '%30 days%' and done is not null", [out]), "the fresh note closes the late task");
  await all(b);
});

test("matching a statement: automatic, by hand, a fee from their side, proof and a second person", async () => {
  const day = await dayOf(b);
  const pay = async (memo: string, v: number): Promise<number> => (await ok<{ entry: number }>(b, "boss", "books.hand", { memo, lines: [{ account: "1005", amount: v }, { account: "4210", amount: -v }] })).entry;
  const e1 = await pay("one", 1000), e2 = await pay("two", 2000), e3 = await pay("three", 3000);
  await close(b);
  const opening = (await one<{ n: number }>(b.pool, "select coalesce(sum(l.amount), 0)::bigint n from line l join entry e on e.id = l.entry where l.acct = '1005' and e.day < $1", [day]))!.n;
  const items = [{ amount: 1000, kind: "in", ref: `E${e1}` }, { amount: 2000, kind: "in", ref: "their own number" }, { amount: -25, kind: "Fed fee", ref: "F1" }];
  const content = writeStatement({ account: "1005", day, opening, closing: opening + 2975, items });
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
  await second(b, "boss", "match.book", { statement: r.statement, line: 3, to: "5120", memo: "Fed fee" });
  await ok(b, "boss", "match.book", { statement: r.statement, line: 3, to: "5120", memo: "Fed fee" });
  // A statement that does not agree with our books shows a real difference in the proof.
  const s2320 = await ok<{ statement: number; matched: number }>(b, "office", "stmt.load", { account: "2320", content: writeStatement({ account: "2320", day, opening: 100, closing: 0, items: [{ amount: -100, kind: "their fee", ref: "X1" }] }) });
  assert.equal(s2320.matched, 0);
  const app = buildServer(new Map([["books", b]]), { web: "/nowhere" }), token = randomUUID();
  await b.pool.query("insert into session (token_hash, staff, expires) values ($1, 'auditor', now() + interval '5 minutes')", [sha256(token)]);
  const get = async (p: string): Promise<{ code: number; body: string }> => { const x = await app.inject({ url: `/api/books/${p}`, headers: { cookie: `cb_books=${token}` } }); return { code: x.statusCode, body: x.body }; };
  const view = JSON.parse((await get("match?account=1005")).body) as { proof: { balance: number; ourOpen: number; theirOpen: number; difference: number }; ours: { entry: number }[]; theirs: unknown[] };
  assert.ok(view.ours.some((x) => x.entry === e3)); assert.equal(view.theirs.length, 0); assert.equal(view.proof.difference, 0);
  assert.equal(view.proof.ourOpen, 3000);
  const v2320 = JSON.parse((await get("match?account=2320")).body) as { proof: { difference: number } };
  assert.equal(v2320.proof.difference, 100, "the proof shows a difference that no open item explains");
  await ok(b, "boss2", "stmt.review", { statement: r.statement });
  await refused(b, "office", "match.undo", { statement: r.statement, line: 1 }, /reviewed/);
  await refused(b, "office", "match.book", { statement: r.statement, line: 1, to: "5120", memo: "too late" }, /reviewed/);
  await refused(b, "office", "match.hand", { statement: r.statement, line: 2, entry: e1 }, /reviewed/);
  // A reviewed statement cannot be matched. A manager can open the review again with a second person.
  await ok(b, "boss2", "stmt.review", { statement: s2320.statement });
  await refused(b, "office", "match.book", { statement: s2320.statement, line: 1, to: "5120", memo: "their fee" }, /reviewed/);
  const reopen = await act(b, "boss", "stmt.reopen", { statement: s2320.statement });
  assert.equal(reopen.status, "waiting"); assert.match(reopen.why ?? "", /second person/);
  assert.equal((await answer(b, "boss2", reopen.key)).status, "done");
  await ok(b, "office", "match.book", { statement: s2320.statement, line: 1, to: "5120", memo: "their fee" });
  // The card line must hold only card payments, so this made-up fee goes back.
  await tx(b.pool, async (q) => { const x = { q, bank: b, day: await dayOf(b), staff: "system", command: null }; await post(x, { kind: "test", memo: "Take the made-up fee back" }, [["2320", 100], ["5120", -100]]); });
  await refused(b, "office", "stmt.remove", { statement: r.statement }, /has a match/);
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
  const made = await ok<{ vendor: string; request: string }>(b, "office", "vendor.add", v), vendor = made.vendor;
  const own = await ok<{ vendor: string; request: string }>(b, "boss", "vendor.add", { ...v, name: "Own Ask" });
  await refused(b, "boss", "vendor.ok", { vendor: own.vendor, request: own.request }, /second person/);
  const bill = { vendor, number: "A-1", amount: 90_000, line: "5120", due: "2026-12-01", dept: "Operations" };
  await refused(b, "office", "bill.add", bill, /not approved/);
  await refused(b, "boss", "vendor.add", { ...v, routing: "990000210" === v.routing ? "990000211" : "990000210" }, /check digit/);
  await ok(b, "boss", "vendor.ok", { vendor, request: made.request });
  await refused(b, "boss", "vendor.ok", { vendor, request: made.request }, /Nothing waits/);
  const ch = await ok<{ request: string }>(b, "office", "vendor.bank", { vendor, routing: v.routing, account: "999888777", callNote: "Called the number on file" });
  await refused(b, "office", "vendor.bank", { vendor, routing: v.routing, account: "444455555", callNote: "Second change before a yes" }, /waits for approval already/);
  await assert.rejects(act(b, "office", "vendor.ok", { vendor, request: ch.request }), /job does not include/);
  assert.equal((await one<{ account_last4: string }>(b.pool, "select account_last4 from vendor where id = $1", [vendor]))!.account_last4, "6789", "old details stay until a yes");
  // The second person sees the old and the new bank details in full.
  const view1 = (await vendorsOf(b)).find((x) => x.id === vendor)!;
  assert.equal(view1.account, "123456789"); assert.equal(view1.new_account, "999888777"); assert.equal(view1.new_routing, v.routing);
  await refused(b, "boss", "vendor.ok", { vendor, request: "VR-9999" }, /not the request/);
  await ok(b, "boss", "vendor.ok", { vendor, request: ch.request });
  // A new routing number with the same last four digits still shows as a change, and the old request cannot approve it.
  const ch2 = await ok<{ request: string }>(b, "office", "vendor.bank", { vendor, routing: routing("99000022"), account: "123488777", callNote: "Called the branch manager" });
  const view2 = (await vendorsOf(b)).find((x) => x.id === vendor)!;
  assert.equal(view2.account, "999888777"); assert.equal(view2.new_account, "123488777"); assert.equal(view2.new_routing, routing("99000022"));
  await refused(b, "boss", "vendor.ok", { vendor, request: ch.request }, /not the request/);
  await ok(b, "boss", "vendor.ok", { vendor, request: ch2.request });
  assert.equal((await one<{ routing: string; account_last4: string }>(b.pool, "select routing, account_last4 from vendor where id = $1", [vendor]))!.routing, routing("99000022"));
  assert.equal((await one<{ n: number }>(b.pool, "select count(*) n from command where input::text like '%999888777%' or input::text like '%123456789%' or input::text like '%123488777%'"))!.n, 0);
  const o = await act(b, "office", "bill.add", bill); assert.equal(o.status, "waiting");
  const done = await answer(b, "boss", o.key), id = (done.result as { bill: string }).bill;
  assert.equal(await bal(b, "2350"), -90_000);
  await refused(b, "office", "bill.add", { ...bill, number: "a-1" }, /already/);
  await second(b, "office", "bill.pay", { bill: id, how: "check" });
  await ok(b, "office", "bill.pay", { bill: id, how: "check" });
  await refused(b, "office", "bill.pay", { bill: id, how: "check" }, /paid already/);
  assert.equal(await bal(b, "2350"), 0); assert.equal(await bal(b, "2355"), -90_000);
  await ok(b, "office", "bill.cashed", { bill: id }); assert.equal(await bal(b, "2355"), 0);
  await ok(b, "office", "bill.add", { ...bill, number: "INS-1", amount: 120_001, months: 12, dept: "Management" });
  assert.equal(await bal(b, "1320"), 120_001);
  await second(b, "office", "asset.buy", { name: "Van", kind: "equipment", cost: 100_000, months: 3 });
  const { asset } = await ok<{ asset: string }>(b, "office", "asset.buy", { name: "Van", kind: "equipment", cost: 100_000, months: 3 });
  const askPay = async (job: string, title: string, yearly: number): Promise<string> => (await ok<{ request: string }>(b, "office", "payroll.person", { id: job, title, yearly, heldPercent: "20" })).request;
  const pr1 = await askPay("P-01", "Teller", 2_400_000); await ok(b, "boss", "payroll.person.ok", { request: pr1 });
  const pr2 = await askPay("P-02", "Manager", 4_800_000); await ok(b, "boss", "payroll.person.ok", { request: pr2 });
  const heldBefore = await bal(b, "2340"), rr = await ok<{ request: string }>(b, "office", "payroll.run", { period: "2026-10-2" });
  const pay = await ok<{ total: number; held: number }>(b, "boss", "payroll.run.ok", { request: rr.request });
  assert.deepEqual(pay, { total: 300_000, held: 60_000 }); assert.equal((await bal(b, "2340")) - heldBefore, -60_000);
  await refused(b, "office", "payroll.run", { period: "2026-10-2" }, /already/);
  await refused(b, "office", "payroll.taxpay", { amount: 60_001 }, /more than/);
  await second(b, "office", "payroll.taxpay", { amount: 60_000 });
  await ok(b, "office", "payroll.taxpay", { amount: 60_000 });
  await second(b, "office", "budget.set", { line: "5130", month: "2026-10", months: 2, amount: 30_000 });
  await ok(b, "office", "budget.set", { line: "5130", month: "2026-10", months: 2, amount: 30_000 });
  await until(b, "2026-11-01");
  assert.equal(await bal(b, "1315"), -33_334); assert.equal(await bal(b, "1320"), 120_001 - 10_001);
  // The cost paid ahead keeps its department each month.
  const depts = await booksArea.reports!["departments"]!.run(b.pool, b, "2026-10-01", "2026-10-31");
  assert.ok(depts.rows.some((r) => r[0] === "Management" && r[1] === "5120" && r[3] === 10_001), JSON.stringify(depts.rows));
  await second(b, "office", "asset.sell", { asset, price: 70_000 });
  const sold = await ok<{ gain: number }>(b, "office", "asset.sell", { asset, price: 70_000 });
  assert.equal(sold.gain, 70_000 - (100_000 - 33_334)); assert.equal(await bal(b, "1310"), 0); assert.equal(await bal(b, "1315"), 0);
  await all(b);
});

test("income tax at month end; a loss gives none; paid with a second person; none for a credit union", async () => {
  const tax = async (): Promise<number> => 0 - (await bal(b, "2360"));
  const before = await tax();
  await ok(b, "boss", "books.hand", { memo: "Fees", lines: [{ account: "1005", amount: 10_000_000 }, { account: "4100", amount: -10_000_000 }] });
  const local = 2_000_000;
  await tx(b.pool, async (q) => { const x = { q, bank: b, day: await dayOf(b), staff: "system", command: null }; await post(x, { kind: "test", memo: "Local bond interest" }, [["1005", local], ["4020", -local]]); });
  await until(b, "2026-12-01");
  const result = -(await one<{ n: number }>(b.pool, "select coalesce(sum(a.balance), 0)::bigint n from acct a join gl g on g.code = a.gl where g.grp in ('income','cost') and g.code <> '5300'"))!.n;
  const taxable = result - local, state = Math.round(taxable * 0.044), due = state + Math.round((taxable - state) * 0.21);
  assert.ok(Math.abs((await tax()) - due) <= 2, `${await tax()} against ${due}`); assert.ok((await tax()) > before);
  assert.equal(await bal(b, "5300"), await tax());
  // The draft report keeps the tax out of the before-tax lines and shows it on its own line.
  const t = await trial(b.pool), s = totals(t), cr = await REPORTS["call-report"]!.run(b.pool, b, "2026-01-01", "2026-12-01");
  const line = (name: string): number => cr.rows.find((r) => r[0] === name)![1] as number;
  assert.equal(line("Income tax this year"), await tax());
  assert.equal(line("Costs this year, before tax"), s.costs - (await tax()));
  assert.equal(line("Result this year, before tax"), s.result + (await tax()));
  await refused(b, "office", "tax.pay", { amount: (await tax()) + 1 }, /more than/);
  const w = await act(b, "office", "tax.pay", { amount: await tax() }); assert.equal(w.status, "waiting"); await answer(b, "boss", w.key); assert.equal(await tax(), 0);
  // A large loss takes back the tax of the year, and no more than that.
  await ok(b, "boss", "books.hand", { memo: "Fire", lines: [{ account: "5150", amount: 50_000_000 }, { account: "1005", amount: -50_000_000 }] });
  await until(b, "2027-01-01");
  assert.equal(await bal(b, "5300"), 0);
  assert.ok((await one<{ amount: number }>(b.pool, "select amount from tax_loss where year = 2026"))!.amount > 0);
  // The last day of the year keeps the year's income and costs in its saved totals.
  const dec31 = await many<{ gl: string; balance: number }>(b.pool, "select gl, balance from day_balance where day = '2026-12-31' and (gl like '4%' or gl like '5%')");
  assert.ok(dec31.some((r) => r.balance !== 0), "December 31 keeps the year's income and costs");
  await ok(cu, "boss", "books.hand", { memo: "Fees", lines: [{ account: "1005", amount: 1_000_000 }, { account: "4100", amount: -1_000_000 }] });
  await until(cu, "2026-10-01"); assert.equal(await bal(cu, "2360"), 0);
  await all(b); await all(cu);
});

test("month end: open steps and unreviewed statements stop the close of a month", async () => {
  await refused(b, "office", "month.step", { month: "2027-01", step: "bills" }, /not over/);
  await refused(b, "boss", "month.close", { month: "2026-12" }, /steps are open/);
  await ok(b, "office", "stmt.load", { account: "1008", content: writeStatement({ account: "1008", day: "2026-12-31", opening: 0, closing: 0, items: [] }) });
  await refused(b, "office", "month.step", { month: "2026-12", step: "statements" }, /not reviewed/);
  const s = (await one<{ id: number }>(b.pool, "select id from stmt where account = '1008'"))!.id;
  await ok(b, "boss", "stmt.review", { statement: s });
  for (const step of ["statements", "unclear", "bills", "payroll", "assets", "budget"]) await ok(b, "office", "month.step", { month: "2026-12", step });
  for (const x of await many<{ id: string }>(b.pool, "select id from unclear where cleared is null")) await ok(b, "boss", "unclear.note", { item: x.id, note: "Still looking." });
  await ok(b, "boss", "month.close", { month: "2026-12" });
  await refused(b, "boss", "month.close", { month: "2026-12" }, /already/);
});

test("a dividend cannot use tax that is owed but not booked yet", async () => {
  const x = await bank("books_divtax", "bank", "2026-09-29");
  try {
    const c = await customer(x, "Dana Owner");
    await open(x, c, "savings", 10_000);
    await ok(x, "boss", "books.hand", { memo: "Fees", lines: [{ account: "1005", amount: 60_000_000 }, { account: "4100", amount: -60_000_000 }] });
    const d = await dayOf(x), declare = (amount: number): object => ({ vote: "2026-1", voteDay: d, payees: [{ customer: c, amount }] });
    await refused(x, "office", "dividend.declare", declare(60_000_000), /12 USC 56/);
    // After the tax that is owed is kept back, a small payment still fits.
    const id = ((await answer(x, "boss2", (await act(x, "office", "dividend.declare", declare(1_000))).key)).result as { dividend: string }).dividend;
    assert.match(id, /^N-\d{4}$/);
    await clean(x);
  } finally { await x.pool.end(); }
});

test("pay is hidden while it waits, and the second person sees it on the Payroll page", async () => {
  const x = await bank("books_pay", "bank", "2026-10-31");
  const app = buildServer(new Map([[x.id, x]]), { web: "/nowhere" });
  try {
    const get = async (staff: string, path: string): Promise<{ code: number; body: string }> => { const r = await app.inject({ url: `/api/${x.id}/${path}`, headers: { cookie: await cookieFor(x, staff) } }); return { code: r.statusCode, body: r.body }; };
    const ask = await ok<{ request: string }>(x, "office", "payroll.person", { id: "P-01", title: "President", yearly: 9_876_543, heldPercent: "20" });
    assert.match(ask.request, /^PR-/);
    assert.equal((await one<{ n: number }>(x.pool, "select count(*) n from payee_staff"))!.n, 0, "the pay does not change before a second person says yes");
    const logged = await one<{ input: Record<string, unknown> }>(x.pool, "select input from command where type = 'payroll.person'");
    assert.equal(logged!.input["yearly"], "(hidden)");
    const teller = await get("teller", "approvals");
    assert.equal(teller.code, 200);
    assert.ok(!teller.body.includes("9876543") && !teller.body.includes("98,765.43"), "a teller does not see the pay");
    const board = await get("board", "approvals"); assert.ok(!board.body.includes("9876543"), "a board member does not see the pay");
    assert.equal((await get("teller", "bills")).code, 403);
    const billsOfManager = await get("boss", "bills"); assert.equal(billsOfManager.code, 200); assert.ok(billsOfManager.body.includes("9876543"));
    assert.ok(!(await get("boss", "actions")).body.includes("9876543"), "the action log hides the pay");
    assert.ok(!(await get("admin", "actions")).body.includes("9876543"));
    // The second person must be another person.
    const own = await ok<{ request: string }>(x, "boss", "payroll.person", { id: "P-02", title: "Manager", yearly: 123_456, heldPercent: "20" });
    await refused(x, "boss", "payroll.person.ok", { request: own.request }, /second person/);
    await ok(x, "boss2", "payroll.person.ok", { request: own.request });
    await ok(x, "boss", "payroll.person.ok", { request: ask.request });
    assert.equal((await one<{ yearly: number }>(x.pool, "select yearly from payee_staff where id = 'P-01'"))!.yearly, 9_876_543);
    // Payroll only for the current half month or the one before it, each once.
    await refused(x, "office", "payroll.run", { period: "2000-01-1" }, /half month/);
    await refused(x, "office", "payroll.run", { period: "2026-09-2" }, /half month/);
    await refused(x, "office", "payroll.run", { period: "2026-11-1" }, /half month/);
    await until(x, "2026-11-01");
    await refused(x, "office", "payroll.run", { period: "2026-11-2" }, /half month/);
    await refused(x, "office", "payroll.run", { period: "2026-10-1" }, /half month/);
    const total = Math.round(9_876_543 / 24) + Math.round(123_456 / 24);
    const ownRun = await ok<{ request: string }>(x, "boss", "payroll.run", { period: "2026-11-1" });
    await refused(x, "boss", "payroll.run.ok", { request: ownRun.request }, /second person/);
    const ownPay = await ok<{ total: number; held: number }>(x, "boss2", "payroll.run.ok", { request: ownRun.request });
    assert.equal(ownPay.total, total);
    await refused(x, "office", "payroll.run", { period: "2026-11-1" }, /paid already/);
    const run = await ok<{ request: string }>(x, "office", "payroll.run", { period: "2026-10-2" });
    const bills = JSON.parse((await get("boss", "bills")).body) as { payrunRequests: { id: string; total: number; held: number }[] };
    assert.equal(bills.payrunRequests.find((r) => r.id === run.request)?.total, total, "the second person sees the total");
    const tellerWait = await get("teller", "approvals"); assert.ok(!tellerWait.body.includes(run.request), "the waiting list does not show the payroll");
    const pay = await ok<{ total: number; held: number }>(x, "boss", "payroll.run.ok", { request: run.request });
    assert.equal(pay.total, total);
    await refused(x, "office", "payroll.run", { period: "2026-10-2" }, /paid already/);
    await clean(x);
  } finally { await app.close(); await x.pool.end(); }
});

test("a month cannot close with an unreviewed statement or an old unclear item without a recent note", async () => {
  const x = await bank("books_month", "bank", "2026-09-29");
  try {
    await customer(x, "Old Item");
    const { item } = await ok<{ item: string }>(x, "office", "unclear.add", { side: "out", amount: 3_000, through: "fed", memo: "Lost in the mail" });
    await until(x, "2026-11-01");
    assert.ok(await one(x.pool, "select 1 from task where area = 'books' and about = $1 and who = 'manager' and text like '%30 days%' and done is null", [item]));
    for (const step of ["statements", "unclear", "bills", "payroll", "assets", "budget"]) await ok(x, "office", "month.step", { month: "2026-10", step });
    // The statements step was done while no October statement was loaded. The month close checks again.
    const s = (await ok<{ statement: number }>(x, "office", "stmt.load", { account: "1005", content: writeStatement({ account: "1005", day: "2026-10-31", opening: 0, closing: 0, items: [] }) })).statement;
    await refused(x, "boss", "month.close", { month: "2026-10" }, /not reviewed/);
    await ok(x, "boss2", "stmt.review", { statement: s });
    await refused(x, "boss", "month.close", { month: "2026-10" }, /more than 30 days/);
    await ok(x, "boss", "unclear.note", { item, note: "Still looking." });
    await x.pool.query("update unclear_note set day = '2026-09-30' where item = $1", [item]);
    await refused(x, "boss", "month.close", { month: "2026-10" }, /more than 30 days/);
    await x.pool.query("update unclear_note set day = '2026-10-05' where item = $1", [item]);
    await ok(x, "boss", "month.close", { month: "2026-10" });
    await clean(x);
  } finally { await x.pool.end(); }
});

test("a statement names its account, and a statement with no match can be removed by a second person", async () => {
  const x = await bank("books_stmt", "bank", "2026-10-31");
  try {
    const wrong = writeStatement({ account: "1005", day: "2026-10-30", opening: 0, closing: 0, items: [] });
    await refused(x, "office", "stmt.load", { account: "1008", content: wrong }, /names account 1005/);
    const good = writeStatement({ account: "1008", day: "2026-10-30", opening: 0, closing: 0, items: [] });
    const first = await ok<{ statement: number }>(x, "office", "stmt.load", { account: "1008", content: good });
    const ask = await act(x, "office", "stmt.remove", { statement: first.statement });
    assert.equal(ask.status, "waiting"); assert.match(ask.why ?? "", /second person/);
    assert.equal((await answer(x, "boss2", ask.key, false)).status, "declined");
    assert.equal((await one<{ n: number }>(x.pool, "select count(*) n from stmt where account = '1008'"))!.n, 1);
    await ok(x, "office", "stmt.remove", { statement: first.statement });
    assert.equal((await one<{ n: number }>(x.pool, "select count(*) n from stmt where account = '1008'"))!.n, 0);
    await ok(x, "office", "stmt.load", { account: "1008", content: good });
    await clean(x);
  } finally { await x.pool.end(); }
});

test("a loss of an earlier year lowers the tax of the next year in the books", async () => {
  const x = await bank("books_loss", "bank", "2026-12-30");
  try {
    await ok(x, "boss", "books.hand", { memo: "Fire", lines: [{ account: "5150", amount: 50_000_000 }, { account: "1005", amount: -50_000_000 }] });
    await until(x, "2027-01-01");
    assert.equal((await one<{ amount: number }>(x.pool, "select amount from tax_loss where year = 2026"))!.amount, 50_000_000);
    await ok(x, "boss", "books.hand", { memo: "Fees", lines: [{ account: "1005", amount: 40_000_000 }, { account: "4100", amount: -40_000_000 }] });
    await until(x, "2027-02-01");
    const base = 8_000_000, state = Math.round(base * 0.044), due = state + Math.round((base - state) * 0.21);
    assert.ok(Math.abs((await bal(x, "5300")) - due) <= 2, `${await bal(x, "5300")} against ${due}`);
    await clean(x);
  } finally { await x.pool.end(); }
});

test("payments to owners: the legal limits, a second person, payment and the tax list", async () => {
  const c = await customer(b, "Owen Er"), a = await open(b, c, "savings", 10_000), d = await dayOf(b);
  const declare = (amount: number): object => ({ vote: "2027-1", voteDay: d, payees: [{ customer: c, amount }] });
  await refused(cu, "office", "dividend.declare", declare(100), /no owners/);
  await refused(b, "office", "dividend.declare", declare(900_000_000_00), /12 USC 56/);
  // A good new year after a bad one: the kept profit is enough, but the recent profit is small.
  await ok(b, "boss", "books.hand", { memo: "Fees", lines: [{ account: "1005", amount: 60_000_000 }, { account: "4100", amount: -60_000_000 }] });
  const gross = -(await one<{ n: number }>(b.pool, "select coalesce(sum(a.balance), 0)::bigint n from acct a join gl g on g.code = a.gl where g.grp in ('income','cost')"))!.n;
  const booked = await bal(b, "5300"), owed = (await taxSoFar(b.pool, "bank", d)).total - booked, afterTax = gross - owed, paid = await bal(b, "3200");
  await b.pool.query("insert into past_year values (2025, 40000) on conflict do nothing");
  await b.pool.query("insert into past_year values (2026, $1) on conflict (year) do update set retained = excluded.retained", [50_000 - afterTax - 40_000 + paid]);
  await refused(b, "office", "dividend.declare", declare(60_000), /12 USC 60/);
  const w = await act(b, "office", "dividend.declare", declare(5_000)); assert.equal(w.status, "waiting");
  const id = ((await answer(b, "boss", w.key)).result as { dividend: string }).dividend;
  assert.equal(await bal(b, "2390"), -5_000); assert.equal(await bal(b, "3200"), 5_000);
  await second(b, "office", "dividend.pay", { dividend: id });
  await ok(b, "office", "dividend.pay", { dividend: id });
  await refused(b, "office", "dividend.pay", { dividend: id }, /no such payment/);
  assert.equal(await bal(b, "2390"), 0); assert.equal(await bal(b, a), -15_000);
  const { dividendForms } = await import("../src/areas/books/year.ts");
  assert.deepEqual((await dividendForms(b.pool, "bank", await dayOf(b))).rows.map((r) => [r[0], r[3]]), [[c, 5_000]]);
  await all(b);
});

test("the full copy has the books area, and no vendor account number in secret form", async () => {
  const text = (await Array.fromAsync(exportAll(b.pool))).join("");
  assert.ok(text.includes('"account":"123488777"') && !text.includes("account_secret"));
  assert.ok((await many(b.pool, "select 1 from day_balance where gl = '5999'")).length > 0);
  assert.ok(text.includes('"table":"unclear"'));
});
