import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { addDays, addMonths, CHART, dec, GL, routing, toCents, writeAch } from "@cb/engine";
import type { AchEntry, Cents, Kind } from "@cb/engine";
import { many, one, tx } from "../src/db.ts";
import type { Bank } from "../src/db.ts";
import { DEPOSIT, post } from "../src/ledger.ts";
import type { Ctx, DepositRow } from "../src/ledger.ts";
import { takeFee } from "../src/fees.ts";
import { buildReport, formFor } from "../src/areas/returns/form.ts";
import type { ReportData } from "../src/areas/returns/form.ts";
import { makeStatements } from "../src/areas/letters/statements.ts";
import type { Facts } from "../src/areas/letters/statements.ts";
import { ceclNow } from "../src/areas/risk.ts";
import riskArea from "../src/areas/risk.ts";
import { protectedOf } from "../src/areas/loancare/setoff.ts";
import { act, bal, bank, clean, customer, dayOf, loan, ok, open, refused, until } from "./helpers.ts";

const FAR = routing("99000099"), F8 = FAR.slice(0, 8);
const number = (b: Bank, id: string): Promise<string> => one<{ number: string }>(b.pool, "select number from deposit where id = $1", [id]).then((r) => r!.number);
const linePrincipal = (b: Bank, id: string): Promise<number> => one<{ n: number }>(b.pool, "select (state->>'principal')::bigint n from credit_line where id = $1", [id]).then((r) => r?.n ?? 0);
const loanState = (b: Bank, id: string): Promise<{ principal: number; owed: { due: string; amount: number; paid: number }[] }> => one<{ s: { principal: number; owed: { due: string; amount: number; paid: number }[] } }>(b.pool, "select state || jsonb_build_object('owed', owed) s from loan where id = $1", [id]).then((r) => r!.s);
const count = (b: Bank, sql: string, args: unknown[] = []): Promise<number> => one<{ n: number }>(b.pool, sql, args).then((r) => r!.n);
const inside = <T>(b: Bank, work: (c: Ctx) => Promise<T>): Promise<T> => tx(b.pool, async (q) => work({ q, bank: b, day: await dayOf(b), staff: "system", command: null }));

async function covered(x: Bank, name: string, balance = 10_000, limit = 300_000): Promise<{ who: string; acct: string; line: string; number: string }> {
  const who = await customer(x, name, "business"), acct = await open(x, who, "checking", balance);
  const line = (await ok<{ line: string }>(x, "lender", "line.ask", { customer: who, kind: "overdraft", purpose: "Cover", limit, rate: "14", months: 24, deposit: acct })).line;
  await ok(x, "boss", "line.decide", { line, yes: true });
  return { who, acct, line, number: await number(x, acct) };
}

