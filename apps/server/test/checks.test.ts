import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { addBusinessDays, addDays, addMonths, GL, routing, ruleOn, RULES } from "@cb/engine";
import { many, one, tx } from "../src/db.ts";
import type { Bank } from "../src/db.ts";
import type { Ctx } from "../src/ledger.ts";
import { clearItem } from "../src/unclear.ts";
import checksArea, { depositByPicture, stopped } from "../src/areas/checks.ts";
import { buildServer } from "../src/server.ts";
import { sha256 } from "../src/secrets.ts";
import { act, answer, bal, bank, clean, customer, dayOf, ok, open, refused, until } from "./helpers.ts";

let b: Bank;
const hasCash = existsSync(fileURLToPath(new URL("../src/areas/cash.ts", import.meta.url)));
const R2 = routing("99000020");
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
  const seller = await makeAcct("Bank Check Seller", 100_000);
  const bankNo = hasCash ? (await ok<{ check: string }>(b, "teller", "bankcheck.sell", { amount: 25_000, from: seller.id, payee: "Cashier check", buyerName: "Bank Check Buyer" })).check : "900";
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
    `${bankNo}|BANK|25000|Cashier check|${day}|bank`,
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
  assert.equal(by(bankNo).state, "paid"); assert.equal(by(bankNo).bank_check, true);
  assert.equal(await bal(b, GL.bankChecks), hasCash ? 0 : 25_000, "a bank check sold by the cash area is paid from its balance; without the cash area it comes from GL.bankChecks");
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

test("Fix 1: a long check number in a deposit or the check file does not stop the day close", async () => {
  const day = await dayOf(b);
  const maker = await makeAcct("Long Number Maker", 500_000), holder = await makeAcct("Long Number Holder", 100_000);
  const dep = await ok<{ check: number }>(b, "teller", "check.in", { deposit: holder.id, amount: 10_000, kind: "own", account: maker.no, number: "12345678901" });
  assert.ok(dep.check > 0);
  await ok(b, "office", "check.file", { content: `CHECKFILE 1 ${day}\n99999999999|${maker.no}|5000|Alder Bakery|${day}\n` });
  await ok(b, "boss", "day.close", { day });
  assert.equal(await bal(b, maker.id), -485_000, "the maker paid the $50 file check and the $100 check inside once each");
  assert.equal(await bal(b, holder.id), -110_000);
});

test("Fix 2: a large deposit keeps the $275 next-day part and delays only the rest", async () => {
  const day = await dayOf(b), next = addBusinessDays(day, 1), day2 = addBusinessDays(day, 2), day7 = addBusinessDays(day, 7);
  const frank = await makeAcct("Large One Check", 500_000);
  await ok(b, "teller", "check.in", { deposit: frank.id, amount: 1_000_000, number: "L10" });
  const holds = await many<{ until: string; amount: number; why: string }>(b.pool, "select until, sum(amount)::bigint amount, why from hold where deposit = $1 group by until, why order by until, why", [frank.id]);
  assert.deepEqual(holds, [
    { until: next, amount: 27_500, why: "Check deposit" },
    { until: day2, amount: 645_000, why: "Check deposit" },
    { until: day7, amount: 327_500, why: "Large deposit hold" },
  ]);
});

test("Fix 12: the hold notice says how much of this check is delayed, not the sum of the reasons", async () => {
  const day = await dayOf(b), day7 = addBusinessDays(day, 7);
  const eve = await one<{ id: string }>(b.pool, "select d.id from deposit d join customer c on c.id = d.customer where c.name = 'Eve Over' limit 1");
  assert.ok(eve);
  await ok(b, "teller", "check.in", { deposit: eve!.id, amount: 2_000_000, number: "R12" });
  const item = await one<{ id: number }>(b.pool, "select id from check_item where number = 'R12'"), letter = await one<{ body: string }>(b.pool, "select body from letter where kind = 'hold' and about = $1", [`check-${item!.id}`]);
  assert.ok(letter);
  assert.match(letter!.body, /Repeated overdrafts/); assert.match(letter!.body, /Large deposit/);
  assert.match(letter!.body, /\$20,000\.00 of that money is not ready/);
  assert.ok(!letter!.body.includes("33,275.00"), "does not add the large part and the whole check together");
  assert.deepEqual(await many(b.pool, "select until, sum(amount)::bigint amount from hold where entry = (select entry from check_item where number = 'R12') group by until", []), [{ until: day7, amount: 2_000_000 }]);
});

