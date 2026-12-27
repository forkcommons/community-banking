import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { after, before, test } from "node:test";
import type { FastifyInstance } from "fastify";
import { addBusinessDays, addDays, cardOk, GL } from "@cb/engine";
import type { Bank } from "../src/db.ts";
import { createDatabase, many, one } from "../src/db.ts";
import { proof } from "../src/close.ts";
import { exportAll, importAll } from "../src/portable.ts";
import { sha256, show } from "../src/secrets.ts";
import { buildServer } from "../src/server.ts";
import { act, answer, bal, bank, clean, customer, dayOf, ok, open, refused, until } from "./helpers.ts";

let b: Bank;
let holdAuth = 0, holdCard = "", holdAcct = "", autoOld = "";
before(async () => {
  b = await bank("cards", "bank", "2026-10-01");
  await ok(b, "office", "branch.add", { name: "Main branch" });
  await ok(b, "office", "machine.add", { branch: "BR-01", name: "Front ATM", kind: "atm" });
  await ok(b, "office", "machine.load", { machine: "M-001", amount: 100_000 });
});
after(async () => { await clean(b); await b.pool.end(); });

const cardFor = async (x: Bank, deposit: string): Promise<string> => {
  const r = await ok<{ card: string }>(x, "teller", "card.issue", { deposit });
  await ok(x, "teller", "card.activate", { card: r.card });
  return r.card;
};
interface Pretend { yes: boolean; reason?: string; auth: number | null; final?: number; entry?: number; posted?: boolean }
const pretend = async (x: Bank, card: string, amount: number, kind: "shop" | "online" | "atm" = "shop", merchant = "Alder Bakery", more: object = {}): Promise<Pretend> =>
  ok<Pretend>(x, "teller", "card.pretend", { card, kind, merchant, amount, ...more });

test("card number is made up, checked and secret; order, letter, turn on, lock, unlock, close", async () => {
  const cust = await customer(b, "Card One"), acct = await open(b, cust, "checking", 1_000_000), cert = await open(b, cust, "cd12", 100_000);
  await refused(b, "teller", "card.issue", { deposit: cert }, /certificate/);
  const issue = await ok<{ card: string; letter: number }>(b, "teller", "card.issue", { deposit: acct }), card = issue.card;
  assert.match(card, /^K-\d{5}$/);
  const row = (await one<{ number_secret: string; last4: string; status: string; ends: string; limit_atm: number; limit_shop: number; limit_online: number }>(b.pool, "select * from card where id = $1", [card]))!;
  assert.equal(row.status, "ordered"); assert.equal(row.ends, "2030-10-01");
  assert.equal(row.limit_atm, 30_000); assert.equal(row.limit_shop, 100_000); assert.equal(row.limit_online, 50_000);
  const number = show(row.number_secret);
  assert.ok(number.startsWith("999999")); assert.equal(number.length, 16); assert.ok(cardOk(number)); assert.equal(number.slice(-4), row.last4);
  assert.ok(!row.number_secret.includes(number));
  assert.equal((await one<{ n: number }>(b.pool, "select count(*)::int n from command where input::text like $1", [`%${number}%`]))!.n, 0, "the full number is not in the action log");
  const cols = await many<{ column_name: string }>(b.pool, "select column_name from information_schema.columns where table_name in ('card','card_auth')");
  assert.ok(!cols.some((c) => /pin|cvv|cvc|security/i.test(c.column_name)), "no PIN or security code column exists");
  const letter = await one<{ kind: string; title: string; sent: string | null }>(b.pool, "select kind, title, sent from letter where about = $1", [card]);
  assert.equal(letter!.kind, "card"); assert.match(letter!.title, /debit card/); assert.equal(letter!.sent, null);
  await refused(b, "teller", "card.issue", { deposit: acct }, /has a card already/);
  let r = await pretend(b, card, 1_000); assert.equal(r.yes, false); assert.match(r.reason ?? "", /not turned on/);
  await refused(b, "teller", "card.activate", { card: "K-99999" }, /no card/);
  await ok(b, "teller", "card.activate", { card }); await refused(b, "teller", "card.activate", { card }, /on already/);
  await ok(b, "teller", "card.lock", { card, why: "Customer lost it" });
  r = await pretend(b, card, 1_000); assert.equal(r.yes, false); assert.match(r.reason ?? "", /locked/);
  await ok(b, "teller", "card.unlock", { card }); await refused(b, "teller", "card.unlock", { card }, /not locked/);
  await ok(b, "teller", "card.lock", { card }); await ok(b, "teller", "card.close", { card }); await refused(b, "teller", "card.close", { card }, /closed already/);
  r = await pretend(b, card, 1_000); assert.equal(r.yes, false); assert.match(r.reason ?? "", /closed/);
});

test("limits: change below the top at once, above the top needs a second person", async () => {
  const cust = await customer(b, "Limit Lou"), acct = await open(b, cust, "checking", 100_000), card = await cardFor(b, acct);
  await ok(b, "teller", "card.limits", { card, online: 40_000 });
  const w = await act(b, "teller", "card.limits", { card, shop: 600_000 });
  assert.equal(w.status, "waiting"); assert.match(w.why ?? "", /bank-wide top/);
  await assert.rejects(answer(b, "teller", w.key), /job/);
  assert.equal((await answer(b, "boss", w.key)).status, "done");
  let row = (await one<{ limit_shop: number; limit_online: number }>(b.pool, "select limit_shop, limit_online from card where id = $1", [card]))!;
  assert.equal(row.limit_shop, 600_000); assert.equal(row.limit_online, 40_000);
  const top = await act(b, "boss", "card.top", { atm: 60_000, shop: 500_000, online: 200_000 });
  assert.equal(top.status, "waiting"); assert.match(top.why ?? "", /second person/);
  await assert.rejects(answer(b, "boss", top.key), /second person|another person/i);
  assert.equal((await answer(b, "boss2", top.key)).status, "done");
  // Now the cash machine top is $600, so $550 is under it and needs no second person.
  await ok(b, "teller", "card.limits", { card, atm: 55_000 });
  const atmRow = (await one<{ limit_atm: number }>(b.pool, "select limit_atm from card where id = $1", [card]))!; assert.equal(atmRow.limit_atm, 55_000);
  await refused(b, "teller", "card.limits", { card }, /at least one/);
});

