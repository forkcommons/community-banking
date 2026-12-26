import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { routing, writeAch } from "@cb/engine";
import { many, one } from "../src/db.ts";
import type { Bank } from "../src/db.ts";
import { feeTotals, overdraftFee, takeFee } from "../src/fees.ts";
import { addBlock } from "../src/shared.ts";
import { tx } from "../src/db.ts";
import type { Ctx } from "../src/ledger.ts";
import { exportAll } from "../src/portable.ts";
import { sha256 } from "../src/secrets.ts";
import { overdraftOk } from "../src/areas/products.ts";
import { payoutCode } from "../src/areas/products/retire.ts";
import "../src/areas/index.ts";
import { buildServer } from "../src/server.ts";
import { act, answer, bal, bank, clean, customer, dayOf, ok, open, refused, until } from "./helpers.ts";

let b: Bank, ann = "", bea = "", chk = "", sav = "";
before(async () => {
  b = await bank("products", "bank", "2026-10-01");
  ann = await customer(b, "Ann", "person", { born: "1949-03-01", taxId: "900112222" }); bea = await customer(b, "Bea", "person", { born: "1990-01-01", taxId: "900113333" });
  chk = await open(b, ann, "checking", 100_000); sav = await open(b, ann, "savings", 1_000_000);
});
after(async () => { await clean(b); await b.pool.end(); });

const money = async (id: string): Promise<number> => 0 - (await bal(b, id));
/** Runs work of another area, the way a command does. */
const inside = async <T>(work: (c: Ctx) => Promise<T>): Promise<T> => { const day = await dayOf(b); return tx(b.pool, (q) => work({ q, bank: b, day, staff: "system", command: null })); };
const ach = async (deposit: string, amount: number, n: string): Promise<{ posted: number; sentBack: number }> => {
  const far = routing("99100001"), day = await dayOf(b), number = (await one<{ number: string }>(b.pool, "select number from deposit where id = $1", [deposit]))!.number;
  return ok(b, "boss", "ach.receive", { content: writeAch({ to: b.cfg.routing, from: far, toName: "T", fromName: "F", day, modifier: n, batches: [{ company: "Power", companyId: "1", kind: "PPD", what: "BILL", effective: day, odfi: far.slice(0, 8), entries: [{ code: 27, routing: b.cfg.routing, account: number, amount, id: n, name: "X", trace: far.slice(0, 8) + "000000" + n.charCodeAt(0) % 10 }] }] }) });
};