test("Fix 3: a stop and the same-check-twice test ignore leading zeros", async () => {
  const day = await dayOf(b);
  const judy = await makeAcct("Zero Stop", 500_000);
  await ok(b, "teller", "stop.add", { deposit: judy.id, kind: "check", check: "0555", reason: "Lost", written: true });
  assert.equal((await withCtx((c) => stopped(c, judy.id, { check: "555" })))?.check_no, "555");
  assert.ok(await withCtx((c) => stopped(c, judy.id, { check: "0555" })), "0555 finds the stop on 555");
  const content = `CHECKFILE 1 ${day}\n0555|${judy.no}|20000|Alder Bakery|${day}\n103|${judy.no}|15000|Alder Bakery|${day}\n0103|${judy.no}|15000|Alder Bakery|${day}\n`;
  await ok(b, "office", "check.file", { content });
  const rows = await many<{ check_no: string; state: string; reason: string | null }>(b.pool, "select check_no, state, reason from on_us where file = (select max(id) from check_file where way = 'in') order by id");
  assert.equal(rows.find((r) => r.check_no === "0555")!.state, "returned");
  assert.equal(rows.find((r) => r.check_no === "0555")!.reason, "Stop payment");
  assert.deepEqual(rows.filter((r) => /^0?103$/.test(r.check_no)).map((r) => r.state), ["paid", "returned"]);
});

test("Fix 4: check-docs opens only pictures that belong to a check, and business settings read works on a new bank", async () => {
  const picItem = await one<{ id: number; front_doc: number }>(b.pool, "select id, front_doc from check_item where picture and front_doc is not null order by id limit 1");
  assert.ok(picItem);
  const bytes = Buffer.from(PNG, "base64");
  const foreign = await one<{ id: number }>(b.pool, "insert into document (customer, about, name, type, size, sha256, data, day) values (null, 'loan-9', 'ID paper', 'image/png', $1, $2, $3, $4) returning id", [bytes.length, sha256(bytes), bytes, await dayOf(b)]);
  const app = buildServer(new Map([["checks", b]]), { web: "/nowhere" });
  const token = randomUUID();
  await b.pool.query("insert into session (token_hash, staff, expires) values ($1, 'teller', now() + interval '5 minutes')", [sha256(token)]);
  const headers = { cookie: `cb_checks=${token}` };
  try {
    const mine = await app.inject({ method: "GET", url: `/api/checks/check-docs/${picItem!.front_doc}`, headers });
    assert.equal(mine.statusCode, 200); assert.match(String(mine.headers["content-type"]), /image\/png/);
    const other = await app.inject({ method: "GET", url: `/api/checks/check-docs/${foreign!.id}`, headers });
    assert.equal(other.statusCode, 404, "a document that is not a check picture is not shown");
    const looked = await one<{ about: string }>(b.pool, "select about from log where staff = 'teller' and what like 'looked at a check picture%' order by id desc limit 1");
    assert.equal(looked!.about, `check-${picItem!.id}`);
  } finally { await app.close(); }
  const fresh = await bank("checksmatch", "bank", "2026-09-01");
  try {
    const app2 = buildServer(new Map([["checksmatch", fresh]]), { web: "/nowhere" });
    const tok2 = randomUUID();
    await fresh.pool.query("insert into session (token_hash, staff, expires) values ($1, 'teller', now() + interval '5 minutes')", [sha256(tok2)]);
    const r = await app2.inject({ method: "GET", url: "/api/checksmatch/checks-match", headers: { cookie: `cb_checksmatch=${tok2}` } });
    assert.equal(r.statusCode, 200); assert.equal(r.json().setting.match_hour, 14);
    await app2.close();
  } finally { await clean(fresh); await fresh.pool.end(); }
});

