import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { FastifyInstance } from "fastify";
import { routing, writeAch } from "@cb/engine";
import { COMMANDS, decide, run } from "../src/commands.ts";
import { def, RuleError } from "../src/define.ts";
import { z } from "zod";
import type { Role } from "../src/commands.ts";
import { many, one } from "../src/db.ts";
import type { Bank } from "../src/db.ts";
import { brokenAt } from "../src/logfile.ts";
import { hashPassword, hide, newTotpSecret, sha256, show, totp } from "../src/secrets.ts";
import { Readable } from "node:stream";
import { createDatabase } from "../src/db.ts";
import { exportAll, importAll } from "../src/portable.ts";
import { buildServer, READS } from "../src/server.ts";
import { rightsHash } from "../src/areas/access.ts";
import { writeLog } from "../src/logfile.ts";
import { act, answer, bal, bank, clean, customer, loan, ok, open, refused, until, papersDone } from "./helpers.ts";

let b: Bank, app: FastifyInstance, ann = "", bo = "", annA = "", annB = "", boA = "";
const logs = mkdtempSync(join(tmpdir(), "cb-log-"));
before(async () => {
  process.env["CB_LOG_DIR"] = logs;
  b = await bank("access", "bank", "2026-10-01");
  ann = await customer(b, "Ann Example", "person", { taxId: "900111111", born: "1970-05-01" }); bo = await customer(b, "Bo Example");
  annA = await open(b, ann, "savings", 5_000_000); annB = await open(b, ann, "checking", 100_000); boA = await open(b, bo, "savings", 5_000_000);
  app = buildServer(new Map([["access", b]]), { web: "/nowhere" });
});
after(async () => { await clean(b); await app.close(); await b.pool.end(); delete process.env["CB_LOG_DIR"]; rmSync(logs, { recursive: true, force: true }); });

const HOST = { host: "bank.test", origin: "http://bank.test" };
const session = async (staff: string): Promise<string> => { const t = randomUUID(); await b.pool.query("insert into session (token_hash, staff, expires) values ($1, $2, now() + interval '5 minutes')", [sha256(t), staff]); return `cb_access=${t}`; };
const get = async (path: string, cookie: string): Promise<{ code: number; body: string }> => { const r = await app.inject({ url: `/api/access/${path}`, headers: { cookie } }); return { code: r.statusCode, body: r.body }; };
const send = async (type: string, input: object, cookie: string): Promise<{ code: number; body: string }> => { const r = await app.inject({ method: "POST", url: "/api/access/commands", payload: { key: randomUUID(), type, input }, headers: { ...HOST, cookie } }); return { code: r.statusCode, body: r.body }; };
/** A staff member that a test adds, with the job that it needs. */
const person = (id: string, role: Role, password: string | null = null): Promise<unknown> => b.pool.query("insert into staff (id, name, role, password, totp, totp_step) values ($1,$1,$2,$3,$4,1)", [id, role, password && hashPassword(password), password && hide(newTotpSecret())]);
const as = (id: string, role: Role, type: string, input: object): ReturnType<typeof run> => run(b, { id, role }, randomUUID(), type, input);

test("money between two owners needs a second person above a small limit, money of one owner does not", async () => {
  assert.equal((await act(b, "teller", "move", { from: annA, to: annB, amount: 2_000_000 })).status, "done");
  assert.equal((await act(b, "teller", "move", { from: annA, to: boA, amount: 100_000 })).status, "done", "at the limit");
  const before = await bal(b, annA), o = await act(b, "teller", "move", { from: annA, to: boA, amount: 100_001 });
  assert.equal(o.status, "waiting"); assert.match(o.why ?? "", /another customer/); assert.equal(await bal(b, annA), before);
  assert.equal((await answer(b, "boss", o.key)).status, "done"); assert.equal(await bal(b, annA), before + 100_001);
  assert.equal((await act(b, "teller", "deposit.open", { customer: bo, product: "savings", amount: 200_000, from: annA })).status, "waiting");
  const l = await loan(b, bo); await ok(b, "lender", "loan.fund", { loan: l, to: boA });
  assert.equal((await act(b, "teller", "loan.pay", { loan: l, amount: 150_000, from: annA })).status, "waiting");
  assert.equal((await act(b, "teller", "loan.pay", { loan: l, amount: 150_000, from: boA })).status, "done");
});

test("a late fee above the person's limit needs a second person", async () => {
  await ok(b, "boss", "fee.back-alone", { amount: 100_000 }); // by default every fee taken off needs a second person; this test is about the limit of the person
  const l = await loan(b, bo, { amount: 1_000_000, lateFee: 5_000 }); await ok(b, "lender", "loan.fund", { loan: l, to: "cash" }); await until(b, "2026-11-25");
  assert.equal((await act(b, "lender", "loan.waive", { loan: l, amount: 2_501 })).status, "waiting");
  assert.equal((await act(b, "lender", "loan.waive", { loan: l, amount: 2_500 })).status, "done");
});

test("a limit of one person changes only with a manager, and never for yourself", async () => {
  await person("cash.kim", "teller");
  const o = await act(b, "admin", "limit.set", { staff: "cash.kim", what: "cash", amount: 1_000 }); assert.equal(o.status, "waiting");
  await assert.rejects(answer(b, "admin2", o.key), /does not include/); assert.equal((await answer(b, "boss", o.key)).status, "done");
  assert.equal((await as("cash.kim", "teller", "cash.out", { deposit: boA, amount: 1_001 })).status, "waiting");
  assert.equal((await as("cash.kim", "teller", "cash.out", { deposit: boA, amount: 1_000 })).status, "done");
  await refused(b, "admin", "limit.set", { staff: "admin", what: "cash", amount: 5 }, /yourself/);
  const self = await act(b, "admin", "limit.set", { staff: "boss", what: "loan", amount: 900_000_000 });
  assert.equal((await answer(b, "boss", self.key)).status, "refused", "a manager cannot say yes to their own limit");
  const own = await act(b, "admin", "job.limit", { job: "manager", what: "loan", amount: 900_000_000 });
  assert.equal((await answer(b, "boss", own.key)).status, "refused"); 
  const board = await act(b, "admin", "job.limit", { job: "manager", what: "loan", amount: 300_000_000 });
  assert.equal((await answer(b, "board", board.key)).status, "done");
});