/** Point 1: the overdraft line fills first, before a fee or a "not enough money" decision. */
test("wire 1: the overdraft line fills for a check drawn on us, a night repeat, a bill pay and a card purchase; a blocked account is never filled", async () => {
  const x = await bank("wire1", "bank", "2026-10-01");
  try {
    // A check drawn on us comes in the daily file.
    const chk = await covered(x, "Check Covered");
    const r1 = await ok<{ paid: number; returned: number; waiting: number }>(x, "office", "check.file", { content: `CHECKFILE 1 2026-10-01\n1234|${chk.number}|25000|Alder Bakery|2026-10-01\n` });
    assert.deepEqual([r1.paid, r1.returned, r1.waiting], [1, 0, 0]);
    assert.equal(await linePrincipal(x, chk.line), 15_000);
    assert.equal(await bal(x, chk.acct), 0);
    assert.equal(await count(x, "select count(*) n from fee_taken where deposit = $1 and kind = 'returned'", [chk.acct]), 0);
    // A repeat payment that runs at night uses the line.
    const rep = await covered(x, "Repeat Covered");
    await ok(x, "teller", "repeat.add", { deposit: rep.acct, name: "Larkspur Rentals", routing: FAR, account: "555020001", type: "checking", amount: 25_000, every: "week", first: "2026-10-01", consentWay: "paper", consent: "Signed form" });
    await ok(x, "boss", "day.close", { day: "2026-10-01" });
    assert.equal(await linePrincipal(x, rep.line), 15_000);
    assert.equal(await count(x, "select count(*) n from transfer where deposit = $1 and source = 'repeat' and status = 'sent'", [rep.acct]), 1);
    // A repeat bill payment that runs early uses the line.
    const bill = await covered(x, "Bill Covered");
    const payee = (await ok<{ payee: string }>(x, "teller", "payee.add", { customer: bill.who, name: "Prairie Power", address: "1 Main Street", routing: FAR, account: "555020002", type: "checking" })).payee;
    await ok(x, "teller", "plan.add", { deposit: bill.acct, payee, amount: 25_000, way: "transfer", first: "2026-10-02" });
    await ok(x, "boss", "day.close", { day: "2026-10-02" });
    assert.equal(await linePrincipal(x, bill.line), 15_000);
    assert.equal(await count(x, "select count(*) n from pay_payment where deposit = $1 and status = 'sent'", [bill.acct]), 1);
    // A card purchase uses the line before an overdraft decision or fee.
    const card = await covered(x, "Card Covered");
    await ok(x, "teller", "overdraft.set", { deposit: card.acct, limit: 50_000 });
    await ok(x, "teller", "overdraft.consent", { deposit: card.acct, yes: true, way: "window" });
    await x.pool.query("insert into fee (product, kind, from_day, amount) values ('checking', 'overdraft', '2026-01-01', 3_000) on conflict do nothing");
    const k = (await ok<{ card: string }>(x, "teller", "card.issue", { deposit: card.acct })).card;
    await ok(x, "teller", "card.activate", { card: k });
    const buy = await ok<{ yes: boolean }>(x, "teller", "card.pretend", { card: k, kind: "shop", merchant: "Alder Bakery", amount: 25_000 });
    assert.equal(buy.yes, true);
    assert.equal(await linePrincipal(x, card.line), 15_000);
    assert.equal(await bal(x, card.acct), 0);
    assert.equal(await count(x, "select count(*) n from fee_taken where deposit = $1 and kind = 'overdraft'", [card.acct]), 0);
    // A blocked account is never filled.
    const blocked = await covered(x, "Blocked Covered");
    await x.pool.query("insert into block (deposit, way, kind, why, from_day) values ($1,'out','test','A court order','2026-10-02')", [blocked.acct]);
    const day = await dayOf(x);
    const r2 = await ok<{ returned: number }>(x, "office", "check.file", { content: `CHECKFILE 1 ${day}\n5555|${blocked.number}|25000|Alder Bakery|${day}\n` });
    assert.equal(r2.returned, 1);
    assert.equal(await linePrincipal(x, blocked.line), 0);
    assert.equal(await bal(x, blocked.acct), -10_000);
    await clean(x);
  } finally { await x.pool.end(); }
});

/** Point 2: extra money pays the business line or loan that the sweep names. */
test("wire 2: a sweep pays down the business credit line or loan it names", async () => {
  const x = await bank("wire2", "bank", "2026-10-01");
  try {
    // Business line.
    const lineOwner = await customer(x, "Line Shop", "business");
    const lineAcct = await open(x, lineOwner, "checking", 500_000);
    const line = (await ok<{ line: string }>(x, "lender", "line.ask", { customer: lineOwner, kind: "business", purpose: "Stock", limit: 1_000_000, rate: "8", months: 24 })).line;
    await ok(x, "boss", "line.decide", { line, yes: true });
    await ok(x, "teller", "line.draw", { line, amount: 300_000, to: lineAcct });
    await ok(x, "teller", "sweep.set", { deposit: lineAcct, other: line, target: 600_000 });
    await ok(x, "boss", "day.close", { day: "2026-10-01" });
    const lp = await linePrincipal(x, line);
    assert.ok(lp >= 100_000 && lp <= 100_200, `line principal ${lp} after the sweep payment`);
    assert.equal(await bal(x, lineAcct), -600_000);
    // Business loan.
    const loanOwner = await customer(x, "Loan Shop", "business");
    const loanAcct = await open(x, loanOwner, "checking", 100_000);
    const loanId = (await ok<{ loan: string }>(x, "lender", "loan.ask", { customer: loanOwner, purpose: "Work", amount: 1_000_000, rate: "6", count: 12, dueDay: 1 })).loan;
    await ok(x, "boss", "loan.decide", { loan: loanId, yes: true });
    await ok(x, "lender", "loan.fund", { loan: loanId, to: loanAcct });
    await ok(x, "teller", "sweep.set", { deposit: loanAcct, other: loanId, target: 300_000 });
    await ok(x, "boss", "day.close", { day: "2026-10-02" });
    const st = await loanState(x, loanId);
    assert.ok(st.principal >= 200_000 && st.principal <= 200_500, `loan principal ${st.principal} after the sweep payment`);
    assert.equal(await count(x, "select count(*) n from loan_event where loan = $1 and type = 'pay'", [loanId]), 1);
    assert.equal(await bal(x, loanAcct), -300_000);
    assert.equal(await count(x, "select count(*) n from sweep where deposit = $1 and other = $2", [lineAcct, line]), 1);
    await clean(x);
  } finally { await x.pool.end(); }
});

