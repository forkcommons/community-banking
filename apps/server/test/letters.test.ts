import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { after, before, test } from "node:test";
import { addBusinessDays, addDays, GL, routing } from "@cb/engine";
import { many, one, tx } from "../src/db.ts";
import type { Bank } from "../src/db.ts";
import { post } from "../src/ledger.ts";
import { sha256 } from "../src/secrets.ts";
import { buildServer } from "../src/server.ts";
import { page } from "../src/areas/letters/core.ts";
import lettersArea, { openCase } from "../src/areas/letters.ts";
import { makeStatements } from "../src/areas/letters/statements.ts";
import type { Facts } from "../src/areas/letters/statements.ts";
import { yearlyPrivacy } from "../src/areas/letters/papers.ts";
import { complaintReport } from "../src/areas/letters/complaints.ts";
import { amounts, irisFile } from "../src/areas/letters/tax.ts";
import { act, answer, bal, bank, clean, customer, dayOf, loan, ok, open, refused, until } from "./helpers.ts";

let b: Bank, ann = "", chk = "", sav = "", es = "", essav = "", none = "", nosav = "", home = "", bad = "";
const FAR = "990000990";
const transfer = async (from: string, amount: number): Promise<number> => (await ok<{ entry: number }>(b, "teller", "transfer.send", { deposit: from, name: "Shop", routing: routing(FAR.slice(0, 8)), account: "123456", type: "checking", amount })).entry;
const count = async (sql: string, args: unknown[] = []): Promise<number> => (await one<{ n: number }>(b.pool, sql, args))!.n;
const statements = (deposit: string): Promise<{ id: number; facts: Facts }[]> => many(b.pool, "select s.id, s.facts from statement s join statement_account a on a.statement = s.id where a.deposit = $1 order by s.id", [deposit]);
const letterOf = async (customerId: string, kind: string): Promise<{ id: number; title: string; body: string }> => (await one(b.pool, "select id, title, body from letter where customer = $1 and kind = $2 order by id desc limit 1", [customerId, kind]))!;
const caseRow = async (id: string): Promise<Record<string, never>> => (await one(b.pool, "select * from dispute where id = $1", [id]))!;

before(async () => {
  b = await bank("letters", "bank", "2026-10-01");
  ann = await customer(b, "Ann Lee", "person", { taxId: "900112222", address: "4 Mesa Street, Vista Verde, CO 80000" });
  chk = await open(b, ann, "checking", 1_000_000); sav = await open(b, ann, "savings", 1_000_000);
  es = await customer(b, "Luz Mora", "person", { taxId: "900113333" });
  await ok(b, "teller", "letter.prefs", { customer: es, language: "es", large: true }); essav = await open(b, es, "savings", 1_000_000);
  none = await customer(b, "No Number", "person"); nosav = await open(b, none, "savings", 1_000_000);
  home = await loan(b, ann, { purpose: "Home" }); await ok(b, "lender", "loan.fund", { loan: home, to: "cash" });
  bad = await loan(b, es, { purpose: "Personal", amount: 200_000 }); await ok(b, "lender", "loan.fund", { loan: bad, to: "cash" });
});
after(async () => { await clean(b); await b.pool.end(); });

test("opening papers are made from the settings of the account, in the customer's language", async () => {
  const kinds = (await many<{ kind: string }>(b.pool, "select kind from letter where customer = $1 and kind like 'paper-%' order by id", [ann])).map((r) => r.kind);
  assert.deepEqual(kinds, ["paper-rates", "paper-funds", "paper-electronic", "paper-privacy", "paper-rates"]);
  assert.match((await letterOf(ann, "paper-rates")).body, /Interest rate: 3\.65%\. Annual percentage yield \(APY\): 3\.7\d%/);
  assert.match((await letterOf(ann, "paper-funds")).body, /first \$275\.00/);
  assert.match((await letterOf(ann, "paper-electronic")).body, /at most \$50\.00.*up to \$500\.00/s);
  assert.match((await letterOf(ann, "paper-electronic")).body, /payments that go again and again by themselves/);
  assert.match((await letterOf(ann, "paper-electronic")).body, /three business days before/);
  assert.match((await letterOf(ann, "paper-electronic")).body, /confirm in writing within 14 days/);
  assert.match((await letterOf(es, "paper-electronic")).body, /tres días hábiles antes/);
  assert.match((await letterOf(ann, "paper-funds")).body, /more than \$6,725\.00/);
  assert.match((await letterOf(ann, "paper-privacy")).body, /\| For our everyday business purposes[^|]*\| Yes \| No \|/);
  const paper = await letterOf(es, "paper-funds"), p = (await page(b.pool, b, paper.id))!;
  assert.equal(p.title, "Cuándo puede usar su dinero"); assert.equal(p.lang, "es"); assert.equal(p.large, true); assert.match(p.opening, /^Estimado\/a Luz Mora:/); assert.match(paper.body, /no ha sido revisada/);
});

