import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";
import { addBusinessDays, GL, routing, writeAch } from "@cb/engine";
import type { AchEntry } from "@cb/engine";
import type { FastifyInstance } from "fastify";
import { createDatabase, many, one } from "../src/db.ts";
import type { Bank } from "../src/db.ts";
import { clock } from "../src/areas/checks.ts";
import { greedyCounts } from "../src/areas/cash/helpers.ts";
import { sha256 } from "../src/secrets.ts";
import { buildServer } from "../src/server.ts";
import { exportAll, importAll } from "../src/portable.ts";
import { Readable } from "node:stream";
import { act, answer, bal, bank, clean, customer, dayOf, ok, open, papersDone, refused } from "./helpers.ts";

let b: Bank, d: Bank, app: FastifyInstance;
let annAcct = "", benAcct = "", ann = "", ben = "";
const FAR = routing("99000099"), PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const HOST = { host: "bank.test", origin: "http://bank.test" };
const acctNo = async (x: Bank, id: string): Promise<string> => (await one<{ number: string }>(x.pool, "select number from deposit where id = $1", [id]))!.number;
const session = async (user: string): Promise<string> => { const t = randomUUID(); await d.pool.query(`insert into online_session (token_hash, "user", expires) values ($1, $2, now() + interval '10 minutes')`, [sha256(t), user]); return `cbmy_dayfix2=${t}`; };
const get = (cookie: string, url: string): Promise<{ statusCode: number; body: string; json: () => any }> => app.inject({ method: "GET", url: `/api/dayfix2/${url}`, headers: { ...HOST, cookie } }) as never;
const post = (cookie: string, url: string, payload: object): Promise<{ statusCode: number; body: string; json: () => any }> => app.inject({ method: "POST", url: `/api/dayfix2/${url}`, payload, headers: { ...HOST, cookie }, remoteAddress: "10.9.9.9" }) as never;

before(async () => {
  clock.hour = () => 9;
  b = await bank("dayfix", "bank", "2026-10-01");
  await ok(b, "office", "branch.add", { name: "Main branch" });
  await ok(b, "office", "machine.add", { branch: "BR-01", name: "Front ATM", kind: "atm" });
  await ok(b, "office", "machine.load", { machine: "M-001", amount: 500_000 });
  d = await bank("dayfix2", "bank", "2026-10-01");
});
after(async () => { await app?.close(); await clean(b); await clean(d); await b.pool.end(); await d.pool.end(); });

