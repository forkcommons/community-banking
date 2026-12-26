import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { after, before, test } from "node:test";
import type { FastifyInstance } from "fastify";
import { createDatabase, many, one } from "../src/db.ts";
import type { Bank } from "../src/db.ts";
import { exportAll, importAll } from "../src/portable.ts";
import { hashPassword, hide, newTotpSecret, sha256, show, totp } from "../src/secrets.ts";
import { buildServer } from "../src/server.ts";
import { bank, customer, loan, ok, open, until } from "./helpers.ts";

let b: Bank, app: FastifyInstance, acct = "", L = "";
const HOST = { host: "bank.test", origin: "http://bank.test" }, secret = newTotpSecret();
before(async () => {
  b = await bank("web", "bank", "2026-12-30"); const c = await customer(b, "Ann \"Quote\", Jr.", "person", { taxId: "900334444" }); acct = await open(b, c, "savings", 5_000_000); L = await loan(b, c);
  await ok(b, "lender", "loan.fund", { loan: L, to: acct }); await until(b, "2027-01-02"); await ok(b, "teller", "loan.pay", { loan: L, amount: 5_000, from: acct });
  await b.pool.query("update staff set password = $1, totp = $2 where id in ('teller','admin','auditor')", [hashPassword("a long password"), hide(secret)]);
  await b.pool.query("insert into staff (id, name, role) values ('demo-teller', 'Demo', 'teller')");
  app = buildServer(new Map([["web", b]]), { web: "/nowhere" });
});
after(async () => { await app.close(); await b.pool.end(); });
const post = (url: string, payload: object, headers: object = {}): ReturnType<FastifyInstance["inject"]> => app.inject({ method: "POST", url, payload, headers: { ...HOST, ...headers } }) as never;
const cookieOf = (r: { headers: Record<string, unknown> }): string => String(r.headers["set-cookie"]).split(";")[0]!;
/** Signs a person in without a password, for tests of other things. */
const session = async (staff: string): Promise<string> => { const t = randomUUID(); await b.pool.query("insert into session (token_hash, staff, expires) values ($1, $2, now() + interval '5 minutes')", [sha256(t), staff]); return `cb_web=${t}`; };
const login = (user: string, password: string, code: string): ReturnType<FastifyInstance["inject"]> => post("/api/web/login", { user, password, code });

