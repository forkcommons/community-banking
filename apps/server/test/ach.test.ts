import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { routing, writeAch } from "@cb/engine";
import type { AchEntry } from "@cb/engine";
import { many, one } from "../src/db.ts";
import { sha256 } from "../src/secrets.ts";
import { buildServer } from "../src/server.ts";
import { act, answer, bal, bank, clean, customer, dayOf, loan, ok, open, refused, until } from "./helpers.ts";

// 2026-12-01 is a Tuesday.
const b = await bank("ach", "bank", "2026-12-01");
const FAR = routing("99100001"), F8 = FAR.slice(0, 8);
const nell = await customer(b, "Nell"), shop = await customer(b, "Shop Co", "business");
const chk = await open(b, nell, "checking", 100_000), sav = await open(b, nell, "savings", 100_000), biz = await open(b, shop, "checking", 2_000_000), stuck = await open(b, nell, "checking", 50_000);
/** The money in the account. The books hold it as a minus. */
const have = async (id: string): Promise<number> => -(await bal(b, id));
const number = async (id: string): Promise<string> => (await one<{ number: string }>(b.pool, "select number from deposit where id = $1", [id]))!.number;
let t = 0;
const entry = (code: number, account: string, amount: number, more: Partial<AchEntry> = {}): AchEntry => ({ code, routing: b.cfg.routing, account, amount, id: "x", name: "NELL", trace: F8 + String(++t).padStart(7, "0"), ...more });
const load = async (entries: AchEntry[]): Promise<{ file: number; posted: number; sentBack: number }> => ok(b, "office", "ach.receive", { content: writeAch({ to: b.cfg.routing, from: FAR, toName: "T", fromName: "F", day: await dayOf(b), modifier: "A", batches: [{ company: "Pay Co", companyId: "1", kind: "PPD", what: "PAY", effective: await dayOf(b), odfi: F8, entries }] }) });
const results = async (file: number): Promise<string[]> => (await many<{ result: string }>(b.pool, "select result from ach_item where file = $1 order by n", [file])).map((r) => r.result);
const close = async (): Promise<void> => { await ok(b, "boss", "day.close", { day: await dayOf(b) }); };
const sentFiles = async (way: string): Promise<string> => (await many<{ content: string }>(b.pool, "select content from ach_file where way = $1 order by id", [way])).map((f) => f.content).join("");
const status = async (table: string, id: number): Promise<string> => (await one<{ status: string }>(b.pool, `select status from ${table} where id = $1`, [id]))!.status;
const trace = async (table: string, id: number): Promise<string> => (await one<{ trace: string }>(b.pool, `select trace from ${table} where id = $1`, [id]))!.trace;
/** The other bank sends something of ours back. */
const back = (code: number, amount: number, of: string, reason: string): Promise<object> => load([entry(code, "1", amount, { returns: { reason, trace: of } })]);
const far = { name: "Bo", routing: FAR, account: "5550001", type: "checking" as const };
let first = 0;

test("a real file: notes, a prenote, small mistakes, a blocked account and a strange entry each get their own result", async () => {
  await b.pool.query("insert into block (deposit, way, kind, why, from_day) values ($1,'out','court','A court order',$2)", [stuck, await dayOf(b)]);
  const good = Array.from({ length: 10 }, async () => entry(22, await number(chk), 1_000, { notes: ["Pay for November"] }));
  const content = [...(await Promise.all(good)), entry(27, await number(stuck), 500), entry(23, await number(chk), 0), entry(28, "7999999999", 0), entry(22, ` ${(await number(chk)).slice(0, 4)}-${(await number(chk)).slice(4)}`.trim(), 700), entry(22, await number(sav), 300), entry(22, await number(chk), 100, { routing: routing("99200002") })];
  const r = await load(content); first = r.file;
  assert.deepEqual(await results(r.file), [...Array(10).fill("posted"), "R16", "test ok", "R03", "posted", "posted", "R13"]);
  assert.equal(await have(chk), 100_000 + 10_000 + 700); assert.equal(await have(sav), 100_300); assert.equal(await have(stuck), 50_000);
  assert.equal((await one<{ note: string }>(b.pool, "select note from ach_item where file = $1 and n = 1", [r.file]))!.note, "PAY FOR NOVEMBER");
  await refused(b, "office", "ach.receive", { content: "1".padEnd(94) }, /not good/);
  await close();
  const out = await sentFiles("returns");
  for (const x of [/799R16/, /799R03/, /799R13/, /798C01/, /798C05/]) assert.match(out, x);
  assert.match((await results(r.file))[10]!, /R16 sent/);
});