test("C10/E3: a signer account pays cards, cash machines and daily checks; one bad check line does not stop the file", async () => {
  const day = await dayOf(b);
  const shop = await customer(b, "Signer Shop", "business", { taxId: "900111111", address: "1 Main Street" });
  const acct = await open(b, shop, "checking", 2_000_000), no = await acctNo(b, acct);
  await ok(b, "teller", "signer.add", { deposit: acct, name: "Dana Signer", limit: 500_000 });
  await ok(b, "teller", "signer.add", { deposit: acct, name: "Hugo Signer", limit: 500_000 });
  await ok(b, "teller", "signer.two", { deposit: acct, above: 100_000 });
  const card = (await ok<{ card: string }>(b, "teller", "card.issue", { deposit: acct })).card;
  await ok(b, "teller", "card.activate", { card });
  const before = await bal(b, acct);
  // A debit card payment and cash machine withdrawals on a signer account do not need a window slip.
  const shopPay = await ok<{ yes: boolean }>(b, "teller", "card.pretend", { card, kind: "shop", merchant: "Alder Bakery", amount: 4_000 });
  assert.equal(shopPay.yes, true);
  assert.equal(await bal(b, acct), before + 4_000);
  const otherAtm = await ok<{ yes: boolean }>(b, "teller", "card.pretend", { card, kind: "atm", merchant: "Other bank cash machine", amount: 2_000, place: "other" });
  assert.equal(otherAtm.yes, true);
  assert.equal(await bal(b, acct), before + 4_000 + 2_000 + 250);
  const ownAtm = await ok<{ yes: boolean }>(b, "teller", "card.pretend", { card, kind: "atm", merchant: "Our cash machine", amount: 3_000, place: "own" });
  assert.equal(ownAtm.yes, true);
  assert.equal(await bal(b, acct), before + 4_000 + 2_000 + 250 + 3_000);
  // Daily file: a check on the signer account and a check on a plain account both pay.
  const other = await customer(b, "File Payer", "person", { taxId: "900111112", address: "2 Main Street" });
  const otherAcct = await open(b, other, "checking", 1_000_000), otherNo = await acctNo(b, otherAcct);
  const file1 = await ok<{ paid: number; returned: number }>(b, "office", "check.file", { content: `CHECKFILE 1 ${day}\n301|${no}|50000|Alder Bakery|${day}\n302|${otherNo}|30000|Alder Bakery|${day}\n` });
  assert.equal(file1.paid, 2); assert.equal(file1.returned, 0);
  assert.equal((await one<{ state: string }>(b.pool, "select state from on_us where check_no = '301'"))!.state, "paid");
  assert.equal(await bal(b, otherAcct), -970_000);
  // One line that breaks a special-account rule comes back by itself; the next line in the same file still pays.
  await ok(b, "boss", "product.make", { id: "trust-dayfix", template: "lawyer-trust" });
  const trust = (await ok<{ deposit: string }>(b, "teller", "trust.open", { customer: shop, product: "trust-dayfix", amount: 100_000, from: "cash", client: "Uma Client" })).deposit;
  const trustNo = await acctNo(b, trust);
  const file2 = await ok<{ paid: number; returned: number }>(b, "office", "check.file", { content: `CHECKFILE 1 ${day}\n303|${trustNo}|10000|Alder Bakery|${day}\n304|${otherNo}|20000|Alder Bakery|${day}\n` });
  assert.equal(file2.paid, 1); assert.equal(file2.returned, 1, "the trust check line is returned, not the whole file");
  const r303 = await one<{ state: string; reason: string }>(b.pool, "select state, reason from on_us where check_no = '303'");
  assert.equal(r303!.state, "returned"); assert.match(r303!.reason, /lawyer's clients/);
  assert.equal((await one<{ state: string }>(b.pool, "select state from on_us where check_no = '304'"))!.state, "paid");
});

test("A5: owners who must act together need a slip for wire out, instant send and bill pay; a debit card is refused", async () => {
  ann = await customer(b, "Ann Together", "person", { taxId: "900222221", address: "3 Main Street", phone: "303-555-0101" });
  ben = await customer(b, "Ben Together", "person", { taxId: "900222222", address: "3 Main Street", phone: "303-555-0102" });
  await b.pool.query("update customer set since = '2026-01-01' where id = any($1)", [[ann, ben]]);
  annAcct = await open(b, ann, "checking", 1_000_000);
  await ok(b, "teller", "deposit.owner", { deposit: annAcct, customer: ben, role: "joint" });
  await ok(b, "teller", "account.rights", { deposit: annAcct, rights: "together" });

  await refused(b, "teller", "card.issue", { deposit: annAcct }, /act together/);

  // Wire out: refused with no signed slip, then works with one.
  const wire = (await ok<{ wire: string }>(b, "teller", "wire.new", { deposit: annAcct, sender: "Ann Together", receiver: "Alder Bakery", bank: "Other Bank", routing: FAR, account: "123456", amount: 100_000, reason: "Invoice" })).wire;
  await ok(b, "lender", "wire.callback", { wire, calledBy: "Ben Together", number: "303-555-0101" });
  await refused(b, "teller", "wire.send", { wire }, /act together/);
  await ok(b, "teller", "account.signed", { deposit: annAcct, amount: 100_000 });
  await ok(b, "teller", "wire.send", { wire });
  assert.equal((await one<{ status: string }>(b.pool, "select status from pay_wire where id = $1", [wire]))!.status, "sent");

  // Instant send: refused with no signed slip, then works with one.
  const instantInput = { deposit: annAcct, name: "Ben Together", bank: "Other Bank", routing: FAR, account: "654321", amount: 50_000, fraudOk: true };
  await refused(b, "teller", "instant.send", instantInput, /act together/);
  await ok(b, "teller", "account.signed", { deposit: annAcct, amount: 50_000 });
  await ok(b, "teller", "instant.send", instantInput);
  assert.equal((await one<{ n: number }>(b.pool, "select count(*)::int n from pay_instant where direction = 'out' and status = 'sent'"))!.n, 1);

  // Bill pay: refused with no signed slip, then works with one; a payment for a later day cannot be set up.
  const payee = (await ok<{ payee: string }>(b, "teller", "payee.add", { customer: ann, name: "Alder Bakery", address: "1 Main Street", routing: FAR, account: "555001", type: "checking" })).payee;
  await refused(b, "teller", "payment.send", { deposit: annAcct, payee, amount: 10_000, way: "transfer" }, /act together/);
  await refused(b, "teller", "payment.send", { deposit: annAcct, payee, amount: 10_000, way: "transfer", afterCutoff: true }, /act together/);
  await ok(b, "teller", "account.signed", { deposit: annAcct, amount: 10_000 });
  await ok(b, "teller", "payment.send", { deposit: annAcct, payee, amount: 10_000, way: "transfer" });
  assert.equal((await one<{ n: number }>(b.pool, "select count(*)::int n from pay_payment where deposit = $1 and status = 'sent'", [annAcct]))!.n, 1);
});

test("D5: surplus cash ships to the Federal Reserve with bags, courier, two people, a difference case, and a form on the page", async () => {
  const code = readFileSync(fileURLToPath(new URL("../../web/src/areas/cash.tsx", import.meta.url)), "utf8");
  assert.match(code, /type="cash\.ship"/); assert.match(code, /type="cash\.confirm"/);
  const vault0 = await bal(b, "1000"), fed0 = await bal(b, "1005"), way0 = await bal(b, "1002");
  const req = await act(b, "office", "cash.ship", { branch: "BR-01", amount: 200_000, bags: ["SUR-1", "SUR-2"], courier: "Fast Courier (pretend)", note: "Weekly surplus" });
  assert.equal(req.status, "waiting");
  assert.equal(await bal(b, "1002"), way0, "nothing moves before the second signature");
  const done = await answer(b, "boss", req.key, true);
  assert.equal(done.status, "done", done.error ?? "");
  const shipment = (done.result as { order: string }).order;
  const row = await one<{ way: string; sig1: string; sig2: string; bags: string[]; courier: string; status: string }>(b.pool, "select way, sig1, sig2, bags, courier, status from cash_order where id = $1", [shipment]);
  assert.equal(row!.way, "out"); assert.equal(row!.sig1, "office"); assert.equal(row!.sig2, "boss");
  assert.deepEqual(row!.bags, ["SUR-1", "SUR-2"]); assert.equal(row!.courier, "Fast Courier (pretend)"); assert.equal(row!.status, "shipped");
  assert.equal(await bal(b, "1002"), way0 + 200_000);
  assert.equal(await bal(b, "1000"), vault0 - 200_000);
  assert.equal(await bal(b, "1005"), fed0);
  await refused(b, "teller", "cash.arrive", { order: shipment, amount: 200_000 }, /Federal Reserve/);
  // The Fed confirms less than we sent: the short part waits in a case.
  const conf = await ok<{ difference: number; case: number }>(b, "teller", "cash.confirm", { order: shipment, amount: 195_000, note: "One strap short" });
  assert.equal(conf.difference, -5_000); assert.ok(conf.case);
  assert.equal(await bal(b, "1002"), way0);
  assert.equal(await bal(b, "1005"), fed0 + 195_000);
  assert.equal(await bal(b, "1400"), 5_000);
  const todo = await (await import("../src/areas/cash.ts")).default.todo!(b.pool, await dayOf(b));
  assert.ok(todo.some((x) => /Cash shipment/.test(x.text) && /short/.test(x.text)));
  await ok(b, "boss", "cash.case", { case: conf.case, note: "Fed counted again" });
  assert.equal(await bal(b, "1400"), 0);
  // A shipment that the Fed confirms exactly closes with no case.
  const ship2 = await ok<{ order: string }>(b, "office", "cash.ship", { branch: "BR-01", amount: 100_000, bags: ["SUR-3"], courier: "Fast Courier (pretend)" });
  const exact = await ok<{ difference: number; case: number | null }>(b, "teller", "cash.confirm", { order: ship2.order, amount: 100_000 });
  assert.equal(exact.difference, 0); assert.equal(exact.case, null);
  assert.equal(await bal(b, "1002"), way0);
});

test("D6: a withdrawal at our own cash machine lowers that machine; other banks' machines and fees stay as they were", async () => {
  const c = await customer(b, "Card Cal", "person", { taxId: "900333331", address: "4 Main Street" });
  const acct = await open(b, c, "checking", 300_000);
  const card = (await ok<{ card: string }>(b, "teller", "card.issue", { deposit: acct })).card;
  await ok(b, "teller", "card.activate", { card });
  const m0 = await bal(b, "M-001"), cs0 = await bal(b, "2320"), fee0 = await bal(b, GL.inCards);
  const own = await ok<{ yes: boolean; auth: number }>(b, "teller", "card.pretend", { card, kind: "atm", merchant: "Our cash machine", amount: 10_000, place: "own" });
  assert.equal(own.yes, true);
  assert.equal(await bal(b, acct), -290_000);
  assert.equal(await bal(b, "M-001"), m0 - 10_000, "our machine pays from its own cash");
  assert.equal(await bal(b, "2320"), cs0, "our machine does not go through the card network");
  assert.equal(await bal(b, GL.inCards), fee0, "our machine has no fee");
  const a = await one<{ place: string; machine: string | null; settled: string | null }>(b.pool, "select place, machine, settled from card_auth where id = $1", [own.auth]);
  assert.equal(a!.place, "own"); assert.equal(a!.machine, "M-001"); assert.ok(a!.settled);
  // The machine count now agrees with the books.
  const count = await ok<{ difference: number }>(b, "teller", "machine.count", { machine: "M-001", counts: greedyCounts(m0 - 10_000) });
  assert.equal(count.difference, 0);
  // Another bank's machine keeps the fee and goes through the network.
  const other = await ok<{ yes: boolean }>(b, "teller", "card.pretend", { card, kind: "atm", merchant: "Other bank cash machine", amount: 5_000, place: "other" });
  assert.equal(other.yes, true);
  assert.equal(await bal(b, acct), -290_000 + 5_000 + 250);
  assert.equal(await bal(b, "M-001"), m0 - 10_000);
  assert.equal(await bal(b, "2320"), cs0 - 5_000);
  assert.equal(await bal(b, GL.inCards), fee0 - 250);
});

test("E4: the outgoing check picture file holds stored pictures and a made-up drawn picture for a window check", async () => {
  const day = await dayOf(d);
  const c = await customer(d, "Picture Payer", "person", { taxId: "900444441", address: "5 Main Street" });
  const acct = await open(d, c, "checking", 500_000);
  const pic = await ok<{ check: number }>(d, "teller", "check.picture", { deposit: acct, amount: 20_000, number: "PIC-1", routing: FAR, account: "12345", front: { data: PNG, type: "image/png", name: "front.png" }, back: { data: PNG, type: "image/png", name: "back.png" } });
  const win = await ok<{ check: number }>(d, "teller", "check.in", { deposit: acct, amount: 30_000, routing: FAR, account: "54321", number: "WIN-1" });
  await ok(d, "boss", "day.close", { day });
  const file = await one<{ content: string }>(d.pool, "select content from check_file where way = 'out' and day = $1 order by id desc limit 1", [day]);
  assert.ok(file);
  assert.match(file!.content, new RegExp(`^CHECKPICTURE 1 ${d.cfg.routing} ${day}\\n`));
  const lines = file!.content.trimEnd().split("\n").slice(1).map((l) => l.split("|"));
  const p = lines.find((x) => x[0] === String(pic.check)), w = lines.find((x) => x[0] === String(win.check));
  assert.ok(p && w, "both checks are in the outgoing file");
  assert.equal(p![6], "image/png"); assert.equal(p![7], PNG, "the stored front picture is in the file"); assert.equal(p![8], "image/png"); assert.equal(p![9], PNG, "the stored back picture is in the file");
  assert.equal(w![6], "application/pdf");
  const drawn = Buffer.from(w![7]!, "base64").toString("latin1");
  assert.match(drawn, /^%PDF-/); assert.match(drawn, /made up/i); assert.match(drawn, /WIN-1/);
});

test("E7: a business is told the same day in its language, can answer online before the cut-off, and a standing choice applies with no answer", async () => {
  const day = await dayOf(d);
  const biz = await customer(d, "Match Business", "business", { taxId: "900555551", address: "6 Main Street" });
  const acctA = await open(d, biz, "checking", 2_000_000), noA = await acctNo(d, acctA);
  const acctB = await open(d, biz, "savings", 2_000_000), noB = await acctNo(d, acctB);
  await d.pool.query("insert into letter_pref (customer, language) values ($1, 'es') on conflict (customer) do update set language = 'es'", [biz]);
  await d.pool.query("insert into online_user (id, customer, name, role, status, login, made, made_by) values ('U-00001',$1,'Olive Owner','owner','active','olive',$2,'teller')", [biz, day]);
  await d.pool.query("insert into online_user (id, customer, name, role, status, login, made, made_by) values ('U-00002',$1,'Casey Clerk','member','active','casey',$2,'teller')", [biz, day]);
  await d.pool.query("insert into online_user (id, customer, name, role, status, login, made, made_by) values ('U-00003',$1,'Nora NoPay','member','active','nora',$2,'teller')", [biz, day]);
  await d.pool.query('insert into online_right ("user", account, may_see, may_pay, may_approve, top) values ($1,$2,true,true,false,0)', ["U-00002", acctA]);
  await d.pool.query('insert into online_right ("user", account, may_see, may_pay, may_approve, top) values ($1,$2,true,false,false,0)', ["U-00003", acctA]);
  app = buildServer(new Map([["dayfix2", d]]), { web: "/nowhere" });
  const owner = await session("U-00001"), clerk = await session("U-00002"), nopay = await session("U-00003");
  // Lists for both accounts, then a file with one matching check and one mismatch on A.
  await ok(d, "teller", "match.file", { deposit: acctA, items: [{ number: "601", amount: 50_000, payee: "Alder Bakery" }] });
  await ok(d, "teller", "match.file", { deposit: acctB, items: [{ number: "701", amount: 70_000, payee: "Alder Bakery" }] });
  const f1 = await ok<{ waiting: number }>(d, "office", "check.file", { content: `CHECKFILE 1 ${day}\n601|${noA}|50000|Alder Bakery|${day}\n602|${noA}|60000|Someone Else|${day}\n` });
  assert.equal(f1.waiting, 1);
  const o602 = await one<{ id: number; state: string }>(d.pool, "select id, state from on_us where check_no = '602'");
  assert.equal(o602!.state, "match");
  // The business got a Spanish letter that day and an online message in Spanish.
  const letter = await one<{ id: number; title: string; body: string; sent: string | null }>(d.pool, "select id, title, body, sent from letter where kind = 'match' and customer = $1 order by id desc limit 1", [biz]);
  assert.ok(letter); assert.equal(letter!.title, "Un cheque no está en su lista"); assert.match(letter!.body, /No está en la lista/); assert.equal(letter!.sent, day);
  const msgs = await get(owner, "my/messages");
  assert.equal(msgs.statusCode, 200, msgs.body); assert.match(msgs.body, /Un cheque no está en su lista/); assert.match(msgs.body, /El cheque 602 por \$600\.00/);
  const seen = await get(owner, "my/checks");
  assert.equal(seen.statusCode, 200, seen.body);
  assert.ok(seen.json().matches.some((m: { id: number; check_no: string }) => m.id === o602!.id && m.check_no === "602"));
  // A person of the business without the pay right cannot answer.
  await ok(d, "office", "check.file", { content: `CHECKFILE 1 ${day}\n603|${noA}|40000|Someone Else|${day}\n` });
  const o603 = await one<{ id: number }>(d.pool, "select id from on_us where check_no = '603'");
  const denied = await post(nopay, "my/do/match.answer", { key: randomUUID(), input: { item: o603!.id, pay: true } });
  assert.equal(denied.statusCode, 400, denied.body); assert.match(denied.body, /did not give you this right/i);
  // An allowed member answers no.
  const answerNo = await post(clerk, "my/do/match.answer", { key: randomUUID(), input: { item: o603!.id, pay: false } });
  assert.equal(answerNo.statusCode, 200, answerNo.body);
  const r603 = await one<{ state: string; reason: string }>(d.pool, "select state, reason from on_us where id = $1", [o603!.id]);
  assert.equal(r603!.state, "returned"); assert.match(r603!.reason, /Business said no/);
  // The owner answers yes to 602.
  const answerYes = await post(owner, "my/do/match.answer", { key: randomUUID(), input: { item: o602!.id, pay: true } });
  assert.equal(answerYes.statusCode, 200, answerYes.body);
  const r602 = await one<{ state: string; reason: string }>(d.pool, "select state, reason from on_us where id = $1", [o602!.id]);
  assert.equal(r602!.state, "paid"); assert.equal(r602!.reason, "Business said yes");
  // No answer: account A stands on pay; account B stands on return.
  await ok(d, "teller", "match.choice", { deposit: acctA, choice: "pay" });
  await ok(d, "teller", "match.choice", { deposit: acctB, choice: "return" });
  const f2 = await ok<{ waiting: number }>(d, "office", "check.file", { content: `CHECKFILE 1 ${day}\n604|${noA}|60000|Someone Else|${day}\n705|${noB}|70000|Someone Else|${day}\n` });
  assert.equal(f2.waiting, 2);
  await ok(d, "boss", "day.close", { day });
  const r604 = await one<{ state: string; reason: string }>(d.pool, "select state, reason from on_us where check_no = '604'");
  assert.equal(r604!.state, "paid"); assert.match(r604!.reason, /standing choice/);
  const r705 = await one<{ state: string; reason: string }>(d.pool, "select state, reason from on_us where check_no = '705'");
  assert.equal(r705!.state, "returned"); assert.equal(r705!.reason, "No answer by the set hour, so it went back");
});

/* ---------- Findings of the second review ---------- */
let n = 0;
/** A new person or business with one checking account in bank `x`. */
async function holder(x: Bank, name: string, amount: number, kind = "person"): Promise<{ id: string; acct: string; no: string }> {
  const id = await customer(x, name, kind, { taxId: `9008${String(++n).padStart(5, "0")}`, address: "9 Main Street" });
  const acct = await open(x, id, "checking", amount);
  return { id, acct, no: await acctNo(x, acct) };
}
const together = async (x: Bank, acct: string): Promise<void> => {
  const second = await holder(x, `Second Owner ${n}`, 10_000);
  await ok(x, "teller", "deposit.owner", { deposit: acct, customer: second.id, role: "joint" });
  await ok(x, "teller", "account.rights", { deposit: acct, rights: "together" });
};
const onUs = async (x: Bank, checkNo: string): Promise<{ id: number; state: string; reason: string; deposit: string | null; day: string; answer_day: string | null }> => (await one(x.pool, "select * from on_us where check_no = $1", [checkNo]))!;
const file = async (x: Bank, who: "office" | "boss", ...lines: [string, string, number][]): Promise<{ waiting: number; paid: number; returned: number }> => {
  const day = await dayOf(x);
  return ok(x, who, "check.file", { content: `CHECKFILE 1 ${day}\n${lines.map(([no, acct, amount]) => `${no}|${acct}|${amount}|Someone|${day}`).join("\n")}\n` });
};
const card = async (x: Bank, deposit: string): Promise<string> => {
  const id = (await ok<{ card: string }>(x, "teller", "card.issue", { deposit })).card;
  await ok(x, "teller", "card.activate", { card: id });
  return id;
};
/** A business with a list, and a check that is not on it. */
async function mismatch(checkNo: string, has: number, amount: number): Promise<{ acct: string; id: string; item: number }> {
  const h = await holder(d, `Listed ${checkNo}`, has, "business");
  await ok(d, "teller", "match.file", { deposit: h.acct, items: [{ number: "1", amount: 100, payee: "Alder Bakery" }] });
  await file(d, "office", [checkNo, h.no, amount]);
  return { acct: h.acct, id: h.id, item: (await onUs(d, checkNo)).id };
}
/** Signs in a new online person of a business. */
async function online(customerId: string, role: "owner" | "member", deposit: string, top: number | null = null): Promise<string> {
  const user = `U-${String(100 + ++n).padStart(5, "0")}`;
  await d.pool.query("insert into online_user (id, customer, name, role, status, login, made, made_by) values ($1,$2,'P',$3,'active',$1,$4,'teller')", [user, customerId, role, await dayOf(d)]);
  if (role === "member") await d.pool.query('insert into online_right ("user", account, may_see, may_pay, may_approve, top) values ($1,$2,true,true,false,$3)', [user, deposit, top]);
  return session(user);
}
const say = (cookie: string, item: number, pay: boolean) => post(cookie, "my/do/match.answer", { key: randomUUID(), input: { item, pay } });

test("1: a business yes, or a standing choice to pay, does not overdraw: staff decide, or the check goes back at the close", async () => {
  const m = await mismatch("1001", 10_000, 5_000_000);
  const r = await say(await online(m.id, "owner", m.acct), m.item, true);
  assert.equal(r.statusCode, 200, r.body); assert.match(r.body, /bank decides today/);
  assert.equal((await onUs(d, "1001")).state, "decision");
  assert.equal(await bal(d, m.acct), -10_000);
  const s = await mismatch("1002", 10_000, 5_000_000);
  await ok(d, "teller", "match.choice", { deposit: s.acct, choice: "pay" });
  await ok(d, "boss", "day.close", { day: await dayOf(d) });
  assert.equal((await onUs(d, "1002")).state, "returned"); assert.equal((await onUs(d, "1001")).state, "returned");
  assert.equal((await onUs(d, "1002")).reason, "Not enough money");
  assert.ok((await bal(d, s.acct)) > -20_000, "only the fee left the account");
});

test("2/3: owners who act together: bank checks need both, sweeps and cards are refused, what was set up before is stopped", async () => {
  const h = await holder(b, "Joint One", 500_000);
  const other = await open(b, h.id, "savings", 1_000);
  const old = await card(b, h.acct);
  await ok(b, "teller", "sweep.set", { deposit: h.acct, other, target: 0 });
  await together(b, h.acct);
  assert.equal((await one<{ status: string }>(b.pool, "select status from card where id = $1", [old]))!.status, "closed");
  assert.equal(await one(b.pool, "select 1 from sweep where deposit = $1", [h.acct]), undefined);
  await refused(b, "teller", "sweep.set", { deposit: h.acct, other, target: 0 }, /act together/);
  await refused(b, "teller", "bankcheck.sell", { kind: "bank_check", amount: 10_000, payee: "Alder Bakery", from: h.acct, buyer: h.id }, /act together/);
  await ok(b, "teller", "account.signed", { deposit: h.acct, amount: 10_000 });
  await ok(b, "teller", "bankcheck.sell", { kind: "bank_check", amount: 10_000, payee: "Alder Bakery", from: h.acct, buyer: h.id });
  // A card that was somehow left open is refused too.
  await b.pool.query("update card set status = 'active', closed = null where id = $1", [old]);
  const before = await bal(b, h.acct);
  const shop = await ok<{ yes: boolean; reason: string }>(b, "teller", "card.pretend", { card: old, kind: "shop", merchant: "Bakery", amount: 1_000 });
  assert.equal(shop.yes, false); assert.match(shop.reason, /act together/);
  await refused(b, "office", "card.present", { card: old, kind: "shop", merchant: "Bakery", amount: 1_000 }, /act together/);
  assert.equal(await bal(b, h.acct), before);
});

test("4: a file with a check of the loader's own account is loaded; a second person decides, or it is paid at the close", async () => {
  const h = await holder(b, "Office Own", 500_000);
  await b.pool.query("update staff set customer = $1 where id = 'office'", [h.id]);
  try {
    const r = await file(b, "office", ["4001", h.no, 1_000], ["4002", h.no, 2_000]);
    assert.equal(r.returned, 0); assert.equal(r.waiting, 2);
    await refused(b, "office", "check.decide", { item: (await onUs(b, "4001")).id, pay: true }, /own money/);
    await ok(b, "boss", "check.decide", { item: (await onUs(b, "4001")).id, pay: true });
    await ok(b, "boss", "day.close", { day: await dayOf(b) });
    assert.equal((await onUs(b, "4002")).state, "paid");
    assert.equal(await bal(b, h.acct), -497_000);
  } finally { await b.pool.query("update staff set customer = null where id = 'office'"); }
});

test("5: a line that a rule sends back keeps its account and writes a letter and a task", async () => {
  const shop = await holder(b, "Trust Lawyer", 100_000, "business");
  await ok(b, "boss", "product.make", { id: "trust-five", template: "lawyer-trust" });
  const trust = (await ok<{ deposit: string }>(b, "teller", "trust.open", { customer: shop.id, product: "trust-five", amount: 100_000, from: "cash", client: "Vic Client" })).deposit;
  await file(b, "office", ["5001", await acctNo(b, trust), 10_000]);
  const o = await onUs(b, "5001");
  assert.equal(o.state, "returned"); assert.equal(o.deposit, trust);
  const l = await one<{ body: string }>(b.pool, "select body from letter where kind = 'return-out' and about = $1", [`on_us-${o.id}`]);
  assert.match(l!.body, /rules of this account/); assert.doesNotMatch(l!.body, /lawyer's clients/);
  assert.ok(await one(b.pool, "select 1 from task where about = $1 and done is null", [`on_us-${o.id}`]));
});

test("6/11: a member's pay limit counts for a yes, and no answer is taken after the hour", async () => {
  const m = await mismatch("6001", 2_000_000, 100_000);
  const casey = await online(m.id, "member", m.acct, 50_000);
  const over = await say(casey, m.item, true);
  assert.equal(over.statusCode, 400, over.body); assert.match(over.body, /up to \$500\.00/);
  clock.hour = () => 14;
  try {
    const late = await say(await online(m.id, "owner", m.acct), m.item, true);
    assert.equal(late.statusCode, 400, late.body); assert.match(late.body, /ended at 2:00 PM/);
  } finally { clock.hour = () => 9; }
  assert.equal((await onUs(d, "6001")).state, "match");
  assert.equal((await say(casey, m.item, false)).statusCode, 200);
});

test("7: a case about our own cash machine sends no chargeback to the network", async () => {
  const h = await holder(b, "Case Holder", 300_000);
  const c = await card(b, h.acct);
  const own = await ok<{ auth: number }>(b, "teller", "card.pretend", { card: c, kind: "atm", merchant: "Our cash machine", amount: 4_000, place: "own" });
  const k = (await ok<{ dispute: string }>(b, "teller", "card.dispute.open", { auths: [own.auth], why: "No cash came out" })).dispute;
  await refused(b, "office", "card.chargeback.send", { case: k }, /our own cash machine/);
});

test("8: the machine is taken for update, and a coin machine pays no card cash", async () => {
  const h = await holder(b, "Coin Holder", 300_000);
  const c = await card(b, h.acct);
  const coin = (await ok<{ machine: string }>(b, "office", "machine.add", { branch: "BR-01", name: "Coins", kind: "coin" })).machine;
  await ok(b, "office", "machine.load", { machine: coin, amount: 50_000 });
  const r = await ok<{ yes: boolean }>(b, "teller", "card.pretend", { card: c, kind: "atm", merchant: "Coins", amount: 1_000, place: "own", machine: coin });
  assert.equal(r.yes, false);
  const lock = await b.pool.connect();
  let done = false;
  try {
    await lock.query("begin");
    await lock.query("select 1 from machine where id = 'M-001' for update");
    const w = act(b, "teller", "card.pretend", { card: c, kind: "atm", merchant: "Our cash machine", amount: 1_000, place: "own" }).then((o) => { done = true; return o; });
    await new Promise((ok) => setTimeout(ok, 700));
    assert.equal(done, false, "the withdrawal waits while another holds the machine");
    await lock.query("commit");
    assert.equal((await w).status, "done");
  } finally { lock.release(); }
});

test("9: a picture has a size limit, the file is split, and the list carries no picture data", async () => {
  const h = await holder(d, "Big Pictures", 500_000);
  const big = { data: "A".repeat(1_500_000), type: "image/png" }, small = { data: PNG, type: "image/png" };
  await assert.rejects(act(d, "teller", "check.picture", { deposit: h.acct, amount: 100, number: "BIG-1", routing: FAR, account: "1", front: big, back: small }), /too large/);
  // Picture files are made on banking days only.
  while (new Date(`${await dayOf(d)}T00:00:00Z`).getUTCDay() % 6 === 0) await ok(d, "boss", "day.close", { day: await dayOf(d) });
  const day = await dayOf(d);
  for (let i = 0; i < 51; i++) await ok(d, "teller", "check.in", { deposit: h.acct, amount: 100, routing: FAR, account: "54321", number: `N-${i}` });
  await ok(d, "boss", "day.close", { day });
  const files = await many<{ items: number }>(d.pool, "select items from check_file where way = 'out' and day = $1 order by id", [day]);
  assert.deepEqual(files.map((f) => f.items), [50, 1]);
  const token = randomUUID();
  await d.pool.query("insert into session (token_hash, staff, expires) values ($1, 'office', now() + interval '5 minutes')", [sha256(token)]);
  const list = await app.inject({ method: "GET", url: "/api/dayfix2/checks-files", headers: { cookie: `cb_dayfix2=${token}` } });
  assert.equal(list.statusCode, 200, list.body);
  assert.doesNotMatch(list.body, /[A-Za-z0-9+/]{100}/);
});

test("10: an own-bank check first matched at the close waits for the next banking day", async () => {
  const day = await dayOf(d);
  const writer = await holder(d, "Own Writer", 500_000, "business"), taker = await holder(d, "Own Taker", 10_000);
  await ok(d, "teller", "check.in", { deposit: taker.acct, amount: 20_000, kind: "own", account: writer.no, number: "10001" });
  await ok(d, "teller", "match.file", { deposit: writer.acct, items: [{ number: "1", amount: 100, payee: "Alder Bakery" }] });
  await ok(d, "boss", "day.close", { day });
  const o = await onUs(d, "10001");
  assert.equal(o.state, "match"); assert.ok(o.answer_day! > day);
  const next = await dayOf(d);
  const owner = await online(writer.id, "owner", writer.acct);
  const r = await say(owner, o.id, true);
  assert.equal(r.statusCode, 200, `${next} ${r.body}`);
  assert.equal((await onUs(d, "10001")).state, "paid");
});

test("12: a letter for a check that could not be paid at the close uses customer words", async () => {
  const m = await mismatch("12001", 500_000, 10_000);
  await ok(d, "teller", "match.choice", { deposit: m.acct, choice: "pay" });
  await ok(d, "teller", "stop.add", { deposit: m.acct, kind: "check", check: "12001", reason: "Lost", written: true });
  await ok(d, "boss", "day.close", { day: await dayOf(d) });
  const l = await one<{ body: string }>(d.pool, "select body from letter where kind = 'return-out' and about = $1", [`on_us-${m.item}`]);
  assert.match(l!.body, /Stop payment/); assert.doesNotMatch(l!.body, /Send the check back/);
});

test("undo: a shipment before the Fed confirms, and a withdrawal at our own machine", async () => {
  const vault = await bal(b, "1000"), way = await bal(b, "1002");
  const ship = await ok<{ order: string }>(b, "office", "cash.ship", { branch: "BR-01", amount: 10_000, bags: ["U-1"], courier: "Fast Courier (pretend)" });
  await ok(b, "office", "cash.ship.undo", { order: ship.order, why: "Wrong amount" });
  assert.equal(await bal(b, "1000"), vault); assert.equal(await bal(b, "1002"), way);
  await refused(b, "teller", "cash.confirm", { order: ship.order, amount: 10_000 }, /before/);
  const h = await holder(b, "Undo Holder", 300_000);
  const c = await card(b, h.acct), m0 = await bal(b, "M-001");
  const own = await ok<{ auth: number }>(b, "teller", "card.pretend", { card: c, kind: "atm", merchant: "Our cash machine", amount: 4_000, place: "own" });
  const e = (await one<{ entry: number }>(b.pool, "select entry from card_auth where id = $1", [own.auth]))!;
  await ok(b, "teller", "entry.undo", { entry: e.entry, why: "No cash came out" });
  assert.equal(await bal(b, "M-001"), m0); assert.equal(await bal(b, h.acct), -300_000);
  const other = await ok<{ auth: number }>(b, "teller", "card.pretend", { card: c, kind: "atm", merchant: "Other", amount: 4_000 });
  const e2 = (await one<{ entry: number }>(b.pool, "select entry from card_auth where id = $1", [other.auth]))!;
  await refused(b, "teller", "entry.undo", { entry: e2.entry, why: "x" }, /our own cash machine/);
  await clean(b); await clean(d);
});

let trace = 0;
const F8 = FAR.slice(0, 8);
/** A file from the pretend other bank. */
const achIn = async (x: Bank, kind: string, entries: Partial<AchEntry>[]): Promise<number> => {
  const day = await dayOf(x);
  const list = entries.map((e) => ({ code: 27, routing: x.cfg.routing, account: "1", amount: 1_000, id: "x", name: "PAYEE", trace: F8 + String(++trace).padStart(7, "0"), ...e }));
  return (await ok<{ file: number }>(x, "office", "ach.receive", { content: writeAch({ to: x.cfg.routing, from: FAR, toName: "T", fromName: "F", day, modifier: "A", batches: [{ company: "Pay Co", companyId: "1", kind: kind as "PPD", what: "PAY", effective: day, odfi: F8, entries: list }] }) })).file;
};
const back = (x: Bank, file: number, n: number, reason: string, request?: string): object => ({ file, n, reason, ...(request ? { request } : {}) });
const ASKED = "The other bank asked us in writing to send it back.";

test("F3: each return reason can be used by staff, with its own time limit and conditions", async () => {
  const h = await holder(b, "Return Reasons", 500_000), biz = await holder(b, "Return Firm", 500_000, "business");
  const ppd = await achIn(b, "PPD", [{ account: h.no }, { account: h.no }, { account: h.no }, { code: 22, account: h.no }, { code: 22, account: h.no }, { account: h.no }, { account: h.no }, { account: h.no }]);
  const ccd = await achIn(b, "CCD", [{ account: biz.no }]), arc = await achIn(b, "ARC", [{ account: h.no }, { account: h.no }]), xck = await achIn(b, "XCK", [{ account: h.no }]);
  // Conditions.
  await refused(b, "office", "ach.return", back(b, ppd, 4, "R09"), /only for money taken out/);
  await refused(b, "office", "ach.return", back(b, ppd, 1, "R23"), /only for money put into/);
  await refused(b, "office", "ach.return", back(b, ppd, 1, "R06"), /written request/);
  await refused(b, "office", "ach.return", back(b, ppd, 1, "R31", ASKED), /between businesses/);
  await refused(b, "office", "ach.return", back(b, ppd, 1, "R33"), /made from a paper check/);
  await refused(b, "office", "ach.return", back(b, ppd, 1, "R37"), /made from a paper check/);
  await refused(b, "office", "ach.return", back(b, ppd, 1, "R10"), /dispute form/);
  // Each one that fits can be used.
  await ok(b, "office", "ach.return", back(b, ppd, 1, "R09"));
  await ok(b, "office", "ach.return", back(b, ppd, 4, "R23"));
  await ok(b, "office", "ach.return", back(b, ppd, 2, "R26"));
  await ok(b, "office", "ach.return", back(b, ccd, 1, "R31", ASKED));
  // After two banking days only the long limits and the ones that the sending bank asked for are left.
  for (let i = 0; i < 3; i++) await ok(b, "boss", "day.close", { day: await dayOf(b) });
  while (new Date(`${await dayOf(b)}T00:00:00Z`).getUTCDay() % 6 === 0) await ok(b, "boss", "day.close", { day: await dayOf(b) });
  await ok(b, "boss", "day.close", { day: await dayOf(b) });
  await refused(b, "office", "ach.return", back(b, ppd, 3, "R09"), /too late/);
  await refused(b, "office", "ach.return", back(b, ppd, 3, "R26"), /too late/);
  await ok(b, "office", "ach.return", back(b, ppd, 5, "R06", ASKED));
  await ok(b, "office", "ach.return", back(b, arc, 1, "R37"));
  await ok(b, "office", "ach.return", back(b, arc, 2, "R38"));
  await ok(b, "office", "ach.return", back(b, xck, 1, "R33"));
  await clean(b);
});

test("F3: a return can be refused, and the refusal answered, for transfers we sent and returns we made", async () => {
  const h = await holder(b, "Dishonor", 500_000), start = await bal(b, h.acct);
  const have = async (): Promise<number> => (await bal(b, h.acct)) - start; // the books hold money of a customer as a minus
  const sent = (await ok<{ transfer: number }>(b, "teller", "transfer.send", { deposit: h.acct, name: "Bo", routing: FAR, account: "5550001", type: "checking", amount: 7_000 })).transfer;
  await ok(b, "boss", "day.close", { day: await dayOf(b) });
  const t = async (): Promise<{ status: string; trace: string }> => (await one<{ status: string; trace: string }>(b.pool, "select status, trace from transfer where id = $1", [sent]))!;
  const theirs = await achIn(b, "PPD", [{ code: 21, amount: 7_000, returns: { reason: "R03", trace: (await t()).trace } }]);
  assert.equal((await t()).status, "returned"); assert.equal(await have(), 0);
  // We refuse their return: the money leaves the account again and our refusal goes in the next file.
  await refused(b, "office", "ach.contest", { file: theirs, n: 1, reason: "R73", why: "It was in time." }, /no refusal/);
  await ok(b, "office", "ach.dishonor", { file: theirs, n: 1, reason: "R68", why: "It came after two banking days." });
  assert.equal((await t()).status, "settled"); assert.equal(await have(), 7_000);
  await refused(b, "office", "ach.dishonor", { file: theirs, n: 1, reason: "R68", why: "It came after two banking days." }, /already/);
  await ok(b, "boss", "day.close", { day: await dayOf(b) });
  const out = async (): Promise<string> => (await many<{ content: string }>(b.pool, "select content from ach_file where way = 'returns' order by id")).map((f) => f.content).join("");
  assert.match(await out(), new RegExp(`799R68${(await t()).trace}`));
  // They contest it: the return stands again.
  await achIn(b, "PPD", [{ code: 21, amount: 7_000, returns: { reason: "R73", trace: (await t()).trace } }]);
  assert.equal((await t()).status, "returned"); assert.equal(await have(), 0);
  // The other way round: we return a debit, they refuse it, and we say that it was right.
  const file = await achIn(b, "PPD", [{ account: h.no, amount: 3_000 }]), original = (await one<{ trace: string }>(b.pool, "select trace from ach_item where file = $1 and n = 1", [file]))!.trace;
  assert.equal(await have(), 3_000);
  await ok(b, "office", "ach.return", back(b, file, 1, "R01"));
  assert.equal(await have(), 0);
  await ok(b, "boss", "day.close", { day: await dayOf(b) });
  const refusal = await achIn(b, "PPD", [{ code: 26, amount: 3_000, returns: { reason: "R68", trace: original } }]);
  assert.equal(await have(), 3_000);
  await ok(b, "office", "ach.contest", { file: refusal, n: 1, reason: "R73", why: "We sent it the same day." });
  assert.equal(await have(), 0);
  await ok(b, "boss", "day.close", { day: await dayOf(b) });
  assert.match(await out(), new RegExp(`799R73${original}`));
  await clean(b);
});

test("D4: the night and the bank's own books have a branch or the head office, and the branches add up to the whole", async () => {
  const x = await bank("dayfix_br", "bank", "2026-10-29");
  try {
    await ok(x, "office", "branch.add", { name: "Main" });
    await ok(x, "office", "branch.add", { name: "North" });
    await ok(x, "boss", "branch.head", { branch: "BR-02" });
    const one_ = await holder(x, "In Main", 3_000_000), two = await holder(x, "In North", 4_000_000);
    await x.pool.query("update deposit_branch set branch = case deposit when $1 then 'BR-01' else 'BR-02' end", [one_.acct]);
    await ok(x, "boss", "books.journal", { memo: "Rent", lines: [{ account: "5120", amount: 1_000 }, { account: "1005", amount: -1_000 }] });
    for (let i = 0; i < 4; i++) await ok(x, "boss", "day.close", { day: await dayOf(x) });
    const run = async (id: string): Promise<(string | number)[][]> => (await (await import("../src/registry.ts")).AREAS.find((a) => a.id === "cash")!.reports![id]!.run(x.pool, x, "2000-01-01", await dayOf(x))).rows as (string | number)[][];
    const report = await run("books-branch"), sum = new Map<string, number>();
    for (const r of report) sum.set(String(r[2]), (sum.get(String(r[2])) ?? 0) + Number(r[4]));
    const books = await many<{ code: string; total: number }>(x.pool, "select g.code, (case when g.grp in ('asset','cost') then 1 else -1 end * coalesce(sum(a.balance), 0))::bigint total from gl g join acct a on a.gl = g.code group by g.code, g.grp having coalesce(sum(a.balance), 0) <> 0 order by g.code");
    for (const line of books) assert.equal(sum.get(line.code) ?? 0, line.total, `line ${line.code}`);
    assert.ok(!report.some((r) => r[0] === "Whole bank"), "every line belongs to a branch");
    assert.ok(report.some((r) => r[0] === "North" && r[2] === "5120"), "the bank's own books go to the head office");
    assert.ok((await run("branch-money")).every((r) => r[0] !== "Whole bank"));
    await clean(x);
  } finally { await x.pool.end(); }
});

test("A5/C10: a paper check above a signer's limit, or on a together account, waits for a look; a card holder's limit holds", async () => {
  const shop = await holder(b, "Two Sign Shop", 3_000_000, "business");
  await ok(b, "teller", "signer.add", { deposit: shop.acct, name: "Small Signer", limit: 100_000 });
  await ok(b, "teller", "signer.add", { deposit: shop.acct, name: "Big Signer", limit: 1_000_000 });
  const pair = await holder(b, "Act Together", 500_000);
  await together(b, pair.acct);
  const before = await bal(b, shop.acct), beforePair = await bal(b, pair.acct);
  await file(b, "office", ["8001", shop.no, 50_000], ["8002", shop.no, 400_000], ["8003", pair.no, 2_000], ["8004", pair.no, 3_000]);
  assert.equal((await onUs(b, "8001")).state, "paid");
  for (const n of ["8002", "8003", "8004"]) assert.equal((await onUs(b, n)).state, "decision", n);
  assert.equal(await bal(b, shop.acct), before + 50_000); assert.equal(await bal(b, pair.acct), beforePair);
  const id = (await onUs(b, "8002")).id;
  assert.ok((await one<{ doc: number | null }>(b.pool, "select doc from on_us where id = $1", [id]))!.doc, "there is a picture to look at");
  await refused(b, "office", "check.decide", { item: id, pay: true }, /signatures/);
  await ok(b, "office", "check.signatures", { item: id, right: true });
  await ok(b, "office", "check.decide", { item: (await onUs(b, "8003")).id, pay: false, why: "Only one owner signed" });
  await ok(b, "boss", "day.close", { day: await dayOf(b) });
  const left = (await one<{ state: string; reason: string; fee: number }>(b.pool, "select state, reason, fee from on_us where check_no = '8004'"))!;
  assert.deepEqual([left.state, left.fee], ["returned", 0]); assert.match(left.reason, /signatures/i);
  assert.equal(await bal(b, pair.acct), beforePair);

  // A card for the small signer pays up to that signer's limit and no more.
  const who = (await one<{ id: number }>(b.pool, "select id from signer where deposit = $1 and name = 'Small Signer'", [shop.acct]))!.id;
  const c = (await ok<{ card: string }>(b, "teller", "card.issue", { deposit: shop.acct, holder: who })).card;
  await ok(b, "teller", "card.activate", { card: c });
  const pay = (amount: number): Promise<{ yes: boolean; reason?: string }> => ok(b, "teller", "card.pretend", { card: c, kind: "shop", merchant: "Alder Bakery", amount });
  const over = await pay(100_001);
  assert.equal(over.yes, false); assert.match(over.reason ?? "", /holder of this card/);
  assert.equal((await pay(100_000 - 1)).yes, true);
  await clean(b);
});

test("E7: a business sends its check list online, by a member with that right, and staff see it", async () => {
  const h = await holder(d, "Online List", 500_000, "business"), person = await holder(d, "Just A Person", 500_000);
  const owner = await online(h.id, "owner", h.acct), may = await online(h.id, "member", h.acct, 0), mayNot = await online(h.id, "member", h.acct, 0);
  await d.pool.query('update online_right set may_pay = false where "user" = $1', [`U-${String(100 + n).padStart(5, "0")}`]);
  const send = async (cookie: string, account: string, items: object[]): Promise<{ statusCode: number; body: string; json: () => any }> => {
    const key = randomUUID(), input = { account, items }, r = await post(cookie, "my/do/check.list", { key, input });
    if (r.statusCode !== 403 || !r.json().again) return r;
    return post(cookie, "my/do/check.list", { key, input, code: /\d{6}/.exec(r.json().phone)![0] });
  };
  const items = [{ number: "900", amount: 1_234, payee: "Someone" }];
  assert.notEqual((await send(mayNot, h.acct, items)).statusCode, 200);
  assert.notEqual((await send(owner, person.acct, items)).statusCode, 200, "not their account");
  for (const who of [owner, may]) { const r = await send(who, h.acct, items); assert.equal(r.statusCode, 200, r.body); assert.match(r.body, /list of 1 checks/); }
  const rows = await many<{ sent_by: string; n: number }>(d.pool, "select sent_by, jsonb_array_length(items) n from check_match where deposit = $1", [h.acct]);
  assert.deepEqual(rows, [{ sent_by: "P", n: 1 }, { sent_by: "P", n: 1 }]);
  const token = randomUUID();
  await d.pool.query("insert into session (token_hash, staff, expires) values ($1, 'office', now() + interval '5 minutes')", [sha256(token)]);
  const seen = await app.inject({ method: "GET", url: "/api/dayfix2/checks-match", headers: { cookie: `cb_dayfix2=${token}` } });
  assert.ok(seen.json().lists.some((l: any) => l.deposit === h.acct && l.sent_by === "P"), seen.body);
  // The list counts: a check that is not on it waits for the business.
  await file(d, "office", ["900", h.no, 1_234], ["901", h.no, 2_000]);
  assert.equal((await onUs(d, "900")).state, "paid"); assert.equal((await onUs(d, "901")).state, "match");
});

/** Closes days until something is true: files do not go out on every day. */
const closeUntil = async (x: Bank, done: () => Promise<boolean>): Promise<void> => {
  for (let i = 0; i < 15; i++) { await ok(x, "boss", "day.close", { day: await dayOf(x) }); if (await done()) return; }
  assert.fail("it did not happen in 15 days");
};
const returnsFiles = async (x: Bank): Promise<string> => (await many<{ content: string }>(x.pool, "select content from ach_file where way = 'returns'")).map((f) => f.content).join("");
const openTasks = async (x: Bank, about: string): Promise<string> => (await many<{ text: string }>(x.pool, "select text from task where area = 'checks' and about = $1 and done is null", [about])).map((t) => t.text).join(" ");
const left = async (x: Bank, id: number): Promise<{ state: string; reason: string; fee: number; doc: number | null }> => (await one(x.pool, "select state, reason, fee, doc from on_us where id = $1", [id]))!;
const feesOf = async (x: Bank, checkNo: string): Promise<number> => (await one<{ n: number }>(x.pool, "select count(*)::int n from entry where memo like $1", [`%Check ${checkNo} came back unpaid%`]))!.n;

test("review 1: a full copy of a bank with a named card holder loads", async () => {
  const x = await bank("dayfix_copy", "bank", "2026-10-01");
  try {
    const shop = await holder(x, "Copy Shop", 100_000, "business");
    await ok(x, "teller", "signer.add", { deposit: shop.acct, name: "Named Holder", limit: 50_000 });
    await card(x, shop.acct);
    assert.ok((await one<{ holder: number | null }>(x.pool, "select holder from card"))!.holder, "the card has a holder");
    const text = (await Array.fromAsync(exportAll(x.pool))).join("");
    const pool = await createDatabase("test_dayfix_copy", true);
    try {
      await importAll(pool, Readable.from([Buffer.from(text)]));
      assert.deepEqual(await many(pool, "select holder from card"), await many(x.pool, "select holder from card"));
    } finally { await pool.end(); }
  } finally { await x.pool.end(); }
});

test("review 2/3: a yes on a check that needs a look says so, staff see it, and it is not stored as an overdraft", async () => {
  const m = await mismatch("20001", 500_000, 30_000);
  await together(d, m.acct);
  await file(d, "office", ["20002", await acctNo(d, m.acct), 20_000]);
  const o = await onUs(d, "20002"), owner = await online(m.id, "owner", m.acct);
  const r = await say(owner, o.id, true);
  assert.equal(r.statusCode, 200, r.body); assert.match(r.body, /signatures/); assert.doesNotMatch(r.body, /not enough money/);
  const seen = (await get(owner, "my/checks")).json() as { waiting: { check_no: string; why: string }[] };
  assert.ok(seen.waiting.some((w) => w.check_no === "20002" && w.why === "sign"));
  assert.match(await openTasks(d, `look-${o.id}`), /signatures/);
  await ok(d, "office", "check.signatures", { item: o.id, right: true });
  assert.deepEqual([(await left(d, o.id)).state, (await left(d, o.id)).reason], ["paid", "Paid after the signatures were checked"]);
  assert.equal(await openTasks(d, `look-${o.id}`), "");
});

test("review 4: a short check that also needs a look is looked at first, then goes the normal way for money, with its fee", async () => {
  const h = await holder(b, "Short Pair", 1_000);
  await together(b, h.acct);
  await file(b, "office", ["21001", h.no, 900_000], ["21002", h.no, 800_000], ["21003", h.no, 700_000]);
  // Its own account, so that the fees above do not leave it short.
  const rich = await holder(b, "Full Pair", 1_000);
  await together(b, rich.acct);
  await file(b, "office", ["21004", rich.no, 500]);
  const [looked, nobody, wrong_, fine] = [await onUs(b, "21001"), await onUs(b, "21002"), await onUs(b, "21003"), await onUs(b, "21004")];
  assert.match(looked.reason, /signatures.*not enough money/);
  assert.ok((await left(b, looked.id)).doc, "a short check that needs a look has a picture");
  await refused(b, "office", "check.decide", { item: looked.id, pay: true }, /signatures/);
  await ok(b, "office", "check.signatures", { item: looked.id, right: true });
  assert.deepEqual([(await left(b, looked.id)).state, (await left(b, looked.id)).reason], ["decision", "Not enough money"]);
  assert.match(await openTasks(b, `on_us-${looked.id}`), /not enough money/);
  // Signatures not right: it goes back for the signature, and the account owner pays no fee.
  await ok(b, "office", "check.signatures", { item: wrong_.id, right: false });
  assert.deepEqual([(await left(b, wrong_.id)).state, (await left(b, wrong_.id)).fee], ["returned", 0]);
  assert.match((await left(b, wrong_.id)).reason, /signatures/i);
  assert.equal(await feesOf(b, "21003"), 0);
  await ok(b, "boss", "day.close", { day: await dayOf(b) });
  for (const id of [looked.id, nobody.id]) assert.equal((await left(b, id)).reason, "Not enough money");
  assert.equal(await feesOf(b, "21002"), 1, "short of money is charged the normal way");
  assert.ok((await left(b, nobody.id)).fee > 0);
  assert.match((await left(b, fine.id)).reason, /not checked and accepted in time/);
  assert.equal(await feesOf(b, "21004"), 0, "no charge for the bank's own delay");
});

test("review 11 and the bank's setting: nobody looked in time, a standing choice to pay, and the reason that is stored", async () => {
  const m = await mismatch("22000", 500_000, 100);
  await together(d, m.acct);
  await ok(d, "teller", "match.choice", { deposit: m.acct, choice: "pay" });
  const no = await acctNo(d, m.acct);
  await file(d, "office", ["22001", no, 10_000]);
  const a = await onUs(d, "22001");
  assert.ok((await left(d, a.id)).doc, "a check on the business list question has a picture too");
  assert.match(await openTasks(d, `on_us-${a.id}`), /signatures must be looked at/);
  assert.match(await openTasks(d, `look-${a.id}`), /signatures/);
  await ok(d, "boss", "day.close", { day: await dayOf(d) });
  assert.deepEqual([(await left(d, a.id)).state, (await left(d, a.id)).fee], ["returned", 0]);
  assert.match((await left(d, a.id)).reason, /not checked and accepted in time/);
  await ok(d, "boss", "check.setting", { unseen: "pay" });
  try {
    await file(d, "office", ["22002", no, 20_000]);
    const p = await onUs(d, "22002"), had = await bal(d, m.acct);
    await ok(d, "boss", "day.close", { day: await dayOf(d) });
    assert.equal((await left(d, p.id)).state, "paid");
    assert.equal(await bal(d, m.acct), had + 20_000);
  } finally { await ok(d, "boss", "check.setting", { unseen: "return" }); }
  // A limit that is raised after the check started to wait does not turn the wait into "not enough money".
  const shop = await holder(b, "Limit Raised", 500_000, "business");
  await ok(b, "teller", "signer.add", { deposit: shop.acct, name: "Low", limit: 1_000 });
  await file(b, "office", ["22003", shop.no, 5_000]);
  await ok(b, "teller", "signer.add", { deposit: shop.acct, name: "High", limit: 900_000 });
  await ok(b, "boss", "day.close", { day: await dayOf(b) });
  assert.match((await onUs(b, "22003")).reason, /signatures/i);
});

test("review 12: an own check into the same account pays no fee when nobody looked at its signatures", async () => {
  const h = await holder(b, "Same Both Sides", 500_000);
  await together(b, h.acct);
  await ok(b, "teller", "check.in", { deposit: h.acct, amount: 2_000, kind: "own", account: h.no, number: "23001" });
  for (let i = 0; i < 3; i++) await ok(b, "boss", "day.close", { day: await dayOf(b) });
  assert.equal((await onUs(b, "23001")).state, "returned");
  assert.equal((await one<{ fee: number }>(b.pool, "select fee from check_item where deposit = $1", [h.acct]))!.fee, 0);
  assert.equal(await feesOf(b, "23001"), 0);
});

test("review 12: R23 has no limit of two days", async () => {
  const h = await holder(b, "Refuses Money", 100_000);
  const got = await achIn(b, "PPD", [{ code: 22, account: h.no, amount: 700 }]);
  for (let i = 0; i < 6; i++) await ok(b, "boss", "day.close", { day: await dayOf(b) });
  await ok(b, "office", "ach.return", back(b, got, 1, "R23"));
});

test("review 5/6: a check list is read right or the line is named", async () => {
  const at = new URL("../../web/src/api.ts", import.meta.url).href;
  const { checkList } = await import(at) as { checkList: (t: string) => { items?: { number: string; amount: number; payee: string }[]; bad?: string } };
  assert.deepEqual(checkList('5001, "1,250.00", Alder\n5002 | 1,250.00 | Alder, Inc\n5003,12,Alder').items, [
    { number: "5001", amount: 125_000, payee: "Alder" }, { number: "5002", amount: 125_000, payee: "Alder, Inc" }, { number: "5003", amount: 1_200, payee: "Alder" }]);
  for (const line of ["5001, 1,250.00, Alder", "5001, 12.00,", "5001 | 12,50 | Alder", "5001 | | Alder", "5001, abc, Alder"]) assert.match(checkList(`1, 2.00, Good\n${line}`).bad ?? "", /line 2/, line);
});

test("review 7: a second copy of a return, which is parked, can be refused from the list", async () => {
  const h = await holder(b, "Second Copy", 500_000);
  const sent = (await ok<{ transfer: number }>(b, "teller", "transfer.send", { deposit: h.acct, name: "Bo", routing: FAR, account: "5550001", type: "checking", amount: 4_000 })).transfer;
  await ok(b, "boss", "day.close", { day: await dayOf(b) });
  const t = (await one<{ trace: string }>(b.pool, "select trace from transfer where id = $1", [sent]))!.trace;
  await achIn(b, "PPD", [{ code: 21, amount: 4_000, returns: { reason: "R03", trace: t } }]);
  const had = await bal(b, h.acct), again = await achIn(b, "PPD", [{ code: 21, amount: 4_000, returns: { reason: "R03", trace: t } }]);
  assert.ok((await one<{ wait_item: string | null }>(b.pool, "select wait_item from ach_item where file = $1 and n = 1", [again]))!.wait_item, "parked");
  await ok(b, "office", "ach.dishonor", { file: again, n: 1, reason: "R67", why: "We have this return already." });
  assert.equal((await one<{ wait_item: string | null }>(b.pool, "select wait_item from ach_item where file = $1 and n = 1", [again]))!.wait_item, null);
  assert.equal(await bal(b, h.acct), had, "the customer's account is not touched");
  await closeUntil(b, async () => new RegExp(`799R67${t}`).test(await returnsFiles(b)));
});

test("review 8: a contested return on a collection ends its wait, so the money is not held back twice", async () => {
  const h = await holder(b, "Collects", 100_000);
  const p = (await ok<{ permission: number }>(b, "teller", "pull.add", { deposit: h.acct, name: "Far Me", routing: FAR, account: "7770001", type: "checking", purpose: "deposit", dayLimit: 1_000_000, consentWay: "paper", consent: "Signed form on file" })).permission;
  const close = async (): Promise<unknown> => ok(b, "boss", "day.close", { day: await dayOf(b) });
  await closeUntil(b, async () => { const a = (await one<{ ready_on: string | null }>(b.pool, "select ready_on from ach_auth where id = $1", [p]))!; return !!a.ready_on && a.ready_on <= await dayOf(b); });
  const pull = (await ok<{ pull: number }>(b, "teller", "pull.take", { permission: p, amount: 30_000 })).pull;
  await close();
  const row = async (): Promise<{ status: string; trace: string; effective: string; hold: number | null }> => (await one(b.pool, "select status, trace, effective, hold from ach_pull where id = $1", [pull]))!;
  const theirs = await achIn(b, "PPD", [{ code: 26, amount: 30_000, returns: { reason: "R01", trace: (await row()).trace } }]);
  assert.equal((await row()).status, "returned");
  await ok(b, "office", "ach.dishonor", { file: theirs, n: 1, reason: "R68", why: "It came after two banking days." });
  await close();
  while ((await row()).status !== "settled") await close();
  await achIn(b, "PPD", [{ code: 26, amount: 30_000, returns: { reason: "R73", trace: (await row()).trace } }]);
  assert.equal((await row()).status, "returned");
  const held = await one<{ until: string }>(b.pool, "select until from hold where id = $1", [(await row()).hold]);
  assert.ok(held && held.until <= await dayOf(b), "the wait ended");
});

test("review 9: a card payment that was approved is booked, also when a lower limit came in between", async () => {
  const shop = await holder(b, "Card Before Limit", 500_000, "business");
  const c = await card(b, shop.acct);
  const yes = await ok<{ yes: boolean; auth: number }>(b, "teller", "card.pretend", { card: c, kind: "shop", merchant: "Alder Bakery", amount: 80_000, hold: true });
  assert.equal(yes.yes, true);
  await ok(b, "teller", "signer.add", { deposit: shop.acct, name: "Later", limit: 10_000 });
  await refused(b, "office", "card.final", { auth: yes.auth, final: 90_000 }, /holder of this card/);
  await ok(b, "office", "card.final", { auth: yes.auth, final: 80_000 });
});

test("review 10: a waiting entry sent back keeps the written request", async () => {
  // An entry with a wrong routing number is parked for a person.
  const day = await dayOf(b), text = writeAch({ to: b.cfg.routing, from: FAR, toName: "T", fromName: "F", day, modifier: "A", batches: [{ company: "Pay Co", companyId: "1", kind: "PPD", what: "PAY", effective: day, odfi: F8, entries: [{ code: 27, routing: b.cfg.routing, account: "1", amount: 1_500, id: "x", name: "PAYEE", trace: F8 + String(++trace).padStart(7, "0") }] }] });
  const wrongRouting = `${b.cfg.routing.slice(0, 8)}${(Number(b.cfg.routing[8]) + 1) % 10}`;
  const content = text.split("\n").map((l) => (l.startsWith("6") ? l.slice(0, 3) + wrongRouting + l.slice(12) : l)).join("\n");
  const gone = (await ok<{ file: number }>(b, "office", "ach.receive", { content })).file;
  await ok(b, "office", "ach.wait-return", { file: gone, n: 1, reason: "R06", request: ASKED });
  assert.ok((await one<{ statement: number | null }>(b.pool, "select statement from ach_back where file = $1 and n = 1", [gone]))!.statement);
});

test("review 12: refusing a return: the last day, R77, a second person for large money, and the overdraft line", async () => {
  const h = await holder(b, "Big Refusal", 9_000_000);
  const sent = (await ok<{ transfer: number }>(b, "teller", "transfer.send", { deposit: h.acct, name: "Bo", routing: FAR, account: "5550001", type: "checking", amount: b.cfg.tellerLimit + 100 })).transfer;
  await ok(b, "boss", "day.close", { day: await dayOf(b) });
  const t = (await one<{ trace: string }>(b.pool, "select trace from transfer where id = $1", [sent]))!.trace;
  const theirs = await achIn(b, "PPD", [{ code: 21, amount: b.cfg.tellerLimit + 100, returns: { reason: "R03", trace: t } }]);
  const came = await dayOf(b);
  for (let i = 0; await dayOf(b) < addBusinessDays(came, 5); i++) await ok(b, "boss", "day.close", { day: await dayOf(b) });
  const o = await act(b, "office", "ach.dishonor", { file: theirs, n: 1, reason: "R68", why: "It came after two banking days." });
  assert.equal(o.status, "waiting", o.error ?? o.why ?? "");
  assert.equal((await answer(b, "boss2", o.key)).status, "done");
  // R77 answers only a refusal with code R62.
  const file = await achIn(b, "PPD", [{ account: h.no, amount: 3_000 }]), mine = (await one<{ trace: string }>(b.pool, "select trace from ach_item where file = $1 and n = 1", [file]))!.trace;
  await ok(b, "office", "ach.return", back(b, file, 1, "R01"));
  await ok(b, "boss", "day.close", { day: await dayOf(b) });
  const refusal = await achIn(b, "PPD", [{ code: 26, amount: 3_000, returns: { reason: "R68", trace: mine } }]);
  await refused(b, "office", "ach.contest", { file: refusal, n: 1, reason: "R77", why: "We do not accept it." }, /R62/);
});

test("review 12: a transfer paid from an overdraft line is paid from it again when its return is refused", async () => {
  const who = await customer(b, "Line Draft", "person", { taxId: "900818181" }), acct = await open(b, who, "checking", 10_000);
  const od = (await ok<{ line: string }>(b, "lender", "line.ask", { customer: who, kind: "overdraft", purpose: "Cover", limit: 300_000, rate: "14", months: 24, deposit: acct })).line;
  await ok(b, "boss", "line.decide", { line: od, yes: true });
  await papersDone(b, od);
  const day = await dayOf(b);
  const r = (await ok<{ repeat: number }>(b, "teller", "repeat.add", { deposit: acct, name: "Bo", routing: FAR, account: "5550001", type: "checking", amount: 50_000, every: "month", first: day, consentWay: "online", consent: "Confirmed online" })).repeat;
  await ok(b, "boss", "day.close", { day });
  const t = (await one<{ trace: string; from_line: number }>(b.pool, "select trace, from_line from transfer where source = 'repeat' and ref = $1", [r]))!;
  assert.ok(t.from_line > 0, "the line paid a part");
  const paid = await bal(b, acct), drawn = await bal(b, od);
  const theirs = await achIn(b, "PPD", [{ code: 21, amount: 50_000, returns: { reason: "R03", trace: t.trace } }]);
  await ok(b, "office", "ach.dishonor", { file: theirs, n: 1, reason: "R68", why: "It came after two banking days." });
  assert.equal(await bal(b, acct), paid);
  const after = await bal(b, od);
  assert.ok(after >= drawn && after < drawn + 100, `the line pays it again, ${after} and ${drawn}`); // a day of interest was paid in between
});