test("the one-time code follows the public standard", () => assert.equal(totp("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ", 59_000), "287082"));
test("sign in: name, password and code. A code works once.", async () => {
  const code = totp(secret, Date.now());
  assert.equal((await login("teller", "wrong password", code)).statusCode, 401);
  assert.equal((await login("nobody", "a long password", code)).statusCode, 401);
  const r = await login("teller", "a long password", code); assert.equal(r.statusCode, 200);
  assert.match(String(r.headers["set-cookie"]), /HttpOnly; SameSite=Strict/); assert.ok(!r.body.includes("password"));
  assert.equal((await login("teller", "a long password", code)).statusCode, 401, "the same code again");
  const me = await app.inject({ url: "/api/web/me", headers: { cookie: cookieOf(r) } }); assert.equal(me.json().role, "teller");
  await post("/api/web/logout", {}, { cookie: cookieOf(r) }); assert.equal((await app.inject({ url: "/api/web/me", headers: { cookie: cookieOf(r) } })).statusCode, 401);
});
test("five mistakes lock the name", async () => {
  for (let i = 0; i < 5; i++) await login("admin", "wrong", "000000");
  assert.equal((await login("admin", "a long password", totp(secret, Date.now()))).statusCode, 401);
  await b.pool.query("update staff set locked_until = null, failed = 0 where id = 'admin'");
  // Many tries at one moment count too. The right password in the last one does not help.
  const all = await Promise.all(Array.from({ length: 12 }, () => login("admin", "wrong", "000000"))); assert.ok(all.every((r) => r.statusCode === 401));
  assert.equal((await login("admin", "a long password", totp(secret, Date.now()))).statusCode, 401);
  await b.pool.query("update staff set locked_until = null, failed = 0 where id = 'admin'");
});
test("a full copy needs a second person, the same admin, and the same day", async () => {
  const mine = await session("admin2"), boss = await session("boss"), key = randomUUID(), get = (as: string): ReturnType<FastifyInstance["inject"]> => app.inject({ url: `/api/web/copy/${key}`, headers: { cookie: as } }) as never;
  assert.equal((await post("/api/web/commands", { key, type: "export.make", input: { why: "Test" } }, { cookie: mine })).json().status, "waiting"); assert.equal((await get(mine)).statusCode, 403);
  assert.equal((await post(`/api/web/commands/${key}/decide`, { yes: true }, { cookie: mine })).statusCode, 403); assert.equal((await post(`/api/web/commands/${key}/decide`, { yes: true }, { cookie: boss })).json().status, "done");
  assert.equal((await get(boss)).statusCode, 403); assert.equal((await get(await session("admin"))).statusCode, 403);
  const r = await get(mine); assert.equal(r.statusCode, 200); assert.match(r.body, /"end":true/);
  await b.pool.query("update command set decided_at = now() - interval '25 hours' where key = $1", [key]); assert.equal((await get(mine)).statusCode, 403);
});
test("an action that worked is never reported as failed because a partner has trouble", async () => {
  await b.pool.query("insert into notice_out (partner, body) values ('web', '{\"type\":\"answer\",\"loan\":\"L-9999\",\"yes\":true}')");
  const r = await post("/api/web/commands", { key: randomUUID(), type: "cash.in", input: { deposit: acct, amount: 100 } }, { cookie: await session("teller") }); assert.equal(r.statusCode, 200); assert.equal(r.json().status, "done");
  await b.pool.query("update notice_out set sent = now()");
});
test("another website, a stranger and the wrong job are all stopped", async () => {
  const cookie = cookieOf(await post("/api/web/demo", { role: "teller" })), cmd = { key: randomUUID(), type: "cash.in", input: { deposit: acct, amount: 100 } };
  assert.equal((await app.inject({ method: "POST", url: "/api/web/commands", payload: cmd, headers: { host: "bank.test", origin: "http://evil.test", cookie } })).statusCode, 403);
  assert.equal((await app.inject({ method: "POST", url: "/api/web/commands", payload: cmd, headers: { host: "bank.test", cookie } })).statusCode, 403);
  assert.equal((await post("/api/web/commands", cmd)).statusCode, 401);
  assert.equal((await post("/api/web/commands", { ...cmd, type: "day.close", input: { day: "2027-01-02" } }, { cookie })).statusCode, 403);
  assert.equal((await post("/api/web/commands", cmd, { cookie })).json().status, "done");
  assert.equal((await post("/api/web/demo", { role: "admin" })).statusCode, 400, "no demo person has that job here");
});
test("every page of data opens for the auditor, and only after sign-in", async () => {
  const cookie = cookieOf(await login("auditor", "a long password", totp(secret, Date.now()))), c = (await one<{ id: string }>(b.pool, "select id from customer"))!.id;
  for (const p of ["me", "today", "customers?find=ann", `customers/${c}`, "products", "deposits?find=ann", `deposits/${acct}`, "loans", "loans?late=1", `loans/${L}`, "shared", "books", "entries?gl=1000", "entries/1", "rules", "approvals", "actions", "transfers", "closed", "staff", "reports", ...["trial-balance", "call-report", "late-loans", "large-cash", "interest-forms", "closed-days"].flatMap((r) => [`reports/${r}`, `reports/${r}?csv`])]) {
    const r = await app.inject({ url: `/api/web/${p}`, headers: { cookie } }); assert.equal(r.statusCode, 200, `${p}: ${r.body}`); assert.ok(!r.body.includes("900334444"), p);
    assert.equal((await app.inject({ url: `/api/web/${p}` })).statusCode, 401, p);
  }
  for (const p of ["deposits/A-99999", "entries/abc", "reports/constructor", "loans/%27"]) assert.equal((await app.inject({ url: `/api/web/${p}`, headers: { cookie } })).statusCode, 404, p);
  assert.equal((await app.inject({ url: `/api/web/deposits/${acct}?from=2026-02-31`, headers: { cookie } })).statusCode, 400);
  assert.equal((await app.inject({ url: `/api/web/copy/${randomUUID()}`, headers: { cookie } })).statusCode, 403);
  assert.equal((await post("/api/web/commands", { key: randomUUID(), type: "cash.in", input: { deposit: acct, amount: 1 } }, { cookie })).statusCode, 403);
});
test("only the second person sees the phone code of a new staff member, and only until the first sign-in", async () => {
  const cookie = cookieOf(await login("admin", "a long password", totp(secret, Date.now() + 30_000))), code = (who: string, as: string): ReturnType<FastifyInstance["inject"]> => app.inject({ url: `/api/web/staff/${who}/code`, headers: { cookie: as } }) as never;
  const made = await post("/api/web/commands", { key: randomUUID(), type: "staff.add", input: { id: "newbie", name: "New", role: "teller", password: "correct horse battery" } }, { cookie });
  assert.equal(made.json().status, "done", made.body); assert.equal((await one<{ n: number }>(b.pool, "select count(*) n from command where input::text like '%battery%'"))!.n, 0);
  assert.equal((await code("newbie", cookie)).statusCode, 404); assert.equal((await login("newbie", "correct horse battery", "123456")).statusCode, 401);
  const boss = await session("boss"); assert.equal((await post("/api/web/commands", { key: randomUUID(), type: "staff.start", input: { staff: "newbie" } }, { cookie: boss })).json().status, "done");
  assert.equal((await code("newbie", cookie)).statusCode, 404, "the admin knows the password, so the admin must not see the code");
  const phone = (await code("newbie", boss)).json().code as string;
  assert.equal((await login("newbie", "correct horse battery", totp(phone, Date.now()))).statusCode, 200);
  assert.equal((await code("newbie", boss)).statusCode, 404);
});
test("the full copy goes into an empty database and comes out the same", async () => {
  const text = (await Array.fromAsync(exportAll(b.pool))).join("");
  assert.ok(text.includes('"tax_number":"900334444"') && !text.includes("tax_secret") && !text.includes("totp") && !text.includes("battery"));
  const stored = (await one<{ password: string }>(b.pool, "select password from staff where id = 'newbie'"))!.password; assert.ok(!text.includes(stored.slice(0, 20)));
  const lines = (t: string): AsyncIterable<Buffer> => Readable.from([Buffer.from(t)]);
  const pool = await createDatabase("test_copy", true);
  for (const bad of [text.replace('"amount":5000}', '"amount":5001}'), text.split("\n").slice(0, -2).join("\n"), text.replace(/\n\{"table":"loan_event".*?\n/, "\n"), '{"format":"x"}\n']) { assert.notEqual(bad, text); await assert.rejects(importAll(pool, lines(bad))); }
  await importAll(pool, lines(text));
  assert.equal((await Array.fromAsync(exportAll(pool))).join(""), text);
  const c = await one<{ tax_secret: string }>(pool, "select tax_secret from customer"); assert.equal(show(c!.tax_secret), "900334444");
  await assert.rejects(importAll(pool, lines(text)), /not empty/);
  // The copy is a working bank, not only a picture of one.
  const twin: Bank = { ...b, pool }; await until(twin, "2027-02-02"); await until(b, "2027-02-02");
  const bal = (p: typeof pool): Promise<unknown> => many(p, "select id, balance from acct order by id"); assert.deepEqual(await bal(pool), await bal(b.pool));
  await pool.end();
});
test("every table is in the full copy, also the tables of each area", async () => {
  const lines = (await Array.fromAsync(exportAll(b.pool))).join("").trimEnd().split("\n"), end = JSON.parse(lines.at(-1)!) as { counts: Record<string, number>; next: Record<string, number> };
  const tables = await many<{ t: string }>(b.pool, "select table_name t from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE' and table_name <> 'session' order by 1"), seq = await many<{ s: string }>(b.pool, "select sequencename s from pg_sequences where schemaname = 'public' order by 1");
  assert.deepEqual(Object.keys(end.counts).sort(), tables.map((x) => x.t).sort());
  assert.deepEqual(Object.keys(end.next).sort(), seq.map((x) => x.s).sort());
});
test("the board and the admin see no customer names", async () => {
  await b.pool.query("insert into block (deposit, way, kind, why, from_day) values ($1, 'out', 'test', 'A test.', '2027-01-02')", [acct]);
  for (const who of ["board", "admin"]) {
    const headers = { ...HOST, cookie: await session(who) }, get = (p: string): ReturnType<FastifyInstance["inject"]> => app.inject({ url: `/api/web/${p}`, headers }) as never;
    for (const p of ["today", "rules", "approvals", "reports", "books", "closed"]) { const r = await get(p); assert.equal(r.statusCode, 200, p); assert.doesNotMatch(r.body, /Quote/, `${who} ${p}`); }
    for (const p of ["customers", `deposits/${acct}`, "reports/interest-forms", "reports/large-cash", "reports/late-loans", "entries"]) assert.equal((await get(p)).statusCode, 403, `${who} ${p}`);
  }
  assert.doesNotMatch((await app.inject({ url: "/api/web/actions", headers: { ...HOST, cookie: await session("admin") } })).body, /Quote/);
});
test("a blocked account stops its owner, and an undo, but not the close of the day", async () => {
  await b.pool.query("insert into block (deposit, way, kind, why, from_day) values ($1, 'both', 'test', 'A test.', '2027-01-02')", [acct]);
  const o = await ok(b, "teller", "loan.autopay", { loan: L, deposit: acct }); assert.ok(o);
  await assert.rejects(ok(b, "teller", "cash.out", { deposit: acct, amount: 100 }), /blocked/);
  await until(b, "2027-03-05");
});