test("a loan above the person's limit needs two other managers, and above the bank's amount the board", async () => {
  const c = await customer(b, "Cal Borrower");
  const set = await act(b, "admin", "limit.set", { staff: "boss", what: "loan", amount: 1_000_000 }); await answer(b, "boss2", set.key);
  const l = (await ok<{ loan: string }>(b, "lender", "loan.ask", { customer: c, purpose: "Shop", amount: 2_000_000, rate: "6", count: 60, dueDay: 1 })).loan;
  await refused(b, "boss", "loan.decide", { loan: l, yes: true }, /committee/);
  await person("boss3", "manager");
  await ok(b, "boss2", "loan.vote", { loan: l });
  await refused(b, "boss", "loan.decide", { loan: l, yes: true }, /1 did so far/);
  assert.equal((await as("boss3", "manager", "loan.vote", { loan: l })).status, "done");
  await ok(b, "boss", "loan.decide", { loan: l, yes: true });
  const lower = await act(b, "admin", "job.limit", { job: "board", what: "loan", amount: 500_000 }); assert.equal((await answer(b, "board", lower.key)).status, "done");
  await b.pool.query("delete from staff_limit where staff = 'boss'");
  const big = (await ok<{ loan: string }>(b, "lender", "loan.ask", { customer: c, purpose: "Shop", amount: 600_000, rate: "6", count: 60, dueDay: 1 })).loan;
  await refused(b, "boss", "loan.decide", { loan: big, yes: true }, /board/);
  await assert.rejects(act(b, "boss", "board.yes", { about: big }), /does not include/);
  await ok(b, "board", "board.yes", { about: big }); await ok(b, "boss", "loan.decide", { loan: big, yes: true });
  const back = await act(b, "admin", "job.limit", { job: "board", what: "loan", amount: 200_000_000 }); await answer(b, "board", back.key);
});

test("loans to insiders: board first above the line, a limit for one and for all, and no better rate", async () => {
  await b.pool.query("delete from staff_limit where staff = 'boss'");
  const i = await customer(b, "Ivy Insider", "person", { insider: true }), kin = await customer(b, "Ivy Holdings", "business", { linkedTo: i });
  const ask = (who: string, amount: number, rate = "7"): Promise<string> => ok<{ loan: string }>(b, "lender", "loan.ask", { customer: who, purpose: "Shop", amount, rate, count: 60, dueDay: 1 }).then((x) => x.loan);
  const cheap = await ask(i, 100_000, "5"); await refused(b, "boss", "loan.decide", { loan: cheap, yes: true }, /Same terms/);
  await ok(b, "lender", "loan.cancel", { loan: cheap, why: "Test" });
  const big = await ask(kin, 60_000_000); await refused(b, "boss", "loan.decide", { loan: big, yes: true }, /insider.*board/);
  await ok(b, "board", "board.yes", { about: big }); await ok(b, "boss", "loan.decide", { loan: big, yes: true, why: "No business loan to compare with" });
  // 15% of the owners' money for one insider and everyone who counts together with that person.
  const over = await ask(i, 100_000_000); await ok(b, "board", "board.yes", { about: over });
  await refused(b, "boss", "loan.decide", { loan: over, yes: true }, /one insider/);
  await b.pool.query("delete from staff_limit where staff = 'boss'");
  const report = await get("reports/insider-loans", await session("watch")); assert.equal(report.code, 200); assert.match(report.body, /Ivy Holdings/);
});

test("a change of a customer keeps the old and the new value, and a name needs a second person", async () => {
  assert.equal((await act(b, "teller", "customer.change", { customer: ann, phone: "303-555-0111" })).status, "done");
  const o = await act(b, "teller", "customer.change", { customer: ann, name: "Ann Renamed", taxId: "900222222" }); assert.equal(o.status, "waiting");
  assert.equal((await one<{ n: number }>(b.pool, "select count(*) n from command where input::text like '%900222222%'"))!.n, 0);
  assert.equal((await answer(b, "boss", o.key)).status, "done");
  const c = (await one<{ name: string; tax_secret: string }>(b.pool, "select name, tax_secret from customer where id = $1", [ann]))!;
  assert.equal(c.name, "Ann Renamed"); assert.equal(show(c.tax_secret), "900222222");
  const rows = await many<{ field: string; old: string | null; new: string; who: string; second: string | null }>(b.pool, "select field, old, new, who, second from change where what = 'customer' and id = $1 order by n", [ann]);
  assert.deepEqual(rows.map((r) => [r.field, r.old, r.new, r.who, r.second]), [["phone", null, "303-555-0111", "teller", null], ["name", "Ann Example", "Ann Renamed", "teller", "boss"], ["tax number", "ends in 1111", "ends in 2222", "teller", "boss"]]);
  assert.equal((await one<{ n: number }>(b.pool, "select count(*) n from command where secret is not null and status <> 'waiting'"))!.n, 0);
  assert.ok(!JSON.stringify(await many(b.pool, "select * from change")).includes("900222222"));
  const day = (await one<{ day: string }>(b.pool, "select day from bank_day"))!.day;
  await refused(b, "watch", "change.review", { day }, /after it is over/); await ok(b, "boss", "day.close", { day });
  await refused(b, "boss", "change.review", { day }, /another person/); await ok(b, "watch", "change.review", { day });
  await b.pool.query("insert into log (what) values ('x')");
  await assert.rejects(b.pool.query("delete from change"), /cannot be changed/); await assert.rejects(b.pool.query("delete from log"), /cannot be changed/);
});

