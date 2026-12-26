import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import type { FastifyInstance } from "fastify";
import { addBusinessDays, addMonths, isBusinessDay, routing, ruleOn, RULES, writeAch } from "@cb/engine";
import { many, one, tx } from "../src/db.ts";
import type { Bank } from "../src/db.ts";
import { buildServer } from "../src/server.ts";
import { sha256 } from "../src/secrets.ts";
import { addPayeeFor, newWireFor, payBillFor, sendInstantFor, stopPaymentFor, stopPlanFor } from "../src/areas/payments/actions.ts";
import { act, answer, bal, bank, clean, customer, dayOf, ok, open, refused, until } from "./helpers.ts";

const FAR = routing("99000099");
let b: Bank, app: FastifyInstance, ann = "", bob = "", acct = "", bobAcct = "", annNumber = "";
const session = async (staff: string): Promise<string> => { const t = randomUUID(); await b.pool.query("insert into session (token_hash, staff, expires) values ($1, $2, now() + interval '5 minutes')", [sha256(t), staff]); return `cb_pay=${t}`; };
const wireOf = (id: string) => one<Record<string, unknown>>(b.pool, "select * from pay_wire where id = $1", [id]);
const instOf = (id: string) => one<Record<string, unknown>>(b.pool, "select * from pay_instant where id = $1", [id]);
const payOf = (id: string) => one<Record<string, unknown>>(b.pool, "select * from pay_payment where id = $1", [id]);
const openTasks = async (about: string): Promise<number> => (await one<{ n: number }>(b.pool, "select count(*) n from task where area = 'payments' and about = $1 and done is null", [about]))!.n;

before(async () => {
  b = await bank("pay", "bank", "2026-10-05");
  ann = await customer(b, "Ann Farrow", "person", { phone: "303-555-0100", address: "12 Main Street, Vista Verde" });
  bob = await customer(b, "Bob Jessup", "person", { phone: "303-555-0101", address: "14 Main Street, Vista Verde" });
  await b.pool.query("update customer set since = '2026-08-01' where id = any($1::text[])", [[ann, bob]]);
  acct = await open(b, ann, "checking", 50_000_000); bobAcct = await open(b, bob, "checking", 50_000_000);
  annNumber = (await one<{ number: string }>(b.pool, "select number from deposit where id = $1", [acct]))!.number;
  app = buildServer(new Map([["pay", b]]), { web: "/nowhere" });
});
after(async () => { await app.close(); await clean(b); await b.pool.end(); });

test("wire record limits come from the law (read December 26, 2026)", () => {
  assert.equal(ruleOn(RULES, "wire-record", "bank", "2026-10-05")?.value, "300000");
  assert.equal(ruleOn(RULES, "wire-record", "bank", "2026-10-05")?.cite, "31 CFR 1020.410(a)");
  assert.equal(ruleOn(RULES, "wire-keep", "bank", "2026-10-05")?.value, "5");
  assert.equal(ruleOn(RULES, "wire-keep", "bank", "2026-10-05")?.cite, "31 CFR 1010.430(d)");
});

test("a wire: form, call-back check, fee, draft pacs.008, and sent money cannot be taken back", async () => {
  await refused(b, "teller", "wire.new", { deposit: acct, sender: "Ann Farrow", receiver: "Bo Farrow", bank: "Other Bank", routing: FAR, account: "5550001", amount: 100_000, reason: "Rent", abroad: true }, /12 CFR 1005 subpart B/);
  await refused(b, "teller", "wire.new", { deposit: acct, sender: "Ann Farrow", receiver: "Red Mesa Arms", bank: "Other Bank", routing: FAR, account: "5550001", amount: 100_000, reason: "Rent" }, /blocked list/);
  await assert.rejects(act(b, "teller", "wire.new", { deposit: acct, sender: "Ann Farrow", receiver: "Bo Farrow", bank: "Other Bank", routing: "123456789", account: "5550001", amount: 100_000, reason: "Rent" }), /routing/);
  const made = await ok<{ wire: string; fee: number; record: boolean; keepUntil: string | null }>(b, "teller", "wire.new", { deposit: acct, sender: "Ann Farrow", receiver: "Bo Farrow", bank: "Other Bank", routing: FAR, account: "5550001", amount: 100_000, reason: "Rent" });
  assert.equal(made.wire, "W-0001"); assert.equal(made.fee, 2500); assert.equal(made.record, false); assert.equal(made.keepUntil, null);
  assert.equal((await wireOf(made.wire))!.status, "callback"); assert.equal(await openTasks(made.wire), 1);
  await refused(b, "teller", "wire.send", { wire: made.wire }, /call-back check first/);
  await refused(b, "lender", "wire.callback", { wire: made.wire, calledBy: "Ann Farrow", number: "303-555-9999" }, /not on file/);
  await ok(b, "lender", "wire.callback", { wire: made.wire, calledBy: "Ann Farrow", number: "3035550100" });
  assert.equal((await wireOf(made.wire))!.status, "ready"); assert.equal(await openTasks(made.wire), 1);
  const beforeBal = await bal(b, acct), beforeFed = await bal(b, "1005"), beforeFees = await bal(b, "4110");
  const sent = await ok<{ entry: number; fee: number; effective: string }>(b, "teller", "wire.send", { wire: made.wire });
  assert.equal(sent.effective, "2026-10-05"); assert.equal(sent.fee, 2500);
  assert.equal(await bal(b, acct), beforeBal + 100_000 + 2500);
  assert.equal(await bal(b, "1005"), beforeFed - 100_000);
  assert.equal(await bal(b, "4110"), beforeFees - 2500);
  const w = (await wireOf(made.wire))!;
  assert.equal(w.status, "sent"); assert.equal(w.called_by, "Ann Farrow"); assert.equal(w.called_number, "303-555-0100");
  assert.equal(w.sender_address, "12 Main Street, Vista Verde"); assert.equal(w.sanctions, "No match on the pretend list.");
  assert.match(String(w.pacs), /<Document xmlns="urn:iso:std:iso:20022:tech:xsd:pacs\.008\.001\.08">/);
  assert.match(String(w.pacs), /DRAFT/); assert.match(String(w.pacs), /Bo Farrow/); assert.match(String(w.pacs), /1000\.00/);
  assert.match(String(w.pacs), /<IntrBkSttlmDt>2026-10-05<\/IntrBkSttlmDt>/);
  await refused(b, "teller", "wire.send", { wire: made.wire }, /cannot be taken back/);
  assert.equal(await openTasks(made.wire), 0);
});

test("a wire of $3,000 or more keeps a record for 5 years; one cent less does not", async () => {
  const at = await ok<{ wire: string; record: boolean; keepUntil: string | null }>(b, "teller", "wire.new", { deposit: acct, sender: "Ann Farrow", receiver: "Bo Farrow", bank: "Other Bank", routing: FAR, account: "5550001", amount: 300_000, reason: "Equipment" });
  assert.equal(at.record, true); assert.equal(at.keepUntil, addMonths("2026-10-05", 60));
  const under = await ok<{ wire: string; record: boolean; keepUntil: string | null }>(b, "teller", "wire.new", { deposit: acct, sender: "Ann Farrow", receiver: "Bo Farrow", bank: "Other Bank", routing: FAR, account: "5550001", amount: 299_999, reason: "Equipment" });
  assert.equal(under.record, false); assert.equal(under.keepUntil, null);
  const row = await wireOf(at.wire);
  assert.equal(row!.record, true); assert.equal(row!.keep_until, "2031-10-05"); assert.equal(row!.sender, "Ann Farrow"); assert.equal(row!.receiver, "Bo Farrow"); assert.equal(row!.bank, "Other Bank");
});

test("a wire above the teller limit waits for a second person", async () => {
  const made = await ok<{ wire: string }>(b, "teller", "wire.new", { deposit: acct, sender: "Ann Farrow", receiver: "Bo Farrow", bank: "Other Bank", routing: FAR, account: "5550001", amount: 600_000, reason: "Roof" });
  await ok(b, "lender", "wire.callback", { wire: made.wire, calledBy: "Ann Farrow", number: "303-555-0100" });
  const balBefore = await bal(b, acct), o = await act(b, "teller", "wire.send", { wire: made.wire });
  assert.equal(o.status, "waiting"); assert.match(o.why ?? "", /second person/);
  assert.equal((await wireOf(made.wire))!.status, "ready"); assert.equal(await bal(b, acct), balBefore);
  const yes = await answer(b, "boss2", o.key, true); assert.equal(yes.status, "done", yes.error ?? "");
  assert.equal((await wireOf(made.wire))!.status, "sent"); assert.equal(await bal(b, acct), balBefore + 600_000 + 2500);
});

test("a wire after the cut-off goes on the next business day", async () => {
  const made = await ok<{ wire: string }>(b, "teller", "wire.new", { deposit: acct, sender: "Ann Farrow", receiver: "Bo Farrow", bank: "Other Bank", routing: FAR, account: "5550001", amount: 10_000, reason: "Books", afterCutoff: true });
  await ok(b, "lender", "wire.callback", { wire: made.wire, calledBy: "Ann Farrow", number: "303-555-0100" });
  const sent = await ok<{ effective: string }>(b, "teller", "wire.send", { wire: made.wire });
  assert.equal(sent.effective, "2026-10-06");
});

