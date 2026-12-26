import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { addBusinessDays, addDays, addMonths, GL, ruleOn, RULES } from "@cb/engine";
import { many, one, tx } from "../src/db.ts";
import type { Bank } from "../src/db.ts";
import type { Ctx } from "../src/ledger.ts";
import { clearItem } from "../src/unclear.ts";
import { depositByPicture, stopped } from "../src/areas/checks.ts";
import { act, answer, bal, bank, clean, customer, dayOf, ok, open, refused, until } from "./helpers.ts";

let b: Bank;
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const old = async (id: string): Promise<void> => { await b.pool.query("update deposit set opened = $2 where id = $1", [id, "2026-01-02"]); };
const acctNo = async (id: string): Promise<string> => (await one<{ number: string }>(b.pool, "select number from deposit where id = $1", [id]))!.number;
const withCtx = <T>(fn: (c: Ctx) => Promise<T>): Promise<T> => tx(b.pool, async (q) => fn({ q, bank: b, day: await dayOf(b), staff: "teller", command: null }));
const pic = (n: string): { data: string; type: string; name: string } => ({ data: PNG, type: "image/png", name: `${n}.png` });
const makeAcct = async (name: string, amount = 100_000): Promise<{ c: string; id: string; no: string }> => {
  const c = await customer(b, name), id = await open(b, c, "checking", amount);
  await old(id);
  return { c, id, no: await acctNo(id) };
};

before(async () => { b = await bank("checks", "bank", "2026-09-01"); });
after(async () => { await clean(b); await b.pool.end(); });

test("E1/E4: old check.in inputs work; $275 next day and the rest in 2 days; cash is not a check; the picture file goes to the Fed next day", async () => {
  const ann = await customer(b, "Ann Holder"), chk = await open(b, ann, "checking", 1_000_000), sav = await open(b, ann, "savings", 1_000_000);
  await old(chk); await old(sav);
  const day = await dayOf(b);
  await ok(b, "teller", "check.in", { deposit: chk, amount: 20_000 });
  await ok(b, "teller", "check.in", { deposit: chk, amount: 100_000 });
  await ok(b, "teller", "cash.in", { deposit: chk, amount: 500_000 });
  const holds = await many<{ until: string; amount: number; why: string }>(b.pool, "select until, sum(amount)::bigint amount, why from hold group by until, why order by until");
  assert.deepEqual(holds, [{ until: addBusinessDays(day, 1), amount: 27_500, why: "Check deposit" }, { until: addBusinessDays(day, 2), amount: 92_500, why: "Check deposit" }]);
  const items = await many<{ routing: string; account: string; number: string; amount: number; kind: string; day: string; state: string }>(b.pool, "select * from check_item order by id");
  assert.equal(items.length, 2, "cash made no check row");
  assert.equal(items[0]!.kind, "other"); assert.equal(items[0]!.routing, "990000990"); assert.equal(items[0]!.state, "taken"); assert.equal(items[0]!.day, day);
  assert.notEqual(items[0]!.number, items[1]!.number);
  await refused(b, "teller", "move", { from: chk, to: sav, amount: 1_600_001 }, /15000.00 can leave/);
  const next = addBusinessDays(day, 1);
  await until(b, next);
  const file = await one<{ way: string; items: number; amount: number; content: string }>(b.pool, "select way, items, amount, content from check_file where way = 'out' order by id desc limit 1");
  assert.ok(file); assert.equal(file.items, 2); assert.equal(file.amount, 120_000); assert.match(file.content, new RegExp(`^CHECKPICTURE 1 ${b.cfg.routing} ${day}\\n`));
  assert.equal(await bal(b, GL.checksOut), 120_000);
  assert.equal((await one<{ state: string }>(b.pool, "select state from check_item order by id limit 1"))!.state, "sent");
  const fed = await bal(b, GL.fed);
  await until(b, addBusinessDays(day, 2));
  assert.equal(await bal(b, GL.checksOut), 0); assert.equal(await bal(b, GL.fed), fed + 120_000);
  const done = await many<{ state: string; fed_day: string }>(b.pool, "select state, fed_day from check_item order by id");
  assert.ok(done.every((x) => x.state === "cleared" && x.fed_day === next));
});