test("turning off ends every sign-in at once, and the last manager and admin stay", async () => {
  await person("gone", "teller"); const cookie = await session("gone"); assert.equal((await get("me", cookie)).code, 200);
  await ok(b, "boss", "staff.off", { staff: "gone", why: "Left" });
  assert.equal((await get("me", cookie)).code, 401); await assert.rejects(as("gone", "teller", "cash.in", { deposit: boA, amount: 1 }), /turned off/);
  const on = await act(b, "boss", "staff.on", { staff: "gone" }); assert.equal(on.status, "waiting"); await answer(b, "boss2", on.key);
  assert.equal((await as("gone", "teller", "cash.in", { deposit: boA, amount: 1 })).status, "done");
  await ok(b, "boss", "staff.off", { staff: "boss3", why: "Left" }); await ok(b, "admin", "staff.off", { staff: "boss2", why: "Left" });
  await refused(b, "admin", "staff.off", { staff: "boss", why: "No" }, /last manager/); await refused(b, "boss", "staff.off", { staff: "boss", why: "No" }, /yourself/);
  await ok(b, "boss", "staff.off", { staff: "admin2", why: "Left" }); await refused(b, "boss", "staff.off", { staff: "admin", why: "No" }, /last admin/);
  await b.pool.query("update staff set active = true, off = null where id in ('boss2','admin2')");
});

test("a new job and a vacation lock", async () => {
  await person("moves", "teller");
  const o = await act(b, "admin", "staff.job", { staff: "moves", role: "lender" }); assert.equal(o.status, "waiting"); await answer(b, "boss", o.key);
  assert.equal((await one<{ role: string }>(b.pool, "select role from staff where id = 'moves'"))!.role, "lender");
  const cookie = await session("moves");
  await ok(b, "boss", "staff.lock", { staff: "moves", from: "2026-11-27", to: "2026-11-28" }); assert.equal((await get("me", cookie)).code, 200, "before the first day");
  await until(b, "2026-11-27"); assert.equal((await get("me", cookie)).code, 401); await assert.rejects(as("moves", "lender", "cash.in", { deposit: boA, amount: 1 }), /locked/);
  await until(b, "2026-11-29"); assert.equal((await as("moves", "lender", "cash.in", { deposit: boA, amount: 1 })).status, "done");
});

test("the first password must be changed before anything else, and demo people without one are not stopped", async () => {
  await ok(b, "admin", "staff.add", { id: "new.nina", name: "Nina", role: "teller", password: "first password 123" }); await ok(b, "boss", "staff.start", { staff: "new.nina" });
  const cookie = await session("new.nina");
  assert.equal((await get("me", cookie)).code, 200); assert.match((await get("me", cookie)).body, /"mustChange":true/);
  for (const p of ["customers", "books", "today"]) { const r = await get(p, cookie); assert.equal(r.code, 403, p); assert.match(r.body, /first password/); }
  assert.equal((await send("cash.in", { deposit: boA, amount: 1 }, cookie)).code, 403);
  assert.match((await send("staff.password", { old: "wrong", password: "my own password 456" }, cookie)).body, /old password is wrong/);
  const other = await session("new.nina");
  assert.match((await send("staff.password", { old: "first password 123", password: "my own password 456" }, cookie)).body, /"done"/);
  assert.equal((await get("customers", cookie)).code, 200); assert.equal((await get("me", other)).code, 401, "other sign-ins end");
  assert.equal((await one<{ n: number }>(b.pool, "select count(*) n from command where input::text like '%password 456%'"))!.n, 0);
  await b.pool.query("insert into staff (id, name, role) values ('demo-teller', 'Demo', 'teller')");
  const demo = await app.inject({ method: "POST", url: "/api/access/demo", payload: { role: "teller" }, headers: HOST });
  assert.equal((await get("customers", String(demo.headers["set-cookie"]).split(";")[0]!)).code, 200);
});

test("a new phone code: the admin asks, and only the second person sees it", async () => {
  await person("lost.lee", "teller", "a long password here");
  const old = (await one<{ totp: string }>(b.pool, "select totp from staff where id = 'lost.lee'"))!.totp, mine = await session("lost.lee");
  const o = await act(b, "admin", "staff.phone", { staff: "lost.lee" }); assert.equal(o.status, "waiting");
  assert.equal((await one<{ totp: string }>(b.pool, "select totp from staff where id = 'lost.lee'"))!.totp, old);
  await answer(b, "boss", o.key);
  assert.equal((await get("me", mine)).code, 401);
  assert.equal((await get("staff/lost.lee/code", await session("admin"))).code, 404, "the admin who asked");
  assert.equal((await get("staff/lost.lee/code", await session("boss2"))).code, 404);
  const boss = await session("boss"), r = await get("staff/lost.lee/code", boss); assert.equal(r.code, 200);
  const code = (JSON.parse(r.body) as { code: string }).code;
  const login = await app.inject({ method: "POST", url: "/api/access/login", payload: { user: "lost.lee", password: "a long password here", code: totp(code, Date.now()) }, headers: HOST }); assert.equal(login.statusCode, 200);
  assert.equal((await get("staff/lost.lee/code", boss)).code, 404);
});

