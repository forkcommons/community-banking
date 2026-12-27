import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { after, before, test } from "node:test";
import { addDays, addMonths, GL } from "@cb/engine";
import { createDatabase, many, one, tx } from "../src/db.ts";
import type { Bank } from "../src/db.ts";
import cashArea, { payBankCheck } from "../src/areas/cash.ts";
import { greedyCounts } from "../src/areas/cash/helpers.ts";
import { post } from "../src/ledger.ts";
import { exportAll, importAll } from "../src/portable.ts";
import { AREAS } from "../src/registry.ts";
import type { Area } from "../src/registry.ts";
import { REPORTS, toCsv } from "../src/reports.ts";
import { buildServer } from "../src/server.ts";
import { sha256, show } from "../src/secrets.ts";
import { act, answer, bal, bank, clean, customer, dayOf, loan, ok, open, refused, until } from "./helpers.ts";

let b: Bank, ann = "", bob = "", carol = "", annAcct = "", bobAcct = "", carolAcct = "", L = "", annNumber = "";
let T1 = "", T2 = "";
before(async () => {
  b = await bank("cash", "bank", "2026-10-01");
  ann = await customer(b, "Ann", "person", { address: "1 Main St", born: "1980-01-02" });
  bob = await customer(b, "Bob", "person", { address: "2 Main St" });
  carol = await customer(b, "Carol", "person", { address: "3 Main St" });
  annAcct = await open(b, ann, "checking", 100_000);
  bobAcct = await open(b, bob, "checking", 100_000);
  annNumber = (await one<{ number: string }>(b.pool, "select number from deposit where id = $1", [annAcct]))!.number;
  L = await loan(b, ann, { amount: 500_000, count: 12, dueDay: 1 });
});
after(async () => { await clean(b); await b.pool.end(); });

test("branches: two branches, staff and customers belong to one, and the report adds money by branch", async () => {
  const br1 = (await ok<{ branch: string }>(b, "office", "branch.add", { name: "Main branch", address: "100 Main Street" })).branch;
  const br2 = (await ok<{ branch: string }>(b, "office", "branch.add", { name: "North branch", address: "400 North Avenue" })).branch;
  assert.deepEqual([br1, br2], ["BR-01", "BR-02"]);
  await ok(b, "boss", "branch.staff", { staff: "teller", branch: br1 });
  await ok(b, "boss", "branch.staff", { staff: "lender", branch: br2 });
  await ok(b, "boss", "branch.staff", { staff: "boss", branch: br1 });
  await ok(b, "boss", "branch.staff", { staff: "office", branch: br1 });
  await ok(b, "boss", "branch.staff", { staff: "boss2", branch: br1 });
  await ok(b, "teller", "branch.customer", { customer: ann, branch: br1 });
  await ok(b, "teller", "branch.customer", { customer: bob, branch: br2 });
  await refused(b, "teller", "branch.customer", { customer: ann, branch: "BR-99" }, /no branch/);
  // The lender works at the north branch, so the loan payout is money moved there.
  await ok(b, "lender", "loan.fund", { loan: L, to: annAcct });
  // An entry keeps the branch where it was made, so the main branch needs an entry made after its teller was put there.
  await ok(b, "teller", "cash.in", { deposit: annAcct, amount: 100 });
  await ok(b, "teller", "cash.out", { deposit: annAcct, amount: 100 });
  const rep = await cashArea.reports!["branch-money"]!.run(b.pool, b, "2026-10-01", "2026-10-01");
  const north = rep.rows.find((r) => r[0] === "BR-02");
  assert.ok(north, "the north branch has entries");
  assert.ok((north![2] as number) >= 2, "the lender made the entries at the north branch");
  assert.ok((north![3] as number) > 0);
  assert.ok(rep.rows.some((r) => r[0] === "BR-01"));
  assert.deepEqual(rep.heads, ["Branch", "Name", "Entries that touch this branch", "$Money moved"]);
  const money = north![3] as number, csv = toCsv(rep);
  assert.ok(!csv.split("\r\n")[0]!.includes(">"), "the CSV header has no column mark");
  assert.ok(csv.includes((money / 100).toFixed(2)), "the CSV shows dollars and cents");
});

test("drawers: with drawers on, cash needs an open drawer; cash goes through the drawer and stops at its limit", async () => {
  b.cfg.drawers = true;
  await refused(b, "teller", "cash.in", { deposit: annAcct, amount: 100 }, /Open your drawer/);
  await refused(b, "boss", "cash.out", { deposit: annAcct, amount: 100 }, /Open your drawer/);
  T1 = (await ok<{ drawer: string }>(b, "office", "drawer.add", { teller: "teller", branch: "BR-01", limit: 10_000_000 })).drawer;
  T2 = (await ok<{ drawer: string }>(b, "office", "drawer.add", { teller: "lender", branch: "BR-02", limit: 200_000 })).drawer;
  assert.deepEqual([T1, T2], ["T-001", "T-002"]);
  await refused(b, "office", "drawer.add", { teller: "teller", branch: "BR-01" }, /drawer already/);
  const vaultBefore = await bal(b, "1000");
  await ok(b, "teller", "drawer.open", { drawer: T1, counts: greedyCounts(500_000) });
  assert.equal(await bal(b, T1), 500_000);
  assert.equal(await bal(b, "1000"), vaultBefore - 500_000);
  await refused(b, "teller", "drawer.open", { drawer: T1, counts: greedyCounts(1_000) }, /open already/);
  const v2 = await bal(b, "1000");
  await ok(b, "teller", "cash.in", { deposit: annAcct, amount: 100_000 });
  assert.equal(await bal(b, T1), 600_000);
  assert.equal(await bal(b, "1000"), v2, "a cash deposit goes into the teller's drawer, not the vault");
  await refused(b, "teller", "cash.in", { deposit: annAcct, amount: 9_500_000 }, /holds at most/);
  await ok(b, "lender", "drawer.open", { drawer: T2, counts: greedyCounts(100_000) });
  await refused(b, "lender", "cash.in", { deposit: bobAcct, amount: 150_000 }, /holds at most/);
  await ok(b, "lender", "cash.out", { deposit: bobAcct, amount: 10_000 });
  assert.equal(await bal(b, T2), 90_000);
});

test("drawer close: over or short needs a reason, goes to cash short or over, and a big one needs a manager", async () => {
  assert.equal(await bal(b, T1), 600_000);
  await refused(b, "teller", "drawer.close", { drawer: T1, counts: greedyCounts(599_900) }, /why/);
  const small = await ok<{ overShort: number }>(b, "teller", "drawer.close", { drawer: T1, counts: greedyCounts(599_900), reason: "Counted again" });
  assert.equal(small.overShort, -100);
  assert.equal(await bal(b, "5140"), 100, "a shortage is a cost");
  assert.equal(await bal(b, T1), 0);
  const s = await one<{ signed_by: string | null; over_short: number }>(b.pool, "select signed_by, over_short from drawer_session where drawer = $1 order by id desc limit 1", [T1]);
  assert.equal(s!.over_short, -100); assert.equal(s!.signed_by, null);
  await ok(b, "teller", "drawer.open", { drawer: T1, counts: greedyCounts(500_000) });
  const o = await act(b, "teller", "drawer.close", { drawer: T1, counts: greedyCounts(600_000), reason: "Found extra" });
  assert.equal(o.status, "waiting"); assert.match(o.why ?? "", /manager to sign/);
  await assert.rejects(answer(b, "teller", o.key, true), /job/);
  const done = await answer(b, "boss2", o.key, true);
  assert.equal(done.status, "done", done.error ?? "");
  assert.equal((done.result as { overShort: number }).overShort, 100_000);
  assert.equal(await bal(b, "5140"), 100 - 100_000);
  const s2 = await one<{ signed_by: string | null }>(b.pool, "select signed_by from drawer_session where drawer = $1 order by id desc limit 1", [T1]);
  assert.equal(s2!.signed_by, "boss2");
  await ok(b, "teller", "drawer.open", { drawer: T1, counts: greedyCounts(500_000) });
});