/** Point 3: one way for fees; a returned check counts in the statement's "returned" total; one fee for one item. */
test("wire 3: checks, cards, cash and wire fees all go through takeFee, and a returned check is in the statement total", async () => {
  const x = await bank("wire3", "bank", "2026-10-01");
  try {
    const ann = await customer(x, "Ann Fees", "person", { phone: "303-555-0100", address: "12 Main Street" });
    await x.pool.query("update customer set since = '2026-08-01' where id = $1", [ann]);
    const acct = await open(x, ann, "checking", 2_000_000);
    await ok(x, "office", "branch.add", { name: "Main branch", address: "100 Main Street" });
    // Stop fee and checkbook fee.
    await ok(x, "teller", "stop.add", { deposit: acct, kind: "check", check: "7001", reason: "Lost", written: true });
    await ok(x, "teller", "checkbook.order", { deposit: acct, first: 2000, last: 2010 });
    assert.equal(await count(x, "select count(*) n from fee_taken where deposit = $1 and kind = 'stop' and amount = 2500", [acct]), 1);
    assert.equal(await count(x, "select count(*) n from fee_taken where deposit = $1 and kind = 'checkbook' and amount = 1500", [acct]), 1);
    // Wire fee.
    const wire = await ok<{ wire: string }>(x, "teller", "wire.new", { deposit: acct, sender: "Ann Fees", receiver: "Bo Farrow", bank: "Other Bank", routing: FAR, account: "5550001", amount: 100_000, reason: "Rent" });
    await ok(x, "lender", "wire.callback", { wire: wire.wire, calledBy: "Ann Fees", number: "3035550100" });
    await ok(x, "teller", "wire.send", { wire: wire.wire });
    assert.equal(await count(x, "select count(*) n from fee_taken where deposit = $1 and kind = 'wire' and amount = 2500", [acct]), 1);
    // Foreign cash machine fee.
    const k = (await ok<{ card: string }>(x, "teller", "card.issue", { deposit: acct })).card;
    await ok(x, "teller", "card.activate", { card: k });
    await ok(x, "teller", "card.pretend", { card: k, kind: "atm", merchant: "Other bank cash machine", amount: 10_000, place: "other" });
    assert.equal(await count(x, "select count(*) n from fee_taken where deposit = $1 and kind = 'atm' and amount = 250", [acct]), 1);
    // Safe deposit box late fee.
    const boxes: string[] = [];
    const box = (await ok<{ box: string }>(x, "office", "box.add", { branch: "BR-01", size: "medium", rent: 5_000 })).box; boxes.push(box);
    await ok(x, "teller", "box.rentout", { box, renters: [ann] });
    await ok(x, "teller", "box.rent", { box, from: acct });
    await x.pool.query("update box set rent_through = '2026-09-30' where id = $1", [box]);
    await ok(x, "teller", "box.rent", { box, from: acct });
    assert.equal(await count(x, "select count(*) n from fee_taken where deposit = $1 and kind = 'box' and amount = 2000", [acct]), 1);
    // A returned check fee goes through takeFee, counts on the statement, and can be given back once.
    const bob = await customer(x, "Bob Return", "person"), bobAcct = await open(x, bob, "checking", 10_000);
    await ok(x, "office", "check.file", { content: `CHECKFILE 1 2026-10-01\n2001|${await number(x, bobAcct)}|50000|Alder Bakery|2026-10-01\n` });
    const item = (await one<{ id: number }>(x.pool, "select id from on_us where check_no = '2001'"))!.id;
    const ret = await ok<{ fee: number }>(x, "office", "check.decide", { item, pay: false });
    assert.equal(ret.fee, 3_000);
    const feeRow = (await one<{ id: number }>(x.pool, "select id from fee_taken where deposit = $1 and kind = 'returned'", [bobAcct]))!;
    assert.ok(feeRow.id > 0);
    const day = await dayOf(x);
    await tx(x.pool, (q) => makeStatements({ q, bank: x, day, staff: "system", command: null }, day, bobAcct));
    const facts = (await one<{ facts: Facts }>(x.pool, "select s.facts from statement s join statement_account a on a.statement = s.id where a.deposit = $1 order by s.id desc limit 1", [bobAcct]))!.facts;
    const acc = facts.accounts[0]!;
    assert.equal(acc.returned.period, 3_000);
    assert.equal(acc.returned.year, 3_000);
    await ok(x, "teller", "fee.back", { fee: feeRow.id, why: "Our mistake" });
    await refused(x, "teller", "fee.back", { fee: feeRow.id, why: "Again" }, /before/);
    // One fee for one item: an own-bank check deposited into the same account is charged once, not twice.
    const own = await customer(x, "Own Return", "person"), ownAcct = await open(x, own, "checking", 10_000), ownNo = await number(x, ownAcct);
    await ok(x, "teller", "check.in", { deposit: ownAcct, amount: 50_000, kind: "own", account: ownNo, number: "OWN1" });
    await ok(x, "boss", "day.close", { day });
    assert.equal(await count(x, "select count(*) n from fee_taken where deposit = $1 and kind = 'returned'", [ownAcct]), 1);
    assert.equal(await count(x, "select count(*) n from fee_taken where deposit = $1 and kind = 'returned' and amount = 3000", [ownAcct]), 1);
    await clean(x);
  } finally { await x.pool.end(); }
});