test("no one works on their own money, or says yes to it", async () => {
  const me = await customer(b, "Terry Teller-Own"), kin = await customer(b, "Terry Side Business", "business", { linkedTo: me }), a = await open(b, me, "savings", 500_000), k = await open(b, kin, "savings", 500_000);
  await person("terry", "teller");
  const link = await act(b, "admin", "staff.link", { staff: "terry", customer: me }); await answer(b, "boss", link.key);
  for (const [type, input] of [["cash.out", { deposit: a, amount: 1 }], ["cash.in", { deposit: k, amount: 1 }], ["move", { from: boA, to: a, amount: 1 }], ["customer.change", { customer: me, phone: "1" }]] as const) {
    const o = await as("terry", "teller", type, input); assert.equal(o.status, "refused", type); assert.match(o.error ?? "", /your own/);
  }
  assert.equal((await as("terry", "teller", "cash.in", { deposit: boA, amount: 1 })).status, "done");
  const l = await loan(b, me, { amount: 500_000 });
  await b.pool.query("update staff set customer = $1 where id = 'boss'", [me]);
  const wait = await act(b, "teller", "deposit.close", { deposit: a });
  await assert.rejects(decide(b, { id: "boss", role: "manager" }, wait.key, true), /your own/);
  await refused(b, "boss", "loan.decide", { loan: l, yes: true }, /your own/);
  assert.equal((await answer(b, "boss2", wait.key)).status, "done");
  await b.pool.query("update staff set customer = null where id = 'boss'");

  const teller = await session("teller"), manager = await session("boss");
  for (const p of ["customers?find=Terry", "deposits?find=Terry", "loans?find=Terry"]) assert.ok(!(await get(p, teller)).body.includes("Terry"), p);
  assert.ok(!(await get("customers", teller)).body.includes("Terry Teller-Own")); assert.match((await get("customers", teller)).body, /Staff account/);
  for (const p of [`customers/${me}`, `deposits/${k}`, `loans/${l}`]) { const r = await get(p, teller); assert.equal(r.code, 403, p); assert.match(r.body, /Staff account/); assert.ok(!r.body.includes("Terry")); }
  assert.equal((await get(`customers/${me}?reason=${encodeURIComponent("The customer called")}`, teller)).code, 200);
  assert.equal((await get(`customers/${me}`, manager)).code, 200);
  await b.pool.query("update staff set name = 'Terry Teller-Own' where id = 'terry'");
  assert.match((await get("staff", teller)).body, /Terry Teller-Own/, "the staff list still shows the name of a colleague");
  assert.ok((await one(b.pool, "select 1 from log where what = 'opened a staff account' and about like '%The customer called'")));
  assert.match((await get("access/looks", manager)).body, /The customer called/);
  const report = await get("reports/insider-activity?from=2026-10-01&to=2026-12-31", manager); assert.equal(report.code, 200); assert.match(report.body, /Terry Teller-Own/);
  assert.ok((await one(b.pool, "select 1 from log where what = 'looked at a list' and staff = 'teller'")));
});

test("reads and reports follow the job", async () => {
  const boardC = await session("board"), adminC = await session("admin"), teller = await session("teller");
  for (const c of [boardC, adminC]) {
    for (const p of ["customers", `deposits/${annA}`, "reports/late-loans", "reports/large-cash?csv", "reports/interest-forms"]) assert.equal((await get(p, c)).code, 403, p);
    assert.ok(!(await get("approvals", c)).body.includes("Ann"));
  }
  for (const p of ["access", "access/changes", "access/looks", "access/rights", "reports/changed-details", "reports/insider-activity"]) assert.equal((await get(p, teller)).code, 403, p);
});

test("the list of who can do what is signed, and a change makes the signature old", async () => {
  await ok(b, "boss", "rights.sign", {}); await ok(b, "board", "rights.sign", {});
  const c = await session("board"), read = async (): Promise<{ commands: { id: string; second: boolean }[]; reads: { path: string }[]; signed: { current: boolean }[] }> => JSON.parse((await get("access/rights", c)).body);
  const x = await read();
  assert.ok(x.commands.some((k) => k.id === "staff.off") && x.commands.find((k) => k.id === "staff.job")!.second && x.reads.some((r) => r.path === "customers/:id"));
  assert.deepEqual(x.signed.map((s) => s.current), [true, true]);
  const o = await act(b, "admin", "limit.set", { staff: "teller", what: "cash", amount: 400_000 }); await answer(b, "boss", o.key);
  assert.deepEqual((await read()).signed.map((s) => s.current), [false, false]);
});

test("a certificate keeps its first day, sends a letter, can stop, and has 10 days after it starts again", async () => {
  const d = await bank("cert", "bank", "2026-10-01"), c = await customer(d, "Dee Saver"), sav = await open(d, c, "savings", 1_000);
  const renew = await open(d, c, "cd12", 100_000), move = await open(d, c, "cd12", 100_000), wait = await open(d, c, "cd12", 100_000), other = await open(d, await customer(d, "Else"), "savings", 1_000);
  await d.pool.query("update deposit set matures = '2026-11-05' where id = any($1)", [[renew, move, wait]]);
  await refused(d, "teller", "cert.end", { deposit: move, choice: "move", to: other }, /same owner/);
  await ok(d, "teller", "cert.end", { deposit: move, choice: "move", to: sav }); await ok(d, "teller", "cert.end", { deposit: wait, choice: "wait" });
  const letters = async (): Promise<number> => (await one<{ n: number }>(d.pool, "select count(*) n from letter where kind = 'certificate-end'"))!.n;
  await until(d, "2026-10-05"); assert.equal(await letters(), 0, "31 days before");
  await until(d, "2026-10-06"); assert.equal(await letters(), 3); await until(d, "2026-11-05"); assert.equal(await letters(), 3);
  const row = async (id: string): Promise<{ opened: string; term_start: string; matures: string; status: string; rate: string }> => (await one(d.pool, "select opened, term_start, matures, status, rate from deposit where id = $1", [id]))!;
  assert.deepEqual([(await row(renew)).opened, (await row(renew)).term_start, (await row(renew)).matures], ["2026-10-01", "2026-11-05", "2027-11-05"]);
  assert.equal((await row(move)).status, "closed"); assert.ok((await bal(d, sav)) < -101_000, "money and interest came over");
  const held = await bal(d, wait); assert.equal((await row(wait)).rate, "0");
  await until(d, "2026-11-15");
  assert.equal(await bal(d, wait), held, "no interest while it waits");
  assert.equal((await ok<{ penalty: number }>(d, "teller", "deposit.close", { deposit: wait })).penalty, 0);
  assert.equal((await ok<{ penalty: number }>(d, "teller", "deposit.close", { deposit: renew })).penalty, 0, "the tenth day after");
  const late = await open(d, c, "cd12", 100_000); await d.pool.query("update deposit set matures = '2026-11-16' where id = $1", [late]);
  await until(d, "2026-11-27"); assert.ok((await ok<{ penalty: number }>(d, "teller", "deposit.close", { deposit: late })).penalty > 0, "the eleventh day");
  await clean(d); await d.pool.end();
});