test("Fix 5/6/13: an own-bank check waits on a business list or for money, and is never paid from a certificate", async () => {
  const day = await dayOf(b);
  const biz = await makeAcct("Own Check Business", 1_000_000), holder = await makeAcct("Own Check Holder", 200_000);
  await ok(b, "teller", "match.file", { deposit: biz.id, items: [{ number: "800", amount: 50_000, payee: "Alder Bakery" }] });
  await ok(b, "teller", "check.in", { deposit: holder.id, amount: 50_000, kind: "own", account: biz.no, number: "OW1" });
  const w801 = await one<{ id: number; state: string; reason: string }>(b.pool, "select id, state, reason from on_us where check_no = 'OW1'");
  assert.ok(w801, "the check waits on the decision list");
  assert.equal(w801!.state, "match"); assert.match(w801!.reason ?? "", /business/i);
  assert.ok(await one(b.pool, "select 1 from task where area = 'checks' and about = $1 and done is null", [`on_us-${w801!.id}`]));
  await ok(b, "office", "check.decide", { item: w801!.id, pay: true });
  assert.equal(await bal(b, biz.id), -950_000, "the drawer paid the check once");
  assert.equal((await one<{ state: string }>(b.pool, "select state from check_item where number = 'OW1' and kind = 'own'"))!.state, "paid");
  // Not enough money: waits on the decision list; the close returns it, charges the drawer and writes to the drawer.
  const short = await makeAcct("Own Check Short", 10_000);
  const beforeFee = await bal(b, GL.inAccountFees), shortBefore = await bal(b, short.id), holderBefore = await bal(b, holder.id);
  await ok(b, "teller", "check.in", { deposit: holder.id, amount: 50_000, kind: "own", account: short.no, number: "OW2" });
  const w802 = await one<{ id: number; state: string; reason: string }>(b.pool, "select id, state, reason from on_us where check_no = 'OW2'");
  assert.ok(w802); assert.equal(w802!.state, "decision"); assert.equal(w802!.reason, "Not enough money");
  assert.ok(await one(b.pool, "select 1 from task where area = 'checks' and about = $1 and done is null", [`on_us-${w802!.id}`]));
  await ok(b, "boss", "day.close", { day });
  const r802 = await one<{ state: string; fee: number }>(b.pool, "select state, fee from on_us where id = $1", [w802!.id]);
  assert.equal(r802!.state, "returned"); assert.equal(r802!.fee, 3_000);
  assert.equal(await bal(b, short.id), shortBefore + 3_000, "the drawer paid the returned item fee only");
  assert.equal(await bal(b, GL.inAccountFees), beforeFee - 6_000, "one returned item fee for the drawer, one for the depositor");
  assert.ok(await one(b.pool, "select 1 from letter where kind = 'return-out' and about = $1", [`on_us-${w802!.id}`]), "the drawer gets a letter");
  const back802 = await one<{ id: number; state: string; return_reason: string; fee: number }>(b.pool, "select id, state, return_reason, fee from check_item where number = 'OW2' and kind = 'own'");
  assert.equal(back802!.state, "returned"); assert.match(back802!.return_reason ?? "", /Not enough money/); assert.equal(back802!.fee, 3_000);
  assert.equal(await bal(b, holder.id), holderBefore + 3_000, "the deposited check came back out of the holder account");
  assert.ok(await one(b.pool, "select 1 from task where area = 'checks' and about = $1", [`return-${back802!.id}`]));
  assert.ok((await one<{ done: string | null }>(b.pool, "select done from task where about = $1", [`on_us-${w802!.id}`]))!.done);
  // A certificate account is never taken by a check, at the window or in the file.
  const certCustomer = await customer(b, "Own Cert Holder"), cert = await ok<{ deposit: string }>(b, "teller", "deposit.open", { customer: certCustomer, product: "cd12", amount: 100_000 });
  const certNo = await acctNo(cert.deposit), certBefore = await bal(b, cert.deposit), day2 = await dayOf(b);
  await ok(b, "teller", "check.in", { deposit: holder.id, amount: 10_000, kind: "own", account: certNo, number: "OWC" });
  await ok(b, "office", "check.file", { content: `CHECKFILE 1 ${day2}\nOW777|${certNo}|20000|Alder Bakery|${day2}\n` });
  const r777 = await one<{ state: string; reason: string }>(b.pool, "select state, reason from on_us where check_no = 'OW777'");
  assert.equal(r777!.state, "returned"); assert.match(r777!.reason ?? "", /certificate/i);
  await ok(b, "boss", "day.close", { day: day2 });
  const c6After = await one<{ state: string; return_reason: string | null }>(b.pool, "select state, return_reason from check_item where number = 'OWC'");
  assert.equal(c6After!.state, "returned"); assert.match(c6After!.return_reason ?? "", /certificate/i);
  assert.equal(await bal(b, cert.deposit), certBefore, "the certificate was not touched");
});