/** Point 4: a stop order stops an ACH debit, once (R08) or all of a company (R07), with no fee. */
test("wire 4: a stop order sends a received ACH debit back with R08 or R07 and no fee", async () => {
  const x = await bank("wire4", "bank", "2026-12-01");
  try {
    const who = await customer(x, "Nell Stop", "person"), acct = await open(x, who, "checking", 100_000), no = await number(x, acct);
    await ok(x, "teller", "stop.add", { deposit: acct, kind: "ach", company: "Vista Verde Co", amount: 5_000, reason: "Stopped this payment", written: true });
    await ok(x, "teller", "stop.add", { deposit: acct, kind: "ach", company: "Prairie Power", reason: "Stopped the company", written: true });
    const feeRows = await count(x, "select count(*) n from fee_taken where deposit = $1 and kind = 'stop'", [acct]);
    assert.equal(feeRows, 2);
    const before = await bal(x, acct);
    let t = 0;
    const line = (code: number, amount: number, name: string): AchEntry => ({ code, routing: x.cfg.routing, account: no, amount, id: `S${++t}`, name, trace: F8 + String(t).padStart(7, "0") });
    const content = writeAch({ to: x.cfg.routing, from: FAR, toName: x.cfg.name, fromName: "Practice Bank", day: "2026-12-01", modifier: "A", batches: [
      { company: "Vista Verde Co", companyId: "990000001", kind: "PPD", what: "BILL", effective: "2026-12-01", odfi: F8, entries: [line(27, 5_000, "NELL STOP"), line(27, 6_000, "NELL STOP")] },
      { company: "Prairie Power", companyId: "990000002", kind: "PPD", what: "BILL", effective: "2026-12-01", odfi: F8, entries: [line(27, 7_000, "NELL STOP")] },
    ] });
    const r = await ok<{ file: number; posted: number; sentBack: number }>(x, "office", "ach.receive", { content });
    assert.equal(r.sentBack, 2);
    const results = Object.fromEntries((await many<{ n: number; result: string }>(x.pool, "select n, result from ach_item where file = $1 order by n", [r.file])).map((z) => [z.n, z.result]));
    assert.deepEqual(results, { 1: "R08", 2: "posted", 3: "R07" });
    assert.deepEqual((await many<{ reason: string }>(x.pool, "select reason from ach_back where file = $1 order by id", [r.file])).map((z) => z.reason), ["R08", "R07"]);
    assert.equal(await bal(x, acct), before + 6_000, "only the payment with no stop left the account");
    assert.equal(await count(x, "select count(*) n from fee_taken where deposit = $1 and kind = 'returned'", [acct]), 0, "no fee for the return");
    await clean(x);
  } finally { await x.pool.end(); }
});

/** Point 5: every bank check is written through writeBankCheck; a zero part writes no check and no letter says null. */
test("wire 5: bank checks go through writeBankCheck, and a zero part writes no check and no null letter", async () => {
  const x = await bank("wire5", "bank", "2026-10-01");
  try {
    // A service-rate refund with no deposit account goes out as a bank check.
    const vet = await customer(x, "Mil Vet", "person", { born: "1980-01-01" });
    const l = await loan(x, vet, { rate: "9", amount: 10_000_000, count: 60, dueDay: 1 });
    await ok(x, "lender", "loan.fund", { loan: l, to: "cash" });
    await until(x, "2026-10-03");
    const refund = await ok<{ givenBack: number }>(x, "lender", "loan.service-rate", { loan: l, from: "2026-10-02" });
    assert.ok(refund.givenBack > 0);
    const bc = (await one<{ number: string; payee: string; amount: number }>(x.pool, "select number, payee, amount from bank_check order by number desc limit 1"))!;
    assert.equal(bc!.payee, "Mil Vet"); assert.equal(bc!.amount, refund.givenBack);
    assert.equal(await bal(x, GL.bankChecks), -refund.givenBack);
    // A death payout split into one cent and zero: only the one-cent part writes a check, and the zero part's letter does not say null.
    const dead = await customer(x, "Dead Owner", "person", { born: "1940-01-01" });
    const h1 = await customer(x, "Heir One", "person"), h2 = await customer(x, "Heir Two", "person");
    const d = await open(x, dead, "checking", 1);
    await ok(x, "teller", "deposit.owner", { deposit: d, customer: h1, role: "beneficiary" });
    await ok(x, "teller", "deposit.owner", { deposit: d, customer: h2, role: "beneficiary" });
    await ok(x, "teller", "death.report", { customer: dead, died: "2026-10-01" });
    const needs = await many<{ id: number }>(x.pool, "select id from cust_need where customer = $1 and done is null", [dead]);
    for (const n of needs) await ok(x, "teller", "death.paper", { need: n.id });
    const beforeChecks = await count(x, "select count(*) n from bank_check");
    await ok(x, "office", "death.pay", { deposit: d });
    assert.equal(await count(x, "select count(*) n from bank_check"), beforeChecks + 1, "only the part of one cent writes a check");
    const letters = await many<{ customer: string; body: string }>(x.pool, "select customer, body from letter where kind = 'beneficiary' and about = $1", [d]);
    assert.equal(letters.length, 2);
    assert.ok(letters.every((z) => !/null/i.test(z.body)), "no letter says Bank check null");
    const zero = letters.find((z) => z.customer === h2)!;
    assert.match(zero.body, /no check/i);
    const oneLetter = letters.find((z) => z.customer === h1)!;
    assert.match(oneLetter.body, /Bank check \d+/);
    await clean(x);
  } finally { await x.pool.end(); }
});