test("the log outside the database is a chain, and the full copy has the new tables without secrets", async () => {
  const text = readFileSync(join(logs, "access.log"), "utf8");
  assert.equal(brokenAt(text), null); assert.ok(text.includes('"kind":"action"') && text.includes('"kind":"look"'));
  assert.ok(!text.includes("900222222") && !text.includes("password 456"));
  const lines = text.trimEnd().split("\n");
  assert.equal(brokenAt(lines.filter((_, i) => i !== 3).join("\n")), 4); assert.equal(brokenAt(text.replace("Terry", "Jerry")) === null, !text.includes("Terry"));
  const copy = (await Array.fromAsync(exportAll(b.pool))).join("");
  for (const t of ["change", "job_limit", "staff_limit", "loan_vote", "board_yes", "rights_sign"]) assert.ok(copy.includes(`{"table":"${t}"`), t);
  assert.ok(!copy.includes("totp") && !copy.includes('"secret"'));
});

/** A made-up routing number of another bank. */
const routing99 = (): string => routing("99000099");
// ---- Repairs after review. Each one failed before its repair. ----
/** A new institution with its own server, so that one test cannot change what another sees. */
async function fresh(id: string, kind: "bank" | "cu" = "bank", day = "2026-10-01"): Promise<{ f: Bank; web: FastifyInstance; see: (path: string, staff: string) => Promise<{ code: number; body: string }>; end: () => Promise<void> }> {
  const f = await bank(id, kind, day), web = buildServer(new Map([[id, f]]), { web: "/nowhere" });
  const see = async (path: string, staff: string): Promise<{ code: number; body: string }> => {
    const t = randomUUID(); await f.pool.query("insert into session (token_hash, staff, expires) values ($1, $2, now() + interval '5 minutes')", [sha256(t), staff]);
    const r = await web.inject({ url: `/api/${id}/${path}`, headers: { cookie: `cb_${id}=${t}` } }); return { code: r.statusCode, body: r.body };
  };
  return { f, web, see, end: async () => { await clean(f); await web.close(); await f.pool.end(); } };
}
const add = (f: Bank, id: string, role: Role): Promise<unknown> => f.pool.query("insert into staff (id, name, role) values ($1,$1,$2)", [id, role]);
const by = (f: Bank, id: string, role: Role, type: string, input: object): ReturnType<typeof run> => run(f, { id, role }, randomUUID(), type, input);
/** Puts a command in waiting, has `who` say yes, and gives the answer or the words of the refusal. */
const sayYes = async (f: Bank, id: string, role: Role, key: string): Promise<string> => decide(f, { id, role }, key, true).then((o) => o.status, (e: Error) => e.message);
/** Gives a staff member a customer record with one savings account. */
const own = async (f: Bank, staff: string, name: string, money = 1_000_000): Promise<{ c: string; a: string }> => { const c = await customer(f, name), a = await open(f, c, "savings", money); await f.pool.query("update staff set customer = $2 where id = $1", [staff, c]); return { c, a }; };

test("a lock over a lock needs a second person, and the person concerned never says yes", async () => {
  const { f, end } = await fresh("fix_lock");
  await add(f, "xavier", "manager"); await ok(f, "boss", "staff.lock", { staff: "xavier", from: "2026-10-01", to: "2026-10-20" });
  const move = await act(f, "boss", "staff.lock", { staff: "xavier", from: "2027-06-01", to: "2027-06-01" });
  assert.equal(move.status, "waiting", "one person must not end a lock");
  assert.match(await sayYes(f, "xavier", "manager", move.key), /turned off or locked|own/);
  await ok(f, "boss", "staff.lock", { staff: "boss2", from: "2026-11-01", to: "2026-11-02" });
  const unlock = await act(f, "admin", "staff.unlock", { staff: "boss2" });
  assert.notEqual(await sayYes(f, "boss2", "manager", unlock.key), "done", "no one ends their own lock");
  await end();
});

test("locks can never leave a day without a manager who can work", async () => {
  const { f, end } = await fresh("fix_last");
  await ok(f, "admin", "staff.lock", { staff: "boss", from: "2026-10-10", to: "2026-10-20" });
  await refused(f, "admin", "staff.lock", { staff: "boss2", from: "2026-10-15", to: "2026-10-16" }, /last manager/);
  await refused(f, "admin", "staff.off", { staff: "boss2", why: "Left" }, /last manager/);
  await ok(f, "admin", "staff.lock", { staff: "boss2", from: "2026-10-21", to: "2026-10-25" });
  await end();
});