test("a shop payment holds the money; the final amount can differ; a return gives money back", async () => {
  const cust = await customer(b, "Hold Hal"), acct = await open(b, cust, "checking", 100_000), card = await cardFor(b, acct);
  await ok(b, "teller", "card.limits", { card, shop: 200_000 });
  let r = await pretend(b, card, 40_000, "shop", "Alder Bakery", { hold: true });
  assert.equal(r.yes, true); assert.equal(r.posted, false); const a1 = r.auth!;
  const hold = (await one<{ amount: number; until: string; entry: number | null; auth: number }>(b.pool, "select * from hold where auth = $1", [a1]))!;
  assert.equal(hold.amount, 40_000); assert.equal(hold.until, "2026-10-06"); assert.equal(hold.entry, null);
  assert.equal(await bal(b, acct), -100_000); assert.equal(await bal(b, GL.cardsToSettle), 0, "a hold moves no money yet");
  r = await pretend(b, card, 70_000, "shop", "Big Shop"); assert.equal(r.yes, false); assert.match(r.reason ?? "", /Not enough money/);
  // The final amount can be more than the hold, like a tip.
  const fin = await ok<{ entry: number; final: number }>(b, "office", "card.final", { auth: a1, final: 45_000 });
  assert.equal(fin.final, 45_000);
  assert.equal((await one<{ n: number }>(b.pool, "select count(*)::int n from hold where auth = $1", [a1]))!.n, 0);
  assert.equal(await bal(b, acct), -55_000); assert.equal(await bal(b, GL.cardsToSettle), -45_000);
  let a = (await one<{ status: string; final: number; posted: string; settle_on: string; entry: number }>(b.pool, "select * from card_auth where id = $1", [a1]))!;
  assert.equal(a.status, "posted"); assert.equal(a.final, 45_000); assert.equal(a.posted, "2026-10-01"); assert.equal(a.settle_on, "2026-10-02");
  assert.equal((await one<{ kind: string }>(b.pool, "select kind from entry where id = $1", [a.entry]))!.kind, "card-purchase");
  await refused(b, "office", "card.final", { auth: a1, final: 1_000 }, /posted already/);
  await refused(b, "office", "card.final", { auth: 999_999, final: 1_000 }, /no card payment/);
  // Fuel: the hold is $200 and the final is $150.
  r = await pretend(b, card, 20_000, "shop", "Gas and Go", { hold: true });
  await ok(b, "office", "card.final", { auth: r.auth!, final: 15_000 });
  assert.equal(await bal(b, acct), -40_000); assert.equal(await bal(b, GL.cardsToSettle), -60_000);
  // Return of goods: money back to the account, and the card debt goes down.
  const ret = await ok<{ return: number; entry: number }>(b, "office", "card.return", { auth: a1, amount: 10_000, why: "Damaged" });
  assert.equal(await bal(b, acct), -50_000); assert.equal(await bal(b, GL.cardsToSettle), -50_000);
  const rr = (await one<{ amount: number; day: string; settle_on: string }>(b.pool, "select * from card_return where id = $1", [ret.return]))!;
  assert.equal(rr.amount, 10_000); assert.equal(rr.day, "2026-10-01"); assert.equal(rr.settle_on, "2026-10-02");
  assert.equal((await one<{ amount: number }>(b.pool, "select amount from card_net_txn where ref = $1", [`ret-${ret.return}`]))!.amount, -10_000);
  await refused(b, "office", "card.return", { auth: a1, amount: 40_000, why: "Too much" }, /cannot be more/);
  // A payment still on hold cannot be returned yet.
  r = await pretend(b, card, 5_000, "shop", "Alder Bakery", { hold: true });
  await refused(b, "office", "card.return", { auth: r.auth!, amount: 1_000, why: "Too early" }, /not finished yet/);
  await ok(b, "office", "card.final", { auth: r.auth!, final: 5_000 });
  assert.equal(await bal(b, acct), -45_000); assert.equal(await bal(b, GL.cardsToSettle), -55_000);
  // A hold for the expiry test later.
  r = await pretend(b, card, 10_000, "shop", "Hold Shop", { hold: true });
  assert.equal(r.yes, true); holdAuth = r.auth!; holdCard = card; holdAcct = acct;
});

test("cash machines at our bank and another bank, and a payment without a yes", async () => {
  const cust = await customer(b, "Cash Cal"), acct = await open(b, cust, "checking", 100_000), card = await cardFor(b, acct);
  const inBefore = await bal(b, GL.inCards), csBefore = await bal(b, GL.cardsToSettle), mBefore = await bal(b, "M-001");
  let r = await pretend(b, card, 10_000, "atm", "Our cash machine", { place: "own" });
  assert.equal(r.yes, true); assert.equal(await bal(b, acct), -90_000); assert.equal(await bal(b, GL.cardsToSettle), csBefore, "our own machine pays from its own cash"); assert.equal(await bal(b, GL.inCards), inBefore); assert.equal(await bal(b, "M-001"), mBefore - 10_000);
  r = await pretend(b, card, 10_000, "atm", "Other bank cash machine", { place: "other" });
  assert.equal(r.yes, true); assert.equal(await bal(b, acct), -79_750); assert.equal(await bal(b, GL.cardsToSettle), csBefore - 10_000); assert.equal(await bal(b, GL.inCards), inBefore - 250);
  r = await pretend(b, card, 15_000, "atm", "Other bank cash machine", { place: "other" });
  assert.equal(r.yes, false); assert.match(r.reason ?? "", /daily limit/);
  // A payment that arrives with no yes is forced onto the account, even below zero.
  const c2 = await customer(b, "Force Fran"), a2 = await open(b, c2, "checking", 1_000), k2 = await cardFor(b, a2);
  const pr = await ok<{ auth: number }>(b, "office", "card.present", { card: k2, kind: "shop", merchant: "Late Shop", amount: 2_000 });
  const row = (await one<{ forced: boolean; status: string; final: number; entry: number }>(b.pool, "select * from card_auth where id = $1", [pr.auth]))!;
  assert.equal(row.forced, true); assert.equal(row.status, "posted"); assert.equal(row.final, 2_000);
  assert.equal(await bal(b, a2), 1_000, "the account went below zero");
  assert.equal((await one<{ kind: string }>(b.pool, "select kind from entry where id = $1", [row.entry]))!.kind, "card-forced");
  r = await pretend(b, k2, 500); assert.equal(r.yes, false); assert.match(r.reason ?? "", /Not enough money/);
});

test("refusals: blocked account, daily limits by kind, and simple fraud rules", async () => {
  const cust = await customer(b, "Block Bea"), acct = await open(b, cust, "checking", 100_000), card = await cardFor(b, acct);
  const block = await one<{ id: number }>(b.pool, "insert into block (deposit, way, kind, why, from_day) values ($1,'out','test','A court order','2026-10-01') returning id", [acct]);
  let r = await pretend(b, card, 500); assert.equal(r.yes, false); assert.match(r.reason ?? "", /blocked.*court order/i);
  await b.pool.query("update block set lifted = '2026-10-01' where id = $1", [block!.id]);
  r = await pretend(b, card, 500); assert.equal(r.yes, true);
  const c2 = await customer(b, "Fraud Fay"), a2 = await open(b, c2, "checking", 100_000), k2 = await cardFor(b, a2);
  r = await pretend(b, k2, 50_001, "online", "Web Shop"); assert.equal(r.yes, false); assert.match(r.reason ?? "", /daily limit.*online/);
  for (let i = 0; i < 6; i++) { const x = await pretend(b, k2, 1_000, "shop", "Alder Bakery", { hold: true }); assert.equal(x.yes, true); }
  r = await pretend(b, k2, 1_000, "shop", "Alder Bakery", { hold: true }); assert.equal(r.yes, false); assert.match(r.reason ?? "", /Too many card payments/);
  const c3 = await customer(b, "Pause Pat"), a3 = await open(b, c3, "checking", 100_000), k3 = await cardFor(b, a3);
  for (let i = 0; i < 3; i++) { const x = await pretend(b, k3, 200_000, "shop", "Big Shop", { hold: true }); assert.equal(x.yes, false); assert.match(x.reason ?? "", /daily limit/); }
  r = await pretend(b, k3, 500, "shop", "Alder Bakery", { hold: true }); assert.equal(r.yes, false); assert.match(r.reason ?? "", /Three payments were refused/);
});

