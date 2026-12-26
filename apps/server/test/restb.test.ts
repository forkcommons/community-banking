// Rows that a strict check found still missing a piece: I9, Q1, H9, C4, C5, D4, L2, E3, E4, F9, O4, O8, P3, R2 and R7.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import type { FastifyInstance } from "fastify";
import { addDays, routing } from "@cb/engine";
import type { Bank } from "../src/db.ts";
import { many, one, tx } from "../src/db.ts";
import { testLoan } from "../src/loans.ts";
import { packetNumbers } from "../src/areas/board.ts";
import { militaryOf } from "../src/areas/origination/math.ts";
import { sha256 } from "../src/secrets.ts";
import { buildServer } from "../src/server.ts";
import { act, answer, bal, bank, clean, customer, dayOf, ok, open, refused, until } from "./helpers.ts";

let b: Bank, app: FastifyInstance;
before(async () => { b = await bank("restb", "bank", "2026-10-01"); app = buildServer(new Map([["restb", b]]), { web: "/nowhere" }); });
after(async () => { await clean(b); await app.close(); await b.pool.end(); });

const HOST = { host: "bank.test", origin: "http://bank.test" };
const session = async (staff: string): Promise<string> => { const t = randomUUID(); await b.pool.query("insert into session (token_hash, staff, expires) values ($1, $2, now() + interval '10 minutes')", [sha256(t), staff]); return `cb_restb=${t}`; };
const get = async (staff: string, path: string): Promise<{ statusCode: number; body: string; headers: Record<string, unknown>; json: () => any }> => app.inject({ url: `/api/restb/${path}`, headers: { ...HOST, cookie: await session(staff) } }) as never;
const next = async (): Promise<string> => { const d = await dayOf(b); await ok(b, "boss", "day.close", { day: d }); return dayOf(b); };
const count = async (sql: string, args: unknown[] = []): Promise<number> => (await one<{ n: number }>(b.pool, `select count(*)::int n from ${sql}`, args))!.n;
const personalLoan = async (who: string, more: object = {}): Promise<string> => {
  const l = (await ok<{ loan: string }>(b, "lender", "loan.ask", { customer: who, purpose: "Shop", amount: 1_000_000, rate: "12", count: 36, dueDay: 1, ...more })).loan;
  return l;
};
const approveAndPay = async (l: string, to: string): Promise<void> => {
  await ok(b, "boss", "loan.decide", { loan: l, yes: true });
  const papers = await many<{ id: number }>(b.pool, "select id from letter where about = $1 and sent is null and kind in ('truth-in-lending','closing-disclosure','right-to-cancel','loan-estimate') order by id", [l]);
  for (const x of papers) await ok(b, "lender", "papers.give", { letter: x.id, way: "window" });
  await ok(b, "lender", "papers.sign", { loan: l });
  await ok(b, "lender", "loan.fund", { loan: l, to });
};
const taxWith = (want: boolean, from: number): string => { for (let i = from; ; i++) if (militaryOf(String(i)) === want) return String(i); };

test("I9: new terms move the claim and keep the people, so no release task comes and the group test still counts them", async () => {
  const ann = await customer(b, "Ann Borrower", "person", { taxId: taxWith(false, 900100000) }), bo = await customer(b, "Bo Cosigner", "person", { taxId: taxWith(false, 900200000) });
  const acct = await open(b, ann, "checking", 100_000);
  const l = await personalLoan(ann);
  await ok(b, "lender", "app.party.add", { loan: l, customer: bo, role: "co", share: 50 });
  const thing = (await ok<{ collateral: number }>(b, "lender", "col.add", { loan: l, kind: "car", what: "Blue pickup", value: 2_000_000, valuedBy: "Dealer" })).collateral;
  await approveAndPay(l, acct);
  await ok(b, "lender", "help.terms", { loan: l, rate: "9", skipPayments: 1, note: "Lost work" });
  const fresh = (await one<{ new_loan: string }>(b.pool, "select new_loan from loan_help where old_loan = $1", [l]))!.new_loan;
  assert.deepEqual(await many(b.pool, "select loan from pledge where collateral = $1", [thing]), [{ loan: fresh }]);
  assert.equal(await count("app_party where loan = $1 and customer = $2", [fresh, bo]), 1);
  await next();
  assert.equal(await count("task where text like 'Release our claim%' and done is null"), 0);
  const findings = await tx(b.pool, async (q) => testLoan({ q, bank: b, day: await dayOf(b), staff: "system", command: null }, { customer: ann, ownPart: 0, rate: "9", id: fresh }));
  assert.ok(findings.some((f) => f.id === "one-borrower-group"), "the co-borrower still counts");
});