test("incoming wires go to the account or wait as unclear; an unclear wire goes back", async () => {
  const beforeBal = await bal(b, acct), beforeFed = await bal(b, "1005");
  const got = await ok<{ wire: string; to: string; unclear: string | null }>(b, "boss", "wire.receive", { account: annNumber, receiver: "Ann Farrow", sender: "Cy Farrow", bank: "Other Bank", routing: FAR, amount: 50_000, reason: "Sale" });
  assert.equal(got.to, acct); assert.equal(got.unclear, null);
  assert.equal(await bal(b, acct), beforeBal - 50_000); assert.equal(await bal(b, "1005"), beforeFed + 50_000);
  const unclear = await ok<{ wire: string; to: string; unclear: string }>(b, "boss", "wire.receive", { account: "9999999999", receiver: "No One", sender: "Cy Farrow", bank: "Other Bank", routing: FAR, amount: 60_000, reason: "Wrong number" });
  assert.equal(unclear.to, "unclear"); assert.equal(unclear.unclear, "UW-0001");
  assert.equal(await bal(b, acct), beforeBal - 50_000); assert.equal(await bal(b, "UW-0001"), -60_000); assert.equal(await bal(b, "1005"), beforeFed + 110_000);
  assert.equal(await openTasks(unclear.wire), 1);
  await assert.rejects(act(b, "teller", "wire.sendBack", { wire: unclear.wire, why: "Nope" }), /does not include/);
  const back = await ok<{ entry: number }>(b, "boss", "wire.sendBack", { wire: unclear.wire, why: "No such account" });
  assert.ok(back.entry); assert.equal(await bal(b, "UW-0001"), 0); assert.equal(await bal(b, "1005"), beforeFed + 50_000);
  assert.equal((await wireOf(unclear.wire))!.status, "sentback"); assert.equal(await openTasks(unclear.wire), 0);
  await refused(b, "boss", "wire.sendBack", { wire: unclear.wire, why: "Again" }, /Only an unclear/);
  await refused(b, "boss", "wire.receive", { account: annNumber, receiver: "Ann Farrow", sender: "Frostglass Shipping", bank: "Other Bank", routing: FAR, amount: 1_000, reason: "Test" }, /blocked list/);
  const big = await ok<{ wire: string; record: boolean; keepUntil: string }>(b, "boss", "wire.receive", { account: annNumber, receiver: "Ann Farrow", sender: "Cy Farrow", bank: "Other Bank", routing: FAR, amount: 300_000, reason: "Land" });
  assert.equal(big.record, true); assert.equal(big.keepUntil, addMonths("2026-10-05", 60));
});

test("instant receive first: yes puts money in at once with no hold; no means no", async () => {
  const beforeBal = await bal(b, acct), beforeFed = await bal(b, "1005");
  const req = await ok<{ instant: string; due: string }>(b, "boss", "instant.receive", { account: annNumber, name: "Cy Farrow", bank: "Other Bank", routing: FAR, amount: 25_000 });
  assert.equal(req.instant, "I-0001"); assert.equal(req.due, "2026-10-05"); assert.equal((await instOf(req.instant))!.status, "asked"); assert.equal(await openTasks(req.instant), 1);
  assert.equal(await bal(b, acct), beforeBal, "no money moves until we answer");
  await ok(b, "boss", "instant.answer", { instant: req.instant, yes: true });
  assert.equal((await instOf(req.instant))!.status, "received");
  assert.equal(await bal(b, acct), beforeBal - 25_000); assert.equal(await bal(b, "1005"), beforeFed + 25_000);
  assert.equal((await one<{ n: number }>(b.pool, "select count(*) n from hold where deposit = $1", [acct]))!.n, 0, "money is free at once");
  await refused(b, "boss", "instant.answer", { instant: req.instant, yes: false }, /already/);
  await refused(b, "boss", "instant.receive", { account: "9999999999", name: "Cy Farrow", bank: "Other Bank", routing: FAR, amount: 1_000 }, /no open checking/);
  const no = await ok<{ instant: string }>(b, "boss", "instant.receive", { account: annNumber, name: "Cy Farrow", bank: "Other Bank", routing: FAR, amount: 9_000 });
  const bal2 = await bal(b, acct), fed2 = await bal(b, "1005");
  await ok(b, "boss", "instant.answer", { instant: no.instant, yes: false });
  assert.equal((await instOf(no.instant))!.status, "refused"); assert.equal(await bal(b, acct), bal2); assert.equal(await bal(b, "1005"), fed2);
});

test("instant send: fraud warning, limits for each payment and day, and a reply of no moves no money", async () => {
  const send = (amount: number, more: object = {}) => ({ deposit: bobAcct, name: "Cy Farrow", bank: "Other Bank", routing: FAR, account: "5550001", amount, fraudOk: true, reply: "yes", ...more });
  await refused(b, "teller", "instant.send", send(10_000, { fraudOk: false }), /fraud warning/);
  await refused(b, "teller", "instant.send", send(1_000_001), /at most \$10,000/);
  const beforeBal = await bal(b, bobAcct), beforeFed = await bal(b, "1005");
  const declined = await ok<{ instant: string; status: string; entry: number | null }>(b, "teller", "instant.send", send(500_000, { reply: "no" }));
  assert.equal(declined.status, "declined"); assert.equal(declined.entry, null); assert.equal(await bal(b, bobAcct), beforeBal); assert.equal(await bal(b, "1005"), beforeFed);
  const one = await ok<{ status: string; entry: number }>(b, "teller", "instant.send", send(1_000_000));
  assert.equal(one.status, "sent"); assert.ok(one.entry); assert.equal(await bal(b, bobAcct), beforeBal + 1_000_000); assert.equal(await bal(b, "1005"), beforeFed - 1_000_000);
  await ok(b, "teller", "instant.send", send(1_000_000));
  await ok(b, "teller", "instant.send", send(500_000));
  await refused(b, "teller", "instant.send", send(1), /daily limit/);
});

test("instant send with no answer is not sure, and a request to give back can bring the money back", async () => {
  const beforeBal = await bal(b, acct), beforeFed = await bal(b, "1005");
  const r = await ok<{ instant: string; status: string }>(b, "teller", "instant.send", { deposit: acct, name: "Cy Farrow", bank: "Other Bank", routing: FAR, account: "5550001", amount: 10_000, fraudOk: true, reply: "none" });
  assert.equal(r.status, "notsure"); assert.equal(await bal(b, acct), beforeBal + 10_000); assert.equal(await bal(b, "1005"), beforeFed - 10_000); assert.equal(await openTasks(r.instant), 1);
  await ok(b, "boss", "instant.recall", { instant: r.instant, returned: true });
  assert.equal((await instOf(r.instant))!.status, "returned"); assert.equal(await bal(b, acct), beforeBal); assert.equal(await bal(b, "1005"), beforeFed); assert.equal(await openTasks(r.instant), 0);
  await refused(b, "boss", "instant.recall", { instant: r.instant, returned: true }, /no answer/);
  const s = await ok<{ instant: string; status: string }>(b, "teller", "instant.send", { deposit: acct, name: "Cy Farrow", bank: "Other Bank", routing: FAR, account: "5550001", amount: 10_000, fraudOk: true, reply: "none" });
  const midBal = await bal(b, acct);
  await ok(b, "boss", "instant.recall", { instant: s.instant, returned: false });
  assert.equal((await instOf(s.instant))!.status, "settled"); assert.equal(await bal(b, acct), midBal); assert.equal(await openTasks(s.instant), 0);
  await assert.rejects(act(b, "teller", "instant.recall", { instant: s.instant, returned: true }), /does not include/);
});

test("an instant request with no answer expires when the day closes; night and day both work", async () => {
  const late = await ok<{ instant: string }>(b, "boss", "instant.receive", { account: annNumber, name: "Cy Farrow", bank: "Other Bank", routing: FAR, amount: 5_000 });
  await ok(b, "boss", "day.close", { day: "2026-10-05" });
  assert.equal((await instOf(late.instant))!.status, "expired"); assert.equal(await openTasks(late.instant), 0);
  await refused(b, "boss", "instant.answer", { instant: late.instant, yes: true }, /expired/);
  await until(b, "2026-10-10"); // Saturday
  const sat = await ok<{ instant: string }>(b, "boss", "instant.receive", { account: annNumber, name: "Cy Farrow", bank: "Other Bank", routing: FAR, amount: 7_000 });
  await ok(b, "boss", "instant.answer", { instant: sat.instant, yes: true });
  const e1 = (await one<{ id: number }>(b.pool, "select entry id from pay_instant where id = $1", [sat.instant]))!.id;
  assert.equal((await one<{ day: string }>(b.pool, "select day from entry where id = $1", [e1]))!.day, "2026-10-10", "works on a Saturday");
  await ok(b, "boss", "day.close", { day: "2026-10-10" });
  assert.equal(await dayOf(b), "2026-10-11");
  const sun = await ok<{ instant: string }>(b, "boss", "instant.receive", { account: annNumber, name: "Cy Farrow", bank: "Other Bank", routing: FAR, amount: 3_000 });
  await ok(b, "boss", "instant.answer", { instant: sun.instant, yes: true });
  const e2 = (await one<{ id: number }>(b.pool, "select entry id from pay_instant where id = $1", [sun.instant]))!.id;
  assert.equal((await one<{ day: string }>(b.pool, "select day from entry where id = $1", [e2]))!.day, "2026-10-11", "after the day close, it counts for the next bank day");
});