test("sending keeps proof, a new wording does not change what went out, and a second send is a new letter", async () => {
  const first = await letterOf(ann, "paper-funds"), waiting = await letterOf(ann, "paper-electronic");
  await ok(b, "teller", "letter.send", { letter: first.id, way: "window" });
  await refused(b, "teller", "letter.send", { letter: first.id, way: "mail" }, /went out already/);
  const before = (await page(b.pool, b, first.id))!; assert.match(before.sha256!, /^[0-9a-f]{64}$/); assert.equal(before.opening, "Dear Ann Lee,");
  assert.match(before.closing, /303-555-0100/);
  const facts = (await one<{ opening: string; closing: string }>(b.pool, "select facts->>'opening' opening, facts->>'closing' closing from letter_proof where letter = $1", [first.id]))!;
  assert.match(facts.opening, /^Dear Ann Lee,$/); assert.match(facts.closing, /303-555-0100/);
  await ok(b, "boss", "letter.settings", { phone: "303-555-0199", address: "9 Test Road, Vista Verde, CO 80000" });
  assert.deepEqual((await page(b.pool, b, first.id))!, before, "a sent letter keeps the phone and address that went out");
  await ok(b, "boss", "letter.settings", { phone: "303-555-0100", address: "1 Main Street, Vista Verde, CO 80000" });
  assert.equal((await act(b, "teller", "letter.template", { kind: "*", opening: "Hello {name},", closing: "{bank}" }).catch((e: Error) => e.message)), "Your job does not include this.");
  const o = await act(b, "boss", "letter.template", { kind: "*", opening: "Hello {name},", closing: "From {bank}, {phone}" });
  assert.equal(o.status, "waiting", "new wording needs a second person");
  await ok(b, "boss", "letter.template", { kind: "paper-electronic", opening: "Good day {name},", closing: "{bank}" });
  assert.equal((await page(b.pool, b, first.id))!.opening, "Dear Ann Lee,");
  assert.equal((await page(b.pool, b, waiting.id))!.opening, "Good day Ann Lee,");
  const again = await ok<{ letter: number }>(b, "teller", "letter.again", { letter: first.id });
  assert.notEqual(again.letter, first.id);
  await ok(b, "office", "letter.send-all", { way: "mail" });
  assert.equal(await count("select count(*) n from letter where sent is null"), 0);
});

test("a month with a transfer gets a statement; other accounts wait for the end of the quarter", async () => {
  await until(b, "2026-10-05"); await transfer(chk, 100_000);
  await until(b, "2026-11-01");
  const [s] = await statements(chk), a = s!.facts.accounts[0]!;
  assert.equal((await statements(sav)).length, 0);
  assert.equal(s!.facts.from, "2026-10-01"); assert.equal(s!.facts.to, "2026-10-31"); assert.equal(s!.facts.days, 31);
  assert.deepEqual([a.opening, a.closing, a.lines.length, a.average], [0, 900_000, 2, Math.round((1_000_000 * 31 - 100_000 * 27) / 31)]);
  assert.equal(s!.facts.bank, "Test letters"); assert.ok(s!.facts.address && s!.facts.phone);
  await assert.rejects(b.pool.query("update statement set facts = '{}' where id = $1", [s!.id]), /cannot be changed/);
  await ok(b, "teller", "statement.send", { statement: s!.id, way: "mail" });
});

test("fees and the totals of overdraft and returned item fees, for the statement and the year", async () => {
  const d = (await dayOf(b));
  await tx(b.pool, async (q) => {
    const c = { q, bank: b, day: d, staff: "system", command: null };
    for (const [memo, amount] of [["Overdraft fee: card payment", 2_500], ["Returned item fee for check 12", 1_500], ["Monthly fee: November", 500]] as const) await post(c, { kind: "fee", memo, customer: ann, forced: true }, [[chk, amount], [GL.inAccountFees, -amount]]);
  });
  const made = await tx(b.pool, (q) => makeStatements({ q, bank: b, day: d, staff: "system", command: null }, d, chk));
  const a = (await statements(chk)).find((s) => s.id === made[0])!.facts.accounts[0]!;
  assert.deepEqual(a.fees, [{ name: "Overdraft fee", amount: 2_500 }, { name: "Returned item fee", amount: 1_500 }, { name: "Monthly fee", amount: 500 }]);
  assert.deepEqual([a.overdraft, a.returned], [{ period: 2_500, year: 2_500 }, { period: 1_500, year: 1_500 }]);
});

test("quarter end: interest and the yield earned, and one statement for all accounts when the customer asked", async () => {
  await ok(b, "teller", "letter.prefs", { customer: es, language: "es", combined: true });
  const second = await open(b, es, "checking", 200_000);
  await until(b, "2027-01-01");
  const [s] = await statements(sav), a = s!.facts.accounts[0]!;
  // 31.00 for October, 30.09 for November, 31.19 for December, at 3.65% on $10,000.
  assert.deepEqual([s!.facts.from, s!.facts.to, s!.facts.days, a.interest, a.closing], ["2026-10-01", "2026-12-31", 92, 9_228, 1_009_228]);
  assert.equal(a.average, Math.round((1_000_000 * 30 + 1_003_100 * 30 + 1_006_109 * 31 + 1_009_228) / 92));
  assert.equal(a.apy, (100 * ((1 + a.interest / a.average) ** (365 / 92) - 1)).toFixed(2));
  const both = await statements(second);
  assert.equal(both.length, 1); assert.deepEqual(both[0]!.facts.accounts.map((x) => x.id), [essav, second]); assert.equal(both[0]!.facts.lang, "es");
  await ok(b, "teller", "statement.send", { statement: s!.id, way: "mail" });
  await refused(b, "teller", "statement.send", { statement: s!.id, way: "mail" }, /went out already/);
});

test("without a tax number 24% of each interest payment is held, after a letter, and paid to the IRS", async () => {
  assert.equal((await letterOf(none, "tax-number")).title, "We need your tax number");
  const rows = await many<{ interest: number; tax: number }>(b.pool, "select interest, tax from backup_tax where customer = $1 order by day", [none]);
  assert.deepEqual(rows[0], { interest: 3_100, tax: 744 }); assert.equal(rows.length, 3);
  const taken = rows.reduce((t, r) => t + r.tax, 0);
  assert.equal(-(await bal(b, nosav)), 1_000_000 + rows.reduce((t, r) => t + r.interest, 0) - taken);
  assert.equal(await bal(b, GL.taxHeld), -taken);
  await clean(b);
  await ok(b, "office", "held-tax.pay", {});
  assert.equal(await bal(b, GL.taxHeld), 0);
  await refused(b, "office", "tax.cure", { customer: none, how: "w9" }, /Type the tax number/);
  await ok(b, "office", "tax.cure", { customer: none, how: "w9", taxId: "900445555" });
  assert.equal((await one<{ input: { taxId: string } }>(b.pool, "select input from command where type = 'tax.cure' and status = 'done'"))!.input.taxId, "(ends in 5555)");
});