test("E1: government and bank checks are free next day; our own check is paid inside at the close and is not in the file", async () => {
  const annAcct = await one<{ id: string }>(b.pool, "select d.id from deposit d join customer c on c.id = d.customer where c.name = 'Ann Holder' and d.product = 'checking'"),
    ann = annAcct!.id, bob = await makeAcct("Bob Maker", 1_000_000), day = await dayOf(b), next = addBusinessDays(day, 1);
  const before = await bal(b, ann), letters = (await one<{ n: number }>(b.pool, "select count(*) n from letter where kind = 'hold'"))!.n;
  await ok(b, "teller", "check.in", { deposit: ann, amount: 400_000, kind: "government", number: "G1" });
  await ok(b, "teller", "check.in", { deposit: bob.id, amount: 200_000, kind: "bank", number: "B1" });
  await ok(b, "teller", "check.in", { deposit: ann, amount: 50_000, kind: "own", account: bob.no, number: "O1" });
  const holds = await many<{ deposit: string; until: string; amount: number }>(b.pool, "select deposit, until, sum(amount)::bigint amount from hold where entry in (select entry from check_item where day = $1) group by deposit, until order by deposit, until", [day]);
  assert.deepEqual(holds, [{ deposit: ann, until: next, amount: 450_000 }, { deposit: bob.id, until: next, amount: 200_000 }]);
  assert.equal((await one<{ n: number }>(b.pool, "select count(*) n from letter where kind = 'hold'"))!.n, letters, "no longer hold for a plain next-day check");
  const own = await one<{ id: number; kind: string; routing: string; state: string }>(b.pool, "select id, kind, routing, state from check_item where number = 'O1'");
  assert.equal(own!.kind, "own"); assert.equal(own!.routing, b.cfg.routing); assert.equal(own!.state, "taken");
  await until(b, next);
  const ownAfter = await one<{ state: string; reason: string }>(b.pool, "select state, reason from check_item where number = 'O1'");
  assert.deepEqual(ownAfter, { state: "paid", reason: "Paid inside our bank" });
  assert.equal(await bal(b, bob.id), -1_150_000, "Bob paid 50,000 inside our bank");
  assert.equal(await bal(b, ann), before - 400_000 - 50_000);
  const file = await one<{ items: number; content: string }>(b.pool, "select items, content from check_file where way = 'out' and day = $1", [day]);
  assert.equal(file!.items, 2); assert.ok(!file!.content.includes("|O1|"));
});

test("E1: new accounts, large deposits, doubtful checks and repeated overdrafts hold longer and make a notice letter", async () => {
  const day = await dayOf(b), next = addBusinessDays(day, 1), day2 = addBusinessDays(day, 2), day7 = addBusinessDays(day, 7), day9 = addBusinessDays(day, 9);
  // New account: first 30 days. $6,725 of a government check next day; the rest on the 9th business day.
  const carol = await customer(b, "Carol New"), carolAcct = await open(b, carol, "checking", 100_000), carolNo = await acctNo(carolAcct);
  await ok(b, "teller", "check.in", { deposit: carolAcct, amount: 1_000_000, kind: "government", number: "N1" });
  await ok(b, "teller", "check.in", { deposit: carolAcct, amount: 100_000, kind: "other", number: "N2" });
  const ch = await many<{ until: string; amount: number; why: string }>(b.pool, "select until, sum(amount)::bigint amount, why from hold where deposit = $1 group by until, why order by until", [carolAcct]);
  assert.deepEqual(ch, [{ until: next, amount: 672_500, why: "Check deposit" }, { until: day9, amount: 427_500, why: "New account hold" }]);
  const n1 = await one<{ id: number }>(b.pool, "select id from check_item where number = 'N1'"), n2 = await one<{ id: number }>(b.pool, "select id from check_item where number = 'N2'");
  const notice = await one<{ title: string; body: string; about: string }>(b.pool, "select title, body, about from letter where kind = 'hold' and about = $1", [`check-${n1!.id}`]);
  assert.ok(notice);
  // 12 CFR 229.13(g): account code, date of deposit, amount delayed, reason, and the day it is free.
  assert.match(notice.body, new RegExp(`ending in ${carolNo.slice(-4)}`)); assert.match(notice.body, new RegExp(day)); assert.match(notice.body, /3,275\.00/);
  assert.match(notice.body, /New account/); assert.match(notice.body, new RegExp(day9));
  assert.ok(await one(b.pool, "select 1 from letter where kind = 'hold' and about = $1", [`check-${n2!.id}`]), "the other-kind check on a new account is held 9 days and gets its own notice");
  // Doubtful collection: held 7 business days, reason in the notice and the refund sentence.
  const dave = await makeAcct("Dave Doubt", 300_000);
  await ok(b, "teller", "check.in", { deposit: dave.id, amount: 100_000, number: "D1", doubtful: "The signature looks wrong" });
  assert.deepEqual(await many(b.pool, "select until, sum(amount)::bigint amount from hold where deposit = $1 group by until", [dave.id]), [{ until: day7, amount: 100_000 }]);
  const dl = await one<{ id: number }>(b.pool, "select id from check_item where number = 'D1'"), dNotice = await one<{ body: string }>(b.pool, "select body from letter where kind = 'hold' and about = $1", [`check-${dl!.id}`]);
  assert.match(dNotice!.body, /Doubtful collection \(The signature looks wrong\)/); assert.match(dNotice!.body, /refund that fee/);
  // Large deposit: two checks of $5,000 on one day. The part above $6,725 goes to the 7th business day.
  const erin = await makeAcct("Erin Large", 1_000_000);
  await ok(b, "teller", "check.in", { deposit: erin.id, amount: 500_000, number: "L1" });
  await ok(b, "teller", "check.in", { deposit: erin.id, amount: 500_000, number: "L2" });
  assert.deepEqual(await many(b.pool, "select until, sum(amount)::bigint amount from hold where deposit = $1 group by until order by until", [erin.id]), [{ until: next, amount: 27_500 }, { until: day2, amount: 645_000 }, { until: day7, amount: 327_500 }]);
  const l2 = await one<{ id: number }>(b.pool, "select id from check_item where number = 'L2'"), l2Notice = await one<{ body: string }>(b.pool, "select body from letter where kind = 'hold' and about = $1", [`check-${l2!.id}`]);
  assert.match(l2Notice!.body, /Large deposit/); assert.match(l2Notice!.body, /3,275\.00/);
  // Repeated overdrafts: overdraw by $6,900 on one banking day and stay negative to the next.
  const eve = await customer(b, "Eve Over"), eveAcct = await open(b, eve, "checking", 10_000), eveNo = await acctNo(eveAcct);
  await old(eveAcct);
  const firstFile = `CHECKFILE 1 ${day}\n701|${eveNo}|700000|Alder Bakery|${day}\n`;
  const r1 = await ok<{ waiting: number }>(b, "office", "check.file", { content: firstFile });
  assert.equal(r1.waiting, 1);
  const item = await one<{ id: number }>(b.pool, "select id from on_us where check_no = '701'");
  const o = await act(b, "office", "check.decide", { item: item!.id, pay: true });
  assert.equal(o.status, "waiting"); assert.match(o.why ?? "", /second person/);
  assert.equal((await answer(b, "boss2", o.key)).status, "done");
  assert.equal(await bal(b, eveAcct), 690_000, "the customer is below zero by $6,900");
  await until(b, next);
  const today2 = await dayOf(b);
  await ok(b, "teller", "check.in", { deposit: eveAcct, amount: 50_000, number: "E1" });
  const eh = await many<{ until: string; amount: number; why: string }>(b.pool, "select until, amount, why from hold where deposit = $1", [eveAcct]);
  assert.deepEqual(eh, [{ until: addBusinessDays(today2, 7), amount: 50_000, why: "Repeated overdrafts hold" }]);
  const el = await one<{ id: number }>(b.pool, "select id from check_item where number = 'E1'"), eNotice = await one<{ body: string }>(b.pool, "select body from letter where kind = 'hold' and about = $1", [`check-${el!.id}`]);
  assert.match(eNotice!.body, /Repeated overdrafts/);
});