test("Fix 5: the same check at the window and in the file is paid only once", async () => {
  const day = await dayOf(b);
  const biz = await makeAcct("Own Duplicate Business", 500_000), holder = await makeAcct("Own Duplicate Holder", 100_000);
  await ok(b, "teller", "check.in", { deposit: holder.id, amount: 40_000, kind: "own", account: biz.no, number: "OD1" });
  await ok(b, "office", "check.file", { content: `CHECKFILE 1 ${day}\nOD1|${biz.no}|40000|Alder Bakery|${day}\n` });
  const row = await one<{ state: string; reason: string }>(b.pool, "select state, reason from on_us where check_no = 'OD1'");
  assert.equal(row!.state, "returned"); assert.equal(row!.reason, "Same check twice");
  await ok(b, "boss", "day.close", { day });
  assert.equal(await bal(b, biz.id), -460_000, "the drawer paid the check once, inside our bank");
  const biz2 = await makeAcct("Own Duplicate Business 2", 500_000), day2 = await dayOf(b);
  await ok(b, "office", "check.file", { content: `CHECKFILE 1 ${day2}\nOD2|${biz2.no}|30000|Alder Bakery|${day2}\n` });
  await refused(b, "teller", "check.in", { deposit: holder.id, amount: 30_000, kind: "own", account: biz2.no, number: "OD2" }, /deposited before/);
});

test("Fix 8: a newer business list does not throw away earlier lists", async () => {
  const day = await dayOf(b);
  const biz = await makeAcct("List Keeper Business", 500_000);
  await ok(b, "teller", "match.file", { deposit: biz.id, items: [{ number: "5001", amount: 20_000, payee: "Alder Bakery" }] });
  await ok(b, "teller", "match.file", { deposit: biz.id, items: [{ number: "5002", amount: 25_000, payee: "Dry Creek Hardware" }] });
  await ok(b, "office", "check.file", { content: `CHECKFILE 1 ${day}\n5001|${biz.no}|20000|Alder Bakery|${day}\n5002|${biz.no}|25000|Dry Creek Hardware|${day}\n5003|${biz.no}|30000|Someone Else|${day}\n` });
  const rows = await many<{ check_no: string; state: string }>(b.pool, "select check_no, state from on_us where check_no in ('5001','5002','5003') order by check_no");
  assert.deepEqual(rows, [{ check_no: "5001", state: "paid" }, { check_no: "5002", state: "paid" }, { check_no: "5003", state: "match" }]);
  const w = await one<{ id: number }>(b.pool, "select id from on_us where check_no = '5003'");
  await ok(b, "office", "check.decide", { item: w!.id, pay: false });
});