test("replace a lost card, replace before the end date, and close", async () => {
  const cust = await customer(b, "Replace Rae"), acct = await open(b, cust, "checking", 100_000), card = await cardFor(b, acct);
  const oldRow = (await one<{ number_secret: string }>(b.pool, "select number_secret from card where id = $1", [card]))!;
  const rep = await ok<{ card: string; replaces: string; letter: number }>(b, "teller", "card.replace", { card, why: "lost" });
  assert.equal(rep.replaces, card); assert.match(rep.card, /^K-/);
  let old = (await one<{ status: string; replace_why: string }>(b.pool, "select status, replace_why from card where id = $1", [card]))!;
  assert.equal(old.status, "replaced"); assert.equal(old.replace_why, "lost");
  const neu = (await one<{ status: string; replaces: string; number_secret: string; last4: string }>(b.pool, "select * from card where id = $1", [rep.card]))!;
  assert.equal(neu.status, "ordered"); assert.equal(neu.replaces, card); assert.notEqual(neu.number_secret, oldRow.number_secret);
  assert.equal((await one<{ n: number }>(b.pool, "select count(*)::int n from letter where about = $1", [rep.card]))!.n, 1);
  let r = await pretend(b, card, 500); assert.equal(r.yes, false); assert.match(r.reason ?? "", /replaced/);
  await refused(b, "teller", "card.replace", { card, why: "damaged" }, /cannot be replaced/);
  await refused(b, "teller", "card.close", { card }, /replaced already/);
  await ok(b, "teller", "card.activate", { card: rep.card });
  // A card near its end date can get a new card before it ends. The old card stays on.
  const c2 = await customer(b, "End Ed"), a2 = await open(b, c2, "checking", 100_000), k2 = await cardFor(b, a2);
  await refused(b, "teller", "card.replace", { card: k2, why: "endsSoon" }, /next 60 days/);
  await b.pool.query("update card set ends = '2026-10-20' where id = $1", [k2]);
  await ok(b, "teller", "card.replace", { card: k2, why: "endsSoon" });
  assert.equal((await one<{ status: string }>(b.pool, "select status from card where id = $1", [k2]))!.status, "active");
  assert.equal((await one<{ n: number }>(b.pool, "select count(*)::int n from card where replaces = $1", [k2]))!.n, 1);
  // A card that reaches its end gets a new card ordered by the night work, then stops.
  const c3 = await customer(b, "Last Len"), a3 = await open(b, c3, "checking", 100_000); autoOld = await cardFor(b, a3);
  await b.pool.query("update card set ends = '2026-10-01' where id = $1", [autoOld]);
});

test("card error cases: lock at once, clocks of 12 CFR 1005.11, money back for now, chargeback, decide", async () => {
  const cust = await customer(b, "Dispute Dee"), acct = await open(b, cust, "checking", 200_000);
  await b.pool.query("update deposit set opened = '2026-08-01' where id = $1", [acct]);
  const card = await cardFor(b, acct);
  let r = await pretend(b, card, 40_000, "shop", "Alder Bakery"); assert.equal(r.yes, true); const auth1 = r.auth!;
  r = await pretend(b, card, 50_000, "shop", "Main Street Grocery"); const auth2 = r.auth!;
  assert.equal(await bal(b, acct), -110_000);
  // A payment on hold cannot be in a case yet.
  const cHold = await customer(b, "Hold Han"), aHold = await open(b, cHold, "checking", 50_000), kHold = await cardFor(b, aHold);
  const held = await pretend(b, kHold, 1_000, "online", "Web Shop", { hold: true });
  await refused(b, "teller", "card.dispute.open", { auths: [held.auth!], why: "Not mine" }, /not posted yet/);
  // Case 1: reported 2 business days after learning (Sep 29 to Oct 1). Point of sale debit, so 90 days with money back.
  const open1 = await ok<{ dispute: string; due: string; longDue: string; amount: number; card: string }>(b, "teller", "card.dispute.open", { auths: [auth1], why: "I did not buy this", learned: "2026-09-29" });
  const case1 = open1.dispute;
  assert.equal(open1.amount, 40_000); assert.equal(open1.due, addBusinessDays("2026-10-01", 10)); assert.equal(open1.longDue, addDays("2026-10-01", 90));
  assert.equal((await one<{ status: string; lock_why: string }>(b.pool, "select status, lock_why from card where id = $1", [card]))!.status, "locked");
  let d = (await one<{ state: string; max_liable: number; due: string; long_due: string; letters_case: string | null; chargeback: string }>(b.pool, "select * from card_dispute where id = $1", [case1]))!;
  assert.equal(d.state, "open"); assert.equal(d.max_liable, 5_000, "within 2 business days the limit is $50"); assert.equal(d.letters_case, null);
  assert.equal((await one<{ text: string; due: string; page: string; who: string }>(b.pool, "select text, due, page, who from task where area = 'cards' and about = $1 and done is null", [case1]))!.text, `Card dispute ${case1}: decide within 10 business days`);
  assert.equal((await one<{ kind: string; title: string }>(b.pool, "select kind, title from letter where about = $1", [case1]))!.kind, "card-dispute");
  await refused(b, "teller", "card.dispute.open", { auths: [auth1], why: "Again" }, /open case/);
  // Money back for now: at most $50 may be held back.
  await refused(b, "office", "card.dispute.credit", { case: case1, withhold: 6_000 }, /at most/);
  const cr1 = await ok<{ credit: number; entry: number; due: string }>(b, "office", "card.dispute.credit", { case: case1, withhold: 5_000 });
  assert.equal(cr1.credit, 35_000); assert.equal(cr1.due, open1.longDue);
  assert.equal((await one<{ kind: string }>(b.pool, "select kind from entry where id = $1", [cr1.entry]))!.kind, "error-credit");
  assert.equal(await bal(b, acct), -145_000); assert.equal(await bal(b, GL.owedToUs), 35_000);
  d = (await one<typeof d>(b.pool, "select * from card_dispute where id = $1", [case1]))!;
  assert.equal(d.state, "provisional");
  assert.equal((await one<{ n: number }>(b.pool, "select count(*)::int n from task where area = 'cards' and about = $1 and done is null", [case1]))!.n, 1);
  assert.equal((await one<{ text: string }>(b.pool, "select text from task where area = 'cards' and about = $1 and done is null", [case1]))!.text, `Card dispute ${case1}: finish by ${open1.longDue}`);
  await refused(b, "office", "card.dispute.credit", { case: case1 }, /already/);
  // Chargeback sent, then lost: the bank bears the loss.
  await ok(b, "office", "card.chargeback.send", { case: case1 });
  await ok(b, "office", "card.chargeback.answer", { case: case1, won: false });
  assert.equal(await bal(b, GL.coFraud), 35_000); assert.equal(await bal(b, GL.owedToUs), 0);
  await refused(b, "office", "card.chargeback.answer", { case: case1, won: false }, /not waiting/);
  // Decided for the customer: the withheld $50 is credited too, and the bank books the unpaid $50 as a loss.
  await ok(b, "office", "card.dispute.decide", { case: case1, right: true, why: "The customer was right" });
  assert.equal(await bal(b, acct), -150_000); assert.equal(await bal(b, GL.owedToUs), 0); assert.equal(await bal(b, GL.coFraud), 40_000);
  const closed = (await one<{ state: string; result: string; credited: number }>(b.pool, "select state, result, credited from card_dispute where id = $1", [case1]))!;
  assert.equal(closed.state, "closed"); assert.equal(closed.result, "right"); assert.equal(closed.credited, 40_000);
  assert.equal((await one<{ n: number }>(b.pool, "select count(*)::int n from task where area = 'cards' and about = $1 and done is null", [case1]))!.n, 0);
  await refused(b, "office", "card.dispute.decide", { case: case1, right: true, why: "Again" }, /closed/);

  // Case 2: reported more than 2 business days after learning, so the larger limit applies ($500 cap).
  const open2 = await ok<{ dispute: string }>(b, "teller", "card.dispute.open", { auths: [auth2], why: "I did not buy this", learned: "2026-09-28" });
  const case2 = open2.dispute;
  assert.equal((await one<{ max_liable: number }>(b.pool, "select max_liable from card_dispute where id = $1", [case2]))!.max_liable, 50_000);
  await ok(b, "office", "card.dispute.credit", { case: case2 });
  assert.equal(await bal(b, acct), -200_000); assert.equal(await bal(b, GL.owedToUs), 50_000);
  await ok(b, "office", "card.dispute.decide", { case: case2, right: false, why: "The customer made this payment" });
  assert.equal(await bal(b, acct), -150_000); assert.equal(await bal(b, GL.owedToUs), 0);
  assert.equal((await one<{ state: string; result: string; credited: number }>(b.pool, "select state, result, credited from card_dispute where id = $1", [case2]))!.result, "wrong");
  await refused(b, "office", "card.chargeback.send", { case: case2 }, /no error/);

  // A new account gets 20 business days (and 90 days with money back).
  const cNew = await customer(b, "New Nina"), aNew = await open(b, cNew, "checking", 100_000), kNew = await cardFor(b, aNew);
  const pNew = await pretend(b, kNew, 10_000, "shop", "Alder Bakery");
  const openNew = await ok<{ dispute: string; due: string; longDue: string }>(b, "teller", "card.dispute.open", { auths: [pNew.auth!], why: "Not mine" });
  assert.equal(openNew.due, addBusinessDays("2026-10-01", 20)); assert.equal(openNew.longDue, addDays("2026-10-01", 90));
  // An older account and a cash machine payment: 10 days, and 45 days with money back.
  const cAtm = await customer(b, "Atm Amy"), aAtm = await open(b, cAtm, "checking", 100_000);
  await b.pool.query("update deposit set opened = '2026-08-01' where id = $1", [aAtm]);
  const kAtm = await cardFor(b, aAtm), pAtm = await pretend(b, kAtm, 10_000, "atm", "Our cash machine", { place: "own" });
  const openAtm = await ok<{ dispute: string; due: string; longDue: string }>(b, "teller", "card.dispute.open", { auths: [pAtm.auth!], why: "Not mine" });
  assert.equal(openAtm.due, addBusinessDays("2026-10-01", 10)); assert.equal(openAtm.longDue, addDays("2026-10-01", 45));

  // A chargeback that the network wins brings the money back to the bank's Fed account.
  const cWin = await customer(b, "Win Wes"), aWin = await open(b, cWin, "checking", 100_000);
  await b.pool.query("update deposit set opened = '2026-08-01' where id = $1", [aWin]);
  const kWin = await cardFor(b, aWin), pWin = await pretend(b, kWin, 20_000, "shop", "Alder Bakery");
  const openWin = await ok<{ dispute: string }>(b, "teller", "card.dispute.open", { auths: [pWin.auth!], why: "Not mine" });
  await ok(b, "office", "card.dispute.credit", { case: openWin.dispute });
  assert.equal(await bal(b, GL.owedToUs), 20_000);
  await ok(b, "office", "card.chargeback.send", { case: openWin.dispute });
  const fedBefore = await bal(b, GL.fed);
  await ok(b, "office", "card.chargeback.answer", { case: openWin.dispute, won: true });
  assert.equal(await bal(b, GL.fed), fedBefore + 20_000); assert.equal(await bal(b, GL.owedToUs), 0);
  await refused(b, "office", "card.dispute.decide", { case: openWin.dispute, right: false, why: "No" }, /network/);
  await ok(b, "office", "card.dispute.decide", { case: openWin.dispute, right: true, why: "Customer was right" });

  // A single large payment reported late: the $500 limit applies (less than the payment).
  const cBig = await customer(b, "Big Bea"), aBig = await open(b, cBig, "checking", 200_000), kBig = await cardFor(b, aBig);
  const pBig = await pretend(b, kBig, 60_000, "shop", "Alder Bakery");
  const openBig = await ok<{ dispute: string }>(b, "teller", "card.dispute.open", { auths: [pBig.auth!], why: "Not mine", learned: "2026-09-28" });
  assert.equal((await one<{ max_liable: number }>(b.pool, "select max_liable from card_dispute where id = $1", [openBig.dispute]))!.max_liable, 50_000);
});