test("IRS notices: the first letter, a later year is second and a same-year notice is disregarded", async () => {
  const day = await dayOf(b);
  const one1 = await ok<{ notice: string; starts: string }>(b, "office", "tax.b-notice", { customer: ann, noticeDay: "2026-12-30" });
  assert.deepEqual([one1.notice, one1.starts], ["first", addBusinessDays("2026-12-30", 30)]);
  await ok(b, "office", "tax.cure", { customer: ann, how: "w9" });
  const two = await ok<{ notice: string }>(b, "office", "tax.b-notice", { customer: ann, noticeDay: day });
  assert.equal(two.notice, "second"); assert.match((await letterOf(ann, "b-notice-second")).body, /147C/);
  await refused(b, "office", "tax.cure", { customer: ann, how: "w9" }, /W-9 is not enough/);
  await ok(b, "office", "tax.cure", { customer: ann, how: "ssa" });
});

test("this is wrong: 10 business days and 45 days, money back for now, and taken back only after the notice", async () => {
  const paid = await transfer(chk, 80_000);
  const day = await dayOf(b), start = await bal(b, chk);
  const { case: id } = await ok<{ case: string }>(b, "teller", "dispute.open", { deposit: chk, entry: paid, amount: 80_000, happened: day, what: "Not me", unauthorized: true, device: true, learned: addDays(day, -8) });
  let c = await caseRow(id);
  assert.deepEqual([c["decide_by"], c["long_by"], c["max_loss"], c["new_account"]], [addBusinessDays(day, 10), addDays(day, 45), 50_000, false]);
  await refused(b, "office", "dispute.credit", { case: id, withhold: 5_001 }, /at most \$50\.00/);
  await ok(b, "office", "dispute.credit", { case: id, withhold: 5_000 });
  assert.equal(await bal(b, chk), start - 75_000); assert.equal(await bal(b, GL.owedToUs), 75_000);
  assert.equal(await count("select count(*) n from task where area = 'letters' and due = $1 and done is null", [addBusinessDays(day, 2)]), 1);
  await refused(b, "office", "dispute.credit", { case: id }, /only once/);
  await ok(b, "office", "dispute.decide", { case: id, result: "wrong", why: "The customer used the code." });
  c = await caseRow(id); assert.equal(c["take_on"], null, "no notice yet, so no take-back day");
  assert.equal(await bal(b, chk), start - 75_000);
  const result = await letterOf(ann, "dispute-result");
  assert.match(result.body, /five business days after we send this letter/);
  const five = addBusinessDays(day, 5);
  await until(b, five);
  assert.equal(await bal(b, GL.owedToUs), 75_000, "no notice sent means no take-back");
  const sentDay = await dayOf(b);
  await ok(b, "teller", "letter.send", { letter: result.id, way: "mail" });
  const takeOn = addBusinessDays(sentDay, 5);
  c = await caseRow(id); assert.equal(c["take_on"], takeOn);
  assert.match((await letterOf(ann, "dispute-result")).body, new RegExp(`take \\$750\\.00 back from account .* on ${takeOn}`));
  await until(b, takeOn); assert.equal(await bal(b, GL.owedToUs), 75_000);
  await until(b, addDays(takeOn, 1)); assert.equal(await bal(b, GL.owedToUs), 0); assert.equal(await bal(b, chk), start);
  await clean(b);
});

test("this is wrong: the customer is right, and a quick report loses at most $50", async () => {
  const paid = await transfer(chk, 30_000);
  const day = await dayOf(b), start = await bal(b, chk);
  const { case: id } = await ok<{ case: string }>(b, "teller", "dispute.open", { deposit: chk, entry: paid, amount: 30_000, happened: day, what: "Not me", unauthorized: true, device: true, learned: day });
  assert.equal((await caseRow(id))["max_loss"], 5_000);
  await ok(b, "office", "dispute.credit", { case: id });
  assert.equal(await bal(b, chk), start - 30_000);
  await ok(b, "office", "dispute.decide", { case: id, result: "right", why: "Our error." });
  assert.equal(await bal(b, chk), start - 30_000, "the extra $50 waits for the notice and five business days");
  assert.equal(await bal(b, GL.owedToUs), 5_000);
  const result = await letterOf(ann, "dispute-result");
  assert.match(result.body, /take it back from account .* five business days after we send this letter/);
  await ok(b, "teller", "letter.send", { letter: result.id, way: "mail" });
  const takeOn = addBusinessDays(day, 5);
  assert.equal((await caseRow(id))["take_on"], takeOn);
  await until(b, addDays(takeOn, 1));
  assert.equal(await bal(b, chk), start - 25_000, "the customer keeps all but $50"); assert.equal(await bal(b, GL.owedToUs), 0);
  await refused(b, "office", "dispute.decide", { case: id, result: "right", why: "Again." }, /decided already/);
});

