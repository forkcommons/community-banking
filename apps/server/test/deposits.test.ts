import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { routing, writeAch } from "@cb/engine";
import { many, one } from "../src/db.ts";
import type { Bank } from "../src/db.ts";
import { REPORTS, statement, toCsv } from "../src/reports.ts";
import { act, bal, bank, clean, customer, dayOf, loan, ok, open, refused, until } from "./helpers.ts";

let b: Bank, ann = "", chk = "", sav = "", cd = "";
before(async () => { b = await bank("deposits", "bank", "2026-10-01"); ann = await customer(b, "Ann", "person", { taxId: "900112222" }); chk = await open(b, ann, "checking", 1_000_000); sav = await open(b, ann, "savings", 1_000_000); cd = await open(b, ann, "cd12", 1_000_000); await b.pool.query("update deposit set opened = $2 where id = $1", [chk, "2026-08-01"]); });
after(async () => { await clean(b); await b.pool.end(); });

test("a tax number is not stored where a person can read it", async () => {
  const c = await one<{ tax_secret: string; tax_last4: string }>(b.pool, "select * from customer where id = $1", [ann]);
  assert.equal(c!.tax_last4, "2222"); assert.ok(!c!.tax_secret.includes("900112222"));
  assert.equal((await one<{ n: number }>(b.pool, "select count(*) n from command where input::text like '%900112222%'"))!.n, 0);
});
test("a check: $275 on the next business day, the rest on the second", async () => {
  // October 9, 2026 is a Friday. Monday the 12th is Columbus Day.
  await until(b, "2026-10-09");
  await ok(b, "teller", "check.in", { deposit: chk, amount: 20_000 }); await ok(b, "teller", "check.in", { deposit: chk, amount: 100_000 });
  assert.deepEqual(await many(b.pool, "select until, sum(amount)::bigint amount from hold group by until order by until"), [{ until: "2026-10-13", amount: 27_500 }, { until: "2026-10-14", amount: 92_500 }]);
  await refused(b, "teller", "move", { from: chk, to: sav, amount: 1_000_001 }, /10000.00 can leave/);
  await until(b, "2026-10-13"); await refused(b, "teller", "move", { from: chk, to: sav, amount: 1_027_501 }, /10275.00 can leave/);
  await until(b, "2026-10-14"); await ok(b, "teller", "move", { from: chk, to: sav, amount: 1_120_000 }); await ok(b, "teller", "move", { from: sav, to: chk, amount: 1_120_000 });
});
test("interest: 31 nights at 3.65% on $10,000 is $31.00", async () => {
  await until(b, "2026-11-01");
  assert.equal(await bal(b, sav), -1_003_100); assert.equal(await bal(b, cd), -1_003_100); assert.equal(await bal(b, chk), -1_120_000);
});
test("an undo also takes back the interest", async () => {
  const twin = await open(b, ann, "savings", 1_000_000), wrong = await open(b, ann, "savings", 1_000_000);
  const e = await ok<{ entry: number }>(b, "teller", "cash.in", { deposit: wrong, amount: 400_000 });
  await until(b, "2026-11-15");
  await ok(b, "teller", "entry.undo", { entry: e.entry, why: "Wrong person" });
  await refused(b, "teller", "entry.undo", { entry: e.entry, why: "Again" }, /before/);
  await until(b, "2026-12-01");
  assert.equal(await bal(b, wrong), await bal(b, twin));
});
test("closing a certificate early costs 90 days of interest", async () => {
  await refused(b, "teller", "cash.out", { deposit: cd, amount: 100 }, /certificate/);
  const r = await ok<{ paid: number; penalty: number; interest: number }>(b, "teller", "deposit.close", { deposit: cd });
  const held = 1_003_100 + 3_009; // November interest: 1,003,100 × 0.0365 / 365 × 30
  assert.equal(r.penalty, Math.round(held * 0.0001 * 90)); assert.equal(r.paid, held - r.penalty); assert.equal(await bal(b, cd), 0);
  await refused(b, "teller", "cash.in", { deposit: cd, amount: 100 }, /closed/);
});
test("a statement starts, ends and adds up", async () => {
  const s = await statement(b.pool, sav, "2026-10-01", "2026-11-30");
  assert.equal(s.opening, 0); assert.equal(s.closing, -(await bal(b, sav))); assert.equal(s.lines.at(-1)!.balance, s.closing);
});
test("reports: large cash, tax forms, and a safe file for spreadsheets", async () => {
  await ok(b, "teller", "cash.in", { deposit: chk, amount: 600_000 }); await ok(b, "teller", "cash.in", { deposit: sav, amount: 400_000 });
  const cash = (): Promise<{ rows: unknown[][] }> => REPORTS["large-cash"]!.run(b.pool, b, "2026-12-01", "2026-12-01");
  assert.equal((await cash()).rows.filter((r) => r[3] === "Cash in").length, 0, "exactly $10,000 is not more than $10,000");
  await ok(b, "teller", "cash.in", { deposit: sav, amount: 1 });
  assert.deepEqual((await cash()).rows.filter((r) => r[3] === "Cash in").map((r) => r[4]), [1_000_001]);
  const tax = await REPORTS["interest-forms"]!.run(b.pool, b, "2026-01-01", "2026-12-31"), paid = await one<{ n: number }>(b.pool, "select sum(amount)::bigint n from interest_paid");
  assert.equal(tax.rows[0]![3], paid!.n); assert.equal(tax.rows[0]![2], "2222");
  assert.match(toCsv({ title: "", note: "", heads: ["Name", "$Money"], rows: [["=cmd()", 123]] }), /'=cmd\(\),1.23/);
});

const FROM = routing("99100001"), number = async (id: string): Promise<string> => (await one<{ number: string }>(b.pool, "select number from deposit where id = $1", [id]))!.number;
test("transfer files: in, out, sent back, and never twice", async () => {
  const start = await bal(b, chk), far = { name: "Bo", routing: FROM, account: "5550001", type: "checking" };
  const file = writeAch({ to: b.cfg.routing, from: FROM, toName: "T", fromName: "F", day: "2026-12-01", modifier: "A", batches: [{ company: "Bakery", companyId: "1", kind: "PPD", what: "PAYROLL", effective: "2026-12-01", odfi: FROM.slice(0, 8), entries: [
    { code: 22, routing: b.cfg.routing, account: await number(chk), amount: 5_000, id: "1", name: "ANN", trace: FROM.slice(0, 8) + "0000001" }, { code: 22, routing: b.cfg.routing, account: "123", amount: 9_000, id: "2", name: "NO ONE", trace: FROM.slice(0, 8) + "0000002" },
    { code: 27, routing: b.cfg.routing, account: await number(sav), amount: 99_000_000, id: "3", name: "ANN", trace: FROM.slice(0, 8) + "0000003" }] }] });
  assert.deepEqual(await ok(b, "boss", "ach.receive", { content: file }), { file: 1, posted: 1, sentBack: 1, waiting: 1 });
  await refused(b, "boss", "ach.receive", { content: file }, /before/); await refused(b, "boss", "ach.receive", { content: file.replaceAll("\n", "\r\n") }, /before/);
  assert.equal(await bal(b, chk), start - 5_000);
  await ok(b, "teller", "transfer.send", { deposit: chk, amount: 30_000, ...far });
  await refused(b, "teller", "deposit.close", { deposit: chk }, /transfer/);
  await until(b, "2026-12-03");
  const files = await many<{ way: string; content: string; items: number }>(b.pool, "select way, content, items from ach_file where way <> 'in' order by id");
  assert.deepEqual(files.map((f) => [f.way, f.items]), [["out", 1], ["returns", 2]]); assert.match(files[1]!.content, /799R03/); assert.match(files[1]!.content, /799R01/);
  const t = await one<{ status: string; trace: string }>(b.pool, "select status, trace from transfer"); assert.equal(t!.status, "settled");
  const back = writeAch({ to: b.cfg.routing, from: FROM, toName: "T", fromName: "F", day: "2026-12-03", modifier: "A", batches: [{ company: "F", companyId: "1", kind: "PPD", what: "RETURN", effective: "2026-12-03", odfi: FROM.slice(0, 8), entries: [{ code: 21, routing: b.cfg.routing, account: "5550001", amount: 30_000, id: "", name: "BO", trace: FROM.slice(0, 8) + "0000009", returns: { reason: "R03", trace: t!.trace } }] }] });
  await ok(b, "boss", "ach.receive", { content: back });
  assert.equal(await bal(b, chk), start - 5_000); assert.equal((await one<{ status: string }>(b.pool, "select status from transfer"))!.status, "returned");
});
test("a transfer too large for the file is refused at once, not at the end of the day", async () => {
  await assert.rejects(act(b, "teller", "transfer.send", { deposit: chk, amount: 10_000_000_000, name: "Bo", routing: FROM, account: "1", type: "checking" }), /99,999,999.99/);
});
test("the large cash report has loans that go out in cash, and leaves out payments that were undone", async () => {
  const c = await customer(b, "Cash Cal"), l = await loan(b, c, { amount: 5_000_000 }), day = await dayOf(b), rows = async (): Promise<unknown[]> => (await REPORTS["large-cash"]!.run(b.pool, b, day, day)).rows.filter((r) => r[1] === c);
  await ok(b, "lender", "loan.fund", { loan: l, to: "cash" }); await ok(b, "teller", "loan.pay", { loan: l, amount: 2_000_000, from: "cash" });
  assert.deepEqual(await rows(), [[day, c, "Cash Cal", "Cash in", 2_000_000], [day, c, "Cash Cal", "Cash out", 5_000_000]]);
  await ok(b, "lender", "loan.undo", { loan: l, n: 1, why: "Wrong loan" }); assert.equal((await rows()).length, 1);
});
test("the year ends: income and costs go to the owners, and the new year starts at zero", async () => {
  await until(b, "2027-01-01");
  assert.equal((await one<{ n: number }>(b.pool, "select count(*) n from acct a join gl g on g.code = a.gl where g.grp in ('income','cost') and a.balance <> 0"))!.n, 0);
  await until(b, "2027-01-02");
  assert.notEqual(await bal(b, "3100"), 0);
  assert.equal((await one<{ n: number }>(b.pool, "select count(*) n from close_log"))!.n, 93);
});