test("a customer says no to a debit: a written statement, money back at once, and only in time", async () => {
  const day = await dayOf(b), r = await load([entry(27, await number(chk), 4_000), entry(27, await number(biz), 6_000), entry(27, await number(chk), 100), entry(22, await number(chk), 200)]);
  const before = await have(chk);
  await refused(b, "teller", "ach.dispute", { file: r.file, n: 1, reason: "R29", way: "paper", statement: "I never agreed to this." }, /person/);
  await refused(b, "teller", "ach.dispute", { file: r.file, n: 4, reason: "R10", way: "paper", statement: "I never agreed to this." }, /put money in/);
  await ok(b, "teller", "ach.dispute", { file: r.file, n: 1, reason: "R10", way: "text", statement: "I never agreed to this." });
  assert.equal(await have(chk), before + 4_000);
  await refused(b, "teller", "ach.dispute", { file: r.file, n: 1, reason: "R10", way: "text", statement: "I never agreed to this." }, /already/);
  assert.equal((await one<{ n: number }>(b.pool, "select count(*) n from document where about = $1", [`dispute-${r.file}-1`]))!.n, 1);
  await ok(b, "teller", "ach.dispute", { file: r.file, n: 2, reason: "R29", way: "paper", statement: "Our firm did not allow it." });
  await close(); assert.match(await sentFiles("returns"), /799R10/); assert.match(await sentFiles("returns"), /799R29/);
  const u = await load([entry(27, await number(chk), 250)]), loaded = await dayOf(b);
  // Two banking days for other reasons; sixty calendar days for a person who did not allow it.
  await close(); await close();
  await refused(b, "office", "ach.return", { file: r.file, n: 3, reason: "R08" }, /too late/);
  await refused(b, "office", "ach.return", { file: r.file, n: 3, reason: "R10" }, /dispute/);
  assert.ok(day < (await dayOf(b)));
  const s = await load([entry(27, await number(chk), 150)]);
  await ok(b, "office", "ach.return", { file: s.file, n: 1, reason: "R08" });
  await until(b, "2027-02-03");
  assert.ok(loaded < "2026-12-10");
  await refused(b, "teller", "ach.dispute", { file: u.file, n: 1, reason: "R10", way: "paper", statement: "I never agreed to this." }, /too late/);
});