test("this is wrong: new accounts get 20 and 90 days, late reports cost more, card cases are only listed", async () => {
  const day = await dayOf(b), fresh = await open(b, es, "checking", 500_000);
  const youngPaid = await transfer(fresh, 10_000);
  const { case: young } = await ok<{ case: string }>(b, "teller", "dispute.open", { deposit: fresh, entry: youngPaid, amount: 10_000, happened: day, what: "Wrong amount" });
  const y = await caseRow(young);
  assert.deepEqual([y["decide_by"], y["long_by"], y["max_loss"]], [addBusinessDays(day, 20), addDays(day, 90), 0]);
  // The October statement showed the first payment. A payment after those 60 days is the customer's loss.
  const latePaid = await transfer(chk, 9_000);
  const { case: late } = await ok<{ case: string }>(b, "teller", "dispute.open", { deposit: chk, entry: latePaid, amount: 9_000, happened: day, what: "Again", unauthorized: true, earlier: "2026-10-05" });
  assert.equal((await caseRow(late))["max_loss"], 9_000);
  const before = await count("select count(*) n from task where area = 'letters'");
  const card = await tx(b.pool, (q) => openCase({ q, bank: b, day, staff: "office", command: null }, { customer: es, deposit: fresh, amount: 4_000, day, why: "Not my purchase", kind: "card", case: "D-0001" }));
  assert.equal((await caseRow(card))["status"], "elsewhere"); assert.equal(await count("select count(*) n from task where area = 'letters'"), before);
  await refused(b, "office", "dispute.credit", { case: card }, /card pages/);
});

test("a home loan error notice: 5 business days to say we got it, 30 to answer; only home loans", async () => {
  const day = await dayOf(b);
  await refused(b, "teller", "dispute.loan", { loan: bad, what: "x" }, /home loan/);
  const r = await ok<{ case: string; answerBy: string }>(b, "teller", "dispute.loan", { loan: home, what: "A payment is missing." });
  assert.equal(r.answerBy, addBusinessDays(day, 30));
  assert.equal(await count("select count(*) n from task where about like 'letter:%' and due = $1 and done is null", [addBusinessDays(day, 5)]), 1);
  await ok(b, "office", "dispute.loan-answer", { case: r.case, fixed: false, answer: "The payment is there." });
});

test("complaints: an owner, an answer day, more time, the letter, and patterns without names", async () => {
  const day = await dayOf(b);
  const { complaint, due } = await ok<{ complaint: string; due: string }>(b, "teller", "complaint.add", { customer: ann, how: "phone", about: "fee", what: "A fee I did not expect.", owner: "office", fair: true });
  assert.equal(due, addDays(day, 15));
  assert.equal((await ok<{ due: string }>(b, "watch", "complaint.longer", { complaint, why: "We wait for a paper." })).due, addDays(day, 60));
  await ok(b, "watch", "complaint.close", { complaint, outcome: "partly", answer: "We gave half back." });
  await refused(b, "watch", "complaint.close", { complaint, outcome: "partly", answer: "Again" }, /closed already/);
  assert.match((await letterOf(ann, "complaint-answer")).body, /half back/);
  const r = await complaintReport(b.pool, day);
  assert.deepEqual(r.rows[0], [day.slice(0, 7), "fee", 1, 1, 0, 0, 1]); assert.ok(!JSON.stringify(r).includes("Ann"));
});

test("tax forms: the boxes, a corrected form, the forgiven debt and the draft file", async () => {
  await ok(b, "lender", "loan.lose", { loan: bad, why: "Gone" });
  await refused(b, "lender", "tax.forgive", { loan: home, amount: 100, what: "Home" }, /written off/);
  await refused(b, "lender", "tax.forgive", { loan: bad, amount: 200_001, what: "Personal loan" }, /At most/);
  await ok(b, "lender", "tax.forgive", { loan: bad, amount: 150_000, what: "Personal loan" });
  const year = Number((await dayOf(b)).slice(0, 4));
  await refused(b, "office", "tax.make", { year }, /after December 31/);
  const paid = await count("select sum(amount)::bigint n from interest_paid p join deposit d on d.id = p.deposit where d.customer = $1 and year = 2026", [ann]);
  await ok(b, "office", "tax.make", { year: 2026 });
  const int = (await one<{ boxes: Record<string, number>; version: number }>(b.pool, "select boxes, version from tax_form where customer = $1 and type = '1099-INT'", [ann]))!;
  assert.deepEqual([int.boxes, int.version], [{ "1": paid, "2": 0, "4": 0 }, 1]);
  assert.equal(await count("select count(*) n from tax_form where customer = $1 and type = '1099-INT' and (boxes->>'4')::int > 0", [none]), 1);
  assert.equal(await count("select count(*) n from tax_form where type = '1098'"), 0, "no home loan paid $600 of interest yet");
  assert.match((await letterOf(ann, "tax-form")).body, /\| 1 \| Interest income \| \$/);
  await b.pool.query("update interest_paid set amount = amount + 100 where deposit = $1 and year = 2026", [sav]);
  assert.deepEqual(await ok(b, "office", "tax.make", { year: 2026 }), { made: 0, corrected: 1 });
  assert.match((await letterOf(ann, "tax-form")).title, /^CORRECTED Form 1099-INT/);
  assert.deepEqual(await ok(b, "office", "tax.make", { year: 2026 }), { made: 0, corrected: 0 });
  const file = (await irisFile(b.pool, b, 2026, "1099-INT", true)).trim().split("\r\n");
  assert.equal(file.length, 2); assert.equal(file[0]!.split(",").length, file[1]!.split(",").length); assert.match(file[1]!, /900-11-2222/); assert.match(file[1]!, new RegExp(((paid + 100) / 100).toFixed(2).replace(".", "\\.")));
  const o = await act(b, "office", "tax.file", { year: 2026, type: "1099-INT", corrected: true }); assert.equal(o.status, "waiting", "full tax numbers need a second person");
});