test("settlement on the next business day, card income, daily match, hold expiry and card end dates", async () => {
  // Make one difference in the pretend network file to see that the daily match makes a task.
  await b.pool.query("insert into card_net_txn (day, ref, kind, amount, merchant) values ('2026-10-01','auth-99999','shop',1234,'Ghost Shop')");
  const settle = async (): Promise<{ out: number; inter: number }> => {
    const auths = await many<{ id: number; final: number; kind: string }>(b.pool, "select id, final, kind from card_auth where status = 'posted' and settled is null and settle_on <= '2026-10-02'");
    const rets = await many<{ auth: number; amount: number }>(b.pool, "select auth, amount from card_return where settled is null and settle_on <= '2026-10-02'");
    const by = new Map<number, number>(); for (const x of rets) by.set(x.auth, (by.get(x.auth) ?? 0) + x.amount);
    const out = auths.reduce((t, x) => t + x.final, 0) - rets.reduce((t, x) => t + x.amount, 0);
    let inter = 0; if (out > 0) for (const x of auths) if (x.kind === "shop" || x.kind === "online") inter += Math.floor((Math.max(0, x.final - (by.get(x.id) ?? 0)) * 5) / 1000);
    if (out <= 0) inter = 0;
    return { out, inter };
  };
  const due = await settle(), csBefore = await bal(b, GL.cardsToSettle);
  assert.ok(due.out > 0); assert.equal(csBefore, -due.out);
  await until(b, "2026-10-02"); // closes Thursday Oct 1
  let m = (await one<{ diffs: number; note: string; items: number }>(b.pool, "select * from card_match where day = '2026-10-01'"))!;
  assert.equal(m.diffs, 1); assert.match(m.note, /auth-99999/);
  const task = (await one<{ text: string; page: string; who: string; due: string }>(b.pool, "select text, page, who, due from task where area = 'cards' and about = 'match-2026-10-01' and done is null"))!;
  assert.match(task.text, /1 difference/); assert.equal(task.page, "cards"); assert.equal(task.who, "operations"); assert.equal(task.due, "2026-10-02");
  assert.equal(await bal(b, GL.cardsToSettle), csBefore, "nothing settles on the day of the payment");
  assert.equal((await one<{ status: string }>(b.pool, "select status from card where id = $1", [autoOld]))!.status, "ended");
  const repl = await one<{ id: string; status: string }>(b.pool, "select id, status from card where replaces = $1", [autoOld]);
  assert.ok(repl && repl.status === "ordered");
  assert.equal((await one<{ status: string }>(b.pool, "select status from card_auth where id = $1", [holdAuth]))!.status, "held", "the hold is still on until Oct 6");
  // A purchase on Friday Oct 2 settles on Monday Oct 5.
  const cFri = await customer(b, "Friday Fay"), aFri = await open(b, cFri, "checking", 50_000), kFri = await cardFor(b, aFri);
  const pFri = await pretend(b, kFri, 10_000, "shop", "Alder Bakery");
  assert.equal((await one<{ settle_on: string }>(b.pool, "select settle_on from card_auth where id = $1", [pFri.auth!]))!.settle_on, "2026-10-05");
  const fedBefore = await bal(b, GL.fed), inBefore = await bal(b, GL.inCards), csBefore2 = await bal(b, GL.cardsToSettle);
  await until(b, "2026-10-03"); // closes Friday Oct 2: pays the Thursday batch
  assert.equal(await bal(b, GL.cardsToSettle), -10_000, "only the Friday payment is left unsettled");
  assert.equal(await bal(b, GL.fed), fedBefore - (due.out - due.inter));
  assert.equal(await bal(b, GL.inCards), inBefore - due.inter);
  const m2 = (await one<{ diffs: number; ours: number; net: number }>(b.pool, "select * from card_match where day = '2026-10-02'"))!;
  assert.equal(m2.diffs, 0); assert.equal(m2.ours, m2.net);
  assert.ok((await one<{ n: number }>(b.pool, "select count(*)::int n from card_auth where status = 'posted' and settled is null and settle_on <= '2026-10-02'"))!.n === 0);
  // Answering the difference finishes the task.
  const ans = await ok<{ resolved: string }>(b, "office", "card.match.answer", { day: "2026-10-01", why: "The network file had a ghost item that is not ours." });
  assert.ok(ans.resolved >= "2026-10-01");
  assert.equal((await one<{ n: number }>(b.pool, "select count(*)::int n from task where area = 'cards' and about = 'match-2026-10-01' and done is null"))!.n, 0);
  await until(b, "2026-10-05"); // closes Sat and Sun: the Friday payment waits for Monday
  assert.equal(await bal(b, GL.cardsToSettle), -10_000);
  assert.equal((await one<{ settled: string | null }>(b.pool, "select settled from card_auth where id = $1", [pFri.auth!]))!.settled, null);
  // On Oct 5 the hold is still on: only $350 of the $450 is free, so $400 is refused.
  const stillHeld = await pretend(b, holdCard, 40_000, "shop", "Too Soon Shop");
  assert.equal(stillHeld.yes, false); assert.match(stillHeld.reason ?? "", /Not enough money/);
  await until(b, "2026-10-06"); // closes Monday Oct 5
  assert.equal(await bal(b, GL.cardsToSettle), 0);
  assert.equal(await bal(b, GL.fed), fedBefore - (due.out - due.inter) - (10_000 - 50));
  assert.equal(await bal(b, GL.inCards), inBefore - due.inter - 50);
  assert.equal((await one<{ settled: string | null }>(b.pool, "select settled from card_auth where id = $1", [pFri.auth!]))!.settled, "2026-10-05");
  // The five-day hold ended by itself, and its money is free again.
  const h = (await one<{ status: string }>(b.pool, "select status from card_auth where id = $1", [holdAuth]))!;
  assert.equal(h.status, "expired"); assert.equal((await one<{ n: number }>(b.pool, "select count(*)::int n from hold where auth = $1", [holdAuth]))!.n, 0);
  assert.equal((await one<{ n: number }>(b.pool, "select count(*)::int n from hold where auth is not null"))!.n, 0);
  // A payment still on hold could now be finalized; nothing is blocked by the expired hold.
  assert.equal(await bal(b, holdAcct), -45_000);
  // Before the hold ends its money cannot be used; after it ends the money is free again.
  const tooSoon = await pretend(b, holdCard, 40_000, "shop", "Too Soon Shop");
  assert.equal(tooSoon.yes, true, "the hold expired, so the money is free again");
  assert.equal(await bal(b, holdAcct), -5_000);
  void csBefore2;
});