test("repeat payments: run on business days, stop one or all in time, and skip what cannot be paid", async () => {
  const day = await dayOf(b); assert.equal(day, "2027-02-03");
  const yes = { consentWay: "paper", consent: "Signed at the desk" };
  const week = (await ok<{ repeat: number }>(b, "teller", "repeat.add", { deposit: chk, ...far, amount: 1_000, every: "week", first: "2027-02-06", end: "2027-03-06", ...yes })).repeat;
  const blocked = (await ok<{ repeat: number }>(b, "teller", "repeat.add", { deposit: stuck, ...far, amount: 1_000, every: "month", first: day, ...yes })).repeat;
  const poor = (await ok<{ repeat: number }>(b, "teller", "repeat.add", { deposit: sav, ...far, amount: 400_000, every: "once", first: day, ...yes })).repeat;
  await refused(b, "teller", "repeat.add", { deposit: chk, ...far, amount: 1_000, every: "week", first: "2027-02-01", ...yes }, /past/);
  const cancel = (await ok<{ transfer: number }>(b, "teller", "transfer.send", { deposit: chk, ...far, amount: 2_000 })).transfer, had = await have(chk);
  await ok(b, "teller", "transfer.cancel", { transfer: cancel });
  assert.equal(await have(chk), had + 2_000);
  await refused(b, "teller", "transfer.cancel", { transfer: cancel }, /waits/);
  // Monday 8 February is three business days after Wednesday 3: Saturday's payment runs on Monday.
  await ok(b, "teller", "repeat.stop", { repeat: week, date: "2027-02-13" });
  await refused(b, "teller", "repeat.stop", { repeat: week, date: "2027-02-14" }, /planned/);
  await close();
  assert.equal(await status("ach_repeat", poor), "done"); assert.equal(await status("ach_repeat", blocked), "on");
  assert.equal((await one<{ n: number }>(b.pool, "select count(*) n from transfer where source = 'repeat'"))!.n, 0);
  assert.equal((await one<{ n: number }>(b.pool, "select count(*) n from task where area = 'transfers' and about = any($1)", [[`repeat-${poor}`, `repeat-${blocked}`]]))!.n, 2);
  await until(b, "2027-02-09");
  assert.equal((await one<{ n: number }>(b.pool, "select count(*) n from transfer where source = 'repeat' and ref = $1", [week]))!.n, 1);
  await refused(b, "teller", "repeat.stop", { repeat: week, date: "2027-02-08" }, /planned/);
  await until(b, "2027-02-17");
  assert.equal((await one<{ n: number }>(b.pool, "select count(*) n from transfer where source = 'repeat' and ref = $1", [week]))!.n, 1, "the stopped date did not go out");
  // On Wednesday 17, the payment of Saturday 20 (runs Monday 22) can still be stopped.
  await ok(b, "teller", "repeat.stop", { repeat: week });
  assert.equal(await status("ach_repeat", week), "stopped");
  await ok(b, "teller", "repeat.stop", { repeat: blocked });
});

test("a change notice from the other bank corrects the stored repeat payment and asks a person", async () => {
  const day = await dayOf(b);
  const r = (await ok<{ repeat: number }>(b, "teller", "repeat.add", { deposit: biz, ...far, amount: 700, every: "week", first: day, consentWay: "online", consent: "Confirmed online" })).repeat;
  await close();
  const sent = (await one<{ trace: string }>(b.pool, "select trace from transfer where source = 'repeat' and ref = $1", [r]))!.trace;
  await load([entry(31, "1", 0, { change: { code: "C06", trace: sent, data: "999888              32" } })]);
  assert.deepEqual(await one(b.pool, "select account, code from ach_repeat where id = $1", [r]), { account: "999888", code: 32 });
  const task = (await one<{ id: number }>(b.pool, "select id from task where area = 'transfers' and about like 'noc-%' and done is null"))!.id;
  await ok(b, "office", "transfer.task-done", { task });
  await ok(b, "teller", "repeat.stop", { repeat: r });
});

test("same-day: a limit for each payment and pretend windows", async () => {
  await refused(b, "teller", "transfer.send", { deposit: biz, ...far, amount: 100_000_001, sameDay: true }, /at most/);
  await refused(b, "office", "ach.window", { window: 1 }, /No same-day/);
  const id = (await ok<{ transfer: number }>(b, "teller", "transfer.send", { deposit: biz, ...far, amount: 900, sameDay: true })).transfer;
  await ok(b, "office", "ach.window", { window: 2 });
  assert.equal((await one<{ effective: string }>(b.pool, "select effective from transfer where id = $1", [id]))!.effective, await dayOf(b));
  await refused(b, "office", "ach.window", { window: 1 }, /over/);
  await close(); assert.equal(await status("transfer", id), "settled"); await clean(b);
});