test("Q1: complaints from the complaint log and from customer notes are counted, each once", async () => {
  const c1 = await customer(b, "Cora Complains"), c2 = await customer(b, "Cal Complains"), day = await dayOf(b), month = day.slice(0, 7);
  const base = (await packetNumbers(b.pool, b, day, month))["complaints"] as number;
  await ok(b, "teller", "note.add", { customer: c1, kind: "complaint", text: "The line was long." });
  await ok(b, "teller", "complaint.add", { customer: c1, how: "person", about: "account", what: "The line was long, and nobody helped." });
  await ok(b, "teller", "complaint.add", { customer: c2, how: "phone", about: "account", what: "I waited on the phone for an hour." });
  assert.equal((await packetNumbers(b.pool, b, day, month))["complaints"], base + 2);
});

test("H9: a rate change keeps the 6% cap of a person in military service", async () => {
  const sam = await customer(b, "Sam Serves", "person", { taxId: taxWith(true, 900300000) }), acct = await open(b, sam, "checking", 100_000);
  const l = await personalLoan(sam);
  await approveAndPay(l, acct);
  const start = await dayOf(b);
  await next(); await next(); await next();
  await ok(b, "lender", "loan.service-rate", { loan: l, from: addDays(start, 1) });
  await refused(b, "lender", "loan.rate", { loan: l, rate: "8" }, /military service/);
  await refused(b, "lender", "help.terms", { loan: l, rate: "7" }, /military service/);
  await ok(b, "lender", "loan.rate", { loan: l, rate: "5" });
});

test("C4: every fee that is given back needs a second person, until the free amount is raised", async () => {
  const fay = await customer(b, "Fay Fee"), acct = await open(b, fay, "checking", 100_000);
  await ok(b, "boss", "fee.set", { product: "checking", kind: "copy", from: "2026-11-05", amount: 500 });
  await until(b, "2026-11-05");
  await ok(b, "teller", "fee.charge", { deposit: acct, kind: "copy", about: "One" });
  await ok(b, "teller", "fee.charge", { deposit: acct, kind: "copy", about: "Two" });
  const fees = await many<{ id: number }>(b.pool, "select id from fee_taken where deposit = $1 order by id", [acct]);
  const w = await act(b, "teller", "fee.back", { fee: fees[0]!.id, why: "Our mistake" });
  assert.equal(w.status, "waiting"); await answer(b, "boss", w.key);
  await ok(b, "boss", "fee.back-alone", { amount: 5_000 });
  assert.equal((await act(b, "teller", "fee.back", { fee: fees[1]!.id, why: "Our mistake" })).status, "done");
  assert.ok(await count("change where what = 'fee' and id = 'checking copy'") >= 1, "P3: the new fee is in the change list");
});

test("C5: a card payment that uses the overdraft costs the fee; without the yes it never does", async () => {
  await ok(b, "boss", "fee.set", { product: "checking", kind: "overdraft", from: "2026-12-10", amount: 3_000 });
  await until(b, "2026-12-10");
  const od = await customer(b, "Odie Draft"), yes = await open(b, od, "checking", 1_000), no = await open(b, od, "checking", 10_000);
  const cardFor = async (deposit: string): Promise<string> => { const r = await ok<{ card: string }>(b, "teller", "card.issue", { deposit }); await ok(b, "teller", "card.activate", { card: r.card }); return r.card; };
  const pay = (card: string, amount: number, kind: string, more: object = {}): Promise<{ yes: boolean; auth: number }> => ok(b, "teller", "card.pretend", { card, kind, merchant: "Alder Bakery", amount, ...more });
  const fees = (d: string): Promise<number> => count("fee_taken where deposit = $1 and kind = 'overdraft'", [d]);
  for (const d of [yes, no]) await ok(b, "teller", "overdraft.set", { deposit: d, limit: 50_000 });
  await ok(b, "teller", "overdraft.consent", { deposit: yes, yes: true, way: "window" });
  const c1 = await cardFor(yes), c2 = await cardFor(no);
  assert.equal((await pay(c1, 5_000, "atm")).yes, true);
  assert.equal(await fees(yes), 1, "cash machine with the yes");
  const h = await pay(c1, 2_000, "shop", { hold: true });
  await ok(b, "office", "card.final", { auth: h.auth, final: 2_000 });
  assert.equal(await fees(yes), 2, "shop payment that needed the overdraft");
  assert.equal((await pay(c2, 20_000, "atm")).yes, false);
  const h2 = await pay(c2, 9_000, "shop", { hold: true });
  await ok(b, "office", "card.final", { auth: h2.auth, final: 10_000 });
  assert.equal(await fees(no), 0, "no yes, no fee");
});

