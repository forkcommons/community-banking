import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import type { FastifyInstance } from "fastify";
import { addBusinessDays, addMonths, routing, ruleOn, RULES } from "@cb/engine";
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
  await refused(b, "teller", "wire.callback", { wire: made.wire, calledBy: "Ann Farrow", number: "303-555-9999" }, /not on file/);
  await ok(b, "teller", "wire.callback", { wire: made.wire, calledBy: "Ann Farrow", number: "3035550100" });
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
  await ok(b, "teller", "wire.callback", { wire: made.wire, calledBy: "Ann Farrow", number: "303-555-0100" });
  const balBefore = await bal(b, acct), o = await act(b, "teller", "wire.send", { wire: made.wire });
  assert.equal(o.status, "waiting"); assert.match(o.why ?? "", /second person/);
  assert.equal((await wireOf(made.wire))!.status, "ready"); assert.equal(await bal(b, acct), balBefore);
  const yes = await answer(b, "boss2", o.key, true); assert.equal(yes.status, "done", yes.error ?? "");
  assert.equal((await wireOf(made.wire))!.status, "sent"); assert.equal(await bal(b, acct), balBefore + 600_000 + 2500);
});

test("a wire after the cut-off goes on the next business day", async () => {
  const made = await ok<{ wire: string }>(b, "teller", "wire.new", { deposit: acct, sender: "Ann Farrow", receiver: "Bo Farrow", bank: "Other Bank", routing: FAR, account: "5550001", amount: 10_000, reason: "Books", afterCutoff: true });
  await ok(b, "teller", "wire.callback", { wire: made.wire, calledBy: "Ann Farrow", number: "303-555-0100" });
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
  const i = await ok<{ payment: string; instant: string; entry: number }>(b, "teller", "payment.send", { deposit: acct, payee: payee.payee, amount: 8_000, way: "instant", afterCutoff: true });
  assert.equal(await bal(b, acct), bal2 + 8_000); assert.equal(await bal(b, "1005"), beforeFed - 8_000, "instant has no cut-off and settles in the Fed account at once");
  assert.equal((await instOf(i.instant))!.status, "sent"); assert.equal((await payOf(i.payment))!.instant, i.instant);
  // By pretend bank check in the mail.
  const beforeChecks = await bal(b, "2310"), bal3 = await bal(b, acct), fed3 = await bal(b, "1005");
  const c = await ok<{ payment: string; checkNo: string; entry: number }>(b, "teller", "payment.send", { deposit: acct, payee: payee.payee, amount: 5_000, way: "check" });
  assert.equal(await bal(b, acct), bal3 + 5_000); assert.equal(await bal(b, "2310"), beforeChecks - 5_000); assert.equal(await bal(b, "1005"), fed3, "a check does not leave the Fed account yet");
  assert.equal(c.checkNo, "BC-000001");
  const row = await payOf(c.payment);
  assert.equal(row!.check_no, "BC-000001"); assert.match(String(row!.check_text), /PRETEND/); assert.match(String(row!.check_text), /Vista Verde Water/);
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
  assert.match(report.body, /W-0002/); assert.equal((await get("reports/wire-records?from=2026-10-01&to=2026-10-31", teller)).statusCode, 403);
  // The wires page gives the limits and says the Fedwire is pretend.
  const wires = (await get("wires", ops)).json() as { cutoff: string; fee: number; recordAt: number; keepYears: number; pacs?: unknown };
  assert.equal(wires.cutoff, "16:00"); assert.equal(wires.fee, 2500); assert.equal(wires.recordAt, 300000); assert.equal(wires.keepYears, 5);
});

test("an instant payment needs enough money in our Fed account (liquidity limit)", async () => {
  const fed = await bal(b, "1005"), move = fed - 500_000;
  await ok(b, "boss", "books.journal", { memo: "Test: leave little in the Fed account", lines: [{ account: "1005", amount: -move }, { account: "5120", amount: move }] });
  assert.equal(await bal(b, "1005"), 500_000);
  await refused(b, "teller", "instant.send", { deposit: bobAcct, name: "Cy Farrow", bank: "Other Bank", routing: FAR, account: "5550001", amount: 600_000, fraudOk: true, reply: "yes" }, /Fed account/);
});