test("a home loan with $600 of interest gets a 1098, and a forgiven debt of $600 a 1099-C", async () => {
  await ok(b, "teller", "loan.pay", { loan: home, amount: 200_000, from: "cash" });
  const now = await amounts(b.pool, b, Number((await dayOf(b)).slice(0, 4)));
  const h = now.find((f) => f.type === "1098")!, c = now.find((f) => f.type === "1099-C")!;
  assert.ok(Number(h.boxes["1"]) >= 60_000); assert.equal(h.about, home);
  assert.deepEqual([c.boxes["2"], c.boxes["6"], c.customer], [150_000, "F", es]);
  assert.ok((await irisFile(b.pool, b, 2026, "1098", false)).startsWith("Form Type,"));
});

test("closing a certificate early: the penalty is in box 2 of the tax form", async () => {
  const cd = await open(b, ann, "cd12", 1_000_000);
  await until(b, addDays(await dayOf(b), 10));
  const r = await ok<{ penalty: number }>(b, "teller", "deposit.close", { deposit: cd });
  const f = (await amounts(b.pool, b, Number((await dayOf(b)).slice(0, 4)))).find((x) => x.type === "1099-INT" && x.customer === ann);
  assert.ok(r.penalty > 0); assert.ok(f); assert.equal(f.boxes["2"], r.penalty);
});

test("the yearly privacy notice comes only after the policy changed", async () => {
  const day = await dayOf(b), run = (): Promise<number> => tx(b.pool, (q) => yearlyPrivacy({ q, bank: b, day, staff: "system", command: null }));
  assert.equal(await run(), 0);
  await ok(b, "boss", "letter.settings", { joint: "yes" });
  assert.equal(await run(), 3);
  assert.equal(await run(), 0);
  assert.match((await letterOf(ann, "paper-privacy")).body, /\| For joint marketing with other financial companies \| Yes \| No \|/);
});

test("month end with 1,500 accounts makes their statements in a few seconds", async () => {
  const big = await bank("letters_big", "bank", "2026-12-31"), who = await customer(big, "Many", "person", { taxId: "900999999" });
  await tx(big.pool, async (q) => {
    await q.query("insert into acct (id, gl) select 'A-' || (20000 + i), '2000' from generate_series(1, 1500) i");
    await q.query("insert into deposit (id, number, customer, product, opened) select 'A-' || (20000 + i), '8' || (20000 + i), $1, 'savings', '2026-12-01' from generate_series(1, 1500) i", [who]);
    for (let n = 0; n < 4; n++) {
      await q.query("with e as (insert into entry (day, kind, memo) select '2026-12-15', 'cash-in', 'Cash deposit ' || i from generate_series(1, 1500) i returning id, memo) insert into line select id, x.a, x.v from e, lateral (values ('A-' || (20000 + split_part(memo, ' ', 3)::int), -1000), ('1000', 1000)) x(a, v)");
    }
  });
  const began = Date.now(), made = await tx(big.pool, (q) => makeStatements({ q, bank: big, day: "2026-12-31", staff: "system", command: null }, "2026-12-31"));
  const took = Date.now() - began;
  console.log(`1,500 statements in ${took} ms`);
  assert.equal(made.length, 1500); assert.ok(took < 5_000, `${took} ms`);
  assert.equal((await one<{ n: number }>(big.pool, "select (facts->'accounts'->0->>'closing')::int n from statement limit 1"))!.n, 4_000);
  await big.pool.end();
});

test("closing an account without a tax number holds the tax from the interest paid at closing", async () => {
  const who = await customer(b, "No Number Two", "person"), acct = await open(b, who, "savings", 1_000_000);
  await until(b, addDays(await dayOf(b), 10));
  const held = -(await bal(b, GL.taxHeld)), r = await ok<{ paid: number; interest: number }>(b, "teller", "deposit.close", { deposit: acct });
  const tax = Math.round(r.interest * 0.24);
  assert.ok(tax > 0); assert.equal(r.paid, 1_000_000 + r.interest - tax); assert.equal(-(await bal(b, GL.taxHeld)), held + tax);
});

test("every page of this area opens for the staff, and not for the board", async () => {
  const app = buildServer(new Map([["letters", b]]), { web: "/nowhere" });
  const cookie = async (staff: string): Promise<string> => { const t = randomUUID(); await b.pool.query("insert into session (token_hash, staff, expires) values ($1, $2, now() + interval '5 minutes')", [sha256(t), staff]); return `cb_letters=${t}`; };
  const auditor = await cookie("auditor"), board = await cookie("board"), office = await cookie("office");
  const get = (path: string, who: string): Promise<{ statusCode: number; body: string }> => app.inject({ url: `/api/letters/${path}`, headers: { cookie: who } }) as never;
  const letter = (await one<{ id: number }>(b.pool, "select min(id) id from letter"))!.id, st = (await one<{ id: number }>(b.pool, "select min(id) id from statement"))!.id;
  const pages = ["letters", "letters?show=waiting&find=ann", `letters/${letter}`, "letter-setup", `letter-prefs/${es}`, "statements", "statements?find=ann", `statements/${st}`, "disputes", "complaints", "tax-forms", "tax-forms?year=2026"];
  for (const p of pages) { assert.equal((await get(p, auditor)).statusCode, 200, p); assert.equal((await get(p, board)).statusCode, 403, `board ${p}`); }
  assert.equal((await get("reports/complaints", board)).statusCode, 200);
  assert.equal((await get("letters/999999", auditor)).statusCode, 404);
  const file = await ok<{ ready: string }>(b, "office", "tax.file", { year: 2026, type: "1099-INT" });
  // The original file has the first form of every customer, including Ann's original number; the corrected file has only Ann's correction.
  const body = (await get(`tax-files/${file.ready}`, office)).body; assert.match(body, /900-44-5555/); assert.match(body, /900-11-2222/);
  assert.equal((await get(`tax-files/${file.ready}`, auditor)).statusCode, 403);
  const fixed = await ok<{ ready: string }>(b, "office", "tax.file", { year: 2026, type: "1099-INT", corrected: true });
  const cbody = (await get(`tax-files/${fixed.ready}`, office)).body; assert.match(cbody, /900-11-2222/); assert.doesNotMatch(cbody, /900-44-5555/);
  await app.close();
});