test("Fix 9/10: the same check twice at the window works with skipped fields, and an undone deposit can be redone the same day", async () => {
  const day = await dayOf(b), next = addBusinessDays(day, 1), day2 = addBusinessDays(day, 2);
  const pat = await customer(b, "Pat Window"), p1 = await open(b, pat, "checking", 500_000), p2 = await open(b, pat, "savings", 500_000);
  await old(p1); await old(p2);
  await ok(b, "teller", "check.in", { deposit: p1, amount: 12_345, routing: R2, account: "123456", number: "W1" });
  await refused(b, "teller", "check.in", { deposit: p1, amount: 12_345, routing: R2, number: "W1" }, /deposited before/);
  await ok(b, "teller", "check.in", { deposit: p1, amount: 20_000, routing: R2, account: "123456" });
  await refused(b, "teller", "check.in", { deposit: p1, amount: 20_000, routing: R2, account: "123456" }, /deposited before/);
  const q1 = await makeAcct("Quinn One", 100_000), q2 = await makeAcct("Quinn Two", 100_000);
  await ok(b, "teller", "check.in", { deposit: q1.id, amount: 33_333, number: "S2" });
  await ok(b, "teller", "check.in", { deposit: q2.id, amount: 33_333, number: "S2" });
  await ok(b, "teller", "check.in", { deposit: q1.id, amount: 44_444, routing: R2, account: "777", number: "103" });
  await refused(b, "teller", "check.in", { deposit: q1.id, amount: 44_444, routing: R2, account: "777", number: "0103" }, /deposited before/);
  const uma = await customer(b, "Uma Undo"), u = await open(b, uma, "checking", 500_000);
  await old(u);
  const first = await ok<{ check: number; entry: number }>(b, "teller", "check.in", { deposit: u, amount: 100_000, routing: R2, account: "999", number: "U1" });
  await ok(b, "teller", "entry.undo", { entry: first.entry, why: "Wrong account" });
  const again = await ok<{ check: number }>(b, "teller", "check.in", { deposit: u, amount: 100_000, routing: R2, account: "999", number: "U1" });
  const holds = await many<{ until: string; amount: number; why: string }>(b.pool, "select until, sum(amount)::bigint amount, why from hold where deposit = $1 group by until, why order by until", [u]);
  assert.deepEqual(holds, [{ until: next, amount: 27_500, why: "Check deposit" }, { until: day2, amount: 72_500, why: "Check deposit" }]);
  assert.notEqual(again.check, first.check);
});

test("Fix 11: a new account keeps the next-day amount for a government check", async () => {
  const day = await dayOf(b), next = addBusinessDays(day, 1), day9 = addBusinessDays(day, 9);
  const nina = await customer(b, "Nina New Gov"), acct = await open(b, nina, "checking", 100_000);
  await ok(b, "teller", "check.in", { deposit: acct, amount: 672_500, number: "NG1" });
  await ok(b, "teller", "check.in", { deposit: acct, amount: 100_000, kind: "government", number: "NG2" });
  const holds = await many<{ until: string; amount: number; why: string }>(b.pool, "select until, sum(amount)::bigint amount, why from hold where deposit = $1 group by until, why order by until, why", [acct]);
  assert.deepEqual(holds, [
    { until: next, amount: 100_000, why: "Check deposit" },
    { until: day9, amount: 672_500, why: "New account hold" },
  ]);
});