test("E2/fix 5: a returned check takes the money below zero with a fee, a letter, a task and no holds; redeposit once; through checksOut or fed", async () => {
  const day = await dayOf(b), next = addBusinessDays(day, 1);
  const frank = await makeAcct("Frank Return", 100_000);
  const dep = await ok<{ check: number; entry: number }>(b, "teller", "check.in", { deposit: frank.id, amount: 200_000, number: "F1" });
  await until(b, addBusinessDays(day, 2));
  const f1 = await one<{ id: number; entry: number; routing: string; account: string; number: string; state: string; fed_day: string }>(b.pool, "select * from check_item where id = $1", [dep.check]);
  assert.equal(f1!.state, "cleared");
  await ok(b, "teller", "cash.out", { deposit: frank.id, amount: 300_000 });
  assert.equal(await bal(b, frank.id), 0);
  const beforeFee = await bal(b, GL.inAccountFees), beforeFed = await bal(b, GL.fed), today = await dayOf(b);
  const r = await ok<{ entry: number; fee: number }>(b, "office", "check.return", { check: dep.check, reason: "Not enough money" });
  assert.equal(r.fee, 3_000);
  assert.equal(await bal(b, frank.id), 203_000, "the money left even though it was gone: $2,000 and a $30 fee below zero");
  assert.equal(await bal(b, GL.inAccountFees), beforeFee - 3_000);
  assert.equal(await bal(b, GL.fed), beforeFed - 200_000, "the check was already collected, so it goes back through the Fed");
  assert.equal((await one<{ n: number }>(b.pool, "select count(*) n from hold where entry = $1", [f1!.entry]))!.n, 0);
  const back = await one<{ state: string; return_reason: string; fee: number; returned: string; return_entry: number }>(b.pool, "select state, return_reason, fee, returned, return_entry from check_item where id = $1", [dep.check]);
  assert.deepEqual(back, { state: "returned", return_reason: "Not enough money", fee: 3_000, returned: today, return_entry: r.entry });
  const letter = await one<{ title: string; body: string }>(b.pool, "select title, body from letter where kind = 'return' and customer = $1", [frank.c]);
  assert.match(letter!.body, /2,000\.00/); assert.match(letter!.body, /Not enough money/); assert.match(letter!.body, /2,030\.00/);
  const task = await one<{ text: string; due: string; page: string; done: string | null }>(b.pool, "select text, due, page, done from task where area = 'checks' and about = $1", [`return-${dep.check}`]);
  assert.ok(task); assert.equal(task.done, null); assert.equal(task.page, "checks-back"); assert.equal(task.due, addDays(today, 10)); assert.match(task.text, /Collect the money/);
  await refused(b, "office", "check.return", { check: dep.check, reason: "Again" }, /on its way|collected/);
  // Deposit it a second time once. The second deposit is held up to 7 business days and gets a notice.
  const redep = await ok<{ check: number }>(b, "teller", "check.in", { deposit: frank.id, amount: 200_000, routing: f1!.routing, account: f1!.account, number: f1!.number });
  const second = await one<{ state: string; redeposit_of: number; reason: string }>(b.pool, "select state, redeposit_of, reason from check_item where id = $1", [redep.check]);
  assert.equal(second!.redeposit_of, dep.check); assert.equal(second!.state, "taken"); assert.match(second!.reason ?? "", /Returned check deposited again/);
  assert.equal((await one<{ redeposited: boolean }>(b.pool, "select redeposited from check_item where id = $1", [dep.check]))!.redeposited, true);
  assert.deepEqual(await many(b.pool, "select until, amount from hold where entry = (select entry from check_item where id = $1)", [redep.check]), [{ until: addBusinessDays(today, 7), amount: 200_000 }]);
  await refused(b, "teller", "check.in", { deposit: frank.id, amount: 200_000, routing: f1!.routing, account: f1!.account, number: f1!.number }, /deposited before|only once/);
  // A return before collection goes through checksOut. Also an entry that is sent cannot be undone.
  const gina = await makeAcct("Gina Sent", 100_000), gdep = await ok<{ check: number; entry: number }>(b, "teller", "check.in", { deposit: gina.id, amount: 100_000, number: "G1" });
  await until(b, addBusinessDays(today, 1));
  assert.equal((await one<{ state: string }>(b.pool, "select state from check_item where id = $1", [gdep.check]))!.state, "sent");
  await refused(b, "teller", "entry.undo", { entry: gdep.entry, why: "Wrong" }, /A check came back/);
  const outBefore = await bal(b, GL.checksOut), fedBefore2 = await bal(b, GL.fed);
  await ok(b, "office", "check.return", { check: gdep.check, reason: "Stop payment" });
  assert.equal(await bal(b, GL.checksOut), outBefore - 100_000); assert.equal(await bal(b, GL.fed), fedBefore2, "not collected yet, so it comes out of checks on their way");
  // Send the second deposit, return it, then a third deposit is refused: only once.
  await until(b, addBusinessDays(await dayOf(b), 1));
  await ok(b, "office", "check.return", { check: redep.check, reason: "Account closed" });
  await refused(b, "teller", "check.in", { deposit: frank.id, amount: 200_000, routing: f1!.routing, account: f1!.account, number: f1!.number }, /only once/);
  // Wait for the next business day so the rest of the checks are clear.
  await until(b, addBusinessDays(await dayOf(b), 1));
});