test("vault: two people count it, a difference shows, surprise counts, and the vault limit warns", async () => {
  const vault = await bal(b, "1000");
  const r = await ok<{ count: number }>(b, "teller", "vault.count", { counts: greedyCounts(vault), surprise: true, note: "Surprise count" });
  await refused(b, "teller", "vault.confirm", { count: r.count, counts: greedyCounts(vault) }, /second person/);
  const good = await ok<{ status: string; difference: number }>(b, "boss", "vault.confirm", { count: r.count, counts: greedyCounts(vault) });
  assert.equal(good.status, "confirmed"); assert.equal(good.difference, 0);
  const r2 = await ok<{ count: number }>(b, "teller", "vault.count", { counts: greedyCounts(vault) });
  const bad = await ok<{ status: string; mismatch: number }>(b, "boss", "vault.confirm", { count: r2.count, counts: greedyCounts(vault - 100) });
  assert.equal(bad.status, "mismatch"); assert.equal(bad.mismatch, -100);
  let todo = await cashArea.todo!(b.pool, await dayOf(b));
  assert.ok(todo.some((x) => /vault counts differ/.test(x.text)));
  await ok(b, "boss", "cash.setting", { name: "vault_limit", cents: 1 });
  todo = await cashArea.todo!(b.pool, await dayOf(b));
  assert.ok(todo.some((x) => /above its limit/.test(x.text)));
  await ok(b, "boss", "cash.setting", { name: "vault_limit", cents: 500_000_000 });
  const r3 = await ok<{ count: number }>(b, "teller", "vault.count", { counts: greedyCounts(vault) });
  assert.equal((await ok<{ status: string }>(b, "boss", "vault.confirm", { count: r3.count, counts: greedyCounts(vault) })).status, "confirmed");
});

test("vault moves need both sides, and money from the vault cannot pass a drawer limit", async () => {
  const v0 = await bal(b, "1000");
  const o = await act(b, "teller", "vault.move", { drawer: T1, way: "to_vault", amount: 50_000, reason: "Extra cash" });
  assert.equal(o.status, "waiting");
  assert.equal(await bal(b, T1), 500_000, "nothing moves until the second person says yes");
  const done = await answer(b, "boss2", o.key, true);
  assert.equal(done.status, "done", done.error ?? "");
  assert.equal(await bal(b, T1), 450_000);
  assert.equal(await bal(b, "1000"), v0 + 50_000);
  const m = await one<{ made_by: string; second_by: string }>(b.pool, "select made_by, second_by from vault_move order by id desc limit 1");
  assert.deepEqual(m, { made_by: "teller", second_by: "boss2" });
  const big = await act(b, "teller", "vault.move", { drawer: T1, way: "to_drawer", amount: 11_000_000, reason: "Load it" });
  assert.equal(big.status, "refused"); assert.match(big.error ?? "", /holds at most/);
});

test("cash orders: two signatures, bag numbers, the courier, money on the way, and a case on a difference", async () => {
  const fed0 = await bal(b, "1005");
  const o = await act(b, "office", "cash.order", { branch: "BR-01", amount: 1_000_000, bags: ["BAG-1", "BAG-2"], courier: "Fast Courier (pretend)" });
  assert.equal(o.status, "waiting"); assert.equal(await bal(b, "1002"), 0);
  const done = await answer(b, "boss", o.key, true);
  assert.equal(done.status, "done", done.error ?? "");
  const ord = await one<{ id: string; sig1: string; sig2: string; bags: string[]; courier: string }>(b.pool, "select id, sig1, sig2, bags, courier from cash_order order by id limit 1");
  assert.equal(ord!.id, "CO-0001"); assert.equal(ord!.sig1, "office"); assert.equal(ord!.sig2, "boss");
  assert.deepEqual(ord!.bags, ["BAG-1", "BAG-2"]); assert.equal(ord!.courier, "Fast Courier (pretend)");
  assert.equal(await bal(b, "1002"), 1_000_000);
  assert.equal(await bal(b, "1005"), fed0 - 1_000_000);
  const vault0 = await bal(b, "1000");
  const arr = await ok<{ difference: number; case: number }>(b, "teller", "cash.arrive", { order: "CO-0001", amount: 950_000, note: "Short one strap" });
  assert.equal(arr.difference, -50_000); assert.ok(arr.case);
  assert.equal(await bal(b, "1002"), 0);
  assert.equal(await bal(b, "1000"), vault0 + 950_000);
  assert.equal(await bal(b, "1400"), 50_000);
  let todo = await cashArea.todo!(b.pool, await dayOf(b));
  assert.ok(todo.some((x) => /arrived \$500\.00 short/.test(x.text)));
  await ok(b, "boss", "cash.case", { case: arr.case, note: "Counted again and settled" });
  assert.equal(await bal(b, "1400"), 0);
  assert.equal(await bal(b, "5140"), 100 - 100_000 + 50_000);
  await refused(b, "teller", "cash.arrive", { order: "CO-0099", amount: 1 }, /no cash order/);
  const o2 = await act(b, "office", "cash.order", { branch: "BR-01", amount: 200_000, bags: ["BAG-5"], courier: "Fast Courier (pretend)" });
  assert.equal(o2.status, "waiting");
  assert.equal((await answer(b, "boss", o2.key, true)).status, "done");
  const exact = await ok<{ difference: number; case: number | null }>(b, "teller", "cash.arrive", { order: "CO-0002", amount: 200_000 });
  assert.equal(exact.difference, 0); assert.equal(exact.case, null);
  assert.equal(await bal(b, "1002"), 0);
});

test("receipts: cash, check with holds, and the account number is cut to the last four", async () => {
  const last4 = annNumber.slice(-4);
  const r = await ok<{ receipt: number }>(b, "teller", "cash.in", { deposit: annAcct, amount: 5_000 });
  assert.ok(r.receipt);
  const row = await one<{ branch: string; teller: string; last4: string; amount: number; holds: unknown[]; day: string }>(b.pool, "select branch, teller, last4, amount, holds, day from receipt where id = $1", [r.receipt]);
  assert.equal(row!.branch, "BR-01"); assert.equal(row!.teller, "teller"); assert.equal(row!.last4, last4); assert.equal(row!.amount, 5_000);
  assert.equal(row!.day, "2026-10-01"); assert.deepEqual(row!.holds, []);
  const c = await ok<{ receipt: number }>(b, "teller", "check.in", { deposit: annAcct, amount: 50_000 });
  const r2 = await one<{ holds: { amount: number; on: string }[]; last4: string }>(b.pool, "select holds, last4 from receipt where id = $1", [c.receipt]);
  assert.equal(r2!.last4, last4);
  assert.equal(r2!.holds.reduce((t, h) => t + h.amount, 0), 50_000);
  assert.ok(!JSON.stringify(r2).includes(annNumber), "no full account number in a receipt");
});