test("Law: a check redeposited after a missing signature gets the normal hold; an account closed long ago does not make a new account old", async () => {
  const today = await dayOf(b);
  const sig = await makeAcct("Sig Return", 100_000);
  const dep = await ok<{ check: number }>(b, "teller", "check.in", { deposit: sig.id, amount: 200_000, number: "SG1" });
  await until(b, addBusinessDays(addBusinessDays(today, 1), 1));
  await ok(b, "office", "check.return", { check: dep.check, reason: "The signature is missing" });
  const row = await one<{ routing: string; account: string; number: string }>(b.pool, "select routing, account, number from check_item where id = $1", [dep.check]);
  const dayR = await dayOf(b), nextR = addBusinessDays(dayR, 1), day2R = addBusinessDays(dayR, 2);
  const redep = await ok<{ check: number }>(b, "teller", "check.in", { deposit: sig.id, amount: 200_000, routing: row!.routing, account: row!.account, number: row!.number });
  const holds = await many<{ until: string; amount: number; why: string }>(b.pool, "select until, sum(amount)::bigint amount, why from hold where deposit = $1 and entry = (select entry from check_item where id = $2) group by until, why order by until", [sig.id, redep.check]);
  assert.deepEqual(holds, [{ until: nextR, amount: 27_500, why: "Check deposit" }, { until: day2R, amount: 172_500, why: "Check deposit" }]);
  const oldCust = await customer(b, "Old Closed"), oldAcct = await open(b, oldCust, "checking", 100_000);
  await b.pool.query("update deposit set opened = '2025-01-02', closed = '2025-06-01', status = 'closed' where id = $1", [oldAcct]);
  const freshAcct = await open(b, oldCust, "checking", 100_000);
  await ok(b, "teller", "check.in", { deposit: freshAcct, amount: 100_000, number: "OC1" });
  assert.deepEqual(await many<{ until: string; amount: number; why: string }>(b.pool, "select until, sum(amount)::bigint amount, why from hold where deposit = $1 group by until, why", [freshAcct]), [{ until: addBusinessDays(dayR, 9), amount: 100_000, why: "New account hold" }]);
});

test("Fix 14: tasks finish when the debt is paid or an unclear item is cleared, and an unclear task is not called a returned check", async () => {
  const day = await dayOf(b);
  const deb = await makeAcct("Debt Payer", 100_000);
  const dep = await ok<{ check: number }>(b, "teller", "check.in", { deposit: deb.id, amount: 200_000, number: "T14" });
  await until(b, addBusinessDays(day, 1));
  await until(b, addBusinessDays(await dayOf(b), 1));
  const cur = -(await bal(b, deb.id));
  await ok(b, "teller", "cash.out", { deposit: deb.id, amount: cur });
  const today = await dayOf(b);
  await ok(b, "office", "check.return", { check: dep.check, reason: "Not enough money" });
  assert.ok(await one(b.pool, "select 1 from task where about = $1 and done is null", [`return-${dep.check}`]));
  await ok(b, "teller", "cash.in", { deposit: deb.id, amount: 100_000 });
  assert.ok(await one(b.pool, "select 1 from task where about = $1 and done is null", [`return-${dep.check}`]), "a part payment keeps the task");
  await ok(b, "teller", "cash.in", { deposit: deb.id, amount: 103_000 });
  assert.equal((await one<{ done: string }>(b.pool, "select done from task where about = $1", [`return-${dep.check}`]))!.done, today, "paying the debt finishes the collection task");
  // Wrong account: clearing the unclear item finishes its task.
  await ok(b, "office", "check.file", { content: `CHECKFILE 1 ${today}\n451|7999999999|30000|Mystery|${today}\n` });
  const u1 = await one<{ id: number }>(b.pool, "select id from on_us where check_no = '451'"), x1 = await one<{ id: string }>(b.pool, "select id from unclear where about = $1", [`on_us-${u1!.id}`]);
  assert.ok(await one(b.pool, "select 1 from task where about = $1 and done is null", [`on_us-${u1!.id}`]));
  await assert.rejects(withCtx((c) => clearItem(c, x1!.id, deb.id, "Found the account")), /Not enough money/);
  await ok(b, "teller", "cash.in", { deposit: deb.id, amount: 30_000 });
  await withCtx((c) => clearItem(c, x1!.id, deb.id, "Found the account"));
  assert.ok((await one<{ done: string | null }>(b.pool, "select done from task where about = $1", [`on_us-${u1!.id}`]))!.done, "clearing the unclear item finishes its task");
  // An open unclear task past its due day is not counted as a returned check for collection.
  await ok(b, "office", "check.file", { content: `CHECKFILE 1 ${today}\n452|7999999999|30000|Mystery|${today}\n` });
  const u2 = await one<{ id: number }>(b.pool, "select id from on_us where check_no = '452'");
  await b.pool.query("update task set due = $2 where about = $1", [`on_us-${u2!.id}`, addDays(today, -6)]);
  const out = (await checksArea.todo?.(b.pool, today)) ?? [], line = out.find((x) => x.text.includes("returned check"));
  const expected = (await one<{ n: number }>(b.pool, "select count(*) n from task where area = 'checks' and done is null and due < $1 and about like 'return-%'", [today]))!.n;
  if (expected) assert.match(line?.text ?? "", new RegExp(`^${expected} returned check`)); else assert.equal(line, undefined);
});