test("E3: the daily file pays, holds for a decision, returns for stop/block/stale/duplicate/wrong account, pays a bank check and waits for the business list", async () => {
  await until(b, addBusinessDays(await dayOf(b), 1));
  const day = await dayOf(b);
  const grace = await makeAcct("Grace Pay", 500_000), henry = await makeAcct("Henry Short", 50_000), ivan = await makeAcct("Ivan Blocked", 300_000);
  const judy = await makeAcct("Judy Stop", 300_000), ken = await makeAcct("Ken Business", 300_000);
  await b.pool.query("insert into block (deposit, way, kind, why, from_day) values ($1, 'out', 'test', 'Blocked for a test', $2)", [ivan.id, day]);
  const stop = await ok<{ stop: number }>(b, "teller", "stop.add", { deposit: judy.id, kind: "check", check: "555", reason: "Customer asked", written: true });
  assert.ok(stop.stop > 0);
  const cb = await ok<{ checkbook: number; fee: number }>(b, "teller", "checkbook.order", { deposit: grace.id, first: 100, last: 110 });
  assert.equal(cb.fee, 1_500);
  await ok(b, "teller", "match.file", { deposit: ken.id, items: [{ number: "1700", amount: 100_000, payee: "Alder Bakery" }] });
  const lines = [
    `101|${grace.no}|100000|Alder Bakery|${day}`,
    `150|${grace.no}|15000|Alder Bakery|${day}`,
    `105|${grace.no}|15000|Alder Bakery|${day}`,
    `201|${henry.no}|60000|Alder Bakery|${day}`,
    `301|${ivan.no}|20000|Alder Bakery|${day}`,
    `555|${judy.no}|20000|Alder Bakery|${day}`,
    `102|${grace.no}|10000|Alder Bakery|${addMonths(day, -7)}`,
    `103|${grace.no}|15000|Alder Bakery|${day}`,
    `103|${grace.no}|15000|Alder Bakery|${day}`,
    `401|7999999999|30000|Mystery|${day}`,
    `900|BANK|25000|Cashier check|${day}|bank`,
    `1700|${ken.no}|100000|alder bakery|${day}`,
    `1701|${ken.no}|100000|Wrong Payee|${day}`,
    `1702|${ken.no}|60000|Wrong Payee|${day}`,
  ];
  const content = `CHECKFILE 1 ${day}\n${lines.join("\n")}\n`;
  const res = await ok<{ file: number; paid: number; returned: number; waiting: number; unclear: number }>(b, "office", "check.file", { content });
  assert.deepEqual({ paid: res.paid, returned: res.returned, waiting: res.waiting, unclear: res.unclear }, { paid: 6, returned: 4, waiting: 3, unclear: 1 });
  await refused(b, "office", "check.file", { content }, /loaded before/);
  await refused(b, "office", "check.file", { content: `CHECKFILE 1 2020-01-01\n1|${grace.no}|100|X|${day}\n` }, /CHECKFILE 1/);
  const rows = await many<{ id: number; check_no: string; state: string; reason: string | null; warning: string | null; fee: number; bank_check: boolean; deposit: string | null }>(b.pool, "select * from on_us order by id");
  const by = (n: string): typeof rows[number] => rows.find((r) => r.check_no === n)!;
  assert.equal(by("101").state, "paid"); assert.equal(by("101").warning, null);
  assert.equal(by("150").state, "paid"); assert.match(by("150").warning ?? "", /outside the checkbook ranges/);
  assert.equal(by("105").warning, null);
  assert.equal(by("201").state, "decision"); assert.equal(by("201").reason, "Not enough money");
  assert.equal(by("301").state, "returned"); assert.equal(by("301").reason, "Account blocked");
  assert.equal(by("555").state, "returned"); assert.equal(by("555").reason, "Stop payment");
  assert.equal(by("102").state, "returned"); assert.match(by("102").reason ?? "", /six months old/);
  assert.equal(rows.filter((r) => r.check_no === "103").map((r) => r.state).join(","), "paid,returned");
  assert.equal(by("401").state, "unclear"); assert.match(by("401").reason ?? "", /No account/);
  assert.equal(by("900").state, "paid"); assert.equal(by("900").bank_check, true);
  assert.equal(await bal(b, GL.bankChecks), 25_000, "the bank check was paid from GL.bankChecks because the cash area is not here");
  assert.equal(by("1700").state, "paid"); assert.equal(by("1701").state, "match"); assert.equal(by("1702").state, "match");
  assert.equal(await bal(b, grace.id), -353_500);
  assert.equal(await bal(b, henry.id), -50_000);
  assert.equal(await bal(b, judy.id), -297_500, "the stop payment fee of $25 came out of Judy's account");
  // Wrong account: one unclear item and one acct row X-000001 under GL.unclearOut.
  const x = "X-000001", un = await one<{ id: string; side: string; amount: number; cleared: string | null }>(b.pool, "select id, side, amount, cleared from unclear where id = $1", [x]);
  assert.deepEqual(un, { id: x, side: "out", amount: 30_000, cleared: null });
  assert.equal(await bal(b, x), 30_000);
  const cleared = await withCtx((c) => clearItem(c, x, grace.id, "Found the account"));
  assert.ok(cleared > 0);
  assert.equal(await bal(b, x), 0); assert.equal(await bal(b, grace.id), -323_500);
  assert.equal((await one<{ cleared: string }>(b.pool, "select cleared from unclear where id = $1", [x]))!.cleared, day);
  // Decide a check with not enough money: pay it anyway, one person below the limit.
  const i201 = by("201").id, t201 = await one<{ done: string | null }>(b.pool, "select done from task where about = $1", [`on_us-${i201}`]);
  assert.equal(t201!.done, null);
  await ok(b, "office", "check.decide", { item: i201, pay: true });
  assert.equal(await bal(b, henry.id), 10_000, "Henry is $100 below zero after the check was paid");
  assert.equal((await one<{ state: string; reason: string }>(b.pool, "select state, reason from on_us where id = $1", [i201]))!.state, "paid");
  // A second check above the teller limit needs a second person.
  await ok(b, "office", "check.file", { content: `CHECKFILE 1 ${day}\n202|${henry.no}|600000|Big Payee|${day}\n` });
  const i202 = (await one<{ id: number }>(b.pool, "select id from on_us where check_no = '202'"))!.id;
  const o202 = await act(b, "office", "check.decide", { item: i202, pay: true });
  assert.equal(o202.status, "waiting"); assert.match(o202.why ?? "", /second person/);
  assert.equal((await answer(b, "boss2", o202.key)).status, "done");
  assert.equal(await bal(b, henry.id), 610_000);
  // Send one back with a fee and a letter.
  await ok(b, "office", "check.file", { content: `CHECKFILE 1 ${day}\n203|${henry.no}|10000|Fee Payee|${day}\n` });
  const i203 = (await one<{ id: number }>(b.pool, "select id from on_us where check_no = '203'"))!.id;
  const beforeFee = await bal(b, GL.inAccountFees);
  await ok(b, "office", "check.decide", { item: i203, pay: false });
  assert.equal(await bal(b, GL.inAccountFees), beforeFee - 3_000);
  assert.equal(await bal(b, henry.id), 613_000);
  assert.ok(await one(b.pool, "select 1 from letter where kind = 'return-out' and customer = $1", [henry.c]));
  // Business list: say yes to a check that was not on the list.
  await ok(b, "office", "check.decide", { item: by("1701").id, pay: true });
  assert.equal(await bal(b, ken.id), -100_000);
  assert.equal((await one<{ reason: string }>(b.pool, "select reason from on_us where id = $1", [by("1701").id]))!.reason, "Business said yes");
  // No answer by the close: it goes back (UCC 4-302 midnight deadline).
  await ok(b, "boss", "day.close", { day });
  const i702 = by("1702").id, back702 = await one<{ state: string; reason: string; fee: number }>(b.pool, "select state, reason, fee from on_us where id = $1", [i702]);
  assert.equal(back702!.state, "returned"); assert.match(back702!.reason, /No answer by the set hour/); assert.equal(back702!.fee, 0);
  assert.ok((await one<{ done: string | null }>(b.pool, "select done from task where about = $1", [`on_us-${i702}`]))!.done);
  // Jobs: a teller cannot load the file or decide.
  await assert.rejects(act(b, "teller", "check.file", { content }, randomUUID()), /job/);
  await assert.rejects(act(b, "teller", "check.decide", { item: i202, pay: true }), /job/);
});