/** Point 6: every typed payee name is seen by the sanctions check. */
test("wire 6: vendors, bills, legal orders, transfers, pay lists, bill pay, instant payments, the state and heirs check payee names", async () => {
  const x = await bank("wire6", "bank", "2026-10-01");
  try {
    const base = readFileSync(new URL("../../../data/pretend-sanctions.csv", import.meta.url), "utf8");
    const ann = await customer(x, "Ann Payer", "person"), annAcct = await open(x, ann, "checking", 2_000_000);
    const firm = await customer(x, "Payer Co", "business"), firmAcct = await open(x, firm, "checking", 2_000_000);
    const company = (await ok<{ company: number }>(x, "office", "company.add", { customer: firm, deposit: firmAcct, name: "Payer Co File", pays: true, collects: true, fileLimit: 1_000_000, dayLimit: 2_000_000, agreement: "Signed company file agreement, made up." })).company;
    // Payee with the matching name, added before the list is loaded.
    const payee = (await ok<{ payee: string }>(x, "teller", "payee.add", { customer: ann, name: "Viktor Sorokov", address: "1 Main Street", routing: FAR, account: "555010001", type: "checking" })).payee;
    // Vendor, bill and a levy with the matching name, made before the list is loaded.
    const v = await ok<{ vendor: string; request: string }>(x, "office", "vendor.add", { name: "Viktor Sorokov", routing: FAR, account: "12345678" });
    await ok(x, "boss", "vendor.ok", { vendor: v.vendor, request: v.request });
    const bill = await ok<{ bill: string }>(x, "office", "bill.add", { vendor: v.vendor, number: "B-1", amount: 10_000, line: "5120", due: "2026-10-15" });
    const order = await ok<{ order: number }>(x, "office", "order.levy", { deposit: annAcct, kind: "court-levy", amount: 10_000, source: "Viktor Sorokov", reference: "CV-1" });
    // Heir with the matching name.
    const dead = await customer(x, "Old Dead", "person", { born: "1940-01-01" });
    const heirAcct = await open(x, dead, "checking", 100_000);
    const heir = await customer(x, "Viktor Sorokov", "person");
    await ok(x, "teller", "deposit.owner", { deposit: heirAcct, customer: heir, role: "beneficiary" });
    await ok(x, "teller", "death.report", { customer: dead, died: "2026-10-01" });
    for (const n of await many<{ id: number }>(x.pool, "select id from cust_need where customer = $1 and done is null", [dead])) await ok(x, "teller", "death.paper", { need: n.id });
    // A report ready to pay the state.
    const report = (await one<{ id: number }>(x.pool, "insert into unclaimed_report (year, day, content, items, amount) values (2027, '2026-10-01', 'test', 1, 10000) returning id"))!.id;
    await x.pool.query("insert into unclaimed_item (report, deposit, amount, last_day, moved) values ($1,$2,10000,'2019-05-01','2026-10-01')", [report, annAcct]);
    // Load the list (with State Treasurer too) and set the near-match score.
    await ok(x, "watch", "sanctions.threshold", { value: 0.88 });
    await ok(x, "watch", "sanctions.load", { csv: base + '201,"State Treasurer","individual","PRETEND-A",-0-,-0-,-0-,-0-,-0-,-0-,-0-,"Made-up test entry."\r\n', source: "test" });
    const checked = async (what: string, run: () => Promise<{ status: string; error?: string | null }>): Promise<void> => {
      const before = await count(x, "select count(*) n from sanctions_check where what = 'payee' and result = 'match'");
      const o = await run();
      assert.equal(o.status, "refused", `${what}: ${o.error}`);
      assert.match(o.error ?? "", /rules officer/, what);
      assert.ok((await count(x, "select count(*) n from sanctions_check where what = 'payee' and result = 'match'")) > before, `${what} did not check the payee name`);
    };
    await checked("vendor.add", () => act(x, "office", "vendor.add", { name: "Viktor Sorokov", routing: FAR, account: "12345679" }));
    await checked("bill.add", () => act(x, "office", "bill.add", { vendor: v.vendor, number: "B-2", amount: 10_000, line: "5120", due: "2026-10-15" }));
    await checked("bill.pay", () => act(x, "office", "bill.pay", { bill: bill.bill, how: "transfer" }));
    await checked("order.levy", () => act(x, "office", "order.levy", { deposit: annAcct, kind: "court-levy", amount: 5_000, source: "Viktor Sorokov", reference: "CV-2" }));
    await checked("order.pay", () => act(x, "office", "order.pay", { order: order.order, how: "check" }));
    await checked("transfer.send", () => act(x, "teller", "transfer.send", { deposit: annAcct, name: "Viktor Sorokov", routing: FAR, account: "555010002", type: "checking", amount: 5_000 }));
    await checked("company.add", () => act(x, "office", "company.add", { customer: firm, deposit: firmAcct, name: "Viktor Sorokov", pays: true, collects: true, fileLimit: 1_000_000, dayLimit: 2_000_000, agreement: "Signed company file agreement, made up." }));
    await checked("batch.make", () => act(x, "teller", "batch.make", { company, way: "pay", secc: "PPD", csv: `Viktor Sorokov,${FAR},555010001,checking,100.00` }));
    await checked("payment.send", () => act(x, "teller", "payment.send", { deposit: annAcct, payee, amount: 5_000, way: "transfer" }));
    await checked("plan.add", () => act(x, "teller", "plan.add", { deposit: annAcct, payee, amount: 5_000, way: "transfer", first: addDays("2026-10-01", 1) }));
    await checked("instant.send", () => act(x, "teller", "instant.send", { deposit: annAcct, name: "Viktor Sorokov", bank: "Practice Bank", routing: FAR, account: "555010003", amount: 5_000, fraudOk: true, reply: "yes" }));
    await checked("unclaimed.pay", () => act(x, "office", "unclaimed.pay", { report }));
    await checked("death.pay", () => act(x, "office", "death.pay", { deposit: heirAcct }));
    await x.pool.query("delete from unclaimed_item where report = $1", [report]);
    await x.pool.query("delete from unclaimed_report where id = $1", [report]);
    await clean(x);
  } finally { await x.pool.end(); }
});