test("Fix 15: a returned check on a closed account leaves a debt that can be paid back in", async () => {
  const day = await dayOf(b);
  const cl = await makeAcct("Closed Return", 100_000);
  const dep = await ok<{ check: number }>(b, "teller", "check.in", { deposit: cl.id, amount: 200_000, number: "CL1" });
  await until(b, addBusinessDays(day, 1));
  await until(b, addBusinessDays(await dayOf(b), 1));
  const cur = -(await bal(b, cl.id));
  await ok(b, "teller", "cash.out", { deposit: cl.id, amount: cur });
  await ok(b, "teller", "deposit.close", { deposit: cl.id });
  await ok(b, "office", "check.return", { check: dep.check, reason: "Not enough money" });
  assert.equal(await bal(b, cl.id), 203_000);
  await ok(b, "teller", "cash.in", { deposit: cl.id, amount: 203_000 });
  assert.equal(await bal(b, cl.id), 0);
  await refused(b, "teller", "cash.in", { deposit: cl.id, amount: 100 }, /closed/);
});

test("Fix 16/17: a bank check from the file is paid once; a repeated line goes back as the same check twice", async () => {
  const day = await dayOf(b);
  const seller = await makeAcct("Bank Check Seller 2", 200_000);
  const bankNo = hasCash ? (await ok<{ check: string }>(b, "teller", "bankcheck.sell", { amount: 25_000, from: seller.id, payee: "Cashier check", buyerName: "Bank Check Buyer" })).check : "777001";
  const beforeFed = await bal(b, GL.fed), beforeBankChecks = await bal(b, GL.bankChecks);
  await ok(b, "office", "check.file", { content: `CHECKFILE 1 ${day}\n${bankNo}|BANK|25000|Cashier check|${day}|bank\n${bankNo}|BANK|25000|Cashier check|${day}|bank\n` });
  const rows = await many<{ state: string; reason: string | null }>(b.pool, "select state, reason from on_us where check_no = $1 order by id", [bankNo]);
  assert.deepEqual(rows.map((r) => r.state), ["paid", "returned"]);
  assert.equal(rows[1]!.reason, "Same check twice");
  assert.equal(await bal(b, GL.fed), beforeFed - 25_000);
  assert.equal(await bal(b, GL.bankChecks), beforeBankChecks + 25_000);
  await ok(b, "office", "check.file", { content: `CHECKFILE 1 ${day}\n${bankNo}|BANK|25000|Cashier check|${day}|bank\n` });
  assert.equal(await bal(b, GL.fed), beforeFed - 25_000, "a later file cannot pay the same bank check again");
});

test("Low: a mismatched check with not enough money warns and records the overdraft", async () => {
  const day = await dayOf(b);
  const biz = await makeAcct("Short Match Business", 10_000);
  await ok(b, "teller", "match.file", { deposit: biz.id, items: [{ number: "6001", amount: 5_000, payee: "Alder Bakery" }] });
  await ok(b, "office", "check.file", { content: `CHECKFILE 1 ${day}\n6002|${biz.no}|50000|Someone Else|${day}\n` });
  const row = await one<{ id: number; state: string; warning: string | null }>(b.pool, "select id, state, warning from on_us where check_no = '6002'");
  assert.equal(row!.state, "match"); assert.match(row!.warning ?? "", /not enough money/i);
  await ok(b, "office", "check.decide", { item: row!.id, pay: true });
  assert.match((await one<{ reason: string }>(b.pool, "select reason from on_us where id = $1", [row!.id]))!.reason, /overdraft/i);
  assert.equal(await bal(b, biz.id), 40_000);
});
