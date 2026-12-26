import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { isBusinessDay, routing, writeAch } from "@cb/engine";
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

test("a change notice waits for a person, needs a second for a new account number, and checks the pattern", async () => {
  const day = await dayOf(b);
  const r = (await ok<{ repeat: number }>(b, "teller", "repeat.add", { deposit: biz, ...far, amount: 700, every: "week", first: day, consentWay: "online", consent: "Confirmed online" })).repeat;
  await close();
  const sent = (await one<{ trace: string }>(b.pool, "select trace from transfer where source = 'repeat' and ref = $1", [r]))!.trace;
  await load([entry(31, "1", 0, { change: { code: "C06", trace: sent, data: "999888              32" } })]);
  assert.deepEqual(await one(b.pool, "select account, code from ach_repeat where id = $1", [r]), { account: "5550001", code: 22 }, "a notice is not used before a person says yes");
  const noc = (await one<{ id: number; old_account: string; new_account: string; applied: string | null }>(b.pool, "select id, old_account, new_account, applied from ach_noc where way = 'in' order by id desc limit 1"))!;
  assert.equal(noc.old_account, "5550001"); assert.equal(noc.new_account, "999888"); assert.equal(noc.applied, null);
  assert.equal((await one<{ n: number }>(b.pool, "select count(*) n from task where area = 'transfers' and about = $1 and done is null", [`noc-${noc.id}`]))!.n, 1);
  const asked = await act(b, "office", "ach.noc-approve", { notice: noc.id });
  assert.equal(asked.status, "waiting"); assert.match(asked.why ?? "", /account number/);
  assert.deepEqual(await one(b.pool, "select account, code from ach_repeat where id = $1", [r]), { account: "5550001", code: 22 });
  assert.equal((await answer(b, "boss2", asked.key)).status, "done");
  assert.deepEqual(await one(b.pool, "select account, code from ach_repeat where id = $1", [r]), { account: "999888", code: 32 });
  // A notice with an impossible account number stays unused.
  await load([entry(31, "1", 0, { change: { code: "C01", trace: sent, data: "bad!acct".padEnd(29) } })]);
  assert.deepEqual(await one(b.pool, "select account, code from ach_repeat where id = $1", [r]), { account: "999888", code: 32 });
  const bad = (await one<{ id: number; target: string | null; used: string }>(b.pool, "select id, target, used from ach_noc where way = 'in' order by id desc limit 1"))!;
  assert.equal(bad.target, null); assert.match(bad.used, /Not used/);
  await refused(b, "office", "ach.noc-approve", { notice: bad.id }, /does not change anything/);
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
  const acct = await open(b, nell, "checking", 10_000), add = { deposit: acct, ...far, purpose: "deposit", dayLimit: 1_000_000, consentWay: "paper", consent: "Signed form on file" };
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
  const base = { deposit: chk, ...far, dayLimit: 1_000_000, consentWay: "paper", consent: "Signed form on file" };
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


/** Changes lines of an ACH file that start with a kind, counting from 1. */
const edit = (text: string, kind: string, where: number, fn: (l: string) => string): string => {
  const lines = text.trimEnd().split("\n"); let k = 0;
  for (let i = 0; i < lines.length; i++) if (lines[i]!.startsWith(kind)) { k++; if (k === where) lines[i] = fn(lines[i]!); }
  return lines.join("\n") + "\n";
};
const badRouting = (r: string): string => r.slice(0, 8) + String((Number(r[8]) + 1) % 10);
const business = async (): Promise<void> => { while (!isBusinessDay(await dayOf(b))) await close(); };
const appOf = async (): Promise<{ get: (path: string, staff?: string) => Promise<{ statusCode: number; body: string; json: () => any }>; close: () => Promise<void> }> => {
  const app = buildServer(new Map([["ach", b]]), { web: "/nowhere" });
  const session = async (staff: string): Promise<string> => { const token = randomUUID(); await b.pool.query("insert into session (token_hash, staff, expires) values ($1, $2, now() + interval '5 minutes')", [sha256(token), staff]); return `cb_ach=${token}`; };
  const get = async (path: string, staff = "auditor"): Promise<{ statusCode: number; body: string; json: () => any }> => {
    const cookie = await session(staff), r = await app.inject({ url: `/api/ach/${path}`, headers: { host: "bank.test", cookie } });
    return { statusCode: r.statusCode, body: r.body, json: () => JSON.parse(r.body) as any };
  };
  return { get, close: async () => { await app.close(); } };
};

test("returns, notices and prenotes can never be sent back or disputed", async () => {
  await business();
  const who = await customer(b, "Return Guard"), acct = await open(b, who, "checking", 10_000);
  const p = (await ok<{ permission: number }>(b, "teller", "pull.add", { deposit: acct, ...far, purpose: "deposit", dayLimit: 1_000_000, consentWay: "paper", consent: "Signed form" })).permission;
  await close();
  await until(b, (await one<{ ready_on: string }>(b.pool, "select ready_on from ach_auth where id = $1", [p]))!.ready_on);
  const pull = (await ok<{ pull: number }>(b, "teller", "pull.take", { permission: p, amount: 30_000 })).pull;
  await close();
  await until(b, (await one<{ effective: string }>(b.pool, "select effective from ach_pull where id = $1", [pull]))!.effective);
  await close();
  assert.equal(await status("ach_pull", pull), "settled");
  const had = await have(acct), f = await load([entry(26, "1", 30_000, { returns: { reason: "R01", trace: await trace("ach_pull", pull) } })]);
  assert.ok((await one<{ entry: number | null }>(b.pool, "select entry from ach_item where file = $1 and n = 1", [f.file]))!.entry, "the return moved money");
  assert.equal(await have(acct), had - 30_000);
  await refused(b, "teller", "ach.dispute", { file: f.file, n: 1, reason: "R10", way: "paper", statement: "I never allowed this." }, /Only a received payment/);
  await refused(b, "office", "ach.return", { file: f.file, n: 1, reason: "R08" }, /Only a received payment/);
  assert.equal(await have(acct), had - 30_000, "no money is made by sending back a return");
  const pre = await load([entry(23, await number(acct), 0)]);
  await refused(b, "office", "ach.return", { file: pre.file, n: 1, reason: "R03" }, /no such received entry/);
  await refused(b, "teller", "ach.dispute", { file: pre.file, n: 1, reason: "R10", way: "paper", statement: "I never allowed this." }, /no such received entry/);
  await ok(b, "teller", "pull.stop", { permission: p });
  await clean(b);
});

test("entries that need a person wait in the unclear line, and a person can book them or send them back", async () => {
  const who = await customer(b, "Wait Person"), acct = await open(b, who, "checking", 10_000), had = await have(acct), day = await dayOf(b);
  const text = writeAch({ to: b.cfg.routing, from: FAR, toName: "T", fromName: "F", day, modifier: "A", batches: [{ company: "Pay Co", companyId: "1", kind: "PPD", what: "PAY", effective: day, odfi: F8, entries: [
    entry(22, "1", 4_100), entry(27, "1", 2_500), entry(27, await number(acct), 1_500),
  ] }] });
  const bad = badRouting(b.cfg.routing);
  let content = edit(edit(text, "6", 1, (l) => l.slice(0, 3) + bad + l.slice(12)), "6", 2, (l) => l.slice(0, 3) + bad + l.slice(12));
  content = edit(content, "6", 3, (l) => l.slice(0, 1) + "47" + l.slice(3));
  const file = (await ok<{ file: number }>(b, "office", "ach.receive", { content })).file;
  assert.deepEqual(await results(file), ["needs a person", "needs a person", "needs a person"]);
  assert.equal((await one<{ n: number }>(b.pool, "select count(*) n from ach_item i join unclear u on u.id = i.wait_item where i.file = $1 and u.cleared is null", [file]))!.n, 3);
  assert.equal(await have(acct), had, "waiting money is not in the account yet");
  const book = await act(b, "office", "ach.wait-book", { file, n: 1, to: acct });
  assert.equal(book.status, "waiting"); assert.match(book.why ?? "", /second person/);
  assert.equal((await answer(b, "boss2", book.key)).status, "done");
  assert.equal(await have(acct), had + 4_100);
  assert.equal((await one<{ result: string; wait_item: string | null }>(b.pool, "select result, wait_item from ach_item where file = $1 and n = 1", [file]))!.result, "posted");
  await ok(b, "office", "ach.wait-return", { file, n: 2, reason: "R03" });
  assert.equal((await one<{ reason: string }>(b.pool, "select reason from ach_back where file = $1 and n = 2", [file]))?.reason, "R03");
  await close();
  assert.match((await results(file))[1]!, /^R03/);
  const book2 = await act(b, "office", "ach.wait-book", { file, n: 3, to: acct });
  assert.equal((await answer(b, "boss2", book2.key)).status, "done");
  assert.equal(await have(acct), had + 4_100 - 1_500);
  assert.equal((await one<{ n: number }>(b.pool, "select count(*) n from ach_item i join unclear u on u.id = i.wait_item where i.file = $1 and u.cleared is null", [file]))!.n, 0);
  await clean(b);
});

test("sending back a credit follows blocks and holds", async () => {
  const who = await customer(b, "Blocked Return"), acct = await open(b, who, "checking", 10_000), day = await dayOf(b);
  await b.pool.query("insert into block (deposit, way, kind, why, from_day) values ($1,'out','court','A court order',$2)", [acct, day]);
  const f = await load([entry(22, await number(acct), 5_000)]);
  assert.equal(await have(acct), 15_000);
  const o = await act(b, "office", "ach.return", { file: f.file, n: 1, reason: "R23" });
  assert.equal(o.status, "done"); assert.match(JSON.stringify(o.result), /blocked/i);
  assert.equal(await have(acct), 15_000, "no money left the blocked account");
  assert.equal((await one<{ n: number }>(b.pool, "select count(*) n from task where area = 'transfers' and about = $1 and who = 'operations' and done is null", [`item-${f.file}-1`]))!.n, 1);
  const who2 = await customer(b, "Hold Return"), acct2 = await open(b, who2, "checking", 10_000);
  await b.pool.query("insert into hold (deposit, amount, until, why) values ($1, 90_000, '2099-01-01', 'A test hold')", [acct2]);
  const f2 = await load([entry(22, await number(acct2), 20_000)]);
  await refused(b, "office", "ach.return", { file: f2.file, n: 1, reason: "R23" }, /not in the account|hold/);
  assert.equal(await have(acct2), 30_000);
  await clean(b);
});


test("a transfer that comes back to a closed account goes to the unclear line and is marked returned", async () => {
  await business();
  const who = await customer(b, "Closed Sent"), acct = await open(b, who, "checking", 10_000);
  const sent = await ok<{ transfer: number }>(b, "teller", "transfer.send", { deposit: acct, name: "Bo", routing: FAR, account: "5550001", type: "checking", amount: 10_000 });
  for (let i = 0; i < 8 && (await status("transfer", sent.transfer)) !== "settled"; i++) await close();
  assert.equal(await status("transfer", sent.transfer), "settled");
  await ok(b, "teller", "deposit.close", { deposit: acct });
  const f = await load([entry(21, "1", 10_000, { returns: { reason: "R02", trace: await trace("transfer", sent.transfer) } })]);
  assert.equal(await status("transfer", sent.transfer), "returned");
  assert.equal(Math.abs(await have(acct)), 0);
  assert.equal((await one<{ side: string }>(b.pool, "select side from ach_item i join unclear u on u.id = i.wait_item where i.file = $1 and i.n = 1", [f.file]))?.side, "in");
  assert.equal((await one<{ n: number }>(b.pool, "select count(*) n from task where area = 'transfers' and about = $1 and done is null", [`item-${f.file}-1`]))!.n, 1);
  await clean(b);
});

test("a pull return to a closed account waits in the unclear line, and closing waits for active things", async () => {
  await business();
  const who = await customer(b, "Closed Pull"), acct = await open(b, who, "checking", 10_000);
  const p = (await ok<{ permission: number }>(b, "teller", "pull.add", { deposit: acct, ...far, purpose: "deposit", dayLimit: 1_000_000, consentWay: "paper", consent: "Signed form" })).permission;
  await close();
  await until(b, (await one<{ ready_on: string }>(b.pool, "select ready_on from ach_auth where id = $1", [p]))!.ready_on);
  const pull = (await ok<{ pull: number }>(b, "teller", "pull.take", { permission: p, amount: 30_000 })).pull;
  await close();
  await until(b, (await one<{ effective: string }>(b.pool, "select effective from ach_pull where id = $1", [pull]))!.effective);
  await close();
  await until(b, (await one<{ free_on: string }>(b.pool, "select free_on from ach_pull where id = $1", [pull]))!.free_on);
  await ok(b, "teller", "cash.out", { deposit: acct, amount: await have(acct) });
  await ok(b, "teller", "pull.stop", { permission: p });
  await ok(b, "teller", "deposit.close", { deposit: acct });
  assert.equal((await one<{ status: string }>(b.pool, "select status from deposit where id = $1", [acct]))!.status, "closed");
  const f = await load([entry(26, "1", 30_000, { returns: { reason: "R01", trace: await trace("ach_pull", pull) } })]);
  assert.equal(await status("ach_pull", pull), "returned");
  assert.equal(Math.abs(await have(acct)), 0, "the closed account stays at zero");
  assert.equal((await one<{ side: string }>(b.pool, "select side from ach_item i join unclear u on u.id = i.wait_item where i.file = $1 and i.n = 1", [f.file]))?.side, "out");
  assert.equal((await one<{ n: number }>(b.pool, "select count(*) n from task where area = 'transfers' and about = $1 and done is null", [`item-${f.file}-1`]))!.n, 1);
  // Closing is refused while repeats, permissions and company files are active, and it says which ones.
  const biz = await customer(b, "Close Wait Co", "business"), acct2 = await open(b, biz, "checking", 10_000), day = await dayOf(b);
  const rep = (await ok<{ repeat: number }>(b, "teller", "repeat.add", { deposit: acct2, ...far, amount: 1_000, every: "week", first: day, consentWay: "paper", consent: "Signed form" })).repeat;
  const perm = (await ok<{ permission: number }>(b, "teller", "pull.add", { deposit: acct2, ...far, purpose: "deposit", dayLimit: 1_000_000, consentWay: "paper", consent: "Signed form" })).permission;
  const comp = (await ok<{ company: number }>(b, "office", "company.add", { customer: biz, deposit: acct2, name: "Close Wait", pays: true, collects: false, fileLimit: 100_000, dayLimit: 100_000, agreement: "Signed company agreement" })).company;
  const bat = (await ok<{ batch: number }>(b, "teller", "batch.make", { company: comp, way: "pay", secc: "PPD", csv: `Ann,${FAR},111,checking,1.00` })).batch;
  await refused(b, "teller", "deposit.close", { deposit: acct2 }, new RegExp(`repeat payments \\(${rep}\\).*permissions to take money \\(${perm}\\).*company files \\(${bat}\\)`));
  await clean(b);
});

test("money from another bank keeps the signed yes, has a day limit, and asks a second person above the limit for the customer", async () => {
  await business();
  const who = await customer(b, "Pull Limits"), a1 = await open(b, who, "checking", 10_000), a2 = await open(b, who, "checking", 10_000);
  const base = { name: "Pull Limits", routing: FAR, account: "550070001", type: "checking" as const, purpose: "deposit" as const, consentWay: "paper" as const, consent: "Signed paper yes, made up" };
  const p1 = (await ok<{ permission: number }>(b, "teller", "pull.add", { ...base, deposit: a1, dayLimit: 50_000, document: Buffer.from("Signed yes").toString("base64"), docName: "yes.txt", docType: "text/plain" })).permission;
  assert.equal((await one<{ n: number }>(b.pool, "select count(*) n from document where about = $1", [`pull-${p1}`]))!.n, 1);
  const p2 = (await ok<{ permission: number }>(b, "teller", "pull.add", { ...base, deposit: a2, account: "550070002", dayLimit: 1_000_000 })).permission;
  assert.equal((await one<{ type: string }>(b.pool, "select type from document where about = $1", [`pull-${p2}`]))!.type, "text/plain");
  await close();
  await until(b, (await one<{ ready_on: string }>(b.pool, "select ready_on from ach_auth where id = $1", [p1]))!.ready_on);
  await ok(b, "teller", "pull.take", { permission: p1, amount: 30_000 });
  await refused(b, "teller", "pull.take", { permission: p1, amount: 30_000 }, /each day/);
  await ok(b, "teller", "pull.take", { permission: p2, amount: 300_000 });
  const big = await act(b, "teller", "pull.take", { permission: p2, amount: 300_000 });
  assert.equal(big.status, "waiting"); assert.match(big.why ?? "", /second person/);
  assert.equal((await answer(b, "boss2", big.key)).status, "done");
  await clean(b);
});

test("received payments can be searched and paged, the account page has the buttons, and R31 cannot be chosen", async () => {
  const who = await customer(b, "Search Person"), acct = await open(b, who, "checking", 100_000), day = await dayOf(b), no = await number(acct);
  const items = Array.from({ length: 65 }, (_, i) => entry(27, no, 1_000 + i, { name: `SEARCH ${i}`, trace: F8 + String(9_000_000 + i).padStart(7, "0") }));
  const f = await load(items);
  assert.deepEqual(await results(f.file), Array(65).fill("posted"));
  const app = await appOf();
  try {
    const q = await app.get(`transfer-returns?customer=Search&account=${acct}&amount=1064&from=${day}&to=${day}`);
    assert.equal(q.statusCode, 200, q.body);
    const found = q.json() as { recent: { file: number; n: number }[]; total: number; plain: string[]; notices: { old_account: string | null; new_account: string | null }[] };
    assert.equal(found.total, 1); assert.equal(found.recent.length, 1); assert.equal(found.recent[0]!.n, 65);
    const page = (await app.get(`transfer-returns?customer=Search&from=${day}&to=${day}&skip=50`)).json() as { recent: unknown[]; total: number };
    assert.equal(page.total, 65); assert.equal(page.recent.length, 15);
    assert.ok(!found.plain.includes("R31"), "R31 is not offered to staff");
    assert.ok(found.notices.some((x) => x.old_account === "5550001" && x.new_account === "999888"), "a notice shows the old and new number");
    const acc = (await app.get(`account-transfers/${acct}`)).json() as { recent: { n: number }[]; plain: string[]; reasons: unknown[] };
    assert.equal(acc.recent.length, 50); assert.ok(acc.recent.some((x) => x.n === 65)); assert.ok(acc.reasons.length > 0);
    await refused(b, "office", "ach.return", { file: f.file, n: 1, reason: "R31" }, /dispute|another|another one/);
  } finally { await app.close(); }
  await clean(b);
});

test("a second person sees every line of every open company file", async () => {
  const biz = await customer(b, "Preview Biz", "business"), acct = await open(b, biz, "checking", 1_000_000);
  const comp = (await ok<{ company: number }>(b, "office", "company.add", { customer: biz, deposit: acct, name: "Preview Biz", pays: true, collects: false, fileLimit: 100_000_000, dayLimit: 100_000_000, agreement: "Signed company agreement" })).company;
  const big = Array.from({ length: 500 }, (_, i) => `P${i},${FAR},${1_000 + i},checking,1.00`).join("\n");
  const old = (await ok<{ batch: number }>(b, "teller", "batch.make", { company: comp, way: "pay", secc: "PPD", csv: big })).batch;
  const small = (await ok<{ batch: number }>(b, "teller", "batch.make", { company: comp, way: "pay", secc: "PPD", csv: `Last Person,${FAR},9999,checking,2.00` })).batch;
  const app = await appOf();
  try {
    const r = await app.get("companies");
    assert.equal(r.statusCode, 200, r.body);
    const lines = (r.json() as { lines: { batch: number; n: number; name: string }[] }).lines;
    assert.equal(lines.filter((x) => x.batch === old).length, 500);
    assert.deepEqual(lines.filter((x) => x.batch === small).map((x) => x.name), ["Last Person"]);
  } finally { await app.close(); }
  await clean(b);
});

test("account numbers are hidden in the action log, also for waiting commands", async () => {
  const who = await customer(b, "Hide Person"), acct = await open(b, who, "checking", 1_000_000);
  const key = randomUUID(), o = await act(b, "teller", "repeat.add", { deposit: acct, ...far, account: "5501234", amount: 600_000, every: "week", first: await dayOf(b), consentWay: "paper", consent: "Signed form" }, key);
  assert.equal(o.status, "waiting");
  const row = (await one<{ input: { account: string }; secret: string | null }>(b.pool, "select input, secret from command where key = $1", [key]))!;
  assert.ok(!JSON.stringify(row.input).includes("5501234")); assert.match(row.input.account, /1234/); assert.ok(row.secret);
  const ans = await answer(b, "boss2", key); assert.equal(ans.status, "done");
  assert.equal((await one<{ account: string }>(b.pool, "select account from ach_repeat where id = $1", [(ans.result as { repeat: number }).repeat]))!.account, "5501234");
  const biz = await customer(b, "Hide Biz", "business"), acct2 = await open(b, biz, "checking", 100_000);
  const comp = (await ok<{ company: number }>(b, "office", "company.add", { customer: biz, deposit: acct2, name: "Hide Biz", pays: true, collects: false, fileLimit: 100_000, dayLimit: 100_000, agreement: "Signed company agreement" })).company;
  const bkey = randomUUID(), made = await act(b, "teller", "batch.make", { company: comp, way: "pay", secc: "PPD", csv: `Ann,${FAR},5508888,checking,1.00` }, bkey);
  assert.equal(made.status, "done");
  const brow = (await one<{ input: { csv: string } }>(b.pool, "select input from command where key = $1", [bkey]))!;
  assert.ok(!brow.input.csv.includes("5508888")); assert.match(brow.input.csv, /8888/);
  const tkey = randomUUID(), ts = await act(b, "teller", "transfer.send", { deposit: acct, name: "Bo", routing: FAR, account: "5507777", type: "checking", amount: 600_000 }, tkey);
  assert.equal(ts.status, "waiting");
  const trow = (await one<{ input: { account: string } }>(b.pool, "select input from command where key = $1", [tkey]))!;
  assert.ok(!JSON.stringify(trow.input).includes("5507777")); assert.match(trow.input.account, /7777/);
  assert.equal((await answer(b, "boss2", tkey)).status, "done");
  await clean(b);
});

test("a company day limit counts by the day on which the file leaves", async () => {
  await until(b, "2027-06-03");
  const biz = await customer(b, "Friday Biz", "business"), acct = await open(b, biz, "checking", 1_000_000);
  const comp = (await ok<{ company: number }>(b, "office", "company.add", { customer: biz, deposit: acct, name: "Friday Biz", pays: true, collects: false, fileLimit: 100_000, dayLimit: 1_000, agreement: "Signed company agreement" })).company;
  const line = (dollars: string): string => `Ann,${FAR},111,checking,${dollars}`;
  const first = (await ok<{ batch: number }>(b, "teller", "batch.make", { company: comp, way: "pay", secc: "PPD", csv: line("1.00") })).batch;
  const s0 = await act(b, "teller", "batch.send", { batch: first }); assert.equal(s0.status, "waiting"); await answer(b, "boss2", s0.key);
  await close(); await close();
  assert.equal(await dayOf(b), "2027-06-05");
  const sat = (await ok<{ batch: number }>(b, "teller", "batch.make", { company: comp, way: "pay", secc: "PPD", csv: line("6.00") })).batch;
  const s1 = await act(b, "teller", "batch.send", { batch: sat });
  assert.equal(s1.status, "done", s1.error ?? s1.why ?? "");
  await close();
  assert.equal(await dayOf(b), "2027-06-06");
  const sun = (await ok<{ batch: number }>(b, "teller", "batch.make", { company: comp, way: "pay", secc: "PPD", csv: line("6.00") })).batch;
  const s2 = await act(b, "teller", "batch.send", { batch: sun });
  assert.equal(s2.status, "waiting"); assert.match(s2.why ?? "", /one day/);
  await ok(b, "teller", "batch.cancel", { batch: sun });
  await clean(b);
});
