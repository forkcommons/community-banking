import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";
import { GL, routing } from "@cb/engine";
import type { FastifyInstance } from "fastify";
import { many, one } from "../src/db.ts";
import type { Bank } from "../src/db.ts";
import { greedyCounts } from "../src/areas/cash/helpers.ts";
import { sha256 } from "../src/secrets.ts";
import { buildServer } from "../src/server.ts";
import { act, answer, bal, bank, clean, customer, dayOf, ok, open, refused } from "./helpers.ts";

let b: Bank, d: Bank, app: FastifyInstance;
let annAcct = "", benAcct = "", ann = "", ben = "";
const FAR = routing("99000099"), PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const HOST = { host: "bank.test", origin: "http://bank.test" };
const acctNo = async (x: Bank, id: string): Promise<string> => (await one<{ number: string }>(x.pool, "select number from deposit where id = $1", [id]))!.number;
const session = async (user: string): Promise<string> => { const t = randomUUID(); await d.pool.query(`insert into online_session (token_hash, "user", expires) values ($1, $2, now() + interval '10 minutes')`, [sha256(t), user]); return `cbmy_dayfix2=${t}`; };
const get = (cookie: string, url: string): Promise<{ statusCode: number; body: string; json: () => any }> => app.inject({ method: "GET", url: `/api/dayfix2/${url}`, headers: { ...HOST, cookie } }) as never;
const post = (cookie: string, url: string, payload: object): Promise<{ statusCode: number; body: string; json: () => any }> => app.inject({ method: "POST", url: `/api/dayfix2/${url}`, payload, headers: { ...HOST, cookie }, remoteAddress: "10.9.9.9" }) as never;

before(async () => {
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