test("money from another bank: a written yes, a test first, a hold, and a return that can go below zero", async () => {
  const acct = await open(b, nell, "checking", 10_000), add = { deposit: acct, ...far, purpose: "deposit", consentWay: "paper", consent: "Signed form on file" };
  const p = (await ok<{ permission: number }>(b, "teller", "pull.add", add)).permission;
  await refused(b, "teller", "pull.take", { permission: p, amount: 30_000 }, /test entry/);
  await close();
  assert.match(await sentFiles("out"), /PRENOTE/);
  await refused(b, "teller", "pull.take", { permission: p, amount: 30_000 }, /test entry/);
  await until(b, (await one<{ ready_on: string }>(b.pool, "select ready_on from ach_auth where id = $1", [p]))!.ready_on);
  const pull = (await ok<{ pull: number }>(b, "teller", "pull.take", { permission: p, amount: 30_000 })).pull;
  await refused(b, "teller", "deposit.close", { deposit: acct }, /transfer/);
  await close();
  await until(b, (await one<{ effective: string }>(b.pool, "select effective from ach_pull where id = $1", [pull]))!.effective);
  await close();
  assert.equal(await status("ach_pull", pull), "settled"); assert.equal(await have(acct), 40_000);
  await refused(b, "teller", "cash.out", { deposit: acct, amount: 10_001 }, /Not enough/);
  await until(b, (await one<{ free_on: string }>(b.pool, "select free_on from ach_pull where id = $1", [pull]))!.free_on);
  await ok(b, "teller", "cash.out", { deposit: acct, amount: 35_000 });
  await back(26, 30_000, await trace("ach_pull", pull), "R01");
  assert.equal(await have(acct), -25_000); assert.equal(await status("ach_pull", pull), "returned");
  assert.equal(await status("ach_auth", p), "active", "not enough money does not end the permission");
  await ok(b, "teller", "pull.stop", { permission: p });
  await refused(b, "teller", "pull.take", { permission: p, amount: 100 }, /stopped/);
  await close(); await clean(b);
});

test("money from another bank pays a loan when the hold ends; a returned test ends the permission", async () => {
  const l = await loan(b, nell, { amount: 1_000_000 }); await ok(b, "lender", "loan.fund", { loan: l, to: chk });
  const base = { deposit: chk, ...far, consentWay: "paper", consent: "Signed form on file" };
  const p = (await ok<{ permission: number }>(b, "teller", "pull.add", { ...base, purpose: "loan", loan: l })).permission, q = (await ok<{ permission: number }>(b, "teller", "pull.add", { ...base, purpose: "deposit" })).permission;
  await close();
  await back(26, 0, (await one<{ test_trace: string }>(b.pool, "select test_trace from ach_auth where id = $1", [q]))!.test_trace, "R03");
  assert.equal(await status("ach_auth", q), "stopped");
  await until(b, (await one<{ ready_on: string }>(b.pool, "select ready_on from ach_auth where id = $1", [p]))!.ready_on);
  const pull = (await ok<{ pull: number }>(b, "teller", "pull.take", { permission: p, amount: 5_000 })).pull;
  for (let i = 0; i < 8; i++) await close();
  assert.ok((await one<{ paid: string | null }>(b.pool, "select paid from ach_pull where id = $1", [pull]))!.paid);
  assert.equal((await one<{ n: number }>(b.pool, "select count(*) n from loan_event where loan = $1 and type = 'pay'", [l]))!.n, 1);
  await clean(b);
});