test("E5: stops by check, range and company; six months; renew; fee; written yes; stopped() for other areas", async () => {
  const day = await dayOf(b), months = Number(ruleOn(RULES, "check-stop-months", "bank", day)!.value), end = addMonths(day, months);
  assert.equal(months, 6); assert.equal(ruleOn(RULES, "check-stop-oral-days", "bank", day)?.value, "14");
  assert.equal(ruleOn(RULES, "check-stale-months", "bank", day)?.value, "6");
  const grace = await one<{ id: string }>(b.pool, "select d.id from deposit d join customer c on c.id = d.customer where c.name = 'Grace Pay'"), dep = grace!.id;
  const beforeFee = await bal(b, GL.inAccountFees);
  const one1 = await ok<{ stop: number; end: string; fee: number }>(b, "teller", "stop.add", { deposit: dep, kind: "check", check: "200", reason: "Lost check", written: true });
  assert.equal(one1.end, end); assert.equal(one1.fee, 2_500); assert.equal(await bal(b, GL.inAccountFees), beforeFee - 2_500);
  assert.equal((await withCtx((c) => stopped(c, dep, { check: "200" })))?.id, one1.stop);
  assert.equal(await withCtx((c) => stopped(c, dep, { check: "201" })), null);
  const range = await ok<{ stop: number }>(b, "teller", "stop.add", { deposit: dep, kind: "check", from: "300", to: "310", reason: "Book lost", written: true });
  assert.equal((await withCtx((c) => stopped(c, dep, { check: "305" })))?.id, range.stop);
  assert.equal(await withCtx((c) => stopped(c, dep, { check: "311" })), null);
  const ach = await ok<{ stop: number }>(b, "teller", "stop.add", { deposit: dep, kind: "ach", company: "Vista Verde Utility", amount: 50_000, reason: "Customer stopped it", written: true });
  assert.equal((await withCtx((c) => stopped(c, dep, { company: "vista verde utility", amount: 50_000 })))?.id, ach.stop);
  assert.equal(await withCtx((c) => stopped(c, dep, { company: "Vista Verde Utility", amount: 60_000 })), null);
  await refused(b, "teller", "stop.add", { deposit: dep, kind: "check", check: "200", reason: "No writing", written: false }, /written/);
  await refused(b, "teller", "stop.add", { deposit: dep, kind: "check", reason: "No number", written: true }, /check number/);
  await refused(b, "teller", "stop.add", { deposit: dep, kind: "check", from: "310", to: "300", reason: "Bad range", written: true }, /larger/);
  await refused(b, "teller", "stop.add", { deposit: dep, kind: "ach", reason: "No company", written: true }, /company/);
  await refused(b, "teller", "stop.add", { deposit: dep, kind: "check", check: "12a", reason: "Bad", written: true }, /digits/);
  // Renew for six more months, in writing, with a fee.
  const feeBefore = await bal(b, GL.inAccountFees);
  const renewed = await ok<{ stop: number; end: string; fee: number }>(b, "teller", "stop.renew", { stop: one1.stop, written: true });
  assert.equal(renewed.end, addMonths(end, 6)); assert.equal(renewed.fee, 2_500); assert.equal(await bal(b, GL.inAccountFees), feeBefore - 2_500);
  assert.equal((await withCtx((c) => stopped(c, dep, { check: "200" })))?.id, renewed.stop);
  await refused(b, "teller", "stop.renew", { stop: renewed.stop, written: false }, /written/);
  await ok(b, "teller", "stop.cancel", { stop: renewed.stop });
  assert.equal(await withCtx((c) => stopped(c, dep, { check: "200" })), null);
  // An expired stop cannot be renewed.
  const old = await ok<{ stop: number }>(b, "teller", "stop.add", { deposit: dep, kind: "check", check: "250", reason: "Old", written: true });
  await b.pool.query("update check_stop set end_day = $2 where id = $1", [old.stop, addMonths(day, -1)]);
  await refused(b, "teller", "stop.renew", { stop: old.stop, written: true }, /ended/);
  await assert.rejects(act(b, "auditor", "stop.add", { deposit: dep, kind: "check", check: "1", reason: "x", written: true }, randomUUID()), /job/);
});