test("one visit runs many steps in one transaction, makes one receipt, and fails as a whole", async () => {
  const before = await one<{ r: number; e: number }>(b.pool, "select (select count(*)::int from receipt) r, (select count(*)::int from entry) e");
  const v = await ok<{ receipt: number; amount: number; lines: { what: string; amount: number; last4: string }[] }>(b, "teller", "visit.do", {
    customer: ann,
    steps: [
      { type: "cash.in", deposit: annAcct, amount: 10_000 },
      { type: "check.in", deposit: annAcct, amount: 20_000 },
      { type: "loan.pay", loan: L, amount: 10_000, from: annAcct },
      { type: "bankcheck.sell", kind: "bank_check", amount: 15_000, from: annAcct, payee: "Shop", buyer: ann },
    ],
  });
  assert.equal(v.amount, 55_000);
  assert.equal(v.lines.length, 4);
  assert.equal(v.lines[0]!.last4, annNumber.slice(-4));
  const after = await one<{ r: number; e: number }>(b.pool, "select (select count(*)::int from receipt) r, (select count(*)::int from entry) e");
  assert.equal(after!.r, before!.r + 1, "one receipt for the whole visit");
  assert.ok(after!.e >= before!.e + 4, "all steps posted");
  const rec = await one<{ holds: unknown[]; lines: unknown[]; what: string }>(b.pool, "select holds, lines, what from receipt where id = $1", [v.receipt]);
  assert.equal(rec!.what, "One customer visit");
  assert.equal((rec!.lines as unknown[]).length, 4);
  assert.ok((rec!.holds as unknown[]).length > 0);
  // A bad step undoes the good steps before it, and leaves no receipt.
  const b0 = await one<{ r: number; e: number; bal: number; dr: number }>(b.pool, "select (select count(*)::int from receipt) r, (select count(*)::int from entry) e, (select -balance from acct where id = $1)::bigint bal, (select balance from acct where id = $2) dr", [annAcct, T1]);
  await refused(b, "teller", "visit.do", { customer: ann, steps: [{ type: "cash.in", deposit: annAcct, amount: 1_000 }, { type: "cash.out", deposit: annAcct, amount: 99_999_999 }] }, /Not enough money/);
  const b1 = await one<{ r: number; e: number; bal: number; dr: number }>(b.pool, "select (select count(*)::int from receipt) r, (select count(*)::int from entry) e, (select -balance from acct where id = $1)::bigint bal, (select balance from acct where id = $2) dr", [annAcct, T1]);
  assert.deepEqual(b1, b0);
  // The same second-person rule as the single command.
  carolAcct = await open(b, carol, "checking", 1_000_000);
  const o = await act(b, "teller", "visit.do", { customer: carol, steps: [{ type: "cash.out", deposit: carolAcct, amount: 600_000 }] });
  assert.equal(o.status, "waiting"); assert.match(o.why ?? "", /More than/);
  const done = await answer(b, "boss2", o.key, true);
  assert.equal(done.status, "done", done.error ?? "");
  const cb = await ok<{ receipt: number; lines: { what: string }[] }>(b, "teller", "visit.do", { customer: carol, steps: [{ type: "cashback", deposit: carolAcct, amount: 50_000, back: 5_000 }] });
  assert.deepEqual(cb.lines.map((l) => l.what), ["Check in", "Cash back"]);
  await refused(b, "teller", "visit.do", { customer: bob, steps: [{ type: "cash.in", deposit: annAcct, amount: 1_000 }] }, /not for customer/);
});