test("a company: limits, a preview, a second person, pay that leaves when the file is made, and collections", async () => {
  const add = { customer: shop, deposit: biz, name: "Shop Co", pays: true, collects: true, fileLimit: 100_000, dayLimit: 140_000, agreement: "Signed company agreement" };
  const o = await act(b, "office", "company.add", add); assert.equal(o.status, "waiting");
  const company = (((await answer(b, "boss2", o.key)).result) as { company: number }).company;
  const line = (dollars: string): string => `Ann,${FAR},111,checking,${dollars}`;
  const make = async (way: string, csv: string): Promise<number> => (await ok<{ batch: number }>(b, "teller", "batch.make", { company, way, secc: "PPD", csv })).batch;
  await refused(b, "teller", "batch.make", { company, way: "pay", secc: "PPD", csv: "Ann,1,2" }, /Line 1/);
  const had = await have(biz), b1 = await make("pay", line("400.00"));
  assert.equal(await have(biz), had, "a preview moves nothing");
  const s1 = await act(b, "teller", "batch.send", { batch: b1 }); assert.equal(s1.status, "waiting"); assert.match(s1.why!, /first file/);
  await answer(b, "boss", s1.key);
  assert.equal(await have(biz), had, "money stays until the file is made");
  await close();
  assert.equal(await have(biz), had - 40_000); assert.match(await sentFiles("out"), /PAYROLL/);
  const b2 = await make("pay", line("500.00")); assert.equal((await act(b, "teller", "batch.send", { batch: b2 })).status, "done", "inside the limits, one person");
  const b3 = await make("pay", line("1100.00")); assert.match((await act(b, "teller", "batch.send", { batch: b3 })).why!, /each file/);
  const b4 = await make("pay", `${line("990.00")}\nBo,${FAR},222,savings,1.00`); assert.match((await act(b, "teller", "batch.send", { batch: b4 })).why!, /one day/);
  await ok(b, "teller", "batch.cancel", { batch: b2 });
  const b5 = await make("pay", line("999999.00")); await ok(b, "teller", "batch.send", { batch: b5 });
  const b6 = await make("collect", line("75.00")); await ok(b, "teller", "batch.send", { batch: b6 });
  const mid = await have(biz);
  await close();
  assert.equal(await status("ach_batch", b5), "held"); assert.equal(await status("ach_batch", b6), "sent"); assert.equal(await have(biz), mid);
  await until(b, (await one<{ effective: string }>(b.pool, "select effective from ach_pull where batch = $1", [b6]))!.effective);
  await close();
  assert.equal(await have(biz), mid + 7_500);
  // A wage that comes back goes into the company's account again.
  const t1 = (await one<{ id: number }>(b.pool, "select id from transfer where source = 'payroll' and ref = $1", [b1]))!.id;
  await back(21, 40_000, await trace("transfer", t1), "R02");
  assert.equal(await have(biz), mid + 47_500); assert.equal(await status("transfer", t1), "returned");
  await ok(b, "office", "company.stop", { company });
  await refused(b, "teller", "batch.make", { company, way: "pay", secc: "PPD", csv: line("1.00") }, /stopped/);
  await close(); await clean(b);
});

test("every transfer page opens with data for staff, and not for the board", async () => {
  const app = buildServer(new Map([["ach", b]]), { web: "/nowhere" });
  const session = async (staff: string): Promise<string> => { const token = randomUUID(); await b.pool.query("insert into session (token_hash, staff, expires) values ($1, $2, now() + interval '5 minutes')", [sha256(token), staff]); return `cb_ach=${token}`; };
  const get = async (path: string, staff: string): Promise<{ statusCode: number; body: string }> => (await app.inject({ url: `/api/ach/${path}`, headers: { host: "bank.test", cookie: await session(staff) } })) as never;
  for (const p of ["transfers", "transfer-returns", "companies", `account-transfers/${chk}`]) {
    const r = await get(p, "auditor"); assert.equal(r.statusCode, 200, `${p}: ${r.body}`);
    assert.equal((await get(p, "board")).statusCode, 403, p);
  }
  assert.equal((await get("account-transfers/A-99999", "auditor")).statusCode, 404);
  await app.close();
});