test("a case names a real payment; one person cannot pay out above the limit; a home loan case is refused plainly", async () => {
  const day = await dayOf(b), who = await customer(b, "Case Control", "person", { taxId: "900778888" }), acct = await open(b, who, "checking", 2_000_000);
  const paid = await transfer(acct, 80_000);
  await refused(b, "teller", "dispute.open", { deposit: acct, entry: 999999, amount: 80_000, happened: day, what: "Not me" }, /not a payment/);
  await refused(b, "teller", "dispute.open", { deposit: acct, entry: paid, amount: 80_001, happened: day, what: "Not me" }, /more than the payment/);
  const c1 = await ok<{ case: string }>(b, "teller", "dispute.open", { deposit: acct, entry: paid, amount: 80_000, happened: day, what: "Not me", unauthorized: true });
  await refused(b, "teller", "dispute.open", { deposit: acct, entry: paid, amount: 80_000, happened: day, what: "Again", unauthorized: true }, /already in case/);
  await ok(b, "office", "dispute.credit", { case: c1.case });
  await refused(b, "teller", "dispute.open", { deposit: acct, entry: paid, amount: 80_000, happened: day, what: "Again", unauthorized: true }, /already in case/);
  await ok(b, "office", "dispute.decide", { case: c1.case, result: "right", why: "Our mistake." });
  await refused(b, "office", "dispute.decide", { case: c1.case, result: "right", why: "Again." }, /decided already/);
  const big = await transfer(acct, 600_000), c2 = await ok<{ case: string }>(b, "teller", "dispute.open", { deposit: acct, entry: big, amount: 600_000, happened: day, what: "Not me", unauthorized: true });
  const ask = await act(b, "office", "dispute.credit", { case: c2.case });
  assert.equal(ask.status, "waiting"); assert.match(ask.why ?? "", /more than the teller limit/);
  assert.equal((await answer(b, "boss", ask.key, true)).status, "done");
  const small = await transfer(acct, 10_000), c3 = await ok<{ case: string }>(b, "office", "dispute.open", { deposit: acct, entry: small, amount: 10_000, happened: day, what: "Wrong", unauthorized: true });
  await refused(b, "office", "dispute.decide", { case: c3.case, result: "right", why: "Mine." }, /cannot decide/);
  const hl = await ok<{ case: string }>(b, "teller", "dispute.loan", { loan: home, what: "A payment is missing." });
  await refused(b, "office", "dispute.credit", { case: hl.case }, /home loan/);
});

test("a statement covers only closed days and splits interest by accrual, so a short period has a small yield", async () => {
  const sb = await bank("letters_stmt", "bank", "2026-12-01"), who = await customer(sb, "Statement Test", "person", { taxId: "900778889" }), acct = await open(sb, who, "savings", 1_000_000);
  const stmts = (): Promise<{ id: number; facts: Facts }[]> => many(sb.pool, "select s.id, s.facts from statement s join statement_account a on a.statement = s.id where a.deposit = $1 order by s.to_day", [acct]);
  try {
    await until(sb, "2026-12-30");
    const first = await ok<{ statement: number }>(sb, "teller", "statement.make", { deposit: acct });
    let list = await stmts();
    assert.deepEqual([list[0]!.facts.from, list[0]!.facts.to, list[0]!.facts.days], ["2026-12-01", "2026-12-29", 29]);
    let a = list[0]!.facts.accounts[0]!;
    assert.deepEqual([a.opening, a.closing, a.lines.length, a.interest, a.average, a.apy], [0, 1_000_000, 1, 2_900, 1_000_000, "3.71"]);
    assert.equal(first.statement, list[0]!.id);
    await ok(sb, "teller", "cash.out", { deposit: acct, amount: 100_000 });
    await until(sb, "2026-12-31");
    await ok<{ statement: number }>(sb, "teller", "statement.make", { deposit: acct });
    list = await stmts();
    a = list[1]!.facts.accounts[0]!;
    assert.deepEqual([list[1]!.facts.from, list[1]!.facts.to, a.opening, a.closing, a.lines.length, a.interest, a.average, a.apy], ["2026-12-30", "2026-12-30", 1_000_000, 900_000, 1, 90, 900_000, "3.71"]);
    assert.ok(a.lines.some((l) => l.kind === "cash-out" && l.amount === -100_000));
    await until(sb, "2027-01-01");
    list = await stmts();
    assert.equal(list.length, 3);
    a = list[2]!.facts.accounts[0]!;
    assert.deepEqual([list[2]!.facts.from, list[2]!.facts.to, a.opening, a.closing, a.interest, a.average, a.apy], ["2026-12-31", "2026-12-31", 900_000, 903_080, 90, 903_080, "3.70"]);
    assert.equal(list.reduce((t, s) => t + s.facts.accounts[0]!.interest, 0), 3_080);
    assert.equal((await one<{ n: number }>(sb.pool, "select amount n from interest_paid where deposit = $1 and year = 2026", [acct]))!.n, 3_080);
    await clean(sb);
  } finally { await sb.pool.end(); }
});