test("an insider gets no better rate than others, at the yes and at a rate change", async () => {
  const { f, end } = await fresh("fix_terms");
  const i = await customer(f, "Ida Insider", "person", { insider: true }), o = await customer(f, "Otto Other");
  const ask = async (who: string, rate: string, purpose: string, count = 60): Promise<string> => (await ok<{ loan: string }>(f, "lender", "loan.ask", { customer: who, purpose, amount: 100_000, rate, count, dueDay: 1 })).loan;
  const first = await ask(i, "0", "A purpose no one used");
  await refused(f, "boss", "loan.decide", { loan: first, yes: true }, /reason/);
  await refused(f, "boss", "loan.decide", { loan: first, yes: true, why: "We have no loan to compare with" }, /board/);
  const usual = await ask(o, "6", "Shop", 48); await ok(f, "boss", "loan.decide", { loan: usual, yes: true });
  const cheap = await ask(i, "5", "Another purpose"); await refused(f, "boss", "loan.decide", { loan: cheap, yes: true }, /Same terms/);
  const fair = await ask(i, "6", "Another purpose"); await ok(f, "boss", "loan.decide", { loan: fair, yes: true }); await papersDone(f, fair); await ok(f, "lender", "loan.fund", { loan: fair, to: "cash" });
  await refused(f, "lender", "loan.rate", { loan: fair, rate: "0" }, /Same terms/);
  await end();
});

test("no money line may touch the own account of the person who asks, also through a transfer file", async () => {
  const { f, end } = await fresh("fix_own");
  await add(f, "me", "operations"); const mine = await own(f, "me", "Mo Operations");
  const number = (await one<{ number: string }>(f.pool, "select number from deposit where id = $1", [mine.a]))!.number;
  const far = routing99(), content = writeAch({ to: f.cfg.routing, from: far, toName: "Us", fromName: "Far", day: "2026-10-01", modifier: "A", batches: [{ company: "Made Up", companyId: "990000001", kind: "PPD", what: "PAYROLL", effective: "2026-10-01", odfi: far.slice(0, 8), entries: [{ code: 22, routing: f.cfg.routing, account: number, amount: 12_345, id: "N1", name: "Mo", trace: `${far.slice(0, 8)}0000001` }] }] });
  const o = await by(f, "me", "operations", "ach.receive", { content });
  assert.equal(o.status, "waiting", o.error ?? "");
  assert.equal(await bal(f, mine.a), -1_000_000);
  assert.equal((await answer(f, "boss", o.key)).status, "done"); assert.equal(await bal(f, mine.a), -1_012_345);
  await end();
});

test("a request of a person who was turned off or got another job is declined", async () => {
  const { f, end } = await fresh("fix_asker");
  const c = await customer(f, "Ann"), a = await open(f, c, "savings", 5_000_000);
  await add(f, "gone", "teller"); await add(f, "moved", "teller");
  const one_ = await by(f, "gone", "teller", "cash.out", { deposit: a, amount: 900_000 }), two = await by(f, "moved", "teller", "cash.out", { deposit: a, amount: 900_000 });
  await ok(f, "boss", "staff.off", { staff: "gone", why: "Left" }); await f.pool.query("update staff set role = 'compliance' where id = 'moved'");
  for (const key of [one_.key, two.key]) assert.equal(await sayYes(f, "boss", "manager", key), "declined");
  assert.equal(await bal(f, a), -5_000_000);
  await end();
});

test("a reason uncovers a name only on the page that asks for one", async () => {
  const { f, see, end } = await fresh("fix_reason");
  await own(f, "boss2", "Bea Secretive");
  for (const p of ["customers?reason=xxxxxxx", "deposits?reason=x", "reports/late-loans?reason=xxxxxxx"]) { const r = await see(p, "teller"); assert.ok(!r.body.includes("Secretive"), `${p}: ${r.body}`); }
  await end();
});

test("the signed list is the same with and without a running server", async () => {
  const before_ = await rightsHash(b.pool); READS.clear();
  assert.equal(await rightsHash(b.pool), before_);
});

test("the certificate letter says what will really happen", async () => {
  const { f, end } = await fresh("fix_letter");
  const c = await customer(f, "Dee"), sav = await open(f, c, "savings", 1_000);
  const [renew, move, wait] = [await open(f, c, "cd12", 100_000), await open(f, c, "cd12", 100_000), await open(f, c, "cd12", 100_000)];
  await f.pool.query("update deposit set matures = '2026-10-20' where id = any($1)", [[renew, move, wait]]);
  await ok(f, "teller", "cert.end", { deposit: move, choice: "move", to: sav }); await ok(f, "teller", "cert.end", { deposit: wait, choice: "wait" });
  await ok(f, "boss", "day.close", { day: "2026-10-01" });
  const text = async (id: string): Promise<string> => (await one<{ body: string }>(f.pool, "select body from letter where about = $1", [id]))!.body;
  assert.match(await text(renew), /starts again on 2026-10-20.*2027-10-20/s);
  assert.match(await text(move), new RegExp(`stops on 2026-10-20.*${sav}`, "s")); assert.doesNotMatch(await text(move), /If you do nothing, it starts again/);
  assert.match(await text(wait), /stops on 2026-10-20.*waits/s); assert.doesNotMatch(await text(wait), /starts again on/);
  await end();
});