/** Point 7: the real functions are found through normal imports. */
test("wire 7: cards use the real overdraftOk and setoff uses the real protectedAmount", async () => {
  const x = await bank("wire7", "bank", "2026-10-01");
  try {
    const who = await customer(x, "Card Yes", "person"), acct = await open(x, who, "checking", 5_000);
    await ok(x, "teller", "overdraft.set", { deposit: acct, limit: 50_000 });
    await ok(x, "teller", "overdraft.consent", { deposit: acct, yes: true, way: "window" });
    const dep = (await one<DepositRow>(x.pool, `${DEPOSIT} where d.id = $1`, [acct]))!;
    assert.equal(await inside(x, (c) => protectedOf(c, dep)), 0);
    const k = (await ok<{ card: string }>(x, "teller", "card.issue", { deposit: acct })).card;
    await ok(x, "teller", "card.activate", { card: k });
    const r = await ok<{ yes: boolean }>(x, "teller", "card.pretend", { card: k, kind: "shop", merchant: "Alder Bakery", amount: 6_000, hold: true });
    assert.equal(r.yes, true, "products overdraftOk answered yes for the customer's written yes and limit");
    await clean(x);
  } finally { await x.pool.end(); }
});

/** Point 8: every line of the chart, and lines added to it, has a place in both forms; overdrawn deposits count as loans. */
test("wire 8: every line of the chart has a place in the Call Report and the 5300 for all four kinds, and overdrawn deposits count as loans", async () => {
  const kinds: Kind[] = ["bank", "cu", "npo", "city"];
  const added = "1499", codes = [...CHART.map((a) => a.code), added];
  const bases = new Map<string, { report: ReportData; day: string }>();
  const banks = new Map<string, Bank>();
  try {
    for (const kind of kinds) {
      const x = await bank(`wire8_${kind}`, kind, "2026-10-15");
      banks.set(kind, x);
      await ok(x, "office", "line.add", { code: added, name: "Test other asset", under: "1330" });
      const day = await dayOf(x), form = formFor(kind);
      const base = await buildReport(x.pool, x, day, form, day);
      bases.set(kind, { report: base, day });
      const baseMap = new Map(base.lines.map((l) => [l.code, l]));
      const notPlaced: string[] = [];
      for (const code of codes) {
        const sentinel = new Error("rollback");
        try {
          await tx(x.pool, async (q) => {
            const c: Ctx = { q, bank: x, day, staff: "system", command: null };
            const delta: Cents = code[0] === "1" || code[0] === "5" ? 1_000_000 : -1_000_000;
            const counter = code[0] === "1" || code[0] === "5" ? "3100" : "1005";
            await q.query("insert into acct (id, gl) values ($1,$2) on conflict (id) do nothing", [`Z-${code}`, code]);
            await q.query("insert into acct (id, gl) values ($1,$2) on conflict (id) do nothing", [`Z-${counter}`, counter]);
            await post(c, { kind: "move", memo: "wire test balance", forced: true }, [[`Z-${code}`, delta], [`Z-${counter}`, -delta]]);
            const rep = await buildReport(q, x, day, form, day);
            assert.equal(rep.unplaced.length, 0, `${kind} ${code} unplaced: ${rep.unplaced.map((u) => u.code).join(",")}`);
            if (code === "2100") {
              const m = new Map(rep.lines.map((l) => [l.code, l])), k = form === "5300" ? "820A" : "RCON 2930";
              assert.equal((m.get(k)!.value ?? 0) - (baseMap.get(k)!.value ?? 0), 1_000_000, `${kind}: accrued deposit interest has its form line`);
            }
            if (!rep.lines.some((l) => baseMap.get(l.code)?.value !== l.value)) notPlaced.push(code);
            throw sentinel;
          });
        } catch (e) { if (e !== sentinel) throw e; }
      }
      assert.deepEqual(notPlaced, [], `${kind}: these chart lines changed no form line`);
      // An overdrawn deposit account is a loan and not a deposit.
      const sentinel = new Error("rollback");
      try {
        await tx(x.pool, async (q) => {
          const c: Ctx = { q, bank: x, day, staff: "system", command: null };
          await q.query("insert into acct (id, gl) values ('Z-over', '2000') on conflict (id) do nothing");
          await q.query("insert into acct (id, gl) values ('Z-1005', '1005') on conflict (id) do nothing");
          await post(c, { kind: "move", memo: "overdrawn deposit", forced: true }, [["Z-over", 40_000], ["Z-1005", -40_000]]);
          const rep = await buildReport(q, x, day, form, day);
          const m = new Map(rep.lines.map((l) => [l.code, l])), bm = new Map(base.lines.map((l) => [l.code, l]));
          if (form === "5300") {
            assert.equal((m.get("397")!.value ?? 0) - (bm.get("397")!.value ?? 0), 40_000, "overdrawn share account in All Other Unsecured Loans");
            assert.equal((m.get("025B")!.value ?? 0) - (bm.get("025B")!.value ?? 0), 40_000, "total loans include the overdrawn account");
            assert.equal((m.get("025B1")!.value ?? 0) - (bm.get("025B1")!.value ?? 0), 40_000, "loan list total includes it");
            assert.equal(m.get("013")!.value, bm.get("013")!.value, "shares do not include a negative balance");
            assert.equal(rep.checks.find((k) => k.id === "loans")!.pass, true);
          } else {
            assert.equal((m.get("RCON J464")!.value ?? 0) - (bm.get("RCON J464")!.value ?? 0), 40_000, "unplanned overdraft in Other loans");
            assert.equal((m.get("RCON 2122")!.value ?? 0) - (bm.get("RCON 2122")!.value ?? 0), 40_000, "total loans include it");
            assert.equal((m.get("RCON B528")!.value ?? 0) - (bm.get("RCON B528")!.value ?? 0), 40_000, "loans held for investment include it");
            assert.equal(m.get("RCON 2200")!.value, bm.get("RCON 2200")!.value, "deposits do not include an overdrawn account");
            assert.equal(rep.checks.find((k) => k.id === "balance")!.pass, true);
            assert.equal(rep.checks.find((k) => k.id === "rc-c")!.pass, true);
          }
          throw sentinel;
        });
      } catch (e) { if (e !== sentinel) throw e; }
    }
    // A government account below zero goes in item 8 for the city bank's 051.
    const city = banks.get("city")!, day = await dayOf(city);
    const gov = await customer(city, "City Fund Test", "government");
    const sentinel = new Error("rollback");
    try {
      await tx(city.pool, async (q) => {
        const c: Ctx = { q, bank: city, day, staff: "system", command: null };
        await q.query("insert into acct (id, gl) values ('A-99001', '2000') on conflict (id) do nothing");
        await q.query("insert into acct (id, gl) values ('Z-1005', '1005') on conflict (id) do nothing");
        await q.query("insert into deposit (id, number, customer, product, opened) values ('A-99001', '799000001', $1, 'checking', $2)", [gov, day]);
        await post(c, { kind: "move", memo: "government overdraft", forced: true }, [["A-99001", 30_000], ["Z-1005", -30_000]]);
        const rep = await buildReport(q, city, day, "051", day), m = new Map(rep.lines.map((l) => [l.code, l]));
        assert.equal(m.get("RCON 2107")!.value, 30_000, "overdrawn government deposit belongs in item 8");
        assert.equal(m.get("RCON J464")!.value ?? 0, 0, "not in Other loans for the government");
        throw sentinel;
      });
    } catch (e) { if (e !== sentinel) throw e; }
    for (const x of banks.values()) { await clean(x); await x.pool.end(); banks.delete([...banks].find(([, y]) => y === x)![0]); }
  } finally { for (const x of banks.values()) await x.pool.end().catch(() => undefined); }
});