test("D4 and L2: accounts and entries keep their branch", async () => {
  const main = (await ok<{ branch: string }>(b, "boss", "branch.add", { name: "Main", address: "1 Main Street" })).branch;
  const north = (await ok<{ branch: string }>(b, "boss", "branch.add", { name: "North", address: "2 North Street" })).branch;
  await ok(b, "boss", "branch.staff", { staff: "teller", branch: north });
  const nia = await customer(b, "Nia North"), acct = await open(b, nia, "checking", 10_000);
  assert.equal((await one<{ branch: string }>(b.pool, "select branch from deposit_branch where deposit = $1", [acct]))!.branch, north);
  assert.equal((await one<{ branch: string }>(b.pool, "select e.branch from entry e join line l on l.entry = e.id where l.acct = $1 order by e.id desc limit 1", [acct]))!.branch, north);
  await ok(b, "teller", "branch.account", { deposit: acct, branch: main });
  assert.equal((await get("teller", `branch-of/${acct}`)).json().accounts[0].name, "Main");
  const rep = await get("auditor", "reports/books-branch?from=2026-01-01");
  assert.equal(rep.statusCode, 200);
  assert.ok(rep.json().rows.some((r: unknown[]) => r[0] === "North"));
});

test("E3 and E4: a copy of each paid check, and the picture file that we send, can be seen", async () => {
  const pam = await customer(b, "Pam Payer"), acct = await open(b, pam, "checking", 500_000);
  const no = (await one<{ number: string }>(b.pool, "select number from deposit where id = $1", [acct]))!.number, day = await dayOf(b);
  await ok(b, "office", "check.file", { content: `CHECKFILE 1 ${day}\n501|${no}|2500|Alder Bakery|${day}\n` });
  const paid = (await get("teller", `checks-paid?deposit=${acct}`)).json();
  assert.equal(paid.total, 1);
  const copy = await get("teller", `check-docs/${paid.rows[0].doc}`);
  assert.equal(copy.statusCode, 200); assert.match(String(copy.headers["content-type"]), /pdf/); assert.match(copy.body, /^%PDF-/); assert.match(copy.body, /Alder Bakery/);
  assert.equal((await get("teller", "checks-paid")).json().day, day, "the list by day shows the newest day");
  await ok(b, "teller", "check.in", { deposit: acct, amount: 1_000, routing: routing("99000099"), account: "12345", number: "9001" });
  await next();
  const files = (await get("office", "checks-files")).json().files;
  assert.ok(files.length >= 1);
  const file = await get("office", `checks-files/${files[0].id}`);
  assert.match(file.body, /^CHECKPICTURE 1 /); assert.match(String(file.headers["content-disposition"]), /attachment/);
});

test("F9: a new account is opened with a first deposit pulled from another bank", async () => {
  const kim = await customer(b, "Kim New");
  const r = await ok<{ deposit: string; permission: number }>(b, "teller", "deposit.open-pull", { customer: kim, product: "checking", name: "Kim New", routing: routing("99000099"), account: "777001", type: "checking", amount: 40_000, consentWay: "paper", consent: "Signed form on file" });
  assert.equal(await bal(b, r.deposit), 0);
  for (let i = 0; i < 12 && (await count("ach_pull where auth = $1 and status = 'settled'", [r.permission])) === 0; i++) await next();
  assert.equal(await bal(b, r.deposit), -40_000, "the money arrived");
  const p = (await one<{ free_on: string; hold: number }>(b.pool, "select free_on, hold from ach_pull where auth = $1", [r.permission]))!;
  assert.ok(p.hold && p.free_on > (await dayOf(b)), "it stays on hold");
});