test("limits count the whole day and the whole borrower, the cash payout of a loan and the second person", async () => {
  const { f, end } = await fresh("fix_limits");
  const c = await customer(f, "Ann"), a = await open(f, c, "savings", 50_000_000);
  // Cash and waived fees count for the whole day.
  assert.equal((await act(f, "teller", "cash.out", { deposit: a, amount: 300_000 })).status, "done");
  assert.equal((await act(f, "teller", "cash.out", { deposit: a, amount: 300_000 })).status, "waiting", "cash in two parts");
  const send = { deposit: a, name: "Shop", routing: routing99(), account: "123", type: "checking", amount: 300_000 };
  assert.equal((await act(f, "lender", "transfer.send", send)).status, "done");
  assert.equal((await act(f, "lender", "transfer.send", send)).status, "waiting", "a transfer in two parts");
  const l = await loan(f, c, { amount: 1_000_000 }); const pay = await act(f, "lender", "loan.fund", { loan: l, to: "cash" });
  assert.equal(pay.status, "waiting", "cash from a loan uses the cash limit");
  // The second person's own limit must be enough.
  await f.pool.query("insert into staff_limit values ('boss', 'cash', 0)");
  const big = await act(f, "teller", "cash.out", { deposit: a, amount: 600_000 });
  assert.match(await sayYes(f, "boss", "manager", big.key), /your limit/);
  assert.equal(await sayYes(f, "boss2", "manager", big.key), "done");
  // Two loans to one borrower count together for the limit of the person and for the board.
  await f.pool.query("insert into staff_limit values ('boss', 'loan', 1500000)");
  const second = (await ok<{ loan: string }>(f, "lender", "loan.ask", { customer: c, purpose: "Shop", amount: 1_000_000, rate: "6", count: 60, dueDay: 1 })).loan;
  await refused(f, "boss", "loan.decide", { loan: second, yes: true }, /committee/);
  await f.pool.query("delete from staff_limit where staff = 'boss'"); await f.pool.query("update job_limit set amount = 1500000 where job = 'board'");
  await refused(f, "boss", "loan.decide", { loan: second, yes: true }, /board/);
  await end();
});

test("a bought part of a loan follows the loan limits, and only the board raises a manager's limit", async () => {
  const { f, end } = await fresh("fix_part");
  await f.pool.query("insert into bought (id, lender, loan, borrower, purpose, rate, matures, whole, amount, status) values ('P-0001','other','L-0001','Far Farm','Farm','6','2030-01-01',2000000,1000000,'offered')");
  await f.pool.query("insert into staff_limit values ('boss', 'loan', 500000)");
  await refused(f, "boss", "part.answer", { part: "P-0001", yes: true }, /committee/);
  await f.pool.query("delete from staff_limit where staff = 'boss'");
  const up = await act(f, "admin", "limit.set", { staff: "boss", what: "loan", amount: 900_000_000 });
  assert.equal((await answer(f, "boss2", up.key)).status, "refused", "a manager must not raise a manager's limit");
  const again = await act(f, "admin", "limit.set", { staff: "boss", what: "loan", amount: 900_000_000 });
  assert.equal((await answer(f, "board", again.key)).status, "done");
  const down = await act(f, "admin", "limit.set", { staff: "boss", what: "loan", amount: 100 });
  assert.equal((await answer(f, "boss2", down.key)).status, "done");
  await end();
});

test("a new kind of customer needs a second person and the rules for government money", async () => {
  const { f, end } = await fresh("fix_kind", "cu");
  const c = await customer(f, "Town Club", "nonprofit"); await ok(f, "teller", "deposit.open", { customer: c, product: "share", amount: 500 });
  const o = await act(f, "teller", "customer.change", { customer: c, kind: "government" });
  assert.notEqual(o.status, "done", "one teller alone");
  assert.equal(o.status, "refused"); assert.match(o.error ?? "", /city money|government/);
  assert.equal((await act(f, "teller", "customer.change", { customer: c, kind: "business" })).status, "waiting");
  await end();
});

test("a family link can be removed and a detail can be cleared", async () => {
  const { f, end } = await fresh("fix_clear");
  const a = await customer(f, "Ann", "person", { phone: "303-555-0100" }), k = await customer(f, "Ann Shop", "business", { linkedTo: a });
  await ok(f, "teller", "customer.change", { customer: k, linkedTo: null }); await ok(f, "teller", "customer.change", { customer: a, phone: null });
  assert.equal((await one<{ linked_to: string | null }>(f.pool, "select linked_to from customer where id = $1", [k]))!.linked_to, null);
  assert.equal((await one<{ phone: string | null }>(f.pool, "select phone from customer where id = $1", [a]))!.phone, null);
  await end();
});

test("certificate details and entries of a staff account need a reason", async () => {
  const { f, see, end } = await fresh("fix_gate");
  const mine = await own(f, "boss2", "Bea Secretive"), cd = await open(f, mine.c, "cd12", 100_000);
  const entry = (await one<{ id: number }>(f.pool, "select entry id from line where acct = $1", [cd]))!.id;
  for (const p of [`access/certificate/${cd}`, `entries/${entry}`]) {
    assert.equal((await see(p, "teller")).code, 403, p);
    assert.equal((await see(`${p}?reason=${encodeURIComponent("The owner asked")}`, "teller")).code, 200, p);
    assert.equal((await see(p, "boss")).code, 200, p);
  }
  assert.equal((await one<{ n: number }>(f.pool, "select count(*) n from log where what = 'opened a staff account'"))!.n, 2);
  await end();
});

test("off and on again leaves a person with a password able to sign in", async () => {
  const { f, end } = await fresh("fix_stuck");
  await f.pool.query("insert into staff (id, name, role, password, totp) values ('server.sam','Sam','teller',$1,$2)", [hashPassword("a long password here"), hide(newTotpSecret())]);
  await ok(f, "boss", "staff.off", { staff: "server.sam", why: "x" }); await ok(f, "boss", "staff.on", { staff: "server.sam" });
  assert.equal((await one<{ active: boolean }>(f.pool, "select active from staff where id = 'server.sam'"))!.active, true);
  await end();
});