test("a correction pays interest once, holds tax from it, and the statement and 1099 agree", async () => {
  const tb = await bank("letters_taxint", "bank", "2026-12-01"), who = await customer(tb, "No Tax Correction", "person"), acct = await open(tb, who, "savings", 1_000_000);
  try {
    const paid = await ok<{ entry: number }>(tb, "teller", "transfer.send", { deposit: acct, name: "Shop", routing: routing(FAR.slice(0, 8)), account: "123456", type: "checking", amount: 400_000 });
    const day = await dayOf(tb);
    const { case: id } = await ok<{ case: string }>(tb, "teller", "dispute.open", { deposit: acct, entry: paid.entry, amount: 400_000, happened: day, what: "Not me", unauthorized: true });
    await until(tb, "2026-12-03");
    await ok(tb, "office", "dispute.credit", { case: id });
    await until(tb, "2026-12-10");
    const decided = await ok<{ interest: number; tax: number }>(tb, "office", "dispute.decide", { case: id, result: "right", why: "Our error." });
    assert.deepEqual([decided.interest, decided.tax], [80, 19]);
    const row = await one<{ interest: number; tax: number }>(tb.pool, "select interest, tax from backup_tax where customer = $1 order by id", [who]);
    assert.deepEqual(row, { interest: 80, tax: 19 });
    await until(tb, "2027-01-01");
    const st = (await many<{ facts: Facts }>(tb.pool, "select s.facts from statement s join statement_account a on a.statement = s.id where a.deposit = $1 order by s.id desc limit 1", [acct]))[0]!;
    assert.equal(st.facts.accounts[0]!.interest, 3_100);
    await ok(tb, "office", "tax.make", { year: 2026 });
    const form = (await many<{ boxes: Record<string, number> }>(tb.pool, "select boxes from tax_form where customer = $1 and type = '1099-INT'", [who]))[0]!;
    assert.equal(form.boxes["1"], st.facts.accounts[0]!.interest);
    assert.equal(form.boxes["4"], 744);
    const due = await one<{ due: string }>(tb.pool, "select due from task where area = 'letters' and text like 'Send the held-back tax%' and done is null limit 1");
    assert.equal(due?.due, "2027-01-15");
    await clean(tb);
  } finally { await tb.pool.end(); }
});

test("the 60-day report clock counts from the day a statement was sent", async () => {
  const day = await dayOf(b);
  const nov = (await statements(chk)).find((s) => s.facts.to === "2026-11-01")!;
  assert.equal(await count("select count(*) n from statement_sent where statement = $1", [nov.id]), 0);
  const p1 = await transfer(chk, 10_000);
  const c1 = await ok<{ case: string }>(b, "teller", "dispute.open", { deposit: chk, entry: p1, amount: 10_000, happened: day, what: "Not me", unauthorized: true, earlier: "2026-11-01" });
  assert.equal((await caseRow(c1.case))["max_loss"], 0, "an unsent statement does not start the clock");
  await ok(b, "teller", "statement.send", { statement: nov.id, way: "mail" });
  const p2 = await transfer(chk, 10_000);
  const c2 = await ok<{ case: string }>(b, "teller", "dispute.open", { deposit: chk, entry: p2, amount: 10_000, happened: day, what: "Not me", unauthorized: true, earlier: "2026-11-01" });
  assert.equal((await caseRow(c2.case))["max_loss"], 0, "the statement went out today, so the 60 days start today");
});

test("one lost card has one loss cap; a payment inside two business days loses at most $50", async () => {
  const first = await customer(b, "Card Loss One", "person", { taxId: "900778890" }), a1 = await open(b, first, "checking", 2_000_000);
  let day = await dayOf(b);
  const p1 = await transfer(a1, 80_000);
  await until(b, addBusinessDays(day, 5));
  const { case: c1 } = await ok<{ case: string }>(b, "teller", "dispute.open", { deposit: a1, entry: p1, amount: 80_000, happened: day, learned: day, what: "Lost card", unauthorized: true, device: true });
  assert.equal((await caseRow(c1))["max_loss"], 5_000);
  const second = await customer(b, "Card Loss Three", "person", { taxId: "900778891" }), a2 = await open(b, second, "checking", 2_000_000);
  day = await dayOf(b);
  const paid = [await transfer(a2, 80_000), await transfer(a2, 80_000), await transfer(a2, 80_000)];
  const lost = addDays(day, -8), cases: string[] = [];
  for (const entry of paid) cases.push((await ok<{ case: string }>(b, "teller", "dispute.open", { deposit: a2, entry, amount: 80_000, happened: day, learned: lost, what: "Lost card", unauthorized: true, device: true })).case);
  const caps = await Promise.all(cases.map(async (id) => Number((await caseRow(id))["max_loss"])));
  assert.equal(caps.reduce((t, n) => t + n, 0), 50_000);
  assert.ok(caps.every((n) => n >= 0 && n <= 80_000));
});