test("E6: picture deposits keep front and back, respect daily and item limits, find a copy twice, and wait for review", async () => {
  const day = await dayOf(b);
  const s = await ok<{ picture_limit_day: number; picture_limit_item: number }>(b, "boss", "check.setting", { pictureLimitDay: 150_000, pictureLimitItem: 100_000, matchHour: 15 });
  assert.equal(s.picture_limit_day, 150_000); assert.equal(s.picture_limit_item, 100_000);
  const p = await customer(b, "Paula Picture"), a1 = await open(b, p, "checking", 100_000), a2 = await open(b, p, "savings", 100_000);
  await old(a1); await old(a2);
  const d1 = await ok<{ check: number; entry: number }>(b, "teller", "check.picture", { deposit: a1, amount: 60_000, number: "P1", front: pic("f1"), back: pic("b1") });
  const row = await one<{ picture: boolean; front_doc: number; back_doc: number; state: string }>(b.pool, "select picture, front_doc, back_doc, state from check_item where id = $1", [d1.check]);
  assert.equal(row!.picture, true); assert.equal(row!.state, "taken");
  const docs = await many<{ id: number; type: string; size: number; customer: string }>(b.pool, "select id, type, size, customer from document where about = $1 order by id", [`check-${d1.check}`]);
  assert.equal(docs.length, 2); assert.ok(docs.every((x) => x.type === "image/png" && x.size > 0 && x.customer === p));
  assert.ok(await one(b.pool, "select 1 from document where id = $1 and data is not null", [row!.front_doc]));
  const hidden = await many<{ t: string }>(b.pool, "select input::text t from command where type = 'check.picture'");
  assert.ok(hidden.length && hidden.every((x) => !x.t.includes(PNG) && x.t.includes("letters")), "the picture data stays out of the action log");
  // The same check twice is found at a picture deposit and at the window.
  await refused(b, "teller", "check.picture", { deposit: a1, amount: 60_000, number: "P1", front: pic("f5"), back: pic("b5") }, /deposited before/);
  await refused(b, "teller", "check.in", { deposit: a1, amount: 60_000, routing: "990000990", account: "00000000", number: "P1" }, /deposited before/);
  // Second deposit on another account of the same customer counts toward the customer's day limit.
  await ok(b, "teller", "check.picture", { deposit: a2, amount: 60_000, number: "P2", front: pic("f2"), back: pic("b2") });
  await refused(b, "teller", "check.picture", { deposit: a1, amount: 60_000, number: "P3", front: pic("f3"), back: pic("b3") }, /limited to/);
  await refused(b, "teller", "check.picture", { deposit: a1, amount: 100_001, number: "P4", front: pic("f4"), back: pic("b4") }, /at most/);
  // Another customer has their own day limit.
  const q = await makeAcct("Quinn Picture", 100_000);
  await ok(b, "teller", "check.picture", { deposit: q.id, amount: 60_000, number: "P9", front: pic("f6"), back: pic("b6") });
  // Review list and review command.
  assert.equal((await one<{ n: number }>(b.pool, "select count(*) n from check_item where picture and reviewed is null"))!.n, 3);
  await ok(b, "office", "check.review", { check: d1.check });
  const rev = await one<{ reviewed: string; reviewed_by: string }>(b.pool, "select reviewed, reviewed_by from check_item where id = $1", [d1.check]);
  assert.equal(rev!.reviewed, day); assert.equal(rev!.reviewed_by, "office");
  await refused(b, "teller", "check.review", { check: d1.check }, /waiting for review/);
  // The exported function is the same one that a customer's own screen will call.
  const direct = await withCtx((c) => depositByPicture(c, { deposit: a1, amount: 1_000, number: "P5", front: pic("f7"), back: pic("b7") }));
  assert.ok(direct.check > 0);
  await assert.rejects(withCtx((c) => depositByPicture(c, { deposit: a1, amount: 1_000, number: "P6", front: { data: PNG, type: "text/plain" }, back: pic("b8") })), /PNG or JPEG/);
});