test("credit cards are the partner's: application, state, monthly balance and our share, not on our books", async () => {
  const before = await many<{ id: string; balance: number }>(b.pool, "select id, balance from acct order by id");
  const cust = await customer(b, "Credit Cora");
  const app = await ok<{ app: string }>(b, "teller", "card.credit.apply", { customer: cust });
  assert.equal(app.app, "P-0001");
  assert.equal((await one<{ kind: string }>(b.pool, "select kind from letter where about = $1", [app.app]))!.kind, "card-credit");
  await refused(b, "teller", "card.credit.apply", { customer: cust }, /already/);
  await refused(b, "office", "card.credit.answer", { app: app.app, yes: true }, /credit limit/);
  await ok(b, "office", "card.credit.answer", { app: app.app, yes: true, limit: 500_000 });
  await refused(b, "office", "card.credit.answer", { app: app.app, yes: true, limit: 1_000 }, /already/);
  const rep = await ok<{ share: number }>(b, "office", "card.credit.report", { app: app.app, month: "2026-10-01", balance: 123_456, income: 4_000 });
  assert.equal(rep.share, 1_000, "our share is 25% of the partner's income");
  // Any day in the month lands on the first of that month, so it is one report, not two months.
  await ok(b, "office", "card.credit.report", { app: app.app, month: "2026-10-05", balance: 124_000, income: 4_000 });
  const months = await many<{ month: string; balance: number }>(b.pool, "select month, balance from card_credit_month where app = $1", [app.app]);
  assert.equal(months.length, 1); assert.equal(months[0]!.month, "2026-10-01"); assert.equal(months[0]!.balance, 124_000);
  await refused(b, "office", "card.credit.report", { app: app.app, month: "2026-10-07", balance: 1, income: 1 }, /after today/);
  const cust2 = await customer(b, "Credit Cal"), app2 = (await ok<{ app: string }>(b, "teller", "card.credit.apply", { customer: cust2 })).app;
  await refused(b, "office", "card.credit.answer", { app: app2, yes: false }, /why/);
  await ok(b, "office", "card.credit.answer", { app: app2, yes: false, why: "No income" });
  await refused(b, "office", "card.credit.report", { app: app2, month: "2026-10-01", balance: 100, income: 100 }, /not approved/);
  assert.deepEqual(await many(b.pool, "select id, balance from acct order by id"), before, "the credit card link moves no money in our books");
});

test("the card reads open for staff jobs, show only last four, and keep secrets out", async () => {
  const app: FastifyInstance = buildServer(new Map([["cards", b]]), { web: "/nowhere" });
  const session = async (staff: string): Promise<string> => { const t = randomUUID(); await b.pool.query("insert into session (token_hash, staff, expires) values ($1, $2, now() + interval '5 minutes')", [sha256(t), staff]); return `cb_cards=${t}`; };
  const teller = await session("teller"), fullNumber = show((await one<{ number_secret: string }>(b.pool, "select number_secret from card order by id limit 1"))!.number_secret);
  let res = await app.inject({ url: "/api/cards/cards", headers: { cookie: teller } });
  assert.equal(res.statusCode, 200); assert.ok(res.body.includes('"last4"')); assert.ok(!res.body.includes(fullNumber)); assert.ok(!res.body.includes("number_secret"));
  const first = (await one<{ id: string; deposit: string; customer: string }>(b.pool, "select k.id, k.deposit, d.customer from card k join deposit d on d.id = k.deposit order by k.id limit 1"))!;
  res = await app.inject({ url: `/api/cards/cards?deposit=${first.deposit}`, headers: { cookie: teller } });
  assert.equal(res.statusCode, 200); assert.ok(!res.body.includes(fullNumber));
  assert.ok((await one<{ n: number }>(b.pool, "select count(*)::int n from log where what = 'looked at cards' and about = $1", [first.deposit]))!.n >= 1);
  res = await app.inject({ url: `/api/cards/cards?customer=${first.customer}`, headers: { cookie: teller } });
  assert.equal(res.statusCode, 200); assert.ok(res.body.includes('"credit"')); assert.ok(!res.body.includes(fullNumber));
  res = await app.inject({ url: "/api/cards/card-disputes", headers: { cookie: teller } });
  assert.equal(res.statusCode, 200); assert.ok(res.body.includes('"D-0001"')); assert.ok(!res.body.includes(fullNumber));
  for (const who of ["board", "admin"]) assert.equal((await app.inject({ url: "/api/cards/cards", headers: { cookie: await session(who) } })).statusCode, 403);
  assert.equal((await app.inject({ url: "/api/cards/cards" })).statusCode, 401);
  assert.equal((await app.inject({ url: "/api/cards/card-disputes", headers: { cookie: await session("auditor") } })).statusCode, 200);
  const noDemo: Bank = { ...b, cfg: { ...b.cfg, demo: false } }, active = (await one<{ id: string }>(b.pool, "select id from card where status = 'active' limit 1"))!;
  const o = await act(noDemo, "teller", "card.pretend", { card: active.id, kind: "shop", merchant: "Alder Bakery", amount: 500 });
  assert.equal(o.status, "refused"); assert.match(o.error ?? "", /demo/);
  await app.close();
});

test("the full copy keeps the card tables, the locked number and the books", async () => {
  const text = (await Array.fromAsync(exportAll(b.pool))).join("");
  assert.ok(text.includes('"card_number":"999999'), "the copy opens the card number under its copy name");
  assert.ok(!text.includes("number_secret"));
  const pool = await createDatabase("test_cards_copy", true);
  await importAll(pool, Readable.from([Buffer.from(text)]));
  assert.equal((await one<{ n: number }>(pool, "select count(*)::int n from card"))!.n, (await one<{ n: number }>(b.pool, "select count(*)::int n from card"))!.n);
  assert.ok((await one<{ n: number }>(pool, "select count(*)::int n from card_auth"))!.n > 0);
  const row = (await one<{ number_secret: string }>(pool, "select number_secret from card order by id limit 1"))!;
  assert.ok(cardOk(show(row.number_secret)));
  assert.deepEqual(await many(pool, "select id, balance from acct order by id"), await many(b.pool, "select id, balance from acct order by id"), "the copy has the same books");
  assert.deepEqual(await proof(pool, true), []);
  await pool.end();
});