test("an account cannot close while a case or take-back waits; money gone is booked as a loss", async () => {
  const who = await customer(b, "Close Wait", "person", { taxId: "900778892" }), acct = await open(b, who, "checking", 2_000_000);
  const day = await dayOf(b), paid = await transfer(acct, 80_000);
  const { case: id } = await ok<{ case: string }>(b, "teller", "dispute.open", { deposit: acct, entry: paid, amount: 80_000, happened: day, what: "Not me", unauthorized: true });
  await refused(b, "teller", "deposit.close", { deposit: acct }, /open “this is wrong” case/);
  await ok(b, "office", "dispute.credit", { case: id });
  await refused(b, "teller", "deposit.close", { deposit: acct }, /open “this is wrong” case/);
  await ok(b, "office", "dispute.decide", { case: id, result: "wrong", why: "The customer used the card." });
  await refused(b, "teller", "deposit.close", { deposit: acct }, /open “this is wrong” case/);
  const result = await letterOf(who, "dispute-result");
  await ok(b, "teller", "letter.send", { letter: result.id, way: "mail" });
  await refused(b, "teller", "deposit.close", { deposit: acct }, /open “this is wrong” case/);
  const who2 = await customer(b, "Gone Money", "person", { taxId: "900778893" }), a2 = await open(b, who2, "checking", 2_000_000), other = await open(b, who2, "checking", 1_000);
  const day2 = await dayOf(b), paid2 = await transfer(a2, 80_000);
  const { case: id2 } = await ok<{ case: string }>(b, "teller", "dispute.open", { deposit: a2, entry: paid2, amount: 80_000, happened: day2, what: "Not me", unauthorized: true });
  await ok(b, "office", "dispute.credit", { case: id2 });
  await ok(b, "office", "dispute.decide", { case: id2, result: "wrong", why: "No error." });
  const res2 = await letterOf(who2, "dispute-result");
  await ok(b, "teller", "letter.send", { letter: res2.id, way: "mail" });
  const takeOn = addBusinessDays(day2, 5), fraudBefore = await bal(b, GL.coFraud);
  await ok(b, "teller", "move", { from: a2, to: other, amount: -(await bal(b, a2)) });
  await until(b, addDays(takeOn, 1));
  assert.equal(await bal(b, a2), 0, "the empty account does not go below zero");
  assert.notEqual((await caseRow(id2))["takeback_entry"], null);
  assert.equal(await bal(b, GL.coFraud), fraudBefore + 80_000, "the missing money is a loss of the bank");
  await ok(b, "teller", "deposit.close", { deposit: acct });
});

test("a forgiven debt cannot be collected by a loan payment", async () => {
  await refused(b, "teller", "loan.pay", { loan: bad, amount: 60_000, from: "cash" }, /forgiven/);
  await ok(b, "teller", "loan.pay", { loan: bad, amount: 50_000, from: "cash" });
  await refused(b, "teller", "loan.pay", { loan: bad, amount: 1, from: "cash" }, /forgiven/);
});

test("IRS files keep original forms and turn accented names into plain letters", async () => {
  const ib = await bank("letters_irs", "bank", "2026-12-31"), who = await customer(ib, "José Peña", "person"), acct = await open(ib, who, "savings", 1_000_000);
  try {
    await until(ib, "2027-01-01");
    await ok(ib, "office", "tax.make", { year: 2026 });
    const file = (await irisFile(ib.pool, ib, 2026, "1099-INT", false)).trim().split("\r\n");
    assert.equal(file.length, 2);
    assert.match(file[1]!, /,I,,,Jose,,Pena,,US,/);
    assert.ok(!file[1]!.includes("JosÃ") && !file[1]!.includes("Jos "));
    await clean(ib);
  } finally { await ib.pool.end(); }
});

test("tasks and reminders cover tax copies, filing, B notices, held tax and statements; statements send all", async () => {
  const day = await dayOf(b), who = await customer(b, "Notice Task", "person", { taxId: "900778894" });
  const first = await ok<{ notice: string; letter: number }>(b, "office", "tax.b-notice", { customer: who, noticeDay: day });
  assert.equal(first.notice, "first");
  assert.equal((await one<{ due: string }>(b.pool, "select due from task where area = 'letters' and about = $1", [`letter:${first.letter}`]))!.due, addBusinessDays(day, 15));
  const again = await ok<{ notice: string; letter: number | null }>(b, "office", "tax.b-notice", { customer: who, noticeDay: day });
  assert.deepEqual([again.notice, again.letter], ["ignored", null]);
  await ok(b, "office", "tax.cure", { customer: who, how: "w9" });
  const tcopy = await one<{ due: string }>(b.pool, "select due from task where area = 'letters' and about = 'tax-copies-2026'");
  const tfile = await one<{ due: string }>(b.pool, "select due from task where area = 'letters' and about = 'tax-file-2026'");
  assert.equal(tcopy?.due, "2027-02-01"); assert.equal(tfile?.due, "2027-03-31");
  const todo = await lettersArea.todo?.(b.pool, day) ?? [];
  assert.ok(todo.some((x) => x.text.includes("statement") && x.text.includes("wait")));
  const sent = await ok<{ sent: number }>(b, "office", "statement.send-all", { way: "mail" });
  assert.ok(sent.sent > 0);
  assert.equal(await count("select count(*) n from statement where not exists (select 1 from statement_sent x where x.statement = statement.id)"), 0);
  const after = await lettersArea.todo?.(b.pool, day) ?? [];
  assert.ok(!after.some((x) => x.text.includes("statement")));
});

test("print style applies only to a page that shows a paper", async () => {
  const css = await readFile(new URL("../../web/src/areas/letters.css", import.meta.url), "utf8");
  assert.match(css, /body:has\(\.paper\) main>h1/);
  assert.ok(!/(^|\n)\s*\.fake,\s*header/.test(css));
});

test("tax is held back before a certificate ends and moves its money away", async () => {
  const x = await bank("letcd", "bank", "2026-10-30");
  try {
    const who = await customer(x, "No Number"), to = await open(x, who, "checking", 100_000), cd = await open(x, who, "cd12", 100_000_000);
    await x.pool.query("update deposit set matures = '2026-11-01', at_end = 'move', end_to = $2 where id = $1", [cd, to]);
    await until(x, "2026-11-01");
    assert.equal((await one<{ status: string }>(x.pool, "select status from deposit where id = $1", [cd]))!.status, "closed");
    assert.equal(await bal(x, cd), 0);
    const t = (await one<{ interest: number; tax: number }>(x.pool, "select interest, tax from backup_tax where deposit = $1", [cd]))!;
    assert.equal(t.tax, Math.round(t.interest * 0.24)); assert.equal(-(await bal(x, to)), 100_000 + 100_000_000 + t.interest - t.tax);
    await clean(x);
  } finally { await x.pool.end(); }
});