test("a person does not mark their own new limit as looked at, and the activity report says what a sign means", async () => {
  const { f, see, end } = await fresh("fix_review");
  const set = await act(f, "admin", "limit.set", { staff: "boss", what: "cash", amount: 5 }); await answer(f, "boss2", set.key);
  await add(f, "boss3", "manager"); await ok(f, "boss2", "day.close", { day: "2026-10-01" });
  await refused(f, "boss", "change.review", { day: "2026-10-01" }, /another person/);
  const c = await customer(f, "Ivy", "person", { insider: true }), l = (await ok<{ loan: string }>(f, "lender", "loan.ask", { customer: c, purpose: "Shop", amount: 100_000, rate: "6", count: 60, dueDay: 1 })).loan;
  // Another person has the same rate, so there is a loan to compare with.
  const peer = (await ok<{ loan: string }>(f, "lender", "loan.ask", { customer: await customer(f, "Otto"), purpose: "Shop", amount: 100_000, rate: "6", count: 60, dueDay: 1 })).loan;
  await ok(f, "boss", "loan.decide", { loan: peer, yes: true }); await ok(f, "boss", "loan.decide", { loan: l, yes: true }); await papersDone(f, l); await ok(f, "lender", "loan.fund", { loan: l, to: "cash" });
  const r = await see("reports/insider-activity?from=2026-10-01&to=2026-10-31", "watch"), rows = (JSON.parse(r.body) as { rows: (string | number)[][] }).rows;
  assert.equal(rows.find((x) => x[4] === l)![6], 100_000, "a loan paid out makes the debt larger");
  await end();
});

test("loans to all insiders together have a limit, and a credit union asks its board", async () => {
  const { f, end } = await fresh("fix_all");
  const c = await customer(f, "Ivy", "person", { insider: true });
  await f.pool.query("update rule set value = '1' where id = 'insider-all'");
  const l = (await ok<{ loan: string }>(f, "lender", "loan.ask", { customer: c, purpose: "Shop", amount: 20_000_000, rate: "6", count: 60, dueDay: 1 })).loan;
  await refused(f, "boss", "loan.decide", { loan: l, yes: true, why: "none to compare" }, /all insiders/);
  await end();
  const u = await fresh("fix_cu", "cu"), m = await customer(u.f, "Cy", "person", { insider: true }); await ok(u.f, "teller", "deposit.open", { customer: m, product: "share", amount: 500 });
  const n = (await ok<{ loan: string }>(u.f, "lender", "loan.ask", { customer: m, purpose: "Car", amount: 2_500_000, rate: "6", count: 60, dueDay: 1 })).loan;
  await refused(u.f, "boss", "loan.decide", { loan: n, yes: true, why: "none to compare" }, /board/);
  await ok(u.f, "board", "board.yes", { about: n }); await ok(u.f, "boss", "loan.decide", { loan: n, yes: true, why: "none to compare" });
  await u.end();
});

test("a rule that the second-person question runs into is a normal refusal", async () => {
  COMMANDS["test.throws"] = def({ title: "Test", who: ["teller"], input: z.strictObject({}), second: () => { throw new RuleError("Plain sentence."); }, run: async () => ({}) });
  const o = await act(b, "teller", "test.throws", {});
  delete COMMANDS["test.throws"];
  assert.deepEqual([o.status, o.error], ["refused", "Plain sentence."]);
  assert.equal((await one<{ status: string }>(b.pool, "select status from command where key = $1", [o.key]))!.status, "refused");
});

test("the outside log is private, keeps names out, repairs a half line and says what was lost", async () => {
  const file = join(logs, "fix_log.log");
  writeLog("fix_log", { kind: "action", staff: "teller", what: "customer.add", about: { name: "Nora Named", address: "1 Main", customer: "C-00001", amount: 5 } });
  writeLog("fix_log", { kind: "look", staff: "teller", what: "opened a staff account", about: "C-00001: Nora called" });
  const first = readFileSync(file, "utf8");
  assert.ok(!first.includes("Nora") && !first.includes("1 Main") && first.includes("C-00001") && first.includes('"amount":5'), first);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  appendFileSync(file, '{"at":"half');
  writeLog("fix_log", { kind: "look", staff: "teller", what: "after the half line" });
  assert.equal(brokenAt(readFileSync(file, "utf8")), null);
  rmSync(file); mkdirSync(file);
  writeLog("fix_log", { kind: "look", staff: "teller", what: "lost 1" }); writeLog("fix_log", { kind: "look", staff: "teller", what: "lost 2" });
  rmSync(file, { recursive: true });
  writeLog("fix_log", { kind: "look", staff: "teller", what: "works again" });
  assert.match(readFileSync(file, "utf8"), /write failed, 2 lines lost/); assert.equal(brokenAt(readFileSync(file, "utf8")), null);
});

test("many reads of the waiting loans at once do not block the institution", async () => {
  const cookie = await session("boss");
  const all = Promise.all(Array.from({ length: 12 }, () => get("access/loans", cookie)));
  const out = await Promise.race([all, new Promise<null>((r) => setTimeout(() => r(null), 15_000).unref())]);
  assert.ok(out && out.every((r) => r.code === 200));
});

test("a full copy carries a waiting request with what it hides", async () => {
  const { f, end } = await fresh("fix_copy");
  const c = await customer(f, "Ann");
  const waiting = await act(f, "teller", "customer.change", { customer: c, taxId: "900445566" });
  assert.equal(waiting.status, "waiting");
  const lines = (await Array.fromAsync(exportAll(f.pool))).join("");
  assert.ok(lines.includes('"open_input"'), lines.split("\n").filter((l) => l.includes('"table":"command"') && l.includes("customer.change")).join());
  const elsewhere = lines.split("\n").filter((l) => l).map((l) => JSON.parse(l) as { table?: string; row?: Record<string, unknown> }).map(({ row, ...x }) => JSON.stringify({ ...x, ...(row ? { row: { ...row, open_input: undefined, tax_number: undefined } } : {}) })).filter((l) => l.includes("900445566"));
  assert.deepEqual(elsewhere, [], "the tax number is open only in its own field");
  const pool = await createDatabase("test_fix_copy2", true);
  await importAll(pool, Readable.from([lines]));
  assert.match(show((await one<{ secret: string }>(pool, "select secret from command where key = $1", [waiting.key]))!.secret), /900445566/);
  await pool.end(); await end();
});