test("bill pay: payees with a pretend name check, then transfer, instant payment, and bank check in the mail", async () => {
  await assert.rejects(act(b, "teller", "payee.add", { customer: ann, name: "Vista Verde Water", address: "1 Water Lane", routing: "123456789", account: "1234567" }), /routing/);
  const payee = await ok<{ payee: string; check: string }>(b, "teller", "payee.add", { customer: ann, name: "Vista Verde Water", address: "1 Water Lane", routing: FAR, account: "1234567" });
  assert.equal(payee.payee, "P-0001"); assert.match(payee.check, /pretend/);
  // By transfer.
  const beforeBal = await bal(b, acct), beforeOut = await bal(b, "2300");
  const t = await ok<{ payment: string; status: string; transfer: number; entry: number }>(b, "teller", "payment.send", { deposit: acct, payee: payee.payee, amount: 12_000, way: "transfer" });
  assert.equal(t.status, "sent"); assert.equal(await bal(b, acct), beforeBal + 12_000); assert.equal(await bal(b, "2300"), beforeOut - 12_000);
  assert.equal((await payOf(t.payment))!.transfer, t.transfer);
  // By instant payment.
  const beforeFed = await bal(b, "1005"), bal2 = await bal(b, acct);
  const i = await ok<{ payment: string; instant: string; entry: number }>(b, "teller", "payment.send", { deposit: acct, payee: payee.payee, amount: 8_000, way: "instant", afterCutoff: true, fraudOk: true });
  assert.equal(await bal(b, acct), bal2 + 8_000); assert.equal(await bal(b, "1005"), beforeFed - 8_000, "instant has no cut-off and settles in the Fed account at once");
  assert.equal((await instOf(i.instant))!.status, "sent"); assert.equal((await payOf(i.payment))!.instant, i.instant);
  // By pretend bank check in the mail.
  const beforeChecks = await bal(b, "2310"), bal3 = await bal(b, acct), fed3 = await bal(b, "1005");
  const c = await ok<{ payment: string; checkNo: string; entry: number }>(b, "teller", "payment.send", { deposit: acct, payee: payee.payee, amount: 5_000, way: "check" });
  assert.equal(await bal(b, acct), bal3 + 5_000); assert.equal(await bal(b, "2310"), beforeChecks - 5_000); assert.equal(await bal(b, "1005"), fed3, "a check does not leave the Fed account yet");
  assert.match(String(c.checkNo), /^\d+$/);
  const row = await payOf(c.payment);
  assert.equal(row!.check_no, c.checkNo); assert.match(String(row!.check_text), /PRETEND/); assert.match(String(row!.check_text), /Vista Verde Water/);
  // Limits for each payment and each day.
  await refused(b, "teller", "payment.send", { deposit: bobAcct, payee: payee.payee, amount: 1_000, way: "transfer" }, /not this customer's/);
  const bobPayee = await ok<{ payee: string }>(b, "teller", "payee.add", { customer: bob, name: "Prairie Power", address: "2 Power Road", routing: FAR, account: "7654321" });
  await refused(b, "teller", "payment.send", { deposit: bobAcct, payee: bobPayee.payee, amount: 1_000_001, way: "transfer" }, /at most \$10,000/);
  await ok(b, "teller", "payment.send", { deposit: bobAcct, payee: bobPayee.payee, amount: 1_000_000, way: "transfer" });
  await ok(b, "teller", "payment.send", { deposit: bobAcct, payee: bobPayee.payee, amount: 1_000_000, way: "check" });
  await ok(b, "teller", "payment.send", { deposit: bobAcct, payee: bobPayee.payee, amount: 500_000, way: "check" });
  await refused(b, "teller", "payment.send", { deposit: bobAcct, payee: bobPayee.payee, amount: 1, way: "transfer" }, /daily limit/);
  // The transfer goes out at night. Sunday 2026-10-11 and the Columbus Day holiday (10-12) are not business days.
  await until(b, "2026-10-13");
  assert.equal(await bal(b, "2300"), beforeOut - 12_000 - 1_000_000, "the waiting bill transfer is still on its way");
  assert.equal((await one<{ status: string }>(b.pool, "select status from transfer where id = $1", [t.transfer]))!.status, "waiting", "no file goes on Sunday or the holiday");
  await until(b, "2026-10-14");
  const tr = await one<{ status: string; effective: string }>(b.pool, "select status, effective from transfer where id = $1", [t.transfer]);
  assert.equal(tr!.status, "sent"); assert.equal(tr!.effective, "2026-10-14", "the holiday was skipped");
  await until(b, "2026-10-15");
  assert.equal((await one<{ status: string }>(b.pool, "select status from transfer where id = $1", [t.transfer]))!.status, "settled");
  assert.equal(await bal(b, "2300"), beforeOut, "nothing is on its way now");
});

test("bill pay cut-off: after the cut-off it waits, can be stopped, or goes on the next business day", async () => {
  const payees = await many<{ id: string }>(b.pool, "select id from pay_payee where customer = $1", [ann]);
  const payee = payees[0]!.id;
  // Today is 2026-10-15, Thursday.
  assert.equal(await dayOf(b), "2026-10-15");
  const beforeBal = await bal(b, acct);
  const sched = await ok<{ payment: string; status: string; goDay: string }>(b, "teller", "payment.send", { deposit: acct, payee, amount: 4_000, way: "transfer", afterCutoff: true });
  assert.equal(sched.status, "scheduled"); assert.equal(sched.goDay, "2026-10-16");
  assert.equal(await bal(b, acct), beforeBal, "no money moves before the day it goes");
  await ok(b, "teller", "payment.stop", { payment: sched.payment, why: "Wrong bill" });
  assert.equal((await payOf(sched.payment))!.status, "stopped");
  await refused(b, "teller", "payment.stop", { payment: sched.payment, why: "Again" }, /stopped already/);
  // A second one goes on the next business day.
  const goes = await ok<{ payment: string; goDay: string }>(b, "teller", "payment.send", { deposit: acct, payee, amount: 6_000, way: "check", afterCutoff: true });
  assert.equal(goes.goDay, "2026-10-16");
  await ok(b, "boss", "day.close", { day: "2026-10-15" });
  assert.equal((await payOf(goes.payment))!.status, "scheduled", "it waits for its day");
  await ok(b, "boss", "day.close", { day: "2026-10-16" });
  const sent = await payOf(goes.payment);
  assert.equal(sent!.status, "sent"); assert.equal(sent!.done_day, "2026-10-16"); assert.ok(sent!.check_no);
  assert.equal((await one<{ day: string }>(b.pool, "select day from entry where id = $1", [sent!.entry]))!.day, "2026-10-16");
  await refused(b, "teller", "payment.stop", { payment: goes.payment, why: "Too late" }, /went already/);
});

test("a monthly repeat payment goes each month, a failed one does not stop the close, and a stopped one does not go", async () => {
  const payee = (await one<{ id: string }>(b.pool, "select id from pay_payee where customer = $1", [ann]))!.id;
  const plan = await ok<{ plan: string; nextDue: string }>(b, "teller", "plan.add", { deposit: acct, payee, amount: 5_000, way: "transfer", first: "2026-10-28" });
  assert.equal(plan.nextDue, "2026-10-28");
  await refused(b, "teller", "plan.add", { deposit: acct, payee, amount: 5_000, way: "transfer", first: "2026-10-01" }, /today or later/);
  // A stopped plan does not go.
  const stop = await ok<{ plan: string }>(b, "teller", "plan.add", { deposit: acct, payee, amount: 5_000, way: "check", first: "2026-11-20" });
  await ok(b, "teller", "plan.stop", { plan: stop.plan });
  await refused(b, "teller", "plan.stop", { plan: stop.plan }, /stopped already/);
  // A plan whose account has too little money fails, and the day still closes.
  const poor = await open(b, ann, "savings", 1_000);
  const fail = await ok<{ plan: string }>(b, "teller", "plan.add", { deposit: poor, payee, amount: 9_000, way: "transfer", first: "2026-10-27" });
  await until(b, "2026-10-29");
  const first = await many<{ id: string; status: string; plan: string; go_day: string; done_day: string | null }>(b.pool, "select id, status, plan, go_day, done_day from pay_payment where plan = $1 order by id", [plan.plan]);
  assert.equal(first.length, 1); assert.equal(first[0]!.status, "sent"); assert.equal(first[0]!.go_day, "2026-10-28"); assert.equal(first[0]!.done_day, "2026-10-28");
  assert.equal((await one<{ next_due: string }>(b.pool, "select next_due from pay_plan where id = $1", [plan.plan]))!.next_due, "2026-11-28");
  const failed = await many<{ id: string; status: string; why: string | null }>(b.pool, "select id, status, why from pay_payment where plan = $1", [fail.plan]);
  assert.equal(failed.length, 1); assert.equal(failed[0]!.status, "failed"); assert.match(failed[0]!.why ?? "", /Not enough money/);
  assert.equal(await openTasks(failed[0]!.id), 1);
  await until(b, "2026-11-29");
  assert.equal((await many(b.pool, "select id from pay_payment where plan = $1", [plan.plan])).length, 2, "the second monthly payment went");
  assert.equal((await many(b.pool, "select id from pay_payment where plan = $1", [stop.plan])).length, 0, "the stopped plan did not go");
});

test("exported functions take a customer id, so a customer screen can call the same work later", async () => {
  const day = await dayOf(b), ctx = (q: Parameters<Parameters<typeof tx>[1]>[0]) => ({ q, bank: b, day, staff: "teller", command: null });
  const payee = (await one<{ id: string }>(b.pool, "select id from pay_payee where customer = $1", [ann]))!.id;
  await assert.rejects(tx(b.pool, async (q) => payBillFor(ctx(q), bob, { deposit: acct, payee, amount: 1_000, way: "check", afterCutoff: false })), /not this customer's/);
  await assert.rejects(tx(b.pool, async (q) => sendInstantFor(ctx(q), bob, { deposit: acct, name: "Cy Farrow", bank: "Other Bank", routing: FAR, account: "5550001", amount: 1_000, fraudOk: true, reply: "yes" })), /not this customer's/);
  await assert.rejects(tx(b.pool, async (q) => newWireFor(ctx(q), bob, { deposit: acct, sender: "Ann Farrow", receiver: "Cy Farrow", bank: "Other Bank", routing: FAR, account: "5550001", amount: 100_000, reason: "Test", abroad: false, afterCutoff: false })), /not this customer's/);
  const made = await tx(b.pool, async (q) => payBillFor(ctx(q), ann, { deposit: acct, payee, amount: 2_000, way: "check", afterCutoff: false }));
  assert.equal(made["status"], "sent");
  const newPayee = await tx(b.pool, async (q) => addPayeeFor(ctx(q), ann, { name: "Sagebrush Cafe", address: "3 Cafe Way", routing: FAR, account: "1234500" }));
  assert.ok(newPayee.payee);
  const inst = await tx(b.pool, async (q) => sendInstantFor(ctx(q), ann, { deposit: acct, name: "Cy Farrow", bank: "Other Bank", routing: FAR, account: "5550001", amount: 2_000, fraudOk: true, reply: "yes" }));
  assert.equal(inst.status, "sent");
  const wire = await tx(b.pool, async (q) => newWireFor(ctx(q), ann, { deposit: acct, sender: "Ann Farrow", receiver: "Cy Farrow", bank: "Other Bank", routing: FAR, account: "5550001", amount: 100_000, reason: "Test", abroad: false, afterCutoff: false }));
  assert.equal((await wireOf(wire.wire))!.status, "callback");
  // A customer can stop only their own payment and repeat payment.
  const sched = await ok<{ payment: string }>(b, "teller", "payment.send", { deposit: acct, payee, amount: 3_000, way: "check", afterCutoff: true });
  const plan = await ok<{ plan: string }>(b, "teller", "plan.add", { deposit: acct, payee, amount: 3_000, way: "check", first: "2026-12-20" });
  await assert.rejects(tx(b.pool, async (q) => stopPaymentFor(ctx(q), bob, { payment: sched.payment, why: "No" })), /not this customer's/);
  await assert.rejects(tx(b.pool, async (q) => stopPlanFor(ctx(q), bob, { plan: plan.plan })), /not this customer's/);
  assert.equal((await tx(b.pool, async (q) => stopPaymentFor(ctx(q), ann, { payment: sched.payment, why: "No" }))).status, "stopped");
  assert.equal((await tx(b.pool, async (q) => stopPlanFor(ctx(q), ann, { plan: plan.plan }))).status, "stopped");
});

test("the back office sees all three in one list, with states, problems and tasks; the board and admin do not", async () => {
  const get = (p: string, cookie?: string) => app.inject({ url: `/api/pay/${p}`, headers: { host: "pay.test", ...(cookie ? { cookie } : {}) } });
  const ops = await session("boss"), watch = await session("watch"), board = await session("board"), admin = await session("admin"), teller = await session("teller");
  assert.equal((await get("payments")).statusCode, 401);
  for (const who of [board, admin]) for (const p of ["payments", "wires", "instant", "bill-pay"]) assert.equal((await get(p, who)).statusCode, 403, p);
  for (const p of ["payments", "wires", "instant", "bill-pay"]) assert.equal((await get(p, ops)).statusCode, 200, p);
  assert.equal((await get("payments", teller)).statusCode, 200);
  const list = (await get("payments", watch)).json() as { rows: { kind: string; state: string; problem: string | null; page: string }[]; tasks: { text: string }[]; problems: number };
  assert.ok(list.rows.some((r) => r.kind === "Wire"));
  assert.ok(list.rows.some((r) => r.kind === "Instant"));
  assert.ok(list.rows.some((r) => r.kind === "Bill pay"));
  assert.ok(list.rows.every((r) => r.state && r.page));
  assert.ok(list.rows.some((r) => r.problem && /call-back/.test(r.problem)), "a wire waits for its call-back");
  assert.ok(list.tasks.some((x) => /Call back|Unclear|did not go/.test(x.text)));
  assert.ok(list.problems > 0);
  const report = await get("reports/wire-records?from=2026-10-01&to=2026-10-31", watch); assert.equal(report.statusCode, 200);
  assert.match(report.body, /W-0004/); assert.doesNotMatch(report.body, /W-0002/); assert.equal((await get("reports/wire-records?from=2026-10-01&to=2026-10-31", teller)).statusCode, 403);
  // The wires page gives the limits and says the Fedwire is pretend.
  const wires = (await get("wires", ops)).json() as { cutoff: string; fee: number; recordAt: number; keepYears: number; pacs?: unknown };
  assert.equal(wires.cutoff, "16:00"); assert.equal(wires.fee, 2500); assert.equal(wires.recordAt, 300000); assert.equal(wires.keepYears, 5);
});

test("an instant payment needs enough money in our Fed account (liquidity limit)", async () => {
  const fed = await bal(b, "1005"), move = fed - 300_000;
  await ok(b, "boss", "books.journal", { memo: "Test: leave little in the Fed account", lines: [{ account: "1005", amount: -move }, { account: "5120", amount: move }] });
  assert.equal(await bal(b, "1005"), 300_000);
  await refused(b, "teller", "instant.send", { deposit: bobAcct, name: "Cy Farrow", bank: "Other Bank", routing: FAR, account: "5550001", amount: 400_000, fraudOk: true, reply: "yes" }, /Fed account/);
});

/* ---------- Fixes from the review of the payments area ---------- */

const apiGet = (p: string, cookie?: string) => app.inject({ url: `/api/pay/${p}`, headers: { host: "pay.test", ...(cookie ? { cookie } : {}) } });
const restoreFed = async (): Promise<void> => { await ok(b, "boss", "books.journal", { memo: "Restore the Fed account for the payment tests", lines: [{ account: "1005", amount: 500_000_000 }, { account: "5120", amount: -500_000_000 }] }); };
const oldCustomer = async (name: string, phone: string): Promise<string> => { const c = await customer(b, name, "person", { phone, address: "9 Test Street, Vista Verde" }); await b.pool.query("update customer set since = '2026-10-01' where id = $1", [c]); return c; };
const closeOne = async (): Promise<void> => { const d = await dayOf(b); const o = await ok<{ closed: string }>(b, "boss", "day.close", { day: d }); assert.equal(o.closed, d); };
const toBusinessDay = async (): Promise<void> => { while (!isBusinessDay(await dayOf(b))) await closeOne(); };

test("one teller cannot pass the daily limit by splitting wires, instant payments, bill pay and transfers (findings 1 and 3)", async () => {
  await until(b, "2026-12-02"); await restoreFed();
  const day = "2026-12-02";
  assert.equal(await dayOf(b), day);
  const c1 = await oldCustomer("Dana Fix", "303-555-0201"), a1 = await open(b, c1, "checking", 20_000_000);
  // A payment to a brand new payee above $500 needs a second person.
  const fresh = await ok<{ payee: string }>(b, "teller", "payee.add", { customer: c1, name: "New Payee Fix", address: "1 New Road", routing: FAR, account: "7770001" });
  const newPay = await act(b, "teller", "payment.send", { deposit: a1, payee: fresh.payee, amount: 60_000, way: "check" });
  assert.equal(newPay.status, "waiting", "a new payee above $500 needs a second person"); assert.match(newPay.why ?? "", /second person/);
  const yesNew = await answer(b, "boss2", newPay.key, true); assert.equal(yesNew.status, "done", yesNew.error ?? "");
  // An instant payment below the daily teller limit goes alone; the next one crosses the limit and waits.
  await ok(b, "teller", "instant.send", { deposit: a1, name: "Cy Farrow", bank: "Other Bank", routing: FAR, account: "5550001", amount: 400_000, fraudOk: true, reply: "yes" });
  const over = await act(b, "teller", "instant.send", { deposit: a1, name: "Cy Farrow", bank: "Other Bank", routing: FAR, account: "5550001", amount: 100_000, fraudOk: true, reply: "yes" });
  assert.equal(over.status, "waiting", "the bill payment and the instant payment count together"); assert.match(over.why ?? "", /second person/);
  const yesOver = await answer(b, "boss2", over.key, true); assert.equal(yesOver.status, "done", yesOver.error ?? "");
  // A wire sent after those two also waits.
  const w = await ok<{ wire: string }>(b, "teller", "wire.new", { deposit: a1, sender: "Dana Fix", receiver: "Cy Farrow", bank: "Other Bank", routing: FAR, account: "5550001", amount: 300_000, reason: "Books" });
  await ok(b, "lender", "wire.callback", { wire: w.wire, calledBy: "Dana Fix", number: "303-555-0201" });
  const wSend = await act(b, "teller", "wire.send", { wire: w.wire });
  assert.equal(wSend.status, "waiting", "a wire after bill pay and instant payments waits"); assert.match(wSend.why ?? "", /second person/);
  // A repeat payment for today counts in the same daily total, and one above the limit needs a second person.
  const planToday = await act(b, "teller", "plan.add", { deposit: a1, payee: fresh.payee, amount: 10_000, way: "transfer", first: day });
  assert.equal(planToday.status, "waiting", "a repeat payment for today counts in the same daily total"); assert.match(planToday.why ?? "", /second person/);
  const planBig = await act(b, "teller", "plan.add", { deposit: a1, payee: fresh.payee, amount: 600_000, way: "transfer", first: "2026-12-28" });
  assert.equal(planBig.status, "waiting", "a repeat payment above the teller limit needs a second person"); assert.match(planBig.why ?? "", /second person/);
  // Two wires of $3,000 each by one teller would pass $5,000 together; the second waits.
  const c2 = await oldCustomer("Eli Fix", "303-555-0202"), a2 = await open(b, c2, "checking", 20_000_000);
  for (const n of [1, 2]) {
    const x = await ok<{ wire: string }>(b, "teller", "wire.new", { deposit: a2, sender: "Eli Fix", receiver: "Cy Farrow", bank: "Other Bank", routing: FAR, account: "5550001", amount: 300_000, reason: `Part ${n}` });
    await ok(b, "lender", "wire.callback", { wire: x.wire, calledBy: "Eli Fix", number: "303-555-0202" });
    const o = await act(b, "teller", "wire.send", { wire: x.wire });
    if (n === 1) assert.equal(o.status, "done", o.error ?? ""); else { assert.equal(o.status, "waiting", "the second wire of $3,000 waits"); assert.match(o.why ?? "", /second person/); }
  }
  // A core transfer counts in the same daily total: $4,000 transfer then $2,000 instant payment waits.
  const c3 = await oldCustomer("Fay Fix", "303-555-0203"), a3 = await open(b, c3, "checking", 20_000_000);
  await ok(b, "teller", "transfer.send", { deposit: a3, name: "Cy Farrow", routing: FAR, account: "5550001", type: "checking", amount: 400_000 });
  const cross = await act(b, "teller", "instant.send", { deposit: a3, name: "Cy Farrow", bank: "Other Bank", routing: FAR, account: "5550001", amount: 200_000, fraudOk: true, reply: "yes" });
  assert.equal(cross.status, "waiting", "a core transfer counts in the daily total"); assert.match(cross.why ?? "", /second person/);
});

test("the call-back check needs another person and a phone number on file for 30 days of an owner or signer (finding 2)", async () => {
  const c = await oldCustomer("Gail Fix", "303-555-0210"), a = await open(b, c, "checking", 20_000_000);
  const mk = async (sender: string, amount = 10_000): Promise<string> => (await ok<{ wire: string }>(b, "teller", "wire.new", { deposit: a, sender, receiver: "Cy Farrow", bank: "Other Bank", routing: FAR, account: "5550001", amount, reason: "Test" })).wire;
  const w1 = await mk("Gail Fix");
  await refused(b, "teller", "wire.callback", { wire: w1, calledBy: "Gail Fix", number: "303-555-0210" }, /another person/i);
  // A customer added today has a phone that is not 30 days old.
  const newC = await customer(b, "Hal Fix", "person", { phone: "303-555-0211", address: "2 Fix Street, Vista Verde" });
  const newA = await open(b, newC, "checking", 20_000_000);
  const w2 = await ok<{ wire: string }>(b, "teller", "wire.new", { deposit: newA, sender: "Hal Fix", receiver: "Cy Farrow", bank: "Other Bank", routing: FAR, account: "5550001", amount: 10_000, reason: "Test" });
  await refused(b, "lender", "wire.callback", { wire: w2.wire, calledBy: "Hal Fix", number: "303-555-0211" }, /30 days|on file/);
  // A phone changed today is not 30 days old either.
  const chC = await oldCustomer("Hope Fix", "303-555-0212"), chA = await open(b, chC, "checking", 20_000_000);
  await ok(b, "teller", "customer.change", { customer: chC, phone: "303-555-0219" });
  const w3 = await ok<{ wire: string }>(b, "teller", "wire.new", { deposit: chA, sender: "Hope Fix", receiver: "Cy Farrow", bank: "Other Bank", routing: FAR, account: "5550001", amount: 10_000, reason: "Test" });
  await refused(b, "lender", "wire.callback", { wire: w3.wire, calledBy: "Hope Fix", number: "303-555-0219" }, /30 days|on file/);
  // The old phone of a customer who never changed it works, with another person doing the call-back.
  const oldC = await oldCustomer("Ivan Fix", "303-555-0214"), oldA = await open(b, oldC, "checking", 20_000_000);
  const w4 = await ok<{ wire: string }>(b, "teller", "wire.new", { deposit: oldA, sender: "Ivan Fix", receiver: "Cy Farrow", bank: "Other Bank", routing: FAR, account: "5550001", amount: 10_000, reason: "Test" });
  await ok(b, "lender", "wire.callback", { wire: w4.wire, calledBy: "Ivan Fix", number: "303-555-0214" });
  // A beneficiary cannot order the money; a joint owner can.
  const ben = await oldCustomer("Ivy Beneficiary", "303-555-0213");
  await ok(b, "teller", "deposit.owner", { deposit: a, customer: ben, role: "beneficiary" });
  const w5 = await mk("Gail Fix");
  await refused(b, "lender", "wire.callback", { wire: w5, calledBy: "Ivy Beneficiary", number: "303-555-0213" }, /not on file/);
  const joint = await oldCustomer("Joan Joint", "303-555-0215");
  await ok(b, "teller", "deposit.owner", { deposit: a, customer: joint, role: "joint" });
  await ok(b, "lender", "wire.callback", { wire: w5, calledBy: "Joan Joint", number: "303-555-0215" });
});

test("a blocked name is refused for every bill payment way (finding 4)", async () => {
  const c = await oldCustomer("Kai Fix", "303-555-0220"), a = await open(b, c, "checking", 20_000_000);
  const p = await ok<{ payee: string }>(b, "teller", "payee.add", { customer: c, name: "Red Mesa Arms", address: "3 Blocked Road", routing: FAR, account: "7770002" });
  for (const way of ["transfer", "check", "instant"]) await refused(b, "teller", "payment.send", { deposit: a, payee: p.payee, amount: 1_000, way, ...(way === "instant" ? { fraudOk: true } : {}) }, /blocked list/);
  assert.equal((await many(b.pool, "select id from pay_payment where customer = $1", [c])).length, 0);
});

test("a returned instant payment needs a second person, and a blocked or closed account holds the money as unclear (finding 5)", async () => {
  const c = await oldCustomer("Lena Fix", "303-555-0230"), a = await open(b, c, "checking", 20_000_000);
  const r = await ok<{ instant: string }>(b, "teller", "instant.send", { deposit: a, name: "Cy Farrow", bank: "Other Bank", routing: FAR, account: "5550001", amount: 10_000, fraudOk: true, reply: "none" });
  await b.pool.query("insert into block (deposit, way, kind, why, from_day) values ($1, 'in', 'test', 'Hold money in', $2)", [a, await dayOf(b)]);
  const balBefore = await bal(b, a), fedBefore = await bal(b, "1005");
  const ask = await act(b, "boss", "instant.recall", { instant: r.instant, returned: true });
  assert.equal(ask.status, "waiting", "money that came back needs a second person"); assert.match(ask.why ?? "", /second person/);
  const yes = await answer(b, "boss2", ask.key, true); assert.equal(yes.status, "done", yes.error ?? "");
  const row = await instOf(r.instant);
  assert.equal(row!.status, "returned"); assert.ok(row!.unclear_acct);
  assert.equal(await bal(b, a), balBefore, "the blocked account did not get the money");
  assert.equal(await bal(b, "1005"), fedBefore + 10_000, "the Fed account got the money back");
  assert.equal(await bal(b, String(row!.unclear_acct)), -10_000);
  assert.equal(await openTasks(r.instant), 1);
  // An account with a notsure payment cannot be closed.
  const c2 = await oldCustomer("Mona Fix", "303-555-0231"), a2 = await open(b, c2, "checking", 20_000_000);
  const r2 = await ok<{ instant: string }>(b, "teller", "instant.send", { deposit: a2, name: "Cy Farrow", bank: "Other Bank", routing: FAR, account: "5550001", amount: 9_000, fraudOk: true, reply: "none" });
  await refused(b, "teller", "deposit.close", { deposit: a2 }, /not sure/i);
  // An account that was closed anyway (older data) holds the return as unclear too.
  await b.pool.query("update deposit set status = 'closed', closed = $2 where id = $1", [a2, await dayOf(b)]);
  const fed2 = await bal(b, "1005");
  const ask2 = await act(b, "boss", "instant.recall", { instant: r2.instant, returned: true });
  assert.equal(ask2.status, "waiting");
  const yes2 = await answer(b, "boss2", ask2.key, true); assert.equal(yes2.status, "done", yes2.error ?? "");
  const row2 = await instOf(r2.instant);
  assert.equal(row2!.status, "returned"); assert.ok(row2!.unclear_acct); assert.equal(await bal(b, "1005"), fed2 + 9_000);
});

test("wires settle only on business days and the cut-off day is worked out when the wire is sent (finding 8)", async () => {
  await until(b, "2026-12-04"); // Friday
  const c = await oldCustomer("Pia Fix", "303-555-0260"), a = await open(b, c, "checking", 20_000_000);
  // Marked after the cut-off on Friday, sent on Monday: goes on Monday, not Tuesday.
  const late = await ok<{ wire: string }>(b, "teller", "wire.new", { deposit: a, sender: "Pia Fix", receiver: "Cy Farrow", bank: "Other Bank", routing: FAR, account: "5550001", amount: 10_000, reason: "Late Friday", afterCutoff: true });
  await ok(b, "lender", "wire.callback", { wire: late.wire, calledBy: "Pia Fix", number: "303-555-0260" });
  await until(b, "2026-12-07"); // closes Friday, Saturday and Sunday
  const mon = await ok<{ effective: string }>(b, "teller", "wire.send", { wire: late.wire });
  assert.equal(mon.effective, "2026-12-07", "a wire sent Monday morning is not pushed to Tuesday by Friday's tick");
  // Sent on a Saturday with no cut-off: settles on Monday, not Saturday.
  await until(b, "2026-12-12"); // Saturday
  const w = await ok<{ wire: string }>(b, "teller", "wire.new", { deposit: a, sender: "Pia Fix", receiver: "Cy Farrow", bank: "Other Bank", routing: FAR, account: "5550001", amount: 10_000, reason: "Saturday" });
  await ok(b, "lender", "wire.callback", { wire: w.wire, calledBy: "Pia Fix", number: "303-555-0260" });
  const sat = await ok<{ effective: string }>(b, "teller", "wire.send", { wire: w.wire });
  assert.equal(sat.effective, "2026-12-14", "a Saturday wire settles on Monday");
  assert.match(String((await wireOf(w.wire))!.pacs), /<IntrBkSttlmDt>2026-12-14<\/IntrBkSttlmDt>/);
});

test("a bill transfer that comes back shows Came back, and payees have checking or savings (finding 6)", async () => {
  await toBusinessDay();
  const d0 = await dayOf(b), c = await oldCustomer("Ned Fix", "303-555-0240"), a = await open(b, c, "checking", 20_000_000);
  const startBal = await bal(b, a);
  const p = await ok<{ payee: string }>(b, "teller", "payee.add", { customer: c, name: "Prairie Power Fix", address: "4 Power Road", routing: FAR, account: "7770003", type: "savings" });
  const pay = await ok<{ payment: string; transfer: number }>(b, "teller", "payment.send", { deposit: a, payee: p.payee, amount: 12_345, way: "transfer" });
  const tr = await one<{ code: number; trace: string; status: string }>(b.pool, "select code, trace, status from transfer where id = $1", [pay.transfer]);
  assert.equal(tr!.code, 32, "a savings payee gets ACH code 32");
  await closeOne(); // sends the transfer file
  const eff = addBusinessDays(d0, 1);
  await until(b, eff); await closeOne(); // settles it
  const settled = await one<{ status: string; trace: string }>(b.pool, "select status, trace from transfer where id = $1", [pay.transfer]);
  assert.equal(settled!.status, "settled");
  // The other bank sends the money back in a file.
  await toBusinessDay();
  const backDay = await dayOf(b);
  const back = writeAch({ to: b.cfg.routing, from: FAR, toName: "Practice", fromName: "Other Bank", day: backDay, modifier: "A", batches: [{ company: "Other Bank", companyId: "1", kind: "PPD", what: "RETURN", effective: backDay, odfi: FAR.slice(0, 8), entries: [{ code: 21, routing: b.cfg.routing, account: "5550001", amount: 12_345, id: "", name: "NED", trace: FAR.slice(0, 8) + "0000101", returns: { reason: "R03", trace: settled!.trace } }] }] });
  await ok(b, "boss", "ach.receive", { content: back });
  assert.equal((await one<{ status: string }>(b.pool, "select status from transfer where id = $1", [pay.transfer]))!.status, "returned");
  assert.equal(await bal(b, a), startBal, "the customer got the money back");
  await closeOne();
  const row = await payOf(pay.payment);
  assert.equal(row!.status, "returned"); assert.equal(row!.why, "R03");
  const bill = JSON.parse((await apiGet("bill-pay", await session("watch"))).body) as { payments: { id: string; status: string }[] };
  assert.equal(bill.payments.find((x) => x.id === pay.payment)?.status, "returned");
});

test("a bank check clears after 3 business days and the 2310 proof holds (finding 7)", async () => {
  await toBusinessDay();
  const d0 = await dayOf(b), c = await oldCustomer("Opal Fix", "303-555-0250"), a = await open(b, c, "checking", 20_000_000);
  const p = await ok<{ payee: string }>(b, "teller", "payee.add", { customer: c, name: "Quarry Cafe Fix", address: "5 Cafe Road", routing: FAR, account: "7770004" });
  const beforeChecks = await bal(b, "2310"), beforeFed = await bal(b, "1005");
  const pay = await ok<{ payment: string }>(b, "teller", "payment.send", { deposit: a, payee: p.payee, amount: 7_777, way: "check" });
  assert.equal(await bal(b, "2310"), beforeChecks - 7_777); assert.equal(await bal(b, "1005"), beforeFed);
  const clearOn = addBusinessDays(d0, 3);
  await until(b, clearOn);
  assert.equal((await payOf(pay.payment))!.clear_entry, null, "not cleared yet before the night of the third business day");
  assert.equal(await bal(b, "2310"), beforeChecks - 7_777);
  await closeOne();
  const row = await payOf(pay.payment);
  assert.ok(row!.clear_entry, "the check cleared at night"); assert.equal(row!.clear_day, clearOn);
  assert.equal(await bal(b, "2310"), beforeChecks); assert.equal(await bal(b, "1005"), beforeFed - 7_777);
});

test("a wire that was not sent can be stopped with a reason (finding 9)", async () => {
  const c = await oldCustomer("Quinn Fix", "303-555-0270"), a = await open(b, c, "checking", 20_000_000);
  const w = await ok<{ wire: string }>(b, "teller", "wire.new", { deposit: a, sender: "Quinn Fix", receiver: "Cy Farrow", bank: "Other Bank", routing: FAR, account: "5550001", amount: 10_000, reason: "Stop me" });
  await ok(b, "teller", "wire.stop", { wire: w.wire, why: "The customer changed their mind" });
  const row = await wireOf(w.wire);
  assert.equal(row!.status, "stopped"); assert.equal(row!.stopped_why, "The customer changed their mind");
  assert.equal(await openTasks(w.wire), 0);
  await refused(b, "lender", "wire.callback", { wire: w.wire, calledBy: "Quinn Fix", number: "303-555-0270" }, /not waiting|stopped/);
  await refused(b, "teller", "wire.send", { wire: w.wire }, /stopped/);
});

test("the second person sees the wire details and neither the typist nor the caller can approve (finding 10)", async () => {
  const c = await oldCustomer("Rae Fix", "303-555-0280"), a = await open(b, c, "checking", 20_000_000);
  // The typist (boss, a manager) cannot approve.
  const w1 = await ok<{ wire: string }>(b, "boss", "wire.new", { deposit: a, sender: "Rae Fix", receiver: "Cy Farrow", bank: "Other Bank", routing: FAR, account: "5550001", amount: 600_000, reason: "Typist" });
  await ok(b, "teller", "wire.callback", { wire: w1.wire, calledBy: "Rae Fix", number: "303-555-0280" });
  const s1 = await act(b, "teller", "wire.send", { wire: w1.wire });
  assert.equal(s1.status, "waiting");
  const list = JSON.parse((await apiGet("approvals", await session("boss2"))).body) as { waiting: { key: string; type: string; detail?: string | null }[] };
  const detail = list.waiting.find((x) => x.key === s1.key)?.detail ?? "";
  assert.match(detail, /Rae Fix/); assert.match(detail, /\$6,000\.00/); assert.match(detail, /Other Bank/); assert.match(detail, /0001/); assert.match(detail, /boss/); assert.match(detail, /teller/);
  const noTypist = await answer(b, "boss", s1.key, true);
  assert.equal(noTypist.status, "refused"); assert.match(noTypist.error ?? "", /second person|typed|call-back/);
  // The caller cannot approve either.
  const w2 = await ok<{ wire: string }>(b, "teller", "wire.new", { deposit: a, sender: "Rae Fix", receiver: "Cy Farrow", bank: "Other Bank", routing: FAR, account: "5550001", amount: 600_000, reason: "Caller" });
  await ok(b, "boss", "wire.callback", { wire: w2.wire, calledBy: "Rae Fix", number: "303-555-0280" });
  const s2 = await act(b, "teller", "wire.send", { wire: w2.wire });
  assert.equal(s2.status, "waiting");
  const noCaller = await answer(b, "boss", s2.key, true);
  assert.equal(noCaller.status, "refused"); assert.match(noCaller.error ?? "", /call-back|second person/);
  // A third person can approve a wire.
  const w3 = await ok<{ wire: string }>(b, "teller", "wire.new", { deposit: a, sender: "Rae Fix", receiver: "Cy Farrow", bank: "Other Bank", routing: FAR, account: "5550001", amount: 600_000, reason: "Third" });
  await ok(b, "boss", "wire.callback", { wire: w3.wire, calledBy: "Rae Fix", number: "303-555-0280" });
  const s3 = await act(b, "teller", "wire.send", { wire: w3.wire });
  assert.equal(s3.status, "waiting");
  const yes = await answer(b, "boss2", s3.key, true); assert.equal(yes.status, "done", yes.error ?? "");
  assert.equal((await wireOf(w3.wire))!.status, "sent");
});

test("the wire sender must be an owner or signer of the account (finding 11)", async () => {
  const c = await oldCustomer("Sam Fix", "303-555-0290"), a = await open(b, c, "checking", 20_000_000);
  await refused(b, "teller", "wire.new", { deposit: a, sender: "Bob Jones", receiver: "Cy Farrow", bank: "Other Bank", routing: FAR, account: "5550001", amount: 10_000, reason: "Wrong name" }, /owner|signer/);
  const joint = await oldCustomer("Tess Joint", "303-555-0291"), ben = await oldCustomer("Uma Beneficiary", "303-555-0292");
  await ok(b, "teller", "deposit.owner", { deposit: a, customer: joint, role: "joint" });
  await ok(b, "teller", "deposit.owner", { deposit: a, customer: ben, role: "beneficiary" });
  const w = await ok<{ wire: string }>(b, "teller", "wire.new", { deposit: a, sender: "Tess Joint", receiver: "Cy Farrow", bank: "Other Bank", routing: FAR, account: "5550001", amount: 10_000, reason: "Joint owner" });
  assert.equal((await wireOf(w.wire))!.sender, "Tess Joint");
  await refused(b, "teller", "wire.new", { deposit: a, sender: "Uma Beneficiary", receiver: "Cy Farrow", bank: "Other Bank", routing: FAR, account: "5550001", amount: 10_000, reason: "Beneficiary" }, /owner|signer/);
});

test("the wire records report leaves out unsent wires and shows state, instructions and addresses (finding 12)", async () => {
  await toBusinessDay();
  const c = await oldCustomer("Vic Fix", "303-555-0300"), a = await open(b, c, "checking", 20_000_000);
  const unsent = await ok<{ wire: string }>(b, "teller", "wire.new", { deposit: a, sender: "Vic Fix", receiver: "Cy Farrow", bank: "Other Bank", routing: FAR, account: "5550001", receiverAddress: "88 Far Road, Elsewhere", amount: 350_000, reason: "Never sent instructions" });
  const w = await ok<{ wire: string }>(b, "teller", "wire.new", { deposit: a, sender: "Vic Fix", receiver: "Cy Farrow", bank: "Other Bank", routing: FAR, account: "5550001", receiverAddress: "88 Far Road, Elsewhere", amount: 400_000, reason: "Roof repair" });
  await ok(b, "lender", "wire.callback", { wire: w.wire, calledBy: "Vic Fix", number: "303-555-0300" });
  await ok(b, "teller", "wire.send", { wire: w.wire });
  const day = await dayOf(b);
  const rep = JSON.parse((await apiGet(`reports/wire-records?from=${day}&to=${day}`, await session("watch"))).body) as { heads: string[]; rows: (string | number | null)[][] };
  assert.ok(rep.heads.some((h) => /State/i.test(h))); assert.ok(rep.heads.some((h) => /Instruction/i.test(h))); assert.ok(rep.heads.some((h) => /Account/i.test(h)));
  const ids = rep.rows.map((r) => String(r[1]));
  assert.ok(ids.includes(w.wire)); assert.ok(!ids.includes(unsent.wire), "a wire that never went is not a record");
  const row = rep.rows.find((r) => String(r[1]) === w.wire)!;
  assert.ok(row.some((v) => String(v) === "Roof repair")); assert.ok(row.some((v) => String(v) === "5550001")); assert.ok(row.some((v) => String(v) === "88 Far Road, Elsewhere")); assert.ok(row.some((v) => /Sent/i.test(String(v))));
});

test("an incoming wire for a blocked account is held as unclear (finding 13)", async () => {
  const c = await oldCustomer("Wes Fix", "303-555-0310"), a = await open(b, c, "checking", 20_000_000);
  const num = (await one<{ number: string }>(b.pool, "select number from deposit where id = $1", [a]))!.number;
  await b.pool.query("insert into block (deposit, way, kind, why, from_day) values ($1, 'in', 'test', 'No money in', $2)", [a, await dayOf(b)]);
  const balBefore = await bal(b, a), fedBefore = await bal(b, "1005");
  const got = await ok<{ wire: string; to: string; unclear: string | null }>(b, "boss", "wire.receive", { account: num, receiver: "Wes Fix", sender: "Cy Farrow", bank: "Other Bank", routing: FAR, amount: 40_000, reason: "Sale" });
  assert.equal(got.to, "unclear"); assert.ok(got.unclear);
  assert.equal(await bal(b, a), balBefore); assert.equal(await bal(b, "1005"), fedBefore + 40_000); assert.equal(await bal(b, String(got.unclear)), -40_000);
  assert.equal(await openTasks(got.wire), 1);
  assert.equal((await wireOf(got.wire))!.status, "unclear");
});

test("an instant bill payment needs the fraud warning tick (finding 14)", async () => {
  const c = await oldCustomer("Xena Fix", "303-555-0320"), a = await open(b, c, "checking", 20_000_000);
  const p = await ok<{ payee: string }>(b, "teller", "payee.add", { customer: c, name: "Sage Print Fix", address: "6 Print Road", routing: FAR, account: "7770005" });
  await refused(b, "teller", "payment.send", { deposit: a, payee: p.payee, amount: 1_000, way: "instant" }, /fraud warning/);
  const paid = await ok<{ payment: string; instant: string }>(b, "teller", "payment.send", { deposit: a, payee: p.payee, amount: 1_000, way: "instant", fraudOk: true });
  assert.ok(paid.payment); assert.ok(paid.instant);
});

test("failed payments and expired requests clear, and a repeat plan on a closed account stops (finding 15)", async () => {
  await toBusinessDay();
  // An expired request is not a problem to a person any more.
  const c = await oldCustomer("Yara Fix", "303-555-0330"), a = await open(b, c, "checking", 10_000_000);
  const num = (await one<{ number: string }>(b.pool, "select number from deposit where id = $1", [a]))!.number;
  const req = await ok<{ instant: string }>(b, "boss", "instant.receive", { account: num, name: "Cy Farrow", bank: "Other Bank", routing: FAR, amount: 5_000 });
  await closeOne();
  assert.equal((await instOf(req.instant))!.status, "expired");
  const inst = JSON.parse((await apiGet("instant", await session("watch"))).body) as { open?: { id: string }[]; instant: { id: string; problem?: string | null }[] };
  assert.ok(!(inst.open ?? []).some((x) => x.id === req.instant), "an expired request is not open work");
  assert.ok(!inst.instant.find((x) => x.id === req.instant)?.problem, "an expired request has no problem mark");
  // A failed one-time payment can be stopped to close its task.
  const c2 = await oldCustomer("Zane Fix", "303-555-0331"), a2 = await open(b, c2, "checking", 1_000);
  const p = await ok<{ payee: string }>(b, "teller", "payee.add", { customer: c2, name: "Foothill Fix", address: "7 Hill Road", routing: FAR, account: "7770006" });
  const sched = await ok<{ payment: string; goDay: string }>(b, "teller", "payment.send", { deposit: a2, payee: p.payee, amount: 9_000, way: "check", afterCutoff: true });
  await until(b, sched.goDay); await closeOne();
  assert.equal((await payOf(sched.payment))!.status, "failed"); assert.equal(await openTasks(sched.payment), 1);
  await ok(b, "teller", "payment.stop", { payment: sched.payment, why: "The customer paid another way" });
  assert.equal((await payOf(sched.payment))!.status, "stopped"); assert.equal(await openTasks(sched.payment), 0);
  // A repeat plan on a closed account stops instead of failing every month.
  const c3 = await oldCustomer("Alma Fix", "303-555-0332"), a3 = await open(b, c3, "checking", 1_000);
  const p3 = await ok<{ payee: string }>(b, "teller", "payee.add", { customer: c3, name: "Alma Payee Fix", address: "8 Hill Road", routing: FAR, account: "7770012" });
  const today = await dayOf(b);
  const first = Number(today.slice(8, 10)) <= 28 ? today : `${addMonths(today, 1).slice(0, 8)}01`;
  const plan = await ok<{ plan: string }>(b, "teller", "plan.add", { deposit: a3, payee: p3.payee, amount: 5_000, way: "transfer", first });
  await ok(b, "teller", "deposit.close", { deposit: a3 });
  if (first > today) await until(b, first);
  await closeOne();
  assert.equal((await one<{ status: string }>(b.pool, "select status from pay_plan where id = $1", [plan.plan]))!.status, "stopped");
  assert.equal((await one<{ n: number }>(b.pool, "select count(*)::int n from pay_payment where plan = $1 and status = 'failed'", [plan.plan]))!.n, 1);
});

test("night work never throws with a blocked, a closed and an empty account", async () => {
  await toBusinessDay();
  const day = await dayOf(b);
  const make = async (name: string, phone: string, amount: number, acct: string): Promise<{ a: string; payee: string }> => {
    const c = await oldCustomer(name, phone), a = await open(b, c, "checking", amount);
    const p = await ok<{ payee: string }>(b, "teller", "payee.add", { customer: c, name: `${name} Payee`, address: "1 Night Road", routing: FAR, account: acct });
    return { a, payee: p.payee };
  };
  const ok1 = await make("Ada Night", "303-555-0340", 1_000_000, "7770020"), blocked = await make("Ben Night", "303-555-0341", 1_000_000, "7770021"), closed = await make("Cara Night", "303-555-0342", 1_000_000, "7770022"), empty = await make("Drew Night", "303-555-0343", 1_000, "7770023");
  await b.pool.query("insert into block (deposit, way, kind, why, from_day) values ($1, 'out', 'test', 'No money out', $2)", [blocked.a, day]);
  const s1 = await ok<{ payment: string; goDay: string }>(b, "teller", "payment.send", { deposit: ok1.a, payee: ok1.payee, amount: 5_000, way: "check", afterCutoff: true });
  const s2 = await ok<{ payment: string }>(b, "teller", "payment.send", { deposit: blocked.a, payee: blocked.payee, amount: 5_000, way: "check", afterCutoff: true });
  const s3 = await ok<{ payment: string }>(b, "teller", "payment.send", { deposit: closed.a, payee: closed.payee, amount: 5_000, way: "check", afterCutoff: true });
  await ok(b, "teller", "deposit.close", { deposit: closed.a });
  const s4 = await ok<{ payment: string }>(b, "teller", "payment.send", { deposit: empty.a, payee: empty.payee, amount: 5_000, way: "check", afterCutoff: true });
  await until(b, s1.goDay);
  const o = await act(b, "boss", "day.close", { day: await dayOf(b) });
  assert.equal(o.status, "done", o.error ?? "");
  for (const id of [s2.payment, s3.payment, s4.payment]) assert.equal((await payOf(id))!.status, "failed", id);
  assert.equal((await payOf(s1.payment))!.status, "sent");
});

test("payment limits lock one row for the customer and one for the bank (finding 16)", async () => {
  await toBusinessDay();
  const c1 = await oldCustomer("Eve Lock", "303-555-0350"), a1 = await open(b, c1, "checking", 20_000_000);
  const c2 = await oldCustomer("Finn Lock", "303-555-0351"), a2 = await open(b, c2, "checking", 20_000_000);
  const client = await b.pool.connect();
  try {
    await client.query("begin");
    await client.query("select 1 from customer where id = $1 for update", [c1]);
    const pending = act(b, "teller", "instant.send", { deposit: a1, name: "Cy Farrow", bank: "Other Bank", routing: FAR, account: "5550001", amount: 1_000, fraudOk: true, reply: "yes" });
    const early = await Promise.race([pending.then(() => "done"), new Promise<string>((r) => setTimeout(() => r("waiting"), 400))]);
    assert.equal(early, "waiting", "the send waits on the customer row lock");
    await client.query("commit");
    assert.equal((await pending).status, "done");
  } finally { try { await client.query("rollback"); } catch { /* already committed */ } client.release(); }
  const client2 = await b.pool.connect();
  try {
    await client2.query("begin");
    await client2.query("select 1 from acct where id = '1005' for update");
    const pending = act(b, "teller", "instant.send", { deposit: a2, name: "Cy Farrow", bank: "Other Bank", routing: FAR, account: "5550001", amount: 1_000, fraudOk: true, reply: "no" });
    const early = await Promise.race([pending.then(() => "done"), new Promise<string>((r) => setTimeout(() => r("waiting"), 400))]);
    assert.equal(early, "waiting", "the send waits on the bank's Fed row lock");
    await client2.query("commit");
    assert.equal((await pending).status, "done");
  } finally { try { await client2.query("rollback"); } catch { /* already committed */ } client2.release(); }
});

test("commands hide account numbers and the bill-pay read gives only the last four (lower finding)", async () => {
  const c = await oldCustomer("Gale Hide", "303-555-0360"), a = await open(b, c, "checking", 20_000_000);
  const num = (await one<{ number: string }>(b.pool, "select number from deposit where id = $1", [a]))!.number;
  await ok(b, "teller", "payee.add", { customer: c, name: "Hidden Payee", address: "12 Hide Road", routing: FAR, account: "5551234567" });
  await ok(b, "teller", "wire.new", { deposit: a, sender: "Gale Hide", receiver: "Cy Farrow", bank: "Other Bank", routing: FAR, account: "5559876543", amount: 10_000, reason: "Hide" });
  await ok(b, "teller", "instant.send", { deposit: a, name: "Cy Farrow", bank: "Other Bank", routing: FAR, account: "5551112222", amount: 1_000, fraudOk: true, reply: "yes" });
  await ok(b, "boss", "instant.receive", { account: num, name: "Cy Farrow", bank: "Other Bank", routing: FAR, amount: 1_000 });
  await ok(b, "boss", "wire.receive", { account: num, receiver: "Gale Hide", sender: "Cy Farrow", bank: "Other Bank", routing: FAR, amount: 1_000, reason: "Hide" });
  await ok(b, "teller", "transfer.send", { deposit: a, name: "Cy Farrow", routing: FAR, account: "5553334444", type: "checking", amount: 1_000 });
  const logs = await many<{ type: string; input: Record<string, unknown> }>(b.pool, "select type, input from command where type in ('payee.add','wire.new','instant.send','instant.receive','wire.receive','transfer.send') and made_at > now() - interval '2 minutes'");
  for (const full of ["5551234567", "5559876543", "5551112222", "5553334444", num]) for (const l of logs) assert.ok(!JSON.stringify(l.input).includes(full), `${l.type} kept ${full}`);
  const bill = JSON.parse((await apiGet("bill-pay", await session("watch"))).body) as { payees: Record<string, unknown>[] };
  const row = bill.payees.find((x) => x.name === "Hidden Payee")!;
  assert.equal(row.account_last4, "4567"); assert.ok(!JSON.stringify(row).includes("5551234567"));
});

test("a sent instant payment can be asked back and the money returns (lower finding)", async () => {
  const c = await oldCustomer("Hope Ask", "303-555-0370"), a = await open(b, c, "checking", 20_000_000);
  const start = await bal(b, a), fed0 = await bal(b, "1005");
  const s = await ok<{ instant: string; status: string }>(b, "teller", "instant.send", { deposit: a, name: "Cy Farrow", bank: "Other Bank", routing: FAR, account: "5550001", amount: 8_000, fraudOk: true, reply: "yes" });
  assert.equal(s.status, "sent");
  const ask = await act(b, "boss", "instant.recall", { instant: s.instant, returned: true });
  assert.equal(ask.status, "waiting", "money back needs a second person");
  const yes = await answer(b, "boss2", ask.key, true); assert.equal(yes.status, "done", yes.error ?? "");
  assert.equal((await instOf(s.instant))!.status, "returned"); assert.equal(await bal(b, a), start); assert.equal(await bal(b, "1005"), fed0);
  const s2 = await ok<{ instant: string }>(b, "teller", "instant.send", { deposit: a, name: "Cy Farrow", bank: "Other Bank", routing: FAR, account: "5550001", amount: 6_000, fraudOk: true, reply: "yes" });
  await ok(b, "boss", "instant.recall", { instant: s2.instant, returned: false });
  assert.equal((await instOf(s2.instant))!.status, "settled");
});

test("a payee can be stopped and then no payment goes (lower finding)", async () => {
  const c = await oldCustomer("Ira Stop", "303-555-0380"), a = await open(b, c, "checking", 20_000_000);
  const p = await ok<{ payee: string }>(b, "teller", "payee.add", { customer: c, name: "Stoppable Payee", address: "13 Stop Road", routing: FAR, account: "7770011" });
  await ok(b, "teller", "payee.stop", { payee: p.payee, why: "The customer asked" });
  const row = await one<{ status: string }>(b.pool, "select status from pay_payee where id = $1", [p.payee]);
  assert.equal(row!.status, "stopped");
  await refused(b, "teller", "payment.send", { deposit: a, payee: p.payee, amount: 1_000, way: "check" }, /stopped/);
});

test("an old problem stays on the screens when many newer rows come in (lower finding)", async () => {
  await toBusinessDay();
  const c = await oldCustomer("Jade Old", "303-555-0390"), a = await open(b, c, "checking", 20_000_000);
  const old = await ok<{ wire: string }>(b, "teller", "wire.new", { deposit: a, sender: "Jade Old", receiver: "Cy Farrow", bank: "Other Bank", routing: FAR, account: "5550001", amount: 10_000, reason: "Old callback" });
  const day = await dayOf(b);
  await b.pool.query("insert into pay_wire (id, direction, sender, receiver, bank, routing, account, amount, fee, reason, status, sanctions, day, sent_day) select 'W-' || lpad(nextval('pay_wire_no')::text, 4, '0'), 'out', 'Many', 'Cy', 'Other Bank', $1, '5550001', 100, 0, 'Filler', 'sent', 'No match on the pretend list.', $2, $2 from generate_series(1, 110)", [FAR, day]);
  const wires = JSON.parse((await apiGet("wires", await session("watch"))).body) as { open?: { id: string }[]; wires: { id: string }[] };
  assert.ok(!wires.wires.some((x) => x.id === old.wire), "the old wire fell out of the latest 80");
  assert.ok((wires.open ?? []).some((x) => x.id === old.wire), "the old callback wire is still in the open list");
  const back = JSON.parse((await apiGet("payments", await session("watch"))).body) as { rows: { id: string; problem: string | null }[]; problems: number };
  assert.ok((back.rows ?? []).some((r) => r.id === old.wire && r.problem), "the old wire is still in the back-office list with its problem");
  assert.ok(back.problems >= 1);
});