/** Point 9: the approval form offers an optional Why when the action has it. */
test("wire 9: the loan yes form on the approvals page has an optional Why field", () => {
  const source = readFileSync(new URL("../../web/src/pages.tsx", import.meta.url), "utf8");
  assert.match(source, /<Act type="loan\.decide" title="Say yes" button="Say yes" fixed=\{\{ loan: l\.id, yes: true \}\} fields=\{\[\{ name: "why", label: "Why", optional: true \}\]\} \/>/);
  assert.match(source, /<Act type="loan\.decide" title="Say yes to this loan"[^>]*fields=\{\[\{ name: "why", label: "Why", optional: true \}\]\}/);
});

/** Point 12: the reserve is not counted on the government-promised part of a loan, in the simple way and in the CECL way. */
test("wire 12: the reserve is not counted on the government-promised part in both ways", async () => {
  const setup = async (id: string): Promise<{ x: Bank; loanId: string; principal: number }> => {
    const x = await bank(id, "bank", "2026-10-01");
    const who = await customer(x, "Farm Co", "business"), acct = await open(x, who, "checking", 100_000);
    const principal = 1_000_000;
    const l = (await ok<{ loan: string }>(x, "lender", "loan.ask", { customer: who, purpose: "Farm", amount: principal, rate: "6", count: 60, dueDay: 1 })).loan;
    await ok(x, "lender", "loan.guarantee", { loan: l, program: "fsa", percent: "90", number: "FSA-TEST-1" });
    await ok(x, "boss", "loan.decide", { loan: l, yes: true });
    await ok(x, "lender", "loan.fund", { loan: l, to: acct });
    return { x, loanId: l, principal };
  };
  // Simple percent way.
  const s = await setup("wire12s");
  try {
    await until(s.x, "2026-11-01");
    const loans = (await one<{ n: number }>(s.x.pool, "select coalesce(sum((state->>'principal')::bigint),0)::bigint n from loan where status = 'active'"))!.n;
    const promised = Math.round((s.principal * 90) / 100);
    const expected = toCents(dec(loans - promised).times("1.25").div(100));
    assert.equal(await bal(s.x, GL.reserve), -expected);
    assert.ok(Math.abs(await bal(s.x, GL.reserve)) < toCents(dec(loans).times("1.25").div(100)), "less than the reserve on the whole loan");
    await clean(s.x);
  } finally { await s.x.pool.end(); }
  // CECL way (the reserve hook in the risk area).
  const c = await setup("wire12c");
  try {
    await ok(c.x, "boss", "cecl.method", { method: "cecl" });
    const day = await dayOf(c.x);
    const now = await ceclNow(c.x.pool, c.x, day);
    const row = now.rows.find((r) => r.loan === c.loanId)!;
    assert.equal(row.principal, 100_000, "CECL counts only the 10% that is not promised");
    const full = row.individual ? Math.round((c.principal * Number(row.annualRate)) / 100) : Math.round(c.principal * Number(row.annualRate) / 100 * row.years);
    assert.ok(now.total < full, "CECL reserve is less than the reserve on the whole loan");
    const hook = await inside(c.x, async (ctx) => riskArea.reserve!(ctx));
    assert.equal(hook, now.total);
    assert.equal(now.simple, Math.round((c.principal - Math.round((c.principal * 90) / 100)) * 1.25 / 100));
    await clean(c.x);
  } finally { await c.x.pool.end(); }
});