test("one payment cannot be paid back twice by returns and cases; a return cannot use case money", async () => {
  // Full return first: a case on the same payment is refused.
  const c1 = await customer(b, "Return Rita"), a1 = await open(b, c1, "checking", 100_000), k1 = await cardFor(b, a1);
  const p1 = await pretend(b, k1, 40_000, "shop", "Alder Bakery");
  await ok(b, "office", "card.return", { auth: p1.auth!, amount: 40_000, why: "Brought it back" });
  await refused(b, "teller", "card.dispute.open", { auths: [p1.auth!], why: "Not mine" }, /already came back|nothing left/);
  // Case first: a return on the same payment is refused.
  const p2 = await pretend(b, k1, 50_000, "shop", "Main Street Grocery");
  const open2 = await ok<{ dispute: string; amount: number }>(b, "teller", "card.dispute.open", { auths: [p2.auth!], why: "I did not buy this" });
  assert.equal(open2.amount, 50_000);
  assert.equal((await one<{ n: number }>(b.pool, "select count(*)::int n from card where replaces = $1 and status = 'ordered'", [k1]))!.n, 1, "a disputed card gets a new card on the way");
  await refused(b, "office", "card.return", { auth: p2.auth!, amount: 10_000, why: "Damaged" }, /cannot be more/);
  await ok(b, "office", "card.dispute.decide", { case: open2.dispute, right: false, why: "The customer made this payment" });
  // A closed case for the customer cannot be opened again.
  const c3 = await customer(b, "Repeat Rob"), a3 = await open(b, c3, "checking", 100_000), k3 = await cardFor(b, a3);
  const p3 = await pretend(b, k3, 30_000, "shop", "Alder Bakery");
  const open3 = await ok<{ dispute: string }>(b, "teller", "card.dispute.open", { auths: [p3.auth!], why: "Not mine" });
  await ok(b, "office", "card.dispute.decide", { case: open3.dispute, right: true, why: "Right" });
  await refused(b, "teller", "card.dispute.open", { auths: [p3.auth!], why: "Again" }, /already came back|nothing left/);
  // A partial return leaves only the rest to dispute.
  const c4 = await customer(b, "Part Pat"), a4 = await open(b, c4, "checking", 100_000), k4 = await cardFor(b, a4);
  const p4 = await pretend(b, k4, 20_000, "shop", "Alder Bakery");
  await ok(b, "office", "card.return", { auth: p4.auth!, amount: 5_000, why: "Part of it" });
  const open4 = await ok<{ dispute: string; amount: number }>(b, "teller", "card.dispute.open", { auths: [p4.auth!], why: "I did not buy this" });
  assert.equal(open4.amount, 15_000);
  await ok(b, "office", "card.dispute.credit", { case: open4.dispute });
  assert.equal(await bal(b, a4), -100_000);
  await ok(b, "office", "card.dispute.decide", { case: open4.dispute, right: true, why: "Right" });
  // An other-bank cash machine fee is part of the disputed money.
  const c5 = await customer(b, "Fee Fay"), a5 = await open(b, c5, "checking", 100_000), k5 = await cardFor(b, a5);
  const p5 = await pretend(b, k5, 10_000, "atm", "Other bank cash machine", { place: "other" });
  assert.equal(await bal(b, a5), -89_750);
  const open5 = await ok<{ dispute: string; amount: number }>(b, "teller", "card.dispute.open", { auths: [p5.auth!], why: "Atm was not mine" });
  assert.equal(open5.amount, 10_250);
  await ok(b, "office", "card.dispute.credit", { case: open5.dispute });
  assert.equal(await bal(b, a5), -100_000);
  await ok(b, "office", "card.dispute.decide", { case: open5.dispute, right: false, why: "The customer took the cash" });
  assert.equal(await bal(b, a5), -89_750);
});

test("a second person is needed to move card money, and the opener of a case does not decide it", async () => {
  const c1 = await customer(b, "Present Pete"), a1 = await open(b, c1, "checking", 100_000), k1 = await cardFor(b, a1);
  const w1 = await act(b, "office", "card.present", { card: k1, kind: "shop", merchant: "Late Shop", amount: 1_000 });
  assert.equal(w1.status, "waiting"); assert.match(w1.why ?? "", /second person/);
  assert.equal((await answer(b, "boss2", w1.key)).status, "done");
  // Return of goods always waits for a second person.
  const p1 = await pretend(b, k1, 5_000, "shop", "Alder Bakery");
  const w2 = await act(b, "office", "card.return", { auth: p1.auth!, amount: 1_000, why: "Broken" });
  assert.equal(w2.status, "waiting"); assert.match(w2.why ?? "", /second person/);
  assert.equal((await answer(b, "boss2", w2.key)).status, "done");
  // A final amount above the hold waits; a final amount inside the hold does not.
  const h1 = await pretend(b, k1, 10_000, "shop", "Gas and Go", { hold: true });
  const w3 = await act(b, "office", "card.final", { auth: h1.auth!, final: 12_000 });
  assert.equal(w3.status, "waiting"); assert.match(w3.why ?? "", /second person/);
  assert.equal((await answer(b, "boss2", w3.key)).status, "done");
  const h2 = await pretend(b, k1, 10_000, "shop", "Gas and Go", { hold: true });
  assert.equal((await act(b, "office", "card.final", { auth: h2.auth!, final: 8_000 })).status, "done");
  // Money back for now above the teller limit waits; so does a decision that pays that much.
  const low: Bank = { ...b, cfg: { ...b.cfg, tellerLimit: 10_000 } };
  const c2 = await customer(b, "High Hana"), a2 = await open(b, c2, "checking", 100_000), k2 = await cardFor(b, a2);
  const p2 = await pretend(b, k2, 20_000, "shop", "Alder Bakery");
  const case2 = (await ok<{ dispute: string }>(b, "teller", "card.dispute.open", { auths: [p2.auth!], why: "Not mine" })).dispute;
  const w4 = await act(low, "office", "card.dispute.credit", { case: case2 });
  assert.equal(w4.status, "waiting"); assert.match(w4.why ?? "", /teller limit/);
  assert.equal((await answer(low, "boss2", w4.key)).status, "done");
  await ok(b, "boss", "card.dispute.decide", { case: case2, right: true, why: "Right" });
  const c3 = await customer(b, "High Hugo"), a3 = await open(b, c3, "checking", 100_000), k3 = await cardFor(b, a3);
  const p3 = await pretend(b, k3, 20_000, "shop", "Alder Bakery");
  const case3 = (await ok<{ dispute: string }>(b, "teller", "card.dispute.open", { auths: [p3.auth!], why: "Not mine" })).dispute;
  const w5 = await act(low, "office", "card.dispute.decide", { case: case3, right: true, why: "Right" });
  assert.equal(w5.status, "waiting"); assert.match(w5.why ?? "", /teller limit/);
  assert.equal((await answer(low, "boss2", w5.key)).status, "done");
  // The person who opened a case cannot decide it.
  const c4 = await customer(b, "Owner Olga"), a4 = await open(b, c4, "checking", 100_000), k4 = await cardFor(b, a4);
  const p4 = await pretend(b, k4, 10_000, "shop", "Alder Bakery");
  const case4 = (await ok<{ dispute: string }>(b, "office", "card.dispute.open", { auths: [p4.auth!], why: "Not mine" })).dispute;
  await refused(b, "office", "card.dispute.decide", { case: case4, right: false, why: "No error" }, /opened this case/);
  await ok(b, "boss", "card.dispute.decide", { case: case4, right: false, why: "No error" });
});