test("kinds of account: a second person, who may have it, and a worse term waits 30 days with letters", async () => {
  const o = await act(b, "boss", "product.make", { id: "money-market", template: "money-market" });
  assert.equal(o.status, "waiting"); assert.equal((await answer(b, "boss2", o.key)).status, "done");
  for (const [id, template] of [["club", "club"], ["youth", "youth"], ["hsa", "hsa"], ["ira", "ira-traditional"], ["roth", "ira-roth"], ["biz", "business"], ["trust", "lawyer-trust"]] as const) await ok(b, "boss", "product.make", { id, template });
  await refused(b, "boss", "product.make", { id: "hsa", template: "hsa" }, /already/);
  await refused(b, "teller", "deposit.open", { customer: bea, product: "youth", amount: 1_000 }, /younger than 18/);
  await refused(b, "teller", "deposit.open", { customer: bea, product: "money-market", amount: 100_000 }, /at least \$2,500/);
  await refused(b, "teller", "deposit.open", { customer: bea, product: "biz", amount: 100_000 }, /not for a person/);
  await refused(b, "teller", "deposit.open", { customer: bea, product: "ira", amount: 100 }, /retirement/);
  await refused(b, "boss", "product.change", { product: "savings", from: "2026-10-15", minKeep: 2_500 }, /2026-10-31 or later/);
  const r = await ok<{ letters: number }>(b, "boss", "product.change", { product: "savings", from: "2026-11-01", minKeep: 2_500 });
  assert.equal(r.letters, 1); assert.match((await one<{ body: string }>(b.pool, "select body from letter where kind = 'change-in-terms'"))!.body, /\$25\.00/);
  assert.equal((await one<{ m: number }>(b.pool, "select min_balance m from product where id = 'savings'"))!.m, 0);
});
test("rates by balance: the whole balance at one rate, or each part at its own, exact to the cent", async () => {
  const whole = await open(b, bea, "money-market", 2_000_000), tiers = [{ floor: 0, rate: "1" }, { floor: 1_000_000, rate: "3.65" }];
  await ok(b, "boss", "product.make", { id: "stepped", name: "Stepped savings", type: "savings", rate: "0" });
  await ok(b, "boss", "product.tiers", { product: "stepped", from: "2026-10-02", way: "each", tiers });
  await ok(b, "boss", "product.tiers", { product: "money-market", from: "2026-10-02", way: "whole", tiers });
  await until(b, "2026-10-02");
  const each = await open(b, bea, "stepped", 2_000_000);
  const earned = async (id: string): Promise<number> => Number((await one<{ a: string }>(b.pool, "select accrued a from deposit where id = $1", [id]))!.a);
  const before_ = await earned(whole); await until(b, "2026-10-03");
  assert.equal(Math.round(await earned(whole) - before_), 200, "$20,000 at 3.65% for one night");
  assert.equal(Math.round(await earned(each)), 127, "$10,000 at 1% and $10,000 at 3.65%");
});
test("an undo with rates by balance takes back exactly what the money earned", async () => {
  const twin = await open(b, bea, "stepped", 900_000), wrong = await open(b, bea, "stepped", 900_000);
  const e = await ok<{ entry: number }>(b, "teller", "cash.in", { deposit: wrong, amount: 400_000 });
  await until(b, "2026-10-07"); await ok(b, "teller", "entry.undo", { entry: e.entry, why: "Wrong account" });
  const a = await many<{ a: string }>(b.pool, "select accrued a from deposit where id = any($1)", [[twin, wrong]]);
  assert.equal(Math.round(Number(a[0]!.a)), Math.round(Number(a[1]!.a)));
});
test("fees: monthly with a way to avoid it, given back by one person only below the limit, and the statement totals", async () => {
  await refused(b, "boss", "fee.set", { product: "checking", kind: "monthly", from: "2026-10-07", amount: 800 }, /30 days before/);
  await ok(b, "boss", "product.make", { id: "basic", name: "Basic checking", type: "checking", rate: "0" });
  await ok(b, "boss", "fee.set", { product: "basic", kind: "monthly", from: "2026-10-07", amount: 800, minBalance: 50_000 });
  await ok(b, "boss", "fee.set", { product: "basic", kind: "copy", from: "2026-10-07", amount: 4_000 });
  const poor = await open(b, bea, "basic", 1_000), rich = await open(b, bea, "basic", 90_000), blocked = await open(b, bea, "basic", 1_000);
  await inside((c) => addBlock(c, { deposit: blocked, way: "out", kind: "court", why: "A court said so." }));
  await until(b, "2026-11-01");
  assert.equal(await money(poor), 200, "the fee was taken"); assert.equal(await money(rich), 90_000, "excused by the smallest balance");
  assert.equal(await money(blocked), 1_000, "a blocked account is skipped, and the day still closes");
  await ok(b, "teller", "cash.in", { deposit: poor, amount: 20_000 });
  await ok(b, "teller", "fee.charge", { deposit: poor, kind: "copy", about: "Old statements" });
  await ok(b, "teller", "fee.charge", { deposit: poor, kind: "copy", about: "Check pictures" });
  const fees = await many<{ id: number }>(b.pool, "select id from fee_taken where deposit = $1 and kind = 'copy' order by id", [poor]);
  assert.equal((await act(b, "teller", "fee.back", { fee: fees[0]!.id, why: "Our mistake" })).status, "done");
  const o = await act(b, "teller", "fee.back", { fee: fees[1]!.id, why: "Our mistake" });
  assert.equal(o.status, "waiting", "$80 in one day is above what one person can give back"); await answer(b, "boss", o.key);
  await refused(b, "teller", "fee.back", { fee: fees[0]!.id, why: "Again" }, /before/);
  assert.equal(await money(poor), 20_200);
});
test("overdrafts: a limit, the yes for cards, a daily limit, and a loss after 60 days", async () => {
  // The customers must hear of a new fee 30 days before.
  await ok(b, "boss", "fee.set", { product: "basic", kind: "overdraft", from: "2026-12-01", amount: 3_000, perDay: 1 });
  await ok(b, "boss", "fee.set", { product: "basic", kind: "returned", from: "2026-12-01", amount: 2_500 });
  await until(b, "2026-12-01");
  const od = await open(b, bea, "basic", 1_000);
  assert.deepEqual(await ach(od, 5_000, "A"), { file: (await one<{ n: number }>(b.pool, "select max(id) n from ach_file"))!.n, posted: 0, sentBack: 1 });
  assert.equal(await money(od), 1_000 - 2_500, "no limit: the bill goes back with a returned item fee");
  await ok(b, "teller", "cash.in", { deposit: od, amount: 2_500 });
  const w = await act(b, "teller", "overdraft.set", { deposit: od, limit: 50_000 }); assert.equal(w.status, "waiting"); await answer(b, "boss", w.key);
  await refused(b, "teller", "cash.out", { deposit: od, amount: 2_000 }, /Not enough money/);
  await ach(od, 5_000, "B"); await ach(od, 5_000, "C");
  assert.equal(await money(od), 1_000 - 5_000 - 3_000 - 5_000, "two bills paid, one fee for the day");
  assert.equal(await inside((c) => overdraftFee(c, od, "Card", true)), 0, "no yes, no card fee");
  const card = (amount: number): Promise<boolean> => inside((c) => overdraftOk(c, od, amount, "card"));
  assert.equal(await card(100), false, "the limit alone is not a yes");
  await ok(b, "teller", "overdraft.consent", { deposit: od, yes: true, way: "window" });
  assert.equal(await card(38_000), true, "$120 below zero now, $380 is left of the $500 limit"); assert.equal(await card(38_001), false);
  await ok(b, "teller", "overdraft.consent", { deposit: od, yes: false, way: "phone" }); assert.equal(await inside((c) => overdraftOk(c, od, 100, "atm")), false, "the customer took the yes back");
  const t = await feeTotals(b.pool, od, "2026-12-01", "2026-12-31");
  assert.deepEqual(t, { overdraft: { period: 3_000, year: 3_000 }, returned: { period: 2_500, year: 2_500 } });
  const { REPORTS } = await import("../src/reports.ts"), rep = await REPORTS["call-report"]!.run(b.pool, b, "2026-12-01", "2026-12-01");
  assert.equal(rep.rows.find((r) => r[0] === "Of these loans: accounts below zero")![1], 12_000);
  const since = await dayOf(b);
  await until(b, "2027-01-29"); assert.equal(await money(od), -12_000, "59 days: not yet");
  await until(b, "2027-01-30"); assert.equal(await money(od), 0, `60 days after ${since}`);
  const loss = (await one<{ id: number; amount: number }>(b.pool, "select id, amount from od_loss where deposit = $1", [od]))!;
  assert.equal(loss.amount, 12_000);
  await refused(b, "teller", "overdraft.recover", { loss: loss.id, amount: 12_001 }, /still owed/);
  await ok(b, "teller", "overdraft.recover", { loss: loss.id, amount: 5_000 });
  assert.equal(await inside((c) => takeFee(c, od, "returned", "x")), 2_500);
  await ok(b, "teller", "cash.in", { deposit: od, amount: 2_500 });
});
test("sleeping accounts, two people to wake, and unclaimed money to the state", async () => {
  const old = await customer(b, "Old Olga", "person", { taxId: "900114444" }), acct = await open(b, old, "savings", 100_000), young = await customer(b, "Young Yan"), other = await open(b, young, "savings", 100_000);
  await ok(b, "office", "sleeping.old", { deposit: acct, last: "2019-05-01" }); await ok(b, "office", "sleeping.old", { deposit: other, last: "2025-05-01" });
  await until(b, "2027-02-02");
  assert.equal((await one<{ n: number }>(b.pool, "select count(*) n from sleeping where deposit = any($1)", [[acct, other]]))!.n, 2);
  await refused(b, "teller", "cash.out", { deposit: other, amount: 100 }, /blocked/);
  const w = await act(b, "teller", "sleeping.wake", { deposit: other, how: "Came to the window" }); assert.equal(w.status, "waiting"); await answer(b, "boss", w.key);
  await ok(b, "teller", "cash.out", { deposit: other, amount: 100 });
  // The report of 2027: letters go from May 4, 2027, to September 1, 2027.
  await refused(b, "office", "unclaimed.letter", { deposit: acct }, /can go from 2027-05-04 to 2027-09-01/);
  await until(b, "2027-05-05");
  assert.equal((await one<{ day: string }>(b.pool, "select day from unclaimed_notice where deposit = $1", [acct]))!.day, "2027-05-04", "written on the first night of the window");
  await refused(b, "office", "unclaimed.report", {}, /Nothing is ready/);
  await until(b, "2027-07-05");
  const r = await ok<{ report: number; items: number }>(b, "office", "unclaimed.report", {});
  assert.equal(r.items, 1); assert.equal(await money(acct), 0);
  assert.ok((await money("2370")) > 100_000, "the money and its interest wait for the state");
  await ok(b, "office", "unclaimed.pay", { report: r.report }); assert.equal(await money("2370"), 0);
  await clean(b);
});
test("retirement: the yearly limit, last year's money, reason codes, tax held back, and the forced payout", async () => {
  const day = await dayOf(b), year = Number(day.slice(0, 4));
  await refused(b, "teller", "ira.open", { customer: bea, product: "ira", amount: 750_001, taxYear: year }, /limit for 2027/);
  const mine = (await ok<{ deposit: string }>(b, "teller", "ira.open", { customer: bea, product: "ira", amount: 500_000, taxYear: year })).deposit;
  await refused(b, "teller", "ira.put", { deposit: mine, amount: 260_000, taxYear: year }, /limit/);
  await refused(b, "teller", "ira.put", { deposit: mine, amount: 1_000, taxYear: year - 1 }, /until/);
  await refused(b, "teller", "cash.in", { deposit: mine, amount: 1_000 }, /retirement/);
  await refused(b, "teller", "ira.take", { deposit: mine, amount: 1_000, reason: "normal" }, /59 and a half/);
  await ok(b, "teller", "ira.take", { deposit: mine, amount: 100_000, reason: "early" });
  assert.deepEqual(await one(b.pool, "select code, withheld, amount from ira_move where deposit = $1 and way = 'out'", [mine]), { code: "1", withheld: 10_000, amount: 100_000 });
  assert.equal(await money("2340"), 10_000);
  const spare = await open(b, ann, "checking", 1_000);
  const old = (await ok<{ deposit: string }>(b, "teller", "ira.open", { customer: ann, product: "ira", amount: 100_000, taxYear: year, payoutTo: spare })).deposit;
  await ok(b, "teller", "ira.setup", { deposit: old, priorValue: 2_000_000 });
  await until(b, `${year}-12-02`);
  // Born 1949: 78 at the end of 2027. The divisor for 78 is 22.0.
  const paid = await one<{ amount: number; code: string }>(b.pool, "select amount, code from ira_move where deposit = $1 and way = 'out'", [old]);
  assert.deepEqual(paid, { amount: 90_910, code: "7" });
  assert.equal(await money(spare), 1_000 + 90_910 - 9_091);
});
test("signers, a lawyer trust account, the analysis, sweeps and clubs, with a blocked account over a month end", async () => {
  const firm = await customer(b, "Firm", "business"), shop = await open(b, firm, "biz", 1_000_000);
  await ok(b, "teller", "signer.add", { deposit: shop, name: "Dana", limit: 500_000 }); await ok(b, "teller", "signer.add", { deposit: shop, name: "Hugo", limit: 300_000 });
  await ok(b, "teller", "signer.two", { deposit: shop, above: 100_000 });
  const [d, h] = (await many<{ id: number }>(b.pool, "select id from signer where deposit = $1 order by id", [shop])).map((s) => s.id);
  await refused(b, "teller", "cash.out", { deposit: shop, amount: 50_000 }, /who signed/);
  await refused(b, "teller", "slip.sign", { deposit: shop, amount: 200_000, signer: d! }, /two people/);
  await refused(b, "teller", "slip.sign", { deposit: shop, amount: 400_000, signer: d!, second: h! }, /Hugo may sign/);
  await ok(b, "teller", "slip.sign", { deposit: shop, amount: 200_000, signer: d!, second: h! });
  await ok(b, "teller", "cash.out", { deposit: shop, amount: 200_000 });
  await refused(b, "teller", "cash.out", { deposit: shop, amount: 200_000 }, /who signed/);

  const law = await customer(b, "Law", "business"), trust = (await ok<{ deposit: string }>(b, "teller", "trust.open", { customer: law, product: "trust", amount: 1_000_000, client: "Uma" })).deposit;
  const two = (await ok<{ client: number }>(b, "teller", "trust.client", { deposit: trust, name: "Vic" })).client;
  await refused(b, "teller", "cash.out", { deposit: trust, amount: 100 }, /clients/);
  await refused(b, "teller", "trust.out", { client: two, amount: 100, why: "Fee" }, /cannot pay for another/);
  await ok(b, "teller", "trust.in", { client: two, amount: 500_000 });

  const from = await open(b, bea, "checking", 500_000), to = await open(b, bea, "savings", 1_000_000), stuck = await open(b, bea, "checking", 500_000);
  await ok(b, "teller", "sweep.set", { deposit: from, other: to, target: 100_000, refill: true });
  await ok(b, "teller", "sweep.set", { deposit: stuck, other: to, target: 100_000 });
  await inside((c) => addBlock(c, { deposit: stuck, way: "both", kind: "court", why: "A court said so." }));
  const club = await open(b, bea, "club", 50_000);
  await ok(b, "teller", "club.target", { deposit: club, to });
  await refused(b, "teller", "cash.out", { deposit: club, amount: 100 }, /Club money stays/);
  const month = (await dayOf(b)).slice(0, 7);
  await until(b, "2028-01-02");
  assert.equal(await money(from), 100_000); assert.equal(await money(stuck), 500_000, "blocked: skipped, and the days still close");
  assert.ok((await one<{ n: number }>(b.pool, "select count(*) n from analysis where deposit = $1 and month >= $2", [shop, month]))!.n > 0);
  assert.ok((await one<{ n: number }>(b.pool, "select sum(amount)::bigint n from coltaf_interest where deposit = $1", [trust]))!.n > 0);
  assert.equal(await money(trust), 1_500_000, "the interest went to the foundation");
  await until(b, "2028-11-02");
  assert.equal(await money(club), 0, "paid out on November 1");
});
test("the 1099-R codes", () => {
  const code = (kind: string, born: string, opened: string, reason: string): string => payoutCode({ kind, born, opened }, reason, "2027-06-01");
  assert.deepEqual(["early", "exception", "disability", "death"].map((r) => code("traditional", "1990-01-01", "2027-01-01", r)), ["1", "2", "3", "4"]);
  assert.equal(code("traditional", "1950-01-01", "2027-01-01", "early"), "7", "59 and a half is normal, whatever was chosen");
  assert.deepEqual(["early", "exception", "death"].map((r) => code("roth", "1990-01-01", "2027-01-01", r)), ["J", "J", "T"]);
  assert.equal(code("roth", "1950-01-01", "2027-01-01", "normal"), "T"); assert.equal(code("roth", "1950-01-01", "2022-01-01", "normal"), "Q");
});
test("the pages open, secrets stay secret, and the full copy has the tables", async () => {
  const app = buildServer(new Map([["products", b]]), { web: "/nowhere" });
  await b.pool.query("insert into session (token_hash, staff, expires) values ($1, 'auditor', now() + interval '5 minutes')", [sha256("t")]);
  const cookie = "cb_products=t";
  for (const p of ["kinds", "overdrawn", "sleeping", `account-more/${chk}`, `account-more/${sav}`, "reports/ira-5498", "reports/ira-1099r", "today", "books"]) {
    const r = await app.inject({ url: `/api/products/${p}`, headers: { cookie } }); assert.equal(r.statusCode, 200, `${p}: ${r.body}`); assert.ok(!r.body.includes("900114444"), p);
  }
  const file = await app.inject({ url: `/api/products/unclaimed/${(await one<{ id: number }>(b.pool, "select id from unclaimed_report"))!.id}/file`, headers: { cookie } }); assert.match(file.body, /900114444/);
  const copy = (await Array.fromAsync(exportAll(b.pool))).join(""); assert.match(copy, /"report_text":"Name,Address/);
  await app.close();
});
