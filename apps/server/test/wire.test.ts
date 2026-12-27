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
import { buildReport, formFor, loadDefs } from "../src/areas/returns/form.ts";
import type { ReportData } from "../src/areas/returns/form.ts";
import { makeStatements } from "../src/areas/letters/statements.ts";
import type { Facts } from "../src/areas/letters/statements.ts";
import { ceclNow } from "../src/areas/risk.ts";
import riskArea from "../src/areas/risk.ts";
import { protectedOf } from "../src/areas/loancare/setoff.ts";
import { guaranteed } from "../src/loans.ts";
import { act, bal, bank, clean, customer, dayOf, loan, ok, open, refused, until, papersDone } from "./helpers.ts";

const FAR = routing("99000099"), F8 = FAR.slice(0, 8);
const number = (b: Bank, id: string): Promise<string> => one<{ number: string }>(b.pool, "select number from deposit where id = $1", [id]).then((r) => r!.number);
const linePrincipal = (b: Bank, id: string): Promise<number> => one<{ n: number }>(b.pool, "select (state->>'principal')::bigint n from credit_line where id = $1", [id]).then((r) => r?.n ?? 0);
const loanState = (b: Bank, id: string): Promise<{ principal: number; owed: { due: string; amount: number; paid: number }[] }> => one<{ s: { principal: number; owed: { due: string; amount: number; paid: number }[] } }>(b.pool, "select state || jsonb_build_object('owed', owed) s from loan where id = $1", [id]).then((r) => r!.s);
const count = (b: Bank, sql: string, args: unknown[] = []): Promise<number> => one<{ n: number }>(b.pool, sql, args).then((r) => r!.n);
const inside = <T>(b: Bank, work: (c: Ctx) => Promise<T>): Promise<T> => tx(b.pool, async (q) => work({ q, bank: b, day: await dayOf(b), staff: "system", command: null }));