test("owedToUs follows every path of a card case and is zero when the case closes", async () => {
  const base = await bal(b, GL.owedToUs), coBase = await bal(b, GL.coFraud);
  const pay = async (who: string, amount: number): Promise<{ acct: string; card: string; auth: number }> => {
    const c = await customer(b, who), acct = await open(b, c, "checking", 100_000), card = await cardFor(b, acct);
    const p = await pretend(b, card, amount, "shop", "Alder Bakery");
    return { acct, card, auth: p.auth! };
  };
  // 1. Chargeback answered won before any money back.
  {
    const { acct, auth } = await pay("Won First", 20_000);
    const d = (await ok<{ dispute: string }>(b, "teller", "card.dispute.open", { auths: [auth], why: "Not mine" })).dispute;
    await ok(b, "office", "card.chargeback.send", { case: d });
    const fed = await bal(b, GL.fed);
    await ok(b, "office", "card.chargeback.answer", { case: d, won: true });
    assert.equal(await bal(b, GL.fed), fed + 20_000);
    assert.equal(await bal(b, GL.owedToUs), base - 20_000);
    await ok(b, "office", "card.dispute.decide", { case: d, right: true, why: "Right" });
    assert.equal(await bal(b, acct), -100_000); assert.equal(await bal(b, GL.owedToUs), base);
    const row = (await one<{ state: string; written_off: number; credited: number }>(b.pool, "select state, written_off, credited from card_dispute where id = $1", [d]))!;
    assert.equal(row.state, "closed"); assert.equal(row.written_off, 0); assert.equal(row.credited, 20_000);
  }
  // 2. Withheld $50, chargeback won, then decided right.
  {
    const { acct, auth } = await pay("Won Withheld", 30_000);
    const d = (await ok<{ dispute: string }>(b, "teller", "card.dispute.open", { auths: [auth], why: "Not mine" })).dispute;
    await ok(b, "office", "card.dispute.credit", { case: d, withhold: 5_000 });
    assert.equal(await bal(b, GL.owedToUs), base + 25_000);
    await ok(b, "office", "card.chargeback.send", { case: d });
    const fed = await bal(b, GL.fed);
    await ok(b, "office", "card.chargeback.answer", { case: d, won: true });
    assert.equal(await bal(b, GL.fed), fed + 30_000); assert.equal(await bal(b, GL.owedToUs), base - 5_000);
    await ok(b, "office", "card.dispute.decide", { case: d, right: true, why: "Right" });
    assert.equal(await bal(b, acct), -100_000); assert.equal(await bal(b, GL.owedToUs), base);
    assert.equal(await bal(b, GL.coFraud), coBase);
  }
  // 3. Withheld $50, chargeback lost, then decided right: the bank pays the rest and books it all as a loss.
  {
    const { acct, auth } = await pay("Lost Withheld", 30_000);
    const d = (await ok<{ dispute: string }>(b, "teller", "card.dispute.open", { auths: [auth], why: "Not mine" })).dispute;
    await ok(b, "office", "card.dispute.credit", { case: d, withhold: 5_000 });
    await ok(b, "office", "card.chargeback.send", { case: d });
    await ok(b, "office", "card.chargeback.answer", { case: d, won: false });
    assert.equal(await bal(b, GL.coFraud), coBase + 25_000); assert.equal(await bal(b, GL.owedToUs), base);
    await ok(b, "office", "card.dispute.decide", { case: d, right: true, why: "Right" });
    assert.equal(await bal(b, acct), -100_000); assert.equal(await bal(b, GL.owedToUs), base);
    assert.equal(await bal(b, GL.coFraud), coBase + 30_000);
  }
  // 4. No chargeback sent, decided right: the whole amount is the bank's loss, not money owed to us.
  {
    const { acct, auth } = await pay("No Chargeback", 20_000);
    const d = (await ok<{ dispute: string }>(b, "teller", "card.dispute.open", { auths: [auth], why: "Not mine" })).dispute;
    await ok(b, "office", "card.dispute.decide", { case: d, right: true, why: "Right" });
    assert.equal(await bal(b, acct), -100_000); assert.equal(await bal(b, GL.owedToUs), base);
    const row = (await one<{ written_off: number }>(b.pool, "select written_off from card_dispute where id = $1", [d]))!;
    assert.equal(row.written_off, 20_000);
  }
  // 5. Money back for now, then no error: the customer pays it back and owed to us ends at zero.
  {
    const { acct, auth } = await pay("Wrong After Credit", 20_000);
    const d = (await ok<{ dispute: string }>(b, "teller", "card.dispute.open", { auths: [auth], why: "Not mine" })).dispute;
    await ok(b, "office", "card.dispute.credit", { case: d });
    assert.equal(await bal(b, GL.owedToUs), base + 20_000);
    await ok(b, "office", "card.dispute.decide", { case: d, right: false, why: "The customer did this" });
    assert.equal(await bal(b, acct), -80_000); assert.equal(await bal(b, GL.owedToUs), base);
  }
  // 6. Chargeback lost before any money back, then decided right: the bank pays and books the loss.
  {
    const { acct, auth } = await pay("Lost First", 20_000);
    const d = (await ok<{ dispute: string }>(b, "teller", "card.dispute.open", { auths: [auth], why: "Not mine" })).dispute;
    await ok(b, "office", "card.chargeback.send", { case: d });
    await ok(b, "office", "card.chargeback.answer", { case: d, won: false });
    assert.equal(await bal(b, GL.owedToUs), base);
    await ok(b, "office", "card.dispute.decide", { case: d, right: true, why: "Right" });
    assert.equal(await bal(b, acct), -100_000); assert.equal(await bal(b, GL.owedToUs), base);
    const row = (await one<{ written_off: number }>(b.pool, "select written_off from card_dispute where id = $1", [d]))!;
    assert.equal(row.written_off, 20_000);
  }
});

test("ends soon replacement: a lost card still stops at once, and turning on the new card stops the old one", async () => {
  const c1 = await customer(b, "Ends Eve"), a1 = await open(b, c1, "checking", 100_000), k1 = await cardFor(b, a1);
  await b.pool.query("update card set ends = $2 where id = $1", [k1, addDays(await dayOf(b), 14)]);
  const e1 = await ok<{ card: string; replaces: string }>(b, "teller", "card.replace", { card: k1, why: "endsSoon" });
  assert.equal(e1.replaces, k1);
  const lost = await ok<{ card: string; replaces: string }>(b, "teller", "card.replace", { card: k1, why: "lost" });
  assert.equal(lost.replaces, k1); assert.equal(lost.card, e1.card);
  assert.equal((await one<{ status: string }>(b.pool, "select status from card where id = $1", [k1]))!.status, "replaced");
  assert.equal((await one<{ n: number }>(b.pool, "select count(*)::int n from card where replaces = $1 and status <> 'closed'", [k1]))!.n, 1);
  let r = await pretend(b, k1, 500); assert.equal(r.yes, false); assert.match(r.reason ?? "", /replaced/);
  // Turning on the replacement stops the old card that was left on.
  const c2 = await customer(b, "Double Dee"), a2 = await open(b, c2, "checking", 100_000), k2 = await cardFor(b, a2);
  await b.pool.query("update card set ends = $2 where id = $1", [k2, addDays(await dayOf(b), 14)]);
  const e2 = await ok<{ card: string }>(b, "teller", "card.replace", { card: k2, why: "endsSoon" });
  assert.equal((await one<{ status: string }>(b.pool, "select status from card where id = $1", [k2]))!.status, "active");
  await ok(b, "teller", "card.activate", { card: e2.card });
  assert.equal((await one<{ status: string }>(b.pool, "select status from card where id = $1", [k2]))!.status, "replaced");
  r = await pretend(b, k2, 500); assert.equal(r.yes, false); assert.match(r.reason ?? "", /replaced/);
  // A locked card near its end gets a new card at night, then ends.
  const c3 = await customer(b, "Locked Lou"), a3 = await open(b, c3, "checking", 100_000), k3 = await cardFor(b, a3);
  await ok(b, "teller", "card.lock", { card: k3 });
  await b.pool.query("update card set ends = $2 where id = $1", [k3, await dayOf(b)]);
  await until(b, addDays(await dayOf(b), 1));
  assert.equal((await one<{ status: string }>(b.pool, "select status from card where id = $1", [k3]))!.status, "ended");
  const repl = await one<{ id: string; status: string }>(b.pool, "select id, status from card where replaces = $1 and status <> 'closed'", [k3]);
  assert.ok(repl && repl.status === "ordered");
});