test("E7/C12: a business list matches by number, amount and payee; no answer sends it back; checkbooks order with fee, letter and range warnings", async () => {
  const day = await dayOf(b), next = addBusinessDays(day, 1);
  const biz = await makeAcct("Birch Business", 300_000), other = await makeAcct("No Book Account", 100_000);
  // Checkbooks: pretend printer, range, fee and letter.
  const feeBefore = await bal(b, GL.inAccountFees);
  const order = await ok<{ checkbook: number; fee: number }>(b, "teller", "checkbook.order", { deposit: biz.id, first: 800, last: 810 });
  assert.equal(order.fee, 1_500); assert.equal(await bal(b, GL.inAccountFees), feeBefore - 1_500);
  const cb = await one<{ printer: string; reference: string; first_no: number; last_no: number }>(b.pool, "select * from checkbook where id = $1", [order.checkbook]);
  assert.equal(cb!.printer, "Pretend Check Printer Co."); assert.match(cb!.reference, /^PRETEND-000800-000810$/);
  const cl = await one<{ body: string; kind: string }>(b.pool, "select body, kind from letter where about = $1", [`checkbook-${order.checkbook}`]);
  assert.equal(cl!.kind, "checkbook"); assert.match(cl!.body, /800/); assert.match(cl!.body, /810/); assert.match(cl!.body, /1,500\.00|15\.00/); assert.match(cl!.body, /pretend/i);
  await refused(b, "teller", "checkbook.order", { deposit: biz.id, first: 10, last: 5 }, /not be smaller/);
  await refused(b, "teller", "checkbook.order", { deposit: biz.id, first: 805, last: 820 }, /overlap/);
  await refused(b, "teller", "checkbook.order", { deposit: biz.id, first: 2000, last: 4000 }, /1,000/);
  // Positive pay list. 800 matches; 801 does not match, someone says yes; 802 says no; 803 gets no answer by the close.
  await ok(b, "teller", "match.file", { deposit: biz.id, items: [{ number: "800", amount: 50_000, payee: "Alder Bakery" }] });
  await ok(b, "office", "check.file", { content: `CHECKFILE 1 ${day}\n800|${biz.no}|50000|alder bakery|${day}\n801|${biz.no}|50000|Someone Else|${day}\n` });
  const r800 = await one<{ state: string; warning: string | null }>(b.pool, "select state, warning from on_us where check_no = '800'"), r801 = await one<{ id: number; state: string; reason: string }>(b.pool, "select id, state, reason from on_us where check_no = '801'");
  assert.equal(r800!.state, "paid"); assert.equal(r800!.warning, null);
  assert.equal(r801!.state, "match"); assert.equal(r801!.reason, "Not on the business's list");
  const t801 = await one<{ text: string }>(b.pool, "select text from task where about = $1", [`on_us-${r801!.id}`]);
  assert.match(t801!.text, /3:00 PM/, "the set hour is on the task and the screen");
  await ok(b, "office", "check.decide", { item: r801!.id, pay: true });
  assert.equal((await one<{ state: string; reason: string }>(b.pool, "select state, reason from on_us where id = $1", [r801!.id]))!.reason, "Business said yes");
  assert.equal(await bal(b, biz.id), -198_500, "started at $3,000, paid a $15 checkbook fee, $500 from the list and $500 after a yes");
  await ok(b, "office", "check.file", { content: `CHECKFILE 1 ${day}\n802|${biz.no}|40000|Someone Else|${day}\n` });
  const r802 = (await one<{ id: number }>(b.pool, "select id from on_us where check_no = '802'"))!.id;
  await ok(b, "office", "check.decide", { item: r802, pay: false });
  const p802 = await one<{ state: string; reason: string; fee: number }>(b.pool, "select state, reason, fee from on_us where id = $1", [r802]);
  assert.equal(p802!.state, "returned"); assert.match(p802!.reason, /Business said no/); assert.equal(p802!.fee, 0);
  await ok(b, "office", "check.file", { content: `CHECKFILE 1 ${day}\n803|${biz.no}|40000|Someone Else|${day}\n` });
  const r803 = (await one<{ id: number }>(b.pool, "select id from on_us where check_no = '803'"))!.id;
  await ok(b, "boss", "day.close", { day });
  const p803 = await one<{ state: string; reason: string; fee: number }>(b.pool, "select state, reason, fee from on_us where id = $1", [r803]);
  assert.equal(p803!.state, "returned"); assert.match(p803!.reason, /No answer by the set hour/); assert.equal(p803!.fee, 0);
  assert.ok((await one<{ done: string | null }>(b.pool, "select done from task where about = $1", [`on_us-${r803}`]))!.done);
  // A check with no checkbook ordered gets a warning, and the file still pays it.
  const day2 = await dayOf(b);
  await ok(b, "office", "check.file", { content: `CHECKFILE 1 ${day2}\n1234|${other.no}|10000|Alder Bakery|${day2}\n` });
  const warn = await one<{ state: string; warning: string }>(b.pool, "select state, warning from on_us where check_no = '1234'");
  assert.equal(warn!.state, "paid"); assert.match(warn!.warning, /No checkbook was ordered/);
  await until(b, next);
});