async function covered(x: Bank, name: string, balance = 10_000, limit = 300_000): Promise<{ who: string; acct: string; line: string; number: string }> {
  const who = await customer(x, name, "business"), acct = await open(x, who, "checking", balance);
  const line = (await ok<{ line: string }>(x, "lender", "line.ask", { customer: who, kind: "overdraft", purpose: "Cover", limit, rate: "14", months: 24, deposit: acct })).line;
  await ok(x, "boss", "line.decide", { line, yes: true }); await papersDone(x, line);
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
    await papersDone(x, line); await ok(x, "teller", "line.draw", { line, amount: 300_000, to: lineAcct });
    await ok(x, "teller", "sweep.set", { deposit: lineAcct, other: line, target: 600_000 });
    await ok(x, "boss", "day.close", { day: "2026-10-01" });
    const lp = await linePrincipal(x, line);
    assert.ok(lp >= 100_000 && lp <= 100_200, `line principal ${lp} after the sweep payment`);
    assert.equal(await bal(x, lineAcct), -600_000);
    // The payment has the date of the day that closes, the same in the history of the line and in the books.
    assert.deepEqual(await one(x.pool, "select l.day::text event, e.day::text books from line_event l join entry e on e.id = l.entry where l.line = $1 and l.type = 'pay'", [line]), { event: "2026-10-01", books: "2026-10-01" });
    // Business loan.
    const loanOwner = await customer(x, "Loan Shop", "business");
    const loanAcct = await open(x, loanOwner, "checking", 100_000);
    const loanId = (await ok<{ loan: string }>(x, "lender", "loan.ask", { customer: loanOwner, purpose: "Work", amount: 1_000_000, rate: "6", count: 12, dueDay: 1 })).loan;
    await ok(x, "boss", "loan.decide", { loan: loanId, yes: true });
    await papersDone(x, loanId); await ok(x, "lender", "loan.fund", { loan: loanId, to: loanAcct });
    await ok(x, "teller", "sweep.set", { deposit: loanAcct, other: loanId, target: 300_000 });
    await ok(x, "boss", "day.close", { day: "2026-10-02" });
    const st = await loanState(x, loanId);
    assert.ok(st.principal >= 200_000 && st.principal <= 200_500, `loan principal ${st.principal} after the sweep payment`);
    assert.equal(await count(x, "select count(*) n from loan_event where loan = $1 and type = 'pay'", [loanId]), 1);
    assert.equal(await bal(x, loanAcct), -300_000);
    assert.deepEqual(await one(x.pool, "select l.day::text event, e.day::text books from loan_event l join entry e on e.id = l.entry where l.loan = $1 and l.type = 'pay'", [loanId]), { event: "2026-10-02", books: "2026-10-02" });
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
    await papersDone(x, l); await ok(x, "lender", "loan.fund", { loan: l, to: "cash" });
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

/** The form line where the balance of one line of the books must show. Totals do not count. */
function lineFor(form: "051" | "5300", code: string): string {
  const n = Number(code), loans = ["1200", "1205", "1210", "1240"].includes(code);
  if (form === "051") {
    const one_: Record<string, string> = { "1000": "0081", "1006": "0081", "1005": "0071", "1008": "0071", "1100": "JJ34", "1110": "JJ34", "1290": "3123", "1300": "2150", "1310": "2145", "1315": "2145", "2000": "2200", "2400": "3190", "3000": "3230", "3100": "3632", "3200": "3632" };
    const flow: Record<string, string> = { "4000": "4010", "4010": "B488", "4020": "4060", "4110": "4080", "4200": "3521", "5000": "4073", "5010": "GW44", "5100": "4135", "5130": "4217", "5200": "JJ33", "5300": "4302" };
    if (n >= 4000) return `RIAD ${flow[code] ?? (n < 5000 ? "B497" : "4092")}`;
    return `RCON ${one_[code] ?? (loans ? "B528" : n < 2000 ? "2160" : "2930")}`;
  }
  const one_: Record<string, string> = { "1000": "730A", "1006": "730A", "1005": "730B", "1008": "730B", "1100": "AS0073", "1110": "AS0073", "1120": "009B", "1220": "009A", "1230": "009A", "1245": "009A", "1290": "719", "1300": "798A", "1310": "007", "1315": "007", "2000": "SH0013", "2100": "820A", "2400": "860C", "3000": "658", "3100": "940", "3200": "940",
    "4000": "110", "4010": "120", "4020": "120", "4200": "IS0047", "4210": "440", "5000": "380", "5010": "340", "5100": "210", "5110": "260", "5120": "260", "5130": "250", "5200": "300" };
  return one_[code] ?? (loans ? "025B" : n < 2000 ? "009C" : n < 3000 ? "825" : n < 5000 ? "131" : "360");
}
/** The chart lines whose own form line does not move when only that one balance moves. One line of the books without its other side shows where it goes. */
async function misplaced(x: Bank, day: string, form: "051" | "5300", codes: string[]): Promise<string[]> {
  const base = new Map((await buildReport(x.pool, x, day, form, day)).lines.map((l) => [l.code, l.value])), out: string[] = [];
  for (const code of codes) {
    const stop = new Error("rollback");
    try {
      await tx(x.pool, async (q) => {
        await q.query("insert into acct (id, gl) values ($1,$2) on conflict (id) do nothing", [`Z-${code}`, code]);
        const e = (await q.query<{ id: number }>("insert into entry (day, kind, memo) values ($1,'move','wire test') returning id", [day])).rows[0]!.id;
        await q.query("insert into line (entry, acct, amount) values ($1,$2,$3)", [e, `Z-${code}`, code[0] === "1" || code[0] === "5" ? 100_000_000 : -100_000_000]);
        const rep = await buildReport(q, x, day, form, day);
        const want = lineFor(form, code);
        if (rep.unplaced.length || rep.lines.find((l) => l.code === want)?.value === base.get(want)) out.push(code);
        throw stop;
      });
    } catch (e) { if (e !== stop) throw e; }
  }
  return out;
}

/** Point 8: every line of the chart, and lines added to it, has its own place in both forms; overdrawn deposits count as loans. */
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
      assert.deepEqual(await misplaced(x, day, form, codes), [], `${kind}: these chart lines are not on their form line`);
      // The counterexample: without the line for other debts, the check names the debts that have no place.
      const def = loadDefs(form), take = lineFor(form, "2320"), sched = def.schedules.find((z) => z.lines.some((l) => l.code === take))!;
      const at = sched.lines.findIndex((l) => l.code === take), [gone] = sched.lines.splice(at, 1);
      try { assert.deepEqual(await misplaced(x, day, form, ["1000", "2320"]), ["2320"], `${kind}: a form with one line taken out must fail`); }
      finally { sched.lines.splice(at, 0, gone!); }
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
    await papersDone(x, l); await ok(x, "lender", "loan.fund", { loan: l, to: acct });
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

/* ---------- Findings of the fresh review ---------- */

const overdraftFeeRow = (x: Bank): Promise<unknown> => x.pool.query("insert into fee (product, kind, from_day, amount) values ('checking', 'overdraft', '2026-01-01', 3_000) on conflict do nothing");
const feeRows = (x: Bank, deposit: string, kind: string): Promise<number> => count(x, "select count(*) n from fee_taken where deposit = $1 and kind = $2", [deposit, kind]);
const balanceOfGl = (x: Bank, gl: string): Promise<number> => count(x, "select coalesce(sum(balance), 0)::bigint n from acct where gl = $1", [gl]);
async function cardOf(x: Bank, deposit: string): Promise<string> {
  const card = (await ok<{ card: string }>(x, "teller", "card.issue", { deposit })).card;
  await ok(x, "teller", "card.activate", { card });
  return card;
}
const atm = async (x: Bank, card: string): Promise<number> => (await ok<{ auth: number }>(x, "teller", "card.pretend", { card, kind: "atm", merchant: "Other bank cash machine", amount: 10_000, place: "other" })).auth;
let fileNo = 0;
/** One file of ACH debits and returns from another bank. */
function achFile(x: Bank, day: string, account: string, items: { company: string; amount: Cents; what?: string; companyId?: string; code?: number; returns?: { reason: string; trace: string } }[]): string {
  return writeAch({ to: x.cfg.routing, from: FAR, toName: x.cfg.name, fromName: "Practice Bank", day, modifier: String.fromCharCode(65 + (fileNo % 26)), batches: items.map((i) => ({
    company: i.company, companyId: i.companyId ?? "990000001", kind: "PPD" as const, what: i.what ?? "BILL", effective: day, odfi: F8,
    entries: [{ code: i.code ?? 27, routing: x.cfg.routing, account, amount: i.amount, id: `W${++fileNo}`, name: "NELL STOP", trace: F8 + String(fileNo).padStart(7, "0"), ...(i.returns ? { returns: i.returns } : {}) }],
  })) });
}
const received = async (x: Bank, content: string): Promise<string[]> => {
  const r = await ok<{ file: number }>(x, "office", "ach.receive", { content });
  return (await many<{ result: string }>(x.pool, "select result from ach_item where file = $1 order by n", [r.file])).map((z) => z.result);
};

test("review 1: a fee given back comes out of the line of the books where it was booked", async () => {
  const x = await bank("wirer1", "bank", "2026-10-01");
  try {
    const who = await customer(x, "Fee Back"), acct = await open(x, who, "checking", 500_000);
    const card = await cardOf(x, acct);
    const cards = await balanceOfGl(x, GL.inCards), accountFees = await balanceOfGl(x, GL.inAccountFees);
    await atm(x, card);
    const fee = (await one<{ id: number }>(x.pool, "select id from fee_taken where deposit = $1 and kind = 'atm'", [acct]))!.id;
    await ok(x, "teller", "fee.back", { fee, why: "Our mistake" });
    assert.equal(await balanceOfGl(x, GL.inCards), cards, "card income is back where it was");
    assert.equal(await balanceOfGl(x, GL.inAccountFees), accountFees, "account fee income did not move");
    await clean(x);
  } finally { await x.pool.end(); }
});

test("review 2: a cash machine fee is given back once, by fee.back or by a card case", async () => {
  const x = await bank("wirer2", "bank", "2026-10-01");
  try {
    const who = await customer(x, "Twice Back"), acct = await open(x, who, "checking", 500_000);
    const card = await cardOf(x, acct);
    const rowOf = async (auth: number): Promise<number> => (await one<{ id: number }>(x.pool, "select f.id from fee_taken f join card_auth a on a.fee_entry = f.entry where a.id = $1", [auth]))!.id;
    // Fee first given back, then the case: the case claims only the withdrawal.
    const one_ = await atm(x, card);
    await ok(x, "teller", "fee.back", { fee: await rowOf(one_), why: "Our mistake" });
    const c1 = await ok<{ dispute: string; amount: number }>(x, "teller", "card.dispute.open", { auths: [one_], why: "Not me" });
    assert.equal(c1.amount, 10_000);
    await ok(x, "office", "card.dispute.decide", { case: c1.dispute, right: true, why: "Right" });
    assert.equal(await bal(x, acct), -500_000);
    // Case first: fee.back cannot give the same fee again, while the case is open and after it.
    const card2 = (await one<{ id: string }>(x.pool, "select id from card where replaces = $1", [card]))!.id;
    await ok(x, "teller", "card.activate", { card: card2 });
    const two = await atm(x, card2), fee2 = await rowOf(two);
    const c2 = await ok<{ dispute: string; amount: number }>(x, "teller", "card.dispute.open", { auths: [two], why: "Not me" });
    assert.equal(c2.amount, 10_250);
    await refused(x, "teller", "fee.back", { fee: fee2, why: "Again" }, /card case/);
    await ok(x, "office", "card.dispute.decide", { case: c2.dispute, right: true, why: "Right" });
    await refused(x, "teller", "fee.back", { fee: fee2, why: "Again" }, /before/);
    assert.equal(await bal(x, acct), -500_000);
    await clean(x);
  } finally { await x.pool.end(); }
});

test("review 3: a bill payment that fails draws nothing from the overdraft line", async () => {
  const x = await bank("wirer3", "bank", "2026-10-01");
  try {
    const bill = await covered(x, "Bill Fails");
    const payee = (await ok<{ payee: string }>(x, "teller", "payee.add", { customer: bill.who, name: "Viktor Sorokov", address: "1 Main Street", routing: FAR, account: "555030001", type: "checking" })).payee;
    await ok(x, "teller", "plan.add", { deposit: bill.acct, payee, amount: 25_000, way: "transfer", first: "2026-10-02" });
    await ok(x, "watch", "sanctions.load", { csv: readFileSync(new URL("../../../data/pretend-sanctions.csv", import.meta.url), "utf8"), source: "test" });
    await until(x, "2026-10-03");
    assert.equal(await count(x, "select count(*) n from pay_payment where deposit = $1 and status = 'failed'", [bill.acct]), 1);
    assert.equal(await linePrincipal(x, bill.line), 0);
    assert.equal(await bal(x, bill.acct), -10_000);
    await clean(x);
  } finally { await x.pool.end(); }
});

test("review 4: the line is drawn only when the payment is made: not for a check that waits, a card hold, or a transfer that comes back", async () => {
  const x = await bank("wirer4", "bank", "2026-10-01");
  try {
    // A business list: the check is not on it, so it waits, and then goes back.
    const firm = await covered(x, "List Firm");
    await ok(x, "teller", "match.file", { deposit: firm.acct, items: [{ number: "1", amount: 100, payee: "Alder Bakery" }] });
    await ok(x, "office", "check.file", { content: `CHECKFILE 1 2026-10-01\n7777|${firm.number}|25000|Alder Bakery|2026-10-01\n` });
    assert.equal(await linePrincipal(x, firm.line), 0, "nothing drawn while the check waits");
    const item = (await one<{ id: number }>(x.pool, "select id from on_us where check_no = '7777'"))!.id;
    await ok(x, "office", "check.decide", { item, pay: false });
    assert.equal(await linePrincipal(x, firm.line), 0);
    assert.equal(await bal(x, firm.acct), -10_000);
    // A card hold draws nothing. The line is drawn when the payment posts.
    const card = await covered(x, "Hold Covered"), k = await cardOf(x, card.acct);
    const h = await ok<{ yes: boolean; auth: number }>(x, "teller", "card.pretend", { card: k, kind: "shop", merchant: "Alder Bakery", amount: 25_000, hold: true });
    assert.equal(h.yes, true);
    assert.equal(await linePrincipal(x, card.line), 0, "a hold is not a payment yet");
    // The same room of the line cannot be promised twice.
    const again = await ok<{ yes: boolean }>(x, "teller", "card.pretend", { card: k, kind: "online", merchant: "Alder Shop", amount: 290_000, hold: true });
    assert.equal(again.yes, false);
    await ok(x, "office", "card.final", { auth: h.auth, final: 25_000 });
    assert.equal(await linePrincipal(x, card.line), 15_000);
    assert.equal(await bal(x, card.acct), 0);
    // A repeat payment that the line covered comes back: the line gets its money back.
    const rep = await covered(x, "Back Covered");
    await ok(x, "teller", "repeat.add", { deposit: rep.acct, name: "Larkspur Rentals", routing: FAR, account: "555030002", type: "checking", amount: 25_000, every: "week", first: "2026-10-01", consentWay: "paper", consent: "Signed form" });
    await ok(x, "boss", "day.close", { day: "2026-10-01" });
    assert.equal(await linePrincipal(x, rep.line), 15_000);
    const t = (await one<{ trace: string }>(x.pool, "select trace from transfer where deposit = $1", [rep.acct]))!;
    await received(x, achFile(x, "2026-10-02", rep.number, [{ company: "Larkspur", amount: 25_000, code: 21, returns: { reason: "R03", trace: t.trace } }]));
    assert.ok((await linePrincipal(x, rep.line)) <= 20, "the draw is paid back (a few cents of one night's interest come first)");
    assert.equal(await bal(x, rep.acct), -10_000);
    await clean(x);
  } finally { await x.pool.end(); }
});

test("review 5: a card payment that came without a yes uses the line first; a fee only with the customer's yes", async () => {
  const x = await bank("wirer5", "bank", "2026-10-01");
  try {
    await overdraftFeeRow(x);
    const a = await covered(x, "Forced Covered"), k = await cardOf(x, a.acct);
    await ok(x, "teller", "overdraft.consent", { deposit: a.acct, yes: true, way: "window" });
    await ok(x, "office", "card.present", { card: k, kind: "shop", merchant: "Alder Bakery", amount: 25_000 });
    assert.equal(await linePrincipal(x, a.line), 15_000);
    assert.equal(await bal(x, a.acct), 0);
    assert.equal(await feeRows(x, a.acct, "overdraft"), 0);
    // No line, with the yes: one fee. No line, no yes: no fee.
    const yes = await open(x, await customer(x, "Forced Yes"), "checking", 1_000), no = await open(x, await customer(x, "Forced No"), "checking", 1_000);
    await ok(x, "teller", "overdraft.consent", { deposit: yes, yes: true, way: "window" });
    for (const d of [yes, no]) await ok(x, "office", "card.present", { card: await cardOf(x, d), kind: "shop", merchant: "Alder Bakery", amount: 5_000 });
    assert.equal(await feeRows(x, yes, "overdraft"), 1);
    assert.equal(await feeRows(x, no, "overdraft"), 0);
    await clean(x);
  } finally { await x.pool.end(); }
});

test("review 6: one item is the payment's own id: two withdrawals, two checks with one number and two stops each cost a fee", async () => {
  const x = await bank("wirer6", "bank", "2026-10-01");
  try {
    const who = await customer(x, "Many Items"), acct = await open(x, who, "checking", 2_000_000), card = await cardOf(x, acct);
    await atm(x, card); await atm(x, card);
    assert.equal(await feeRows(x, acct, "atm"), 2);
    assert.equal(await count(x, "select coalesce(sum(fee), 0)::bigint n from card_auth where deposit = $1", [acct]), 500);
    for (let i = 0; i < 2; i++) await ok(x, "teller", "stop.add", { deposit: acct, kind: "ach", company: "Same Company", amount: 5_000, reason: "Stop it", written: true });
    assert.equal(await feeRows(x, acct, "stop"), 2);
    for (const amount of [1_000, 2_000]) {
      const dep = await ok<{ check: number }>(x, "teller", "check.in", { deposit: acct, amount, kind: "other", number: "100" });
      await x.pool.query("update check_item set state = 'sent', sent_day = day where id = $1", [dep.check]);
      await ok(x, "office", "check.return", { check: dep.check, reason: "No money" });
    }
    assert.equal(await feeRows(x, acct, "returned"), 2);
  } finally { await x.pool.end(); }
});

test("review 7: a stop on one payment is used up by it; a stop on a company has no end until it is taken back", async () => {
  const x = await bank("wirer7", "bank", "2026-10-01");
  try {
    const who = await customer(x, "Nell Stop"), acct = await open(x, who, "checking", 100_000), no = await number(x, acct);
    await ok(x, "teller", "stop.add", { deposit: acct, kind: "ach", company: "Alder Gym", amount: 5_000, reason: "Stop one", written: true });
    const all = (await ok<{ stop: number }>(x, "teller", "stop.add", { deposit: acct, kind: "ach", company: "Prairie Power", reason: "Permission taken back", written: true })).stop;
    assert.deepEqual(await received(x, achFile(x, "2026-10-01", no, [{ company: "Alder Gym", amount: 5_000 }])), ["R08"]);
    // The company tries the same payment again: it is still stopped (official comment 10(c)-1). The next month's payment is not.
    assert.deepEqual(await received(x, achFile(x, "2026-10-01", no, [{ company: "Alder Gym", amount: 5_000, what: "RETRY PYMT" }])), ["R08"]);
    assert.deepEqual(await received(x, achFile(x, "2026-10-01", no, [{ company: "Alder Gym", amount: 5_000 }])), ["posted"]);
    assert.equal((await one<{ end: string }>(x.pool, "select end_day::text \"end\" from check_stop where id = $1", [all]))!.end, "9999-12-31");
    assert.deepEqual(await received(x, achFile(x, "2026-10-01", no, [{ company: "Prairie Power", amount: 7_000 }])), ["R07"]);
    await ok(x, "teller", "stop.cancel", { stop: all });
    assert.deepEqual(await received(x, achFile(x, "2026-10-01", no, [{ company: "Prairie Power", amount: 7_000 }])), ["posted"]);
    await clean(x);
  } finally { await x.pool.end(); }
});

test("review 8: a long company name is compared after the same 16 letters that the file keeps, or by the company's id", async () => {
  const x = await bank("wirer8", "bank", "2026-10-01");
  try {
    const who = await customer(x, "Long Name"), acct = await open(x, who, "checking", 100_000), no = await number(x, acct);
    await ok(x, "teller", "stop.add", { deposit: acct, kind: "ach", company: "Vista Verde Utility", reason: "Stop", written: true });
    await ok(x, "teller", "stop.add", { deposit: acct, kind: "ach", company: "Old Name Gym", companyId: "990000077", reason: "Stop", written: true });
    assert.deepEqual(await received(x, achFile(x, "2026-10-01", no, [{ company: "Vista Verde Utility", amount: 5_000 }, { company: "New Name Gym", companyId: "990000077", amount: 6_000 }])), ["R07", "R07"]);
    await clean(x);
  } finally { await x.pool.end(); }
});

test("review 10: a report of a past quarter does not move when somebody overdraws later", async () => {
  for (const kind of ["bank", "cu"] as const) {
    const x = await bank(`wirer10_${kind}`, kind, "2026-09-29");
    try {
      const who = await customer(x, "Late Overdraw"), other = await customer(x, "Zero Balance");
      if (kind === "cu") for (const c of [who, other]) await open(x, c, "share", 500); // a member first
      const acct = await open(x, who, "checking", 1_000), empty = await open(x, other, "checking", 500);
      const card = await cardOf(x, acct);
      await ok(x, "teller", "cash.out", { deposit: empty, amount: 500 });
      await until(x, "2026-10-01");
      const day = await dayOf(x), form = formFor(kind);
      const read = async (): Promise<[string, number | null][]> => (await buildReport(x.pool, x, day, form, "2026-09-30")).lines.map((l) => [l.code, l.value]);
      const before = await read();
      // An account that was emptied is still a deposit account.
      if (form === "051") assert.equal(before.find(([c]) => c === "RCON F050")?.[1], 2, "both accounts are counted");
      await ok(x, "office", "card.present", { card, kind: "shop", merchant: "Alder Bakery", amount: 50_000 });
      assert.deepEqual(await read(), before);
    } finally { await x.pool.end(); }
  }
});

test("smaller 1: a stop by voice counts at once and ends after 14 days without the written confirmation that the bank asked for", async () => {
  const x = await bank("wires1", "bank", "2026-10-01");
  try {
    const who = await customer(x, "Voice Stop"), acct = await open(x, who, "checking", 100_000), no = await number(x, acct);
    type Stop = { stop: number; end: string; sureFrom: string };
    const oral = await ok<Stop>(x, "teller", "stop.add", { deposit: acct, kind: "ach", company: "Alder Gym", reason: "Phone call", written: false });
    const kept = await ok<Stop>(x, "teller", "stop.add", { deposit: acct, kind: "ach", company: "Prairie Power", reason: "Phone call", written: false });
    assert.equal(oral.end, "2026-10-15");
    // Smaller 2: the customer can count on the stop for payments three business days from now or later.
    assert.equal(oral.sureFrom, "2026-10-06");
    assert.equal(await count(x, "select count(*) n from letter where about = $1 and body like '%2026-10-15%'", [`stop-${oral.stop}`]), 1, "told about the confirmation");
    assert.deepEqual(await received(x, achFile(x, "2026-10-01", no, [{ company: "Alder Gym", amount: 5_000 }])), ["R07"]);
    await ok(x, "teller", "stop.confirm", { stop: kept.stop });
    await x.pool.query("update bank_day set day = '2026-10-16'");
    assert.deepEqual(await received(x, achFile(x, "2026-10-16", no, [{ company: "Alder Gym", amount: 5_000 }, { company: "Prairie Power", amount: 6_000 }])), ["posted", "R07"]);
    await refused(x, "teller", "stop.add", { deposit: acct, kind: "check", check: "9", reason: "Phone", written: false }, /written/);
  } finally { await x.pool.end(); }
});

test("smaller 3 and 4: the reserve takes the promised percent of our part only, and a trust account's free fees are one named list", async () => {
  const x = await bank("wires3", "bank", "2026-10-01");
  try {
    const who = await customer(x, "Shared Farm", "business"), acct = await open(x, who, "checking", 100_000);
    const l = (await ok<{ loan: string }>(x, "lender", "loan.ask", { customer: who, purpose: "Farm", amount: 1_000_000, rate: "6", count: 60, dueDay: 1 })).loan;
    await ok(x, "lender", "loan.guarantee", { loan: l, program: "fsa", percent: "90", number: "FSA-TEST-2" });
    await ok(x, "boss", "loan.decide", { loan: l, yes: true });
    await papersDone(x, l); await ok(x, "lender", "loan.fund", { loan: l, to: acct });
    await x.pool.query("update loan set weights = '[60, 40]' where id = $1", [l]);
    assert.equal(await guaranteed(x.pool), 540_000);
    const fees: Record<string, unknown> = await import("../src/fees.ts");
    assert.deepEqual([...(fees["TRUST_FREE"] as Set<string>)].sort(), Object.keys(fees["FEE_NAMES"] as object).sort());
  } finally { await x.pool.end(); }
});

test("smaller 5: the protected amount is the real one: the benefit money of the last two months", async () => {
  const x = await bank("wires5", "bank", "2026-10-01");
  try {
    const who = await customer(x, "Benefit Person"), acct = await open(x, who, "checking", 5_000);
    // A government office marks its benefit batches with 2 in the batch header.
    const paid = achFile(x, "2026-10-01", await number(x, acct), [{ company: "SSA", what: "XXSOC SEC", amount: 160_000, code: 22 }]);
    await ok(x, "office", "ach.receive", { content: paid.split("\n").map((l) => (l.startsWith("5") ? `${l.slice(0, 78)}2${l.slice(79)}` : l)).join("\n") });
    await ok(x, "boss", "day.close", { day: "2026-10-01" }); // the look back ends the day before
    const dep = (await one<DepositRow>(x.pool, `${DEPOSIT} where d.id = $1`, [acct]))!;
    assert.equal(await inside(x, (c) => protectedOf(c, dep)), 160_000);
  } finally { await x.pool.end(); }
});