test("bank checks and money orders: sell, pay from the check file, void, lost, and the cash log", async () => {
  // Sell from an account.
  const bc0 = await bal(b, "2310");
  const a0 = await one<{ b: number }>(b.pool, "select -balance::bigint b from acct where id = $1", [annAcct]);
  const sold = await ok<{ check: string; entry: number }>(b, "teller", "bankcheck.sell", { kind: "bank_check", amount: 50_000, from: annAcct, payee: "Landlord", buyer: ann });
  assert.match(sold.check, /^\d{6}$/);
  const a1 = await one<{ b: number }>(b.pool, "select -balance::bigint b from acct where id = $1", [annAcct]);
  assert.equal(a1!.b, a0!.b - 50_000);
  assert.equal(await bal(b, "2310"), bc0 - 50_000);
  // Pay from the check file through the exported function.
  await tx(b.pool, async (q) => { const day = await dayOf(b); return payBankCheck({ q, bank: b, day, staff: "system", command: null }, sold.check, 50_000); });
  assert.equal((await one<{ status: string }>(b.pool, "select status from bank_check where number = $1", [sold.check]))!.status, "paid");
  assert.equal(await bal(b, "2310"), bc0);
  await refused(b, "office", "bankcheck.pay", { number: sold.check, amount: 50_000 }, /paid already/);
  const wrong = await ok<{ check: string }>(b, "teller", "bankcheck.sell", { kind: "money_order", amount: 30_000, from: annAcct, payee: "Shop", buyer: ann });
  await refused(b, "office", "bankcheck.pay", { number: wrong.check, amount: 30_001 }, /is for \$300\.00/);
  await ok(b, "office", "bankcheck.pay", { number: wrong.check, amount: 30_000 });
  // Void returns the money to the account and needs a second person.
  const v = await ok<{ check: string }>(b, "teller", "bankcheck.sell", { kind: "bank_check", amount: 30_000, from: annAcct, payee: "Wrong", buyer: ann });
  const v0 = await one<{ b: number }>(b.pool, "select -balance::bigint b from acct where id = $1", [annAcct]);
  const vo = await act(b, "teller", "bankcheck.void", { number: v.check, why: "Wrong payee" });
  assert.equal(vo.status, "waiting");
  assert.equal((await answer(b, "boss2", vo.key, true)).status, "done");
  assert.equal((await one<{ status: string }>(b.pool, "select status from bank_check where number = $1", [v.check]))!.status, "void");
  assert.equal((await one<{ b: number }>(b.pool, "select -balance::bigint b from acct where id = $1", [annAcct]))!.b, v0!.b + 30_000);
  // Lost check: the waiting time is 90 days after the date of the check. Before then the bank may pay it.
  const p = await ok<{ check: string }>(b, "teller", "bankcheck.sell", { kind: "bank_check", amount: 25_000, from: annAcct, payee: "Plumber", buyer: ann });
  const today = await dayOf(b);
  await b.pool.query("update bank_check set day = $2 where number = $1", [p.check, addDays(today, -10)]);
  const lost = await ok<{ waitUntil: string }>(b, "teller", "bankcheck.lost", { number: p.check, why: "Lost in the mail" });
  assert.equal(lost.waitUntil, addDays(today, 80), "the waiting time runs from the date of the check, not the day it was reported lost");
  assert.equal((await one<{ done: string | null }>(b.pool, "select done from task where area = 'cash' and about = $1", [p.check]))!.done, null);
  await ok(b, "office", "bankcheck.pay", { number: p.check, amount: 25_000 });
  assert.equal((await one<{ status: string }>(b.pool, "select status from bank_check where number = $1", [p.check]))!.status, "paid");
  assert.ok((await one<{ done: string | null }>(b.pool, "select done from task where area = 'cash' and about = $1", [p.check]))!.done);
  // After the waiting time the bank must not pay the check; it pays the claimant.
  const q = await ok<{ check: string }>(b, "teller", "bankcheck.sell", { kind: "bank_check", amount: 20_000, from: annAcct, payee: "Roofer", buyer: ann });
  await ok(b, "teller", "bankcheck.lost", { number: q.check, why: "Lost" });
  await b.pool.query("update bank_check set wait_until = $2 where number = $1", [q.check, today]);
  await refused(b, "office", "bankcheck.pay", { number: q.check, amount: 20_000 }, /claim can be enforced/);
  const chk0 = await bal(b, "2310"), fed0 = await bal(b, "1005");
  const cl = await act(b, "boss", "bankcheck.claim", { number: q.check });
  assert.equal(cl.status, "waiting");
  const claimed = await answer(b, "boss2", cl.key, true);
  assert.equal(claimed.status, "done", claimed.error ?? "");
  assert.equal((await one<{ status: string }>(b.pool, "select status from bank_check where number = $1", [q.check]))!.status, "claimed");
  assert.equal(await bal(b, "2310"), chk0 + 20_000, "the bank check debt is cleared");
  assert.equal(await bal(b, "1005"), fed0 - 20_000, "the claimant is paid from our Federal Reserve account");
  const q2 = await ok<{ check: string }>(b, "teller", "bankcheck.sell", { kind: "bank_check", amount: 10_000, from: annAcct, payee: "Nurse", buyer: ann });
  await ok(b, "teller", "bankcheck.lost", { number: q2.check, why: "Lost" });
  const early = await act(b, "boss", "bankcheck.claim", { number: q2.check });
  assert.equal(early.status, "refused"); assert.match(early.error ?? "", /waiting time/);
  // Cash sales from $3,000 to $10,000 need a log with the buyer's ID; smaller cash sales do not.
  const logs0 = (await one<{ n: number }>(b.pool, "select count(*)::int n from instrument_log"))!.n;
  await ok(b, "teller", "bankcheck.sell", { kind: "bank_check", amount: 299_900, from: "cash", payee: "Shop", buyerName: "Cash Buyer" });
  assert.equal((await one<{ n: number }>(b.pool, "select count(*)::int n from instrument_log"))!.n, logs0);
  await refused(b, "teller", "bankcheck.sell", { kind: "bank_check", amount: 300_000, from: "cash", payee: "Shop", buyerName: "Cash Buyer Two" }, /needs the buyer's name, address, date of birth and ID/);
  const idNum = "D7654321";
  const lr = await ok<{ check: string; log: number }>(b, "teller", "bankcheck.sell", { kind: "bank_check", amount: 300_000, from: "cash", payee: "Shop", buyerName: "Cash Buyer Two", buyerAddress: "9 Oak St", buyerBorn: "1977-03-04", idKind: "Colorado driver license", idNumber: idNum });
  assert.ok(lr.log);
  const lg = await one<{ id_secret: string; id_last4: string; checks: { number: string; amount: number }[]; total: number }>(b.pool, "select id_secret, id_last4, checks, total from instrument_log where id = $1", [lr.log]);
  assert.ok(!lg!.id_secret.includes(idNum)); assert.equal(lg!.id_last4, "4321"); assert.equal(lg!.checks[0]!.number, lr.check); assert.equal(lg!.total, 300_000);
  const cmd = await one<{ input: string }>(b.pool, "select input::text input from command where type = 'bankcheck.sell' order by made_at desc limit 1");
  assert.ok(!cmd!.input.includes(idNum), "the full ID number is not kept in the action log");
  await ok(b, "teller", "bankcheck.sell", { kind: "money_order", amount: 200_000, from: "cash", payee: "Shop", buyerName: "Repeat Buyer" });
  const firstRepeat = (await one<{ number: string }>(b.pool, "select number from bank_check order by number desc limit 1"))!.number;
  await refused(b, "teller", "bankcheck.sell", { kind: "money_order", amount: 150_000, from: "cash", payee: "Shop", buyerName: "Repeat Buyer" }, /needs the buyer's name/);
  await ok(b, "teller", "bankcheck.sell", { kind: "money_order", amount: 150_000, from: "cash", payee: "Shop", buyerName: "Repeat Buyer", buyerAddress: "8 Elm St", buyerBorn: "1960-06-01", idKind: "Colorado driver license", idNumber: "D1112222" });
  const lastLog = await one<{ total: number; checks: { number: string }[] }>(b.pool, "select total, checks from instrument_log order by id desc limit 1");
  assert.equal(lastLog!.total, 350_000);
  assert.deepEqual(lastLog!.checks.map((c) => c.number), [firstRepeat, (await one<{ number: string }>(b.pool, "select number from bank_check order by number desc limit 1"))!.number]);
});

test("cash machines: their own account under cash, load, count and a difference", async () => {
  const m = (await ok<{ machine: string }>(b, "office", "machine.add", { branch: "BR-01", name: "Front ATM", kind: "atm", limit: 500_000 })).machine;
  assert.equal(m, "M-001");
  const v0 = await bal(b, "1000");
  await ok(b, "office", "machine.load", { machine: m, amount: 100_000 });
  assert.equal(await bal(b, m), 100_000);
  assert.equal(await bal(b, "1000"), v0 - 100_000);
  const c0 = await bal(b, "5140");
  assert.equal((await ok<{ difference: number }>(b, "teller", "machine.count", { machine: m, counts: greedyCounts(100_000) })).difference, 0);
  await refused(b, "teller", "machine.count", { machine: m, counts: greedyCounts(99_900) }, /why/);
  const c = await ok<{ difference: number }>(b, "teller", "machine.count", { machine: m, counts: greedyCounts(99_900), reason: "Could not find a dollar" });
  assert.equal(c.difference, -100);
  assert.equal(await bal(b, m), 99_900);
  assert.equal(await bal(b, "5140"), c0 + 100);
  assert.equal((await one<{ n: number }>(b.pool, "select count(*)::int n from machine_count"))!.n, 2);
});

test("night drop: a bag waits, then two people open it and the money reaches the account", async () => {
  const d = (await ok<{ drop: number }>(b, "teller", "nightdrop.drop", { branch: "BR-01", bag: "ND-1", customer: bob, deposit: bobAcct, amount: 50_000 })).drop;
  const b0 = await one<{ b: number }>(b.pool, "select -balance::bigint b from acct where id = $1", [bobAcct]);
  const o = await act(b, "teller", "nightdrop.open", { drop: d, amount: 49_000, note: "One bill missing" });
  assert.equal(o.status, "waiting");
  assert.equal((await one<{ b: number }>(b.pool, "select -balance::bigint b from acct where id = $1", [bobAcct]))!.b, b0!.b, "no money until two people open it");
  const done = await answer(b, "boss2", o.key, true);
  assert.equal(done.status, "done", done.error ?? "");
  assert.equal((done.result as { difference: number }).difference, -1_000);
  assert.equal((await one<{ b: number }>(b.pool, "select -balance::bigint b from acct where id = $1", [bobAcct]))!.b, b0!.b + 49_000);
  const row = await one<{ opened_by: string; second_by: string; status: string }>(b.pool, "select opened_by, second_by, status from night_drop where id = $1", [d]);
  assert.deepEqual(row, { opened_by: "teller", second_by: "boss2", status: "opened" });
  await refused(b, "teller", "nightdrop.open", { drop: d, amount: 49_000 }, /opened before/);
});

test("safe boxes: renters, two keys, rent and late rent, and drilling with two people", async () => {
  const box = (await ok<{ box: string }>(b, "office", "box.add", { branch: "BR-01", size: "medium", rent: 5_000 })).box;
  assert.equal(box, "SB-001");
  await ok(b, "teller", "box.rentout", { box, renters: [ann, bob] });
  assert.equal((await one<{ n: number }>(b.pool, "select count(*)::int n from box_renter where box = $1", [box]))!.n, 2);
  await refused(b, "teller", "box.open", { box, visitor: "Ann", signature: false, keys: true }, /sign/);
  await refused(b, "teller", "box.open", { box, visitor: "Ann", signature: true, keys: false }, /Both keys/);
  await ok(b, "teller", "box.open", { box, visitor: "Ann", signature: true, keys: true, note: "Got papers" });
  const op = await one<{ staff: string; day: string; signature: boolean; two_keys: boolean }>(b.pool, "select staff, day, signature, two_keys from box_open where box = $1", [box]);
  assert.deepEqual(op, { staff: "teller", day: "2026-10-01", signature: true, two_keys: true });
  const a0 = await one<{ b: number }>(b.pool, "select -balance::bigint b from acct where id = $1", [annAcct]);
  const rent = await ok<{ paid: number; late: boolean; through: string }>(b, "teller", "box.rent", { box, from: annAcct });
  assert.equal(rent.paid, 5_000); assert.equal(rent.late, false); assert.equal(rent.through, addMonths("2026-10-01", 12));
  assert.equal(await bal(b, "4130"), -5_000);
  assert.equal((await one<{ b: number }>(b.pool, "select -balance::bigint b from acct where id = $1", [annAcct]))!.b, a0!.b - 5_000);
  await b.pool.query("update box set rent_through = $2 where id = $1", [box, addDays(await dayOf(b), -1)]);
  let todo = await cashArea.todo!(b.pool, await dayOf(b));
  assert.ok(todo.some((x) => /rent is late/.test(x.text)));
  const late = await ok<{ late: boolean; lateFee: number; paid: number }>(b, "teller", "box.rent", { box, from: annAcct });
  assert.equal(late.late, true); assert.equal(late.lateFee, 2_000); assert.equal(late.paid, 7_000);
  assert.equal(await bal(b, "4100"), -2_000);
  assert.equal((await one<{ n: number }>(b.pool, "select count(*)::int n from box_payment where box = $1", [box]))!.n, 2);
  await refused(b, "boss", "box.drill", { box, step: "locksmith" }, /first step is notice/);
  for (const step of ["notice", "locksmith", "drill", "inventory"] as const) {
    const o = await act(b, "boss", "box.drill", { box, step, note: `Step ${step}` });
    assert.equal(o.status, "waiting", step);
    assert.equal((await answer(b, "boss2", o.key, true)).status, "done", step);
  }
  const drill = await one<{ status: string; steps: { step: string; by: string; second: string }[] }>(b.pool, "select status, steps from box_drill where box = $1", [box]);
  assert.equal(drill!.status, "done");
  assert.deepEqual(drill!.steps.map((s) => s.step), ["notice", "locksmith", "drill", "inventory"]);
  assert.ok(drill!.steps.every((s) => s.by === "boss" && s.second === "boss2"));
  assert.equal((await one<{ status: string; keys: number }>(b.pool, "select status, keys from box where id = $1", [box]))!.status, "drilled");
  assert.equal((await one<{ keys: number }>(b.pool, "select keys from box where id = $1", [box]))!.keys, 0);
});

test("the pages and the branch report open for staff, need sign-in, and show no full account number", async () => {
  const app = buildServer(new Map([["cash", b]]), { web: "/nowhere" });
  try {
    const token = "read-test-token";
    await b.pool.query("insert into session (token_hash, staff, expires) values ($1, 'teller', now() + interval '5 minutes')", [sha256(token)]);
    const cookie = `cb_cash=${token}`;
    const rec = (await one<{ id: number }>(b.pool, "select id from receipt order by id desc limit 1"))!.id;
    const check = (await one<{ number: string }>(b.pool, "select number from bank_check order by number limit 1"))!.number;
    for (const p of ["window", `window/receipt/${rec}`, "cash", "bank-checks", `bank-checks/${check}`, "boxes", "reports/branch-money"]) {
      const r = await app.inject({ url: `/api/cash/${p}`, headers: { cookie } });
      assert.equal(r.statusCode, 200, `${p}: ${r.body}`);
      assert.ok(!r.body.includes(annNumber), `${p} shows no full account number`);
      assert.ok(!r.body.includes("D7654321"), `${p} shows no full ID number`);
      assert.equal((await app.inject({ url: `/api/cash/${p}` })).statusCode, 401, p);
    }
    const cash = (await app.inject({ url: "/api/cash/cash", headers: { cookie } })).json() as { vault: number; drawers: { id: string }[] };
    assert.ok(cash.vault > 0);
    assert.ok(cash.drawers.some((d) => d.id === T1));
    const win = (await app.inject({ url: "/api/cash/window", headers: { cookie } })).json() as { branch: { name: string }; receipts: unknown[] };
    assert.equal(win.branch.name, "Main branch");
    assert.ok(win.receipts.length > 0);
    const boxData = (await app.inject({ url: "/api/cash/boxes", headers: { cookie } })).json() as { branches: { id: string }[] };
    assert.ok(boxData.branches.some((x) => x.id === "BR-02"), "the box form can offer a branch with no box yet");
    for (const who of ["admin", "board"]) {
      const t = `read-test-${who}`;
      await b.pool.query("insert into session (token_hash, staff, expires) values ($1, $2, now() + interval '5 minutes')", [sha256(t), who]);
      for (const p of ["window", "cash", "bank-checks", "boxes"]) assert.equal((await app.inject({ url: `/api/cash/${p}`, headers: { cookie: `cb_cash=${t}` } })).statusCode, 403, `${who} sees no names on ${p}`);
    }
  } finally { await app.close(); }
});

test("day close refuses while a drawer is open; old bank checks go to the unclaimed list", async () => {
  const oldCheck = await ok<{ check: string }>(b, "teller", "bankcheck.sell", { kind: "bank_check", amount: 40_000, from: bobAcct, payee: "Old Payee", buyer: bob });
  const oldOrder = await ok<{ check: string }>(b, "teller", "bankcheck.sell", { kind: "money_order", amount: 40_000, from: bobAcct, payee: "Old Payee", buyer: bob });
  await b.pool.query("update bank_check set day = '2022-01-01' where number = $1", [oldCheck.check]);
  await b.pool.query("update bank_check set day = '2018-01-01' where number = $1", [oldOrder.check]);
  const today = await dayOf(b);
  const close = await act(b, "boss", "day.close", { day: today });
  assert.equal(close.status, "refused");
  assert.match(close.error ?? "", /still open.*Close/);
  assert.equal(await dayOf(b), today, "the day stays open");
  for (const [teller, drawer] of [["teller", T1], ["lender", T2]] as const) {
    const expected = await bal(b, drawer);
    if (await one(b.pool, "select 1 from drawer_session where drawer = $1 and status = 'open'", [drawer])) await ok(b, teller, "drawer.close", { drawer, counts: greedyCounts(expected) });
  }
  await ok(b, "boss", "day.close", { day: today });
  assert.equal(await dayOf(b), addDays(today, 1));
  assert.equal((await one<{ status: string }>(b.pool, "select status from bank_check where number = $1", [oldCheck.check]))!.status, "unclaimed");
  assert.equal((await one<{ status: string }>(b.pool, "select status from bank_check where number = $1", [oldOrder.check]))!.status, "unclaimed");
  await refused(b, "office", "bankcheck.pay", { number: oldCheck.check, amount: 40_000 }, /unclaimed/);
  // An unclaimed check can still be cleared by voiding it. The money goes back to the buyer's account.
  const bob0 = await one<{ b: number }>(b.pool, "select -balance::bigint b from acct where id = $1", [bobAcct]);
  await ok(b, "teller", "bankcheck.void", { number: oldCheck.check, why: "Cleared from the unclaimed list" });
  assert.equal((await one<{ status: string }>(b.pool, "select status from bank_check where number = $1", [oldCheck.check]))!.status, "void");
  assert.equal((await one<{ b: number }>(b.pool, "select -balance::bigint b from acct where id = $1", [bobAcct]))!.b, bob0!.b + 40_000);
  // Proof: every account with gl 1000 is the vault, a drawer or a machine, and none is below zero.
  const bad = await many<{ id: string }>(b.pool, "select id from acct where gl = '1000' and balance < 0");
  assert.deepEqual(bad, []);
  const kinds = await many<{ id: string }>(b.pool, "select a.id from acct a where a.gl = '1000' order by a.id");
  assert.deepEqual(kinds.map((k) => k.id), ["1000", "M-001", T1, T2]);
  await clean(b);
});

test("a full copy carries every cash table and opens the ID number only outside", async () => {
  const text = (await Array.fromAsync(exportAll(b.pool))).join("");
  assert.ok(text.includes('"id_number":"D7654321"') && !text.includes("id_secret"), "the ID number is open in a copy, as the design says");
  const pool = await createDatabase("test_cashcopy", true);
  try {
    await importAll(pool, Readable.from([Buffer.from(text)]));
    const row = await one<{ id_secret: string }>(pool, "select id_secret from instrument_log order by id limit 1");
    assert.equal(show(row!.id_secret), "D7654321");
    const drawers = await many<{ id: string }>(pool, "select id from drawer order by id");
    assert.deepEqual(drawers.map((d) => d.id), [T1, T2]);
    assert.equal((await one<{ n: number }>(pool, "select count(*)::int n from receipt"))!.n, (await one<{ n: number }>(b.pool, "select count(*)::int n from receipt"))!.n);
  } finally { await pool.end(); }
});

async function openT1(counts = greedyCounts(500_000)): Promise<void> {
  if (!(await one(b.pool, "select 1 from drawer_session where drawer = $1 and status = 'open'", [T1]))) await ok(b, "teller", "drawer.open", { drawer: T1, counts });
}
async function closeT1(): Promise<void> {
  if (await one(b.pool, "select 1 from drawer_session where drawer = $1 and status = 'open'", [T1])) await ok(b, "teller", "drawer.close", { drawer: T1, counts: greedyCounts(await bal(b, T1)) });
}

test("a drawer count, a machine load and a machine count each need a second person; a vault move needs the drawer's teller", async () => {
  const o = await act(b, "teller", "drawer.open", { drawer: T1, counts: greedyCounts(500_000) });
  assert.equal(o.status, "waiting"); assert.match(o.why ?? "", /second person/);
  assert.equal(await bal(b, T1), 0, "nothing moves until the second person says yes");
  await assert.rejects(answer(b, "teller", o.key, true), /job/);
  assert.equal((await answer(b, "boss2", o.key, true)).status, "done");
  assert.equal(await bal(b, T1), 500_000);
  assert.equal((await one<{ open_second_by: string | null }>(b.pool, "select open_second_by from drawer_session where drawer = $1 and status = 'open'", [T1]))!.open_second_by, "boss2");

  const m0 = await bal(b, "M-001");
  const ld = await act(b, "office", "machine.load", { machine: "M-001", amount: 10_000 });
  assert.equal(ld.status, "waiting"); assert.match(ld.why ?? "", /second person/);
  assert.equal(await bal(b, "M-001"), m0, "the machine does not change before the second person says yes");
  assert.equal((await answer(b, "boss", ld.key, true)).status, "done");
  assert.equal(await bal(b, "M-001"), m0 + 10_000);
  assert.equal((await one<{ second_by: string | null }>(b.pool, "select second_by from machine_load order by id desc limit 1"))!.second_by, "boss");

  const mc = await act(b, "teller", "machine.count", { machine: "M-001", counts: greedyCounts(m0 + 10_000) });
  assert.equal(mc.status, "waiting"); assert.match(mc.why ?? "", /second person/);
  assert.equal((await answer(b, "boss2", mc.key, true)).status, "done");

  const cl = await act(b, "teller", "drawer.close", { drawer: T1, counts: greedyCounts(await bal(b, T1)) });
  assert.equal(cl.status, "waiting"); assert.match(cl.why ?? "", /second person/);
  assert.equal((await one<{ status: string }>(b.pool, "select status from drawer_session where drawer = $1 order by id desc limit 1", [T1]))!.status, "open");
  assert.equal((await answer(b, "boss2", cl.key, true)).status, "done");
  assert.equal((await one<{ close_second_by: string | null }>(b.pool, "select close_second_by from drawer_session where drawer = $1 order by id desc limit 1", [T1]))!.close_second_by, "boss2");
  assert.equal(await bal(b, T1), 0);

  await openT1();
  await refused(b, "boss", "vault.move", { drawer: T1, way: "to_vault", amount: 10_000, reason: "Not my drawer" }, /drawer's teller/);
  await closeT1();
});

test("a bank check from an account needs an owner and a second person above the teller limit; payees are checked", async () => {
  await openT1();
  await ok(b, "teller", "deposit.owner", { deposit: bobAcct, customer: ann, role: "beneficiary" });
  await refused(b, "teller", "visit.do", { customer: ann, steps: [{ type: "cash.out", deposit: bobAcct, amount: 1_000 }] }, /not for customer/);
  await refused(b, "teller", "bankcheck.sell", { kind: "bank_check", amount: 1_000, from: bobAcct, payee: "Shop", buyer: ann }, /not an owner or signer/);
  await ok(b, "teller", "deposit.owner", { deposit: bobAcct, customer: ann, role: "joint" });
  await ok(b, "teller", "bankcheck.sell", { kind: "bank_check", amount: 1_000, from: bobAcct, payee: "Shop", buyer: ann });
  await refused(b, "teller", "bankcheck.sell", { kind: "bank_check", amount: 1_000, from: bobAcct, payee: "Shop", buyerName: "Someone" }, /customer number of the account owner/);

  const dana = await customer(b, "Dana", "person", { address: "4 Main St" });
  const danaAcct = await open(b, dana, "checking", 1_000_000);
  const big = await act(b, "teller", "bankcheck.sell", { kind: "bank_check", amount: 600_000, from: danaAcct, payee: "Friend", buyer: dana });
  assert.equal(big.status, "waiting"); assert.match(big.why ?? "", /second person/);
  const done = await answer(b, "boss2", big.key, true);
  assert.equal(done.status, "done", done.error ?? "");
  assert.equal((await one<{ buyer: string; from_account: string }>(b.pool, "select buyer, from_account from bank_check where number = $1", [(done.result as { check: string }).check]))!.buyer, dana);

  const seen: string[] = [];
  const probe: Area = { id: "payee-probe", look: async (_c, x) => { if (x.what === "payee") seen.push(x.name); } };
  AREAS.push(probe);
  try { await ok(b, "teller", "bankcheck.sell", { kind: "bank_check", amount: 1_000, from: bobAcct, payee: "Checked Payee", buyer: ann }); }
  finally { AREAS.splice(AREAS.indexOf(probe), 1); }
  assert.ok(seen.includes("Checked Payee"), "the payee name check hook was called");

  const tBefore = await bal(b, T1);
  const cashCheck = await ok<{ check: string }>(b, "teller", "bankcheck.sell", { kind: "bank_check", amount: 50_000, from: "cash", payee: "Shop", buyerName: "Cash Buyer" });
  assert.equal(await bal(b, T1), tBefore + 50_000);
  const vo = await act(b, "teller", "bankcheck.void", { number: cashCheck.check, why: "Sold by mistake" });
  assert.equal(vo.status, "waiting");
  assert.equal((await answer(b, "boss2", vo.key, true)).status, "done");
  assert.equal((await one<{ status: string }>(b.pool, "select status from bank_check where number = $1", [cashCheck.check]))!.status, "void");
  assert.equal(await bal(b, T1), tBefore, "voiding a cash-bought check takes the cash back out of the drawer");
  await closeT1();
});

test("refusals by job are enforced", async () => {
  await assert.rejects(act(b, "teller", "cash.setting", { name: "vault_limit", cents: 1 }), /job/);
  await assert.rejects(act(b, "office", "cash.case", { case: 1, note: "Not my job" }), /job/);
  await assert.rejects(act(b, "admin", "bankcheck.sell", { kind: "bank_check", amount: 1_000, from: "cash", payee: "Shop", buyerName: "Someone" }), /job/);
  await assert.rejects(act(b, "watch", "branch.add", { name: "No branch" }), /job/);
  await assert.rejects(act(b, "board", "vault.count", { counts: {} }), /job/);
});

test("a cash buyer is added up by customer number, name or ID, and every check of the day is in the log", async () => {
  await openT1();
  const day = await dayOf(b);
  const first = await ok<{ check: string }>(b, "teller", "bankcheck.sell", { kind: "bank_check", amount: 299_900, from: "cash", payee: "Shop", buyer: ann });
  assert.equal((await one<{ n: number }>(b.pool, "select count(*)::int n from instrument_log where day = $1", [day]))!.n, 0);
  await refused(b, "teller", "bankcheck.sell", { kind: "bank_check", amount: 299_900, from: "cash", payee: "Shop", buyerName: "Ann" }, /needs the buyer's name/);
  const second = await ok<{ check: string; log: number }>(b, "teller", "bankcheck.sell", { kind: "bank_check", amount: 299_900, from: "cash", payee: "Shop", buyerName: "Ann", buyerAddress: "1 Main St", buyerBorn: "1980-01-02", idKind: "Colorado driver license", idNumber: "D5554321" });
  const log1 = await one<{ checks: { number: string }[]; total: number; id_last4: string }>(b.pool, "select checks, total, id_last4 from instrument_log where id = $1", [second.log]);
  assert.equal(log1!.total, 599_800); assert.equal(log1!.id_last4, "4321");
  assert.deepEqual(log1!.checks.map((c) => c.number).sort(), [first.check, second.check].sort());
  const linked = await many<{ number: string }>(b.pool, "select number from bank_check where log_id = $1 order by number", [second.log]);
  assert.equal(linked.length, 2);
  const third = await ok<{ check: string; log: number }>(b, "teller", "bankcheck.sell", { kind: "bank_check", amount: 299_900, from: "cash", payee: "Shop", buyerName: "Ann Alias", buyerAddress: "1 Main St", buyerBorn: "1980-01-02", idKind: "Colorado driver license", idNumber: "D5554321" });
  const log2 = await one<{ checks: { number: string }[]; total: number }>(b.pool, "select checks, total from instrument_log where id = $1", [third.log]);
  assert.equal(log2!.total, 899_700); assert.equal(log2!.checks.length, 3, "all checks of the day are in the log");
  assert.ok(log2!.checks.some((c) => c.number === first.check) && log2!.checks.some((c) => c.number === second.check) && log2!.checks.some((c) => c.number === third.check));
  await closeT1();
});

test("a waiting drawer or machine count is refused when the balance changed since the count was asked", async () => {
  await openT1();
  const expected = await bal(b, T1);
  const w = await act(b, "teller", "drawer.close", { drawer: T1, counts: greedyCounts(expected) });
  assert.equal(w.status, "waiting");
  await ok(b, "teller", "cash.in", { deposit: annAcct, amount: 1_000 });
  const late = await answer(b, "boss2", w.key, true);
  assert.equal(late.status, "refused"); assert.match(late.error ?? "", /Count again/);
  assert.equal((await one<{ status: string }>(b.pool, "select status from drawer_session where drawer = $1 order by id desc limit 1", [T1]))!.status, "open");
  await closeT1();

  const m0 = await bal(b, "M-001");
  const mc = await act(b, "teller", "machine.count", { machine: "M-001", counts: greedyCounts(m0) });
  assert.equal(mc.status, "waiting");
  await ok(b, "office", "machine.load", { machine: "M-001", amount: 10_000 });
  const mLate = await answer(b, "boss2", mc.key, true);
  assert.equal(mLate.status, "refused"); assert.match(mLate.error ?? "", /Count again/);
  assert.equal(await bal(b, "M-001"), m0 + 10_000);
});

test("the vault count is compared with the books at the time of the first count", async () => {
  const vault = await bal(b, "1000");
  const c = await ok<{ count: number }>(b, "teller", "vault.count", { counts: greedyCounts(vault) });
  await openT1(greedyCounts(50_000));
  const conf = await ok<{ status: string; difference: number }>(b, "boss", "vault.confirm", { count: c.count, counts: greedyCounts(vault) });
  assert.equal(conf.status, "confirmed"); assert.equal(conf.difference, 0);
  await closeT1();
  assert.equal(await bal(b, "1000"), vault);
});

test("closing a cash difference case needs a second person who did not count the cash", async () => {
  await ok(b, "office", "cash.order", { branch: "BR-01", amount: 100_000, bags: ["BAG-A"], courier: "Practice Courier (pretend)" });
  const arr = await ok<{ case: number }>(b, "teller", "cash.arrive", { order: "CO-0003", amount: 99_000, note: "Short one strap" });
  const req = await act(b, "boss", "cash.case", { case: arr.case, note: "Counted again and settled" });
  assert.equal(req.status, "waiting"); assert.match(req.why ?? "", /second person/);
  assert.equal((await answer(b, "boss2", req.key, true)).status, "done");

  await ok(b, "office", "cash.order", { branch: "BR-01", amount: 100_000, bags: ["BAG-B"], courier: "Practice Courier (pretend)" });
  const arr2 = await ok<{ case: number }>(b, "boss", "cash.arrive", { order: "CO-0004", amount: 99_000, note: "Short one strap" });
  const req2 = await act(b, "boss2", "cash.case", { case: arr2.case, note: "Write it off" });
  assert.equal(req2.status, "waiting");
  const bad = await answer(b, "boss", req2.key, true);
  assert.equal(bad.status, "refused"); assert.match(bad.error ?? "", /person who counted/);
  assert.equal((await one<{ status: string }>(b.pool, "select status from cash_case where id = $1", [arr2.case]))!.status, "open");
});

test("a night drop uses the deposit rules, and the large cash report sees night drops and unnamed buyers", async () => {
  const d3 = await ok<{ drawer: string }>(b, "office", "drawer.add", { teller: "boss", branch: "BR-01", limit: 100_000_000 });
  assert.equal(d3.drawer, "T-003");
  await ok(b, "boss", "drawer.open", { drawer: "T-003", counts: greedyCounts(50_000_000) });
  const gov = await customer(b, "City Fund", "government");
  const govAcct = (await ok<{ deposit: string }>(b, "boss", "deposit.open", { customer: gov, product: "checking", amount: 50_000_000 })).deposit;
  await ok(b, "boss", "drawer.close", { drawer: "T-003", counts: greedyCounts(await bal(b, "T-003")) });

  const cert = (await ok<{ deposit: string }>(b, "teller", "deposit.open", { customer: carol, product: "cd12", amount: 50_000, from: carolAcct })).deposit;
  await refused(b, "teller", "nightdrop.drop", { branch: "BR-01", bag: "ND-CERT", customer: carol, deposit: cert, amount: 10_000 }, /cannot add money to a certificate/);

  const drop = (await ok<{ drop: number }>(b, "teller", "nightdrop.drop", { branch: "BR-01", bag: "ND-GOV", customer: gov, deposit: govAcct, amount: 1_000_000 })).drop;
  await refused(b, "teller", "nightdrop.open", { drop, amount: 1_000_000 }, /Safe bonds/);

  const day = await dayOf(b);
  const carolDrop = (await ok<{ drop: number }>(b, "teller", "nightdrop.drop", { branch: "BR-01", bag: "ND-CAROL", customer: carol, deposit: carolAcct, amount: 1_500_000 })).drop;
  await ok(b, "teller", "nightdrop.open", { drop: carolDrop, amount: 1_500_000 });
  await openT1();
  await ok(b, "teller", "bankcheck.sell", { kind: "bank_check", amount: 1_200_000, from: "cash", payee: "Landlord", buyerName: "Visitor Buyer", buyerAddress: "7 Road", buyerBorn: "1970-01-01", idKind: "Colorado driver license", idNumber: "D9998888" });
  const rep = await REPORTS["large-cash"]!.run(b.pool, b, day, day);
  assert.ok(rep.rows.some((r) => r[0] === day && r[1] === carol && r[2] === "Carol" && r[3] === "Cash in" && (r[4] as number) >= 1_500_000), "a night drop is cash of the customer");
  assert.ok(rep.rows.some((r) => r[0] === day && r[1] === null && r[2] === "Visitor Buyer" && r[3] === "Cash in" && r[4] === 1_200_000), "a cash buyer who is not a customer is in the report");
  await closeT1();
});

test("a visit receipt nets cash in and cash out; an unpaid box is late; proof finds bad records and ignores another area's unclear items", async () => {
  await openT1();
  const v = await ok<{ amount: number; lines: { what: string }[] }>(b, "teller", "visit.do", { customer: ann, steps: [{ type: "cash.in", deposit: annAcct, amount: 10_000 }, { type: "cash.out", deposit: annAcct, amount: 10_000 }] });
  assert.equal(v.amount, 0); assert.deepEqual(v.lines.map((l) => l.what), ["Cash in", "Cash out"]);
  const cb = await ok<{ amount: number }>(b, "teller", "visit.do", { customer: ann, steps: [{ type: "cashback", deposit: annAcct, amount: 51_700, back: 5_000, number: "8812" }] });
  assert.equal(cb.amount, 46_700);
  await closeT1();

  const box = (await ok<{ box: string }>(b, "office", "box.add", { branch: "BR-02", size: "small" })).box;
  await ok(b, "teller", "box.rentout", { box, renters: [bob] });
  const todo = await cashArea.todo!(b.pool, await dayOf(b));
  assert.ok(todo.some((x) => x.id === box && /rent has not been paid/.test(x.text)));

  const day = await dayOf(b);
  await b.pool.query("insert into machine_load (machine, day, staff, amount) values ('M-001', $1, 'teller', 5000)", [day]);
  let bad = await cashArea.proof!(b.pool);
  assert.ok(bad.some((x) => /Machine M-001/.test(x)), "proof fails when a machine record does not match the books");
  await b.pool.query("delete from machine_load where machine = 'M-001' and amount = 5000 and not exists (select 1 from entry e where e.id = machine_load.entry)");

  await openT1();
  await b.pool.query("update drawer_session set open_total = open_total + 100 where drawer = $1 and status = 'open'", [T1]);
  bad = await cashArea.proof!(b.pool);
  assert.ok(bad.some((x) => x.includes(`Drawer ${T1}`)), "proof fails when an open drawer session does not match the books");
  await b.pool.query("update drawer_session set open_total = open_total - 100 where drawer = $1 and status = 'open'", [T1]);
  await closeT1();

  await assert.rejects(tx(b.pool, async (q) => {
    await post({ q, bank: b, day, staff: "system", command: null }, { kind: "other-area", memo: "Foreign unclear item" }, [[GL.unclearOut, 500], [GL.cash, -500]]);
    assert.deepEqual(await cashArea.proof!(q), []);
    throw new Error("rollback-probe");
  }), /rollback-probe/);
  await clean(b);
});

test("actions that move no paper money do not ask for a drawer; a cash loan payment keeps the drawer limit", async () => {
  await openT1();
  const dana = (await one<{ id: string }>(b.pool, "select id from customer where name = 'Dana'"))!.id;
  const danaAcct = (await one<{ id: string }>(b.pool, "select id from deposit where customer = $1 order by id limit 1", [dana]))!.id;
  const mv = await ok<{ entry: number }>(b, "teller", "move", { from: danaAcct, to: bobAcct, amount: 1_000 });
  await ok(b, "boss", "entry.undo", { entry: mv.entry, why: "Wrong account" });
  await closeT1();

  await ok(b, "lender", "loan.rate", { loan: L, rate: "6.4" });
  const n = (await one<{ n: number }>(b.pool, "select n from loan_event where loan = $1 and type = 'rate' order by n desc limit 1", [L]))!.n;
  await ok(b, "boss", "loan.undo", { loan: L, n, why: "Wrong rate" });

  await openT1(greedyCounts(9_900_000));
  await refused(b, "teller", "loan.pay", { loan: L, amount: 150_000, from: "cash" }, /holds at most/);
  await closeT1();
});

test("an approved waiting visit keeps the real ID number", async () => {
  await openT1();
  const ivy = await customer(b, "Ivy", "person", { address: "5 Main St", born: "1982-02-03" });
  const ivyAcct = await open(b, ivy, "checking", 700_000);
  const o = await act(b, "teller", "visit.do", {
    customer: ivy,
    steps: [
      { type: "bankcheck.sell", kind: "bank_check", amount: 300_000, from: "cash", payee: "Shop", buyer: ivy, buyerName: "Ivy", buyerAddress: "5 Main St", buyerBorn: "1982-02-03", idKind: "Colorado driver license", idNumber: "D7654321" },
      { type: "cash.out", deposit: ivyAcct, amount: 600_000 },
    ],
  });
  assert.equal(o.status, "waiting");
  const done = await answer(b, "boss2", o.key, true);
  assert.equal(done.status, "done", done.error ?? "");
  const lg = await one<{ id_secret: string; id_last4: string }>(b.pool, "select id_secret, id_last4 from instrument_log where name = 'Ivy' order by id desc limit 1");
  assert.equal(lg!.id_last4, "4321");
  assert.equal(show(lg!.id_secret), "D7654321");
  await closeT1();
});

test("small cash steps of a visit count together, and count for the whole day", async () => {
  const x = await bank("cashsum", "bank", "2026-10-01");
  try {
    const who = await customer(x, "Many Steps"), acct = await open(x, who, "checking", 5_000_000);
    const step = (amount: number): object => ({ type: "cash.out", deposit: acct, amount });
    assert.equal((await act(x, "teller", "visit.do", { customer: who, steps: [step(300_000), step(300_000)] })).status, "waiting");
    assert.equal((await act(x, "teller", "visit.do", { customer: who, steps: [step(200_000), step(200_000)] })).status, "done");
    assert.equal((await act(x, "teller", "cash.out", { deposit: acct, amount: 200_000 })).status, "waiting", "the visit before counts too");
  } finally { await x.pool.end(); }
});