test("O4: a look at a screen of payments, house or risk is written in the look log", async () => {
  for (const [who, path] of [["teller", "wires"], ["boss", "house/safety"], ["boss", "spread"], ["office", "bills"]] as const) {
    assert.equal((await get(who, path)).statusCode, 200, path);
    assert.ok(await count("log where staff = $1 and what = 'looked at a list' and about = $2", [who, path]) >= 1, path);
  }
});

test("P3: new bank details of a supplier are in the change list, without the full account number", async () => {
  const bank1 = { routing: routing("99000099"), account: "111122223333" };
  const v = await ok<{ vendor: string }>(b, "office", "vendor.add", { name: "Paper Co", ...bank1 });
  const req = async (): Promise<string> => (await one<{ req: string }>(b.pool, "select req from vendor where id = $1", [v.vendor]))!.req;
  await ok(b, "boss", "vendor.ok", { vendor: v.vendor, request: await req() });
  await ok(b, "office", "vendor.bank", { vendor: v.vendor, routing: bank1.routing, account: "444455556666", callNote: "Called the number on file" });
  await ok(b, "boss", "vendor.ok", { vendor: v.vendor, request: await req() });
  const rows = await many<{ old: string | null; new: string }>(b.pool, "select old, new from change where what = 'supplier bank details' order by new");
  assert.ok(rows.some((r) => /3333/.test(r.old ?? "") && /6666/.test(r.new)));
  assert.ok(!JSON.stringify(rows).includes("444455556666"));
});

test("O8: failed sign-ins make one task for the right person", async () => {
  for (let i = 0; i < 6; i++) await app.inject({ method: "POST", url: "/api/restb/login", payload: { user: "lender", password: "wrong password", code: "000000" }, headers: HOST });
  const day = await dayOf(b);
  await next();
  assert.deepEqual(await many(b.pool, "select who, about from task where about like 'signal:failed:lender:%'"), [{ who: "admin", about: `signal:failed:lender:${day}` }]);
});

test("R2: a changed code is written down with two people, and a task comes when a person who knew it leaves", async () => {
  await refused(b, "office", "code.changed", { kind: "door", name: "Back door", why: "New code 4821" }, /Do not write the code/);
  const w = await act(b, "office", "code.changed", { kind: "door", name: "Back door", why: "Yearly change" });
  assert.equal(w.status, "waiting"); await answer(b, "boss", w.key);
  assert.deepEqual(await one(b.pool, "select by_staff, second from house_code"), { by_staff: "office", second: "boss" });
  await ok(b, "boss", "key.give", { kind: "code", name: "Alarm panel", holder: "admin2" });
  await b.pool.query("update staff set active = false, off = $1 where id = 'admin2'", [await dayOf(b)]);
  await next();
  assert.equal(await count("task where about = 'code:admin2:alarm panel' and done is null"), 1);
  await ok(b, "office", "code.changed", { kind: "alarm", name: "Alarm panel", why: "A person left" });
  assert.equal(await count("task where about = 'code:admin2:alarm panel' and done is null"), 0);
  await next();
  assert.equal(await count("task where about = 'code:admin2:alarm panel' and done is null"), 0);
});

test("R7: each paper gets its keep-until day from the keep-time table by itself", async () => {
  const check = (await one<{ day: string; keep_until: string }>(b.pool, "select day, keep_until from document where about like 'check-paid-%' limit 1"))!;
  assert.equal(check.keep_until, `${Number(check.day.slice(0, 4)) + 7}${check.day.slice(4)}`);
  assert.equal(await count("letter where keep_until is null and kind in ('card','truth-in-lending')"), 0);
  const perm = (await one<{ id: number }>(b.pool, "select id from ach_auth where status = 'active' order by id desc limit 1"))!.id;
  const paper = (): Promise<{ keep_until: string | null } | undefined> => one(b.pool, "select keep_until from document where about = $1", [`pull-${perm}`]);
  assert.equal((await paper())!.keep_until, null, "no day while the yes still stands");
  await ok(b, "teller", "pull.stop", { permission: perm });
  await next();
  assert.ok((await paper())!.keep_until, "a day after the yes ended");
  // An old paper without a day gets it in the night work.
  await b.pool.query("update document set keep_until = null where about like 'check-paid-%'");
  await next();
  assert.equal(await count("document where about like 'check-paid-%' and keep_until is null"), 0);
});