test("an account with an open case cannot be closed; a blocked take-back waits with a task; the no-error letter says only what we do", async () => {
  const c1 = await customer(b, "Close Cara"), a1 = await open(b, c1, "checking", 100_000), k1 = await cardFor(b, a1);
  const p1 = await pretend(b, k1, 20_000, "shop", "Alder Bakery");
  const case1 = (await ok<{ dispute: string }>(b, "teller", "card.dispute.open", { auths: [p1.auth!], why: "Not mine" })).dispute;
  await refused(b, "teller", "deposit.close", { deposit: a1 }, /card case/);
  await ok(b, "office", "card.dispute.decide", { case: case1, right: false, why: "No error" });
  // A take-back on a blocked account waits with a task.
  const c2 = await customer(b, "Blocked Bea"), a2 = await open(b, c2, "checking", 100_000), k2 = await cardFor(b, a2);
  const p2 = await pretend(b, k2, 20_000, "shop", "Alder Bakery");
  const case2 = (await ok<{ dispute: string }>(b, "teller", "card.dispute.open", { auths: [p2.auth!], why: "Not mine" })).dispute;
  await ok(b, "office", "card.dispute.credit", { case: case2 });
  const blockId = (await one<{ id: number }>(b.pool, "insert into block (deposit, way, kind, why, from_day) values ($1,'out','test','A court order',(select day from bank_day)) returning id", [a2]))!.id;
  const w = await ok<{ result: string }>(b, "office", "card.dispute.decide", { case: case2, right: false, why: "No error" });
  assert.equal(w.result, "waiting");
  let row: { state: string; result: string | null; credited: number } = (await one<{ state: string; result: string | null; credited: number }>(b.pool, "select state, result, credited from card_dispute where id = $1", [case2]))!;
  assert.equal(row.state, "provisional"); assert.equal(row.credited, 20_000);
  assert.equal((await one<{ n: number }>(b.pool, "select count(*)::int n from task where area = 'cards' and about = $1 and done is null and text ilike '%take back%'", [case2]))!.n, 1);
  assert.equal(await bal(b, a2), -100_000, "the money stays with the customer while the block is on");
  await b.pool.query("update block set lifted = (select day from bank_day) where id = $1", [blockId]);
  await ok(b, "office", "card.dispute.decide", { case: case2, right: false, why: "No error" });
  row = (await one<{ state: string; result: string; credited: number }>(b.pool, "select state, result, credited from card_dispute where id = $1", [case2]))!;
  assert.equal(row.state, "closed"); assert.equal(row.result, "wrong"); assert.equal(row.credited, 0);
  assert.equal(await bal(b, a2), -80_000, "the money is taken back after the block is lifted");
  assert.equal((await one<{ n: number }>(b.pool, "select count(*)::int n from task where area = 'cards' and about = $1 and done is null", [case2]))!.n, 0);
  const letter = (await one<{ body: string }>(b.pool, "select body from letter where about = $1 order by id desc limit 1", [case2]))!;
  assert.match(letter.body, /took back/); assert.doesNotMatch(letter.body, /5 business days/);
});

test("the city bank has no debit cards", async () => {
  const cb = await bank("cards_city", "city", "2026-10-01");
  try {
    const cust = await customer(cb, "City Hall", "government"), acct = await open(cb, cust, "checking", 100_000);
    await refused(cb, "teller", "card.issue", { deposit: acct }, /city/);
  } finally { await clean(cb); await cb.pool.end(); }
});

test("a case with money back for now is not late until its long stop date", async () => {
  const cb = await bank("cards_overdue", "bank", "2026-10-01");
  let app: FastifyInstance | null = null;
  try {
    const cust = await customer(cb, "Late Lena"), acct = await open(cb, cust, "checking", 100_000);
    await cb.pool.query("update deposit set opened = '2026-08-01' where id = $1", [acct]);
    const card = await cardFor(cb, acct);
    const p = await pretend(cb, card, 10_000, "shop", "Alder Bakery");
    const d = (await ok<{ dispute: string }>(cb, "teller", "card.dispute.open", { auths: [p.auth!], why: "Not mine" })).dispute;
    await ok(cb, "office", "card.dispute.credit", { case: d });
    const c2 = await customer(cb, "Open Otto"), a2 = await open(cb, c2, "checking", 100_000);
    await cb.pool.query("update deposit set opened = '2026-08-01' where id = $1", [a2]);
    const k2 = await cardFor(cb, a2), p2 = await pretend(cb, k2, 10_000, "shop", "Alder Bakery");
    const openCase = (await ok<{ dispute: string }>(cb, "teller", "card.dispute.open", { auths: [p2.auth!], why: "Not mine" })).dispute;
    await cb.pool.query("update bank_day set day = '2026-10-20'");
    app = buildServer(new Map([["cards_overdue", cb]]), { web: "/nowhere" });
    const t = randomUUID();
    await cb.pool.query("insert into session (token_hash, staff, expires) values ($1,'auditor', now() + interval '5 minutes')", [sha256(t)]);
    const res = await app.inject({ url: "/api/cards_overdue/card-disputes", headers: { cookie: `cb_cards_overdue=${t}` } });
    assert.equal(res.statusCode, 200);
    const rows = (res.json() as { rows: { id: string; overdue: boolean }[] }).rows;
    assert.equal(rows.find((r) => r.id === d)?.overdue, false, "money back for now: the long stop date is later");
    assert.equal(rows.find((r) => r.id === openCase)?.overdue, true, "open case: the 10 business day date has passed");
  } finally { if (app) await app.close(); await clean(cb); await cb.pool.end(); }
});

test("a card payment cannot overdraw an account without the products area's yes", async () => {
  const cust = await customer(b, "Over Ollie"), acct = await open(b, cust, "checking", 5_000), card = await cardFor(b, acct);
  const r = await pretend(b, card, 6_000, "shop", "Alder Bakery");
  assert.equal(r.yes, false); assert.match(r.reason ?? "", /Not enough money/);
  const h = await pretend(b, card, 4_000, "shop", "Gas and Go", { hold: true });
  assert.equal(h.yes, true);
  await refused(b, "office", "card.final", { auth: h.auth!, final: 6_000 }, /Not enough money/);
});

test("a pretend difference in the network file makes a task, and answering it finishes the task", async () => {
  const day = await dayOf(b);
  const noDemo: Bank = { ...b, cfg: { ...b.cfg, demo: false } };
  const o = await act(noDemo, "teller", "card.pretend.diff", {});
  assert.equal(o.status, "refused"); assert.match(o.error ?? "", /demo/);
  const made = await ok<{ day: string; ref: string }>(b, "teller", "card.pretend.diff", {});
  assert.equal(made.day, day);
  await until(b, addDays(day, 1));
  const m = (await one<{ diffs: number; note: string; resolved: string | null }>(b.pool, "select diffs, note, resolved from card_match where day = $1", [day]))!;
  assert.ok(m.diffs >= 1); assert.match(m.note, /ghost/);
  assert.equal(m.resolved, null);
  const task = await one<{ text: string }>(b.pool, "select text from task where area = 'cards' and about = $1 and done is null", [`match-${day}`]);
  assert.ok(task); assert.match(task.text, /difference/);
  await ok(b, "office", "card.match.answer", { day, why: "It is not our payment." });
  assert.equal((await one<{ n: number }>(b.pool, "select count(*)::int n from task where area = 'cards' and about = $1 and done is null", [`match-${day}`]))!.n, 0);
  await refused(b, "office", "card.match.answer", { day, why: "Again" }, /answered already/);
});
