import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { after, before, test } from "node:test";
import { addBusinessDays, addDays, addMonths, GL, routing } from "@cb/engine";
import crimeArea from "../src/areas/crime/index.ts";
import { ctrDraft, sarDraft } from "../src/areas/crime/xml.ts";
import { act, answer, bal, bank, clean, customer, dayOf, ok, open, refused, until } from "./helpers.ts";
import { many, one, tx } from "../src/db.ts";
import type { Bank } from "../src/db.ts";
import { available, DEPOSIT, post } from "../src/ledger.ts";
import type { Ctx, DepositRow } from "../src/ledger.ts";
import { exportAll } from "../src/portable.ts";
import { sha256, show } from "../src/secrets.ts";
import { buildServer } from "../src/server.ts";

let b: Bank, baseCsv = "", ada = "", acctAda = "", viktor = "", bianca = "", tobin = "", ctrId = 0, blockCase = 0, sarId = 0, reqId = 0, sela = "";
before(async () => { b = await bank("crime", "bank", "2026-10-01"); baseCsv = readFileSync(new URL("../../../data/pretend-sanctions.csv", import.meta.url), "utf8"); });
after(async () => { await clean(b); await b.pool.end(); });

const pastCashIn = async (acct: string, customerId: string, day: string, amount: number): Promise<void> => {
  await tx(b.pool, async (q) => { const c: Ctx = { q, bank: b, day, staff: "system", command: null }; await post(c, { kind: "cash-in", memo: "Past test cash", customer: customerId }, [[GL.cash, amount], [acct, -amount]]); });
};

test("the made-up list loads and every name check is kept with the day and list version", async () => {
  const r = await ok<{ version: number; count: number; matches: number }>(b, "watch", "sanctions.load", { csv: baseCsv, source: "test" });
  assert.deepEqual(r, { version: 1, count: 200, matches: 0 });
  const day = await dayOf(b);
  ada = await customer(b, "Ada Farrow");
  assert.deepEqual(await many(b.pool, "select day, version, what, result from sanctions_check where name = 'Ada Farrow'"), [{ day, version: 1, what: "customer", result: "clear" }]);
  acctAda = await open(b, ada, "checking", 500_000);
  await ok(b, "watch", "sanctions.threshold", { value: 0.99 });
  assert.equal((await one<{ value: number }>(b.pool, "select value from crime_setting where key = 'sanctions_threshold'"))!.value, 0.99);
  await ok(b, "watch", "sanctions.threshold", { value: 0.88 });
});

test("a near match stops the action with a neutral sentence, keeps a case, and works after the officer clears it", async () => {
  const o = await act(b, "teller", "customer.add", { name: "Viktor Sorokov", kind: "person" });
  assert.equal(o.status, "refused"); assert.equal(o.error, "This needs a check by the rules officer.");
  const cf = await one<{ id: number; status: string; entry_name: string; score: number; list_version: number }>(b.pool, "select * from case_file where kind = 'sanctions' and name = 'Viktor Sorokov' order by id desc limit 1");
  assert.equal(cf!.status, "open"); assert.equal(cf!.entry_name, "Viktor Sorokin"); assert.equal(cf!.list_version, 1); assert.ok(cf!.score > 0.9);
  const cmd = await one<{ status: string; error: string }>(b.pool, "select status, error from command order by made_at desc limit 1");
  assert.equal(cmd!.status, "refused"); assert.equal(cmd!.error, "This needs a check by the rules officer.");
  const chk = await one<{ result: string; case_id: number; version: number }>(b.pool, "select result, case_id, version from sanctions_check where name = 'Viktor Sorokov' and result = 'match'");
  assert.equal(chk!.case_id, cf!.id); assert.equal(chk!.version, 1);
  await ok(b, "watch", "case.decide", { case: cf!.id, decision: "clear", reason: "A different person. The spelling is close." });
  assert.equal((await one<{ status: string; reason: string }>(b.pool, "select status, reason from case_file where id = $1", [cf!.id]))!.status, "cleared");
  viktor = await customer(b, "Viktor Sorokov");
  assert.equal((await one<{ n: number }>(b.pool, "select count(*)::int n from customer where name = 'Viktor Sorokov'"))!.n, 1);
  // A payment name is checked too.
  const send = { deposit: acctAda, name: "Amara Ceballoz", routing: routing("99000099"), account: "123456", type: "checking", amount: 100_000 };
  const p = await act(b, "teller", "transfer.send", send);
  assert.equal(p.status, "refused"); assert.equal(p.error, "This needs a check by the rules officer.");
  const pc = await one<{ id: number; amount: number; customer: string }>(b.pool, "select * from case_file where kind = 'sanctions' and name = 'Amara Ceballoz' order by id desc limit 1");
  assert.equal(pc!.amount, 100_000); assert.equal(pc!.customer, ada);
  await ok(b, "watch", "case.decide", { case: pc!.id, decision: "clear", reason: "False alarm on a close name." });
  const done = await ok<{ transfer: number }>(b, "teller", "transfer.send", send);
  assert.ok(done.transfer > 0);
  assert.ok((await one<{ n: number }>(b.pool, "select count(*)::int n from sanctions_check where name = 'Amara Ceballoz' and result = 'cleared'"))!.n >= 2);
});

test("a new list checks all customers and joint owners again; a block makes blocked property and a 10-business-day report task", async () => {
  bianca = await customer(b, "Bianca Haddad");
  await open(b, bianca, "savings", 200_000);
  await ok(b, "teller", "deposit.owner", { deposit: acctAda, customer: bianca, role: "joint" });
  const day = await dayOf(b);
  const v2 = baseCsv + '201,"Ada Farrow","individual","PRETEND-A",-0-,-0-,-0-,-0-,-0-,-0-,-0-,"Made-up test entry."\r\n202,"Bianca Haddad","individual","PRETEND-A",-0-,-0-,-0-,-0-,-0-,-0-,-0-,"Made-up test entry."\r\n';
  const r = await ok<{ version: number; count: number; matches: number }>(b, "watch", "sanctions.load", { csv: v2, source: "test v2" });
  assert.equal(r.version, 2); assert.equal(r.count, 202); assert.equal(r.matches, 3);
  const checks = await many<{ what: string; result: string }>(b.pool, "select what, result from sanctions_check where version = 2");
  assert.equal(checks.length, 4);
  assert.equal(checks.filter((c) => c.result === "match").length, 4);
  const adaCase = await one<{ id: number }>(b.pool, "select id from case_file where kind = 'sanctions' and name = 'Ada Farrow' and list_version = 2 and status = 'open'");
  const biancaCase = await one<{ id: number }>(b.pool, "select id from case_file where kind = 'sanctions' and name = 'Bianca Haddad' and list_version = 2 and status = 'open'");
  await ok(b, "watch", "case.decide", { case: biancaCase!.id, decision: "clear", reason: "Same family name only." });
  const blocked = await ok<{ case: number; status: string; blocked: number; due: string }>(b, "watch", "case.decide", { case: adaCase!.id, decision: "block", reason: "Name and details match." });
  blockCase = adaCase!.id;
  assert.equal(blocked.status, "blocked"); assert.equal(blocked.due, addBusinessDays(day, 10));
  const bp = await one<{ name: string; amount: number; report_due: string; reported_day: string | null }>(b.pool, "select * from blocked_property where id = $1", [blocked.blocked]);
  assert.equal(bp!.name, "Ada Farrow"); assert.equal(bp!.amount, 400_000); assert.equal(bp!.report_due, addBusinessDays(day, 10));
  assert.equal((await one<{ n: number }>(b.pool, "select count(*)::int n from block where deposit = $1 and lifted is null", [acctAda]))!.n, 1);
  await refused(b, "teller", "cash.out", { deposit: acctAda, amount: 1000 }, /blocked/);
  const task = await one<{ due: string; page: string; who: string }>(b.pool, "select due, page, who from task where area = 'crime' and text = 'OFAC blocked property report' and about = $1", [`ofac-${blocked.blocked}`]);
  assert.equal(task!.due, addBusinessDays(day, 10)); assert.equal(task!.page, "sanctions"); assert.equal(task!.who, "compliance");
  await ok(b, "watch", "blocked.report", { blocked: blocked.blocked, note: "Sent to OFAC in practice." });
  assert.equal((await one<{ n: number }>(b.pool, "select count(*)::int n from task where area = 'crime' and text = 'OFAC blocked property report' and done is null"))!.n, 0);
  // The yearly report task starts on June 30 when blocked property is held.
  const client = await b.pool.connect();
  try {
    await client.query("begin");
    const d: Ctx = { q: client, bank: b, day: "2027-06-30", staff: "boss", command: null };
    await crimeArea.night!(d, { next: "2027-07-01", monthEnd: true, yearEnd: false, businessDay: true });
    const y = await one<{ due: string; page: string }>(client, "select due, page from task where area = 'crime' and text = 'OFAC yearly blocked property report' and about = 'ofac-year-2027'");
    assert.equal(y!.due, "2027-09-30"); assert.equal(y!.page, "sanctions");
  } finally { await client.query("rollback"); client.release(); }
});

test("large cash: moves in one day count together, a task is due in 15 days, the ID is locked and the XML is a draft", async () => {
  const day = await dayOf(b);
  tobin = await customer(b, "Tobin Marsh");
  const a = await open(b, tobin, "checking", 100_000);
  await ok(b, "teller", "cash.in", { deposit: a, amount: 600_000 });
  assert.equal((await one<{ n: number }>(b.pool, "select count(*)::int n from ctr where customer = $1", [tobin]))!.n, 0);
  await ok(b, "teller", "cash.in", { deposit: a, amount: 400_001 });
  const k = await one<{ id: number; due_day: string; status: string }>(b.pool, "select id, due_day, status from ctr where customer = $1 and day = $2", [tobin, day]);
  assert.ok(k); assert.equal(k!.due_day, addDays(day, 15)); ctrId = k!.id;
  const task = await one<{ due: string; page: string }>(b.pool, "select due, page from task where area = 'crime' and text = 'Large cash report' and about = $1", [`ctr-${ctrId}`]);
  assert.equal(task!.due, addDays(day, 15)); assert.equal(task!.page, "large-cash");
  // Exactly $10,000 is not more than $10,000.
  const exact = await customer(b, "Exact Ten");
  await open(b, exact, "checking", 1_000_000);
  assert.equal((await one<{ n: number }>(b.pool, "select count(*)::int n from ctr where customer = $1", [exact]))!.n, 0);
  // Cash in and cash out are separate sides.
  const side = await customer(b, "Side Sides");
  const s = await open(b, side, "checking", 100_000);
  await ok(b, "teller", "cash.in", { deposit: s, amount: 600_000 });
  await ok(b, "teller", "cash.out", { deposit: s, amount: 400_001 });
  assert.equal((await one<{ n: number }>(b.pool, "select count(*)::int n from ctr where customer = $1", [side]))!.n, 0);
  await ok(b, "watch", "ctr.fill", { ctr: ctrId, conductor: "Tobin Marsh", idType: "driver's license", idNumber: "D9981234", onBehalf: "Tobin Marsh" });
  const row = await one<{ conductor: string; id_last4: string; id_secret: string }>(b.pool, "select conductor, id_last4, id_secret from ctr where id = $1", [ctrId]);
  assert.equal(row!.conductor, "Tobin Marsh"); assert.equal(row!.id_last4, "1234"); assert.ok(!row!.id_secret.includes("D9981234")); assert.equal(show(row!.id_secret), "D9981234");
  const cmd = await one<{ input: Record<string, string> }>(b.pool, "select input from command where type = 'ctr.fill' order by made_at desc limit 1");
  assert.ok(!JSON.stringify(cmd!.input).includes("D9981234")); assert.match(String(cmd!.input["idNumber"]), /ends in 1234/);
  const filed = await ok<{ ctr: number; keepUntil: string }>(b, "watch", "ctr.file", { ctr: ctrId });
  assert.equal(filed.keepUntil, addMonths(day, 60));
  const afterFile = await one<{ status: string; filed_day: string; keep_until: string }>(b.pool, "select status, filed_day, keep_until from ctr where id = $1", [ctrId]);
  assert.equal(afterFile!.status, "filed"); assert.equal(afterFile!.filed_day, day); assert.equal(afterFile!.keep_until, addMonths(day, 60));
  await refused(b, "watch", "ctr.file", { ctr: ctrId }, /filed already/);
  const xml = ctrDraft({ bank: { name: "Test & Bank", routing: "990000111" }, filingDay: day, day, ownerName: "Tobin Marsh", conductorName: "Tobin Marsh", conductorIdType: "driver's license", conductorIdNumber: "D9981234", onBehalfName: "Tobin Marsh", cashIn: 1_000_001, cashOut: 0, transactions: [{ way: "in", amount: 600_000, kind: "cash-in" }, { way: "in", amount: 400_001, kind: "cash-in" }] });
  assert.match(xml, /^<\?xml/); assert.match(xml, /FormTypeCode>CTRX/); assert.match(xml, /ActivityCount="1"/); assert.match(xml, /TotalCashInReceiveAmountText>10000\.01/); assert.match(xml, /AggregateTransactionIndicator>Y/); assert.match(xml, /CurrencyTransactionActivityDetailTypeCode>55/); assert.match(xml, /DRAFT ONLY/); assert.match(xml, /Test &amp; Bank/);
  const seqs = [...xml.matchAll(/SeqNum="(\d+)"/g)].map((m) => Number(m[1]));
  assert.equal(new Set(seqs).size, seqs.length); assert.equal(seqs[0], 1);
});

test("an excused customer is left out of large cash reports and is reviewed each year", async () => {
  const day = await dayOf(b);
  const gov = await customer(b, "Gov Office", "business");
  const acct = await open(b, gov, "checking", 100_000);
  await ok(b, "watch", "exempt.add", { customer: gov, reason: "Government" });
  await ok(b, "teller", "cash.in", { deposit: acct, amount: 2_000_000 });
  assert.equal((await one<{ n: number }>(b.pool, "select count(*)::int n from ctr where customer = $1", [gov]))!.n, 0);
  await b.pool.query("update exempt set next_review = $2 where customer = $1", [gov, day]);
  await until(b, addDays(day, 1));
  assert.ok(await one(b.pool, "select 1 from task where area = 'crime' and text = 'Review excused customer' and about = $1 and done is null", [`exempt-${gov}`]));
  await ok(b, "watch", "exempt.review", { customer: gov, keep: false, reason: "The office closed." });
  assert.equal((await one<{ active: boolean }>(b.pool, "select active from exempt where customer = $1", [gov]))!.active, false);
  assert.equal((await one<{ n: number }>(b.pool, "select count(*)::int n from task where area = 'crime' and text = 'Review excused customer' and about = $1 and done is null", [`exempt-${gov}`]))!.n, 0);
});

test("risk levels: points, reasons, next review day and an extra check for high risk", async () => {
  const day = await dayOf(b);
  const high = await customer(b, "Sable Hartley Cash Services", "business");
  const r = await ok<{ level: string; points: number; reasons: { text: string; points: number }[]; nextReview: string }>(b, "watch", "risk.assess", { customer: high, country: "High-risk country", cashUse: "high", businessType: "money services" });
  assert.equal(r.level, "high"); assert.equal(r.points, 10 + 40 + 25 + 35 + 15); assert.equal(r.nextReview, addMonths(day, 12));
  assert.equal(r.reasons.reduce((t, x) => t + x.points, 0), r.points);
  const task = await one<{ due: string }>(b.pool, "select due from task where area = 'crime' and text = 'Extra check for high-risk customer' and about = $1 and done is null", [`riskx-${high}`]);
  assert.equal(task!.due, addDays(day, 30));
  await ok(b, "watch", "risk.extra", { customer: high, note: "Asked for the source of the cash." });
  assert.ok((await one<{ extra_done: string }>(b.pool, "select extra_done from risk where customer = $1", [high]))!.extra_done);
  await customer(b, "Scanned Sam");
  const scan = await ok<{ set: number }>(b, "watch", "risk.scan", {});
  assert.equal(scan.set, 1);
  assert.equal((await one<{ n: number }>(b.pool, "select count(*)::int n from customer c left join risk r on r.customer = c.id where r.customer is null"))!.n, 0);
  await b.pool.query("update risk set next_review = $2 where customer = $1", [ada, day]);
  await until(b, addDays(day, 1));
  assert.ok(await one(b.pool, "select 1 from task where area = 'crime' and text = 'Review customer risk' and about = $1 and done is null", [`risk-${ada}`]));
});

test("alerts: each night rule runs over the ledger and makes a work list", async () => {
  const D = await dayOf(b);
  const mk = async (name: string, amount = 100_000): Promise<{ cust: string; acct: string }> => { const cust = await customer(b, name); const acct = await open(b, cust, "checking", amount); return { cust, acct }; };
  // 1. Cash just below the limit on several days.
  const below = await mk("Cash Below");
  await pastCashIn(below.acct, below.cust, addDays(D, -2), 850_000); await pastCashIn(below.acct, below.cust, addDays(D, -1), 850_000);
  await ok(b, "teller", "cash.in", { deposit: below.acct, amount: 850_000 });
  // 2. Fast in and out.
  const fast = await mk("Fast Floyd");
  await ok(b, "teller", "cash.in", { deposit: fast.acct, amount: 600_000 });
  await ok(b, "teller", "cash.out", { deposit: fast.acct, amount: 580_000 });
  // 3. Many small deposits, then one transfer out.
  const small = await mk("Small Sender", 500_000);
  for (let i = 0; i < 5; i++) await ok(b, "teller", "cash.in", { deposit: small.acct, amount: 50_000 });
  await ok(b, "teller", "transfer.send", { deposit: small.acct, name: "Bo Normal", routing: routing("99000099"), account: "5550100", type: "checking", amount: 200_000 });
  // 4. Round amounts.
  const round = await mk("Round Rita");
  await ok(b, "teller", "cash.in", { deposit: round.acct, amount: 100_000 }); await ok(b, "teller", "cash.in", { deposit: round.acct, amount: 100_000 });
  // 5. New account with high activity.
  const fresh = await mk("New Nick");
  await b.pool.query("update deposit set opened = $2 where id = $1", [fresh.acct, addDays(D, -1)]);
  await ok(b, "teller", "check.in", { deposit: fresh.acct, amount: 1_200_000 });
  // 6. Sleeping account wakes up.
  const sleepy = await mk("Sleepy Sam", 50_000);
  await b.pool.query("update deposit set opened = $2 where id = $1", [sleepy.acct, addDays(D, -200)]);
  await ok(b, "teller", "check.in", { deposit: sleepy.acct, amount: 200_000 });
  // 7. Activity far above the customer's normal months.
  await ok(b, "watch", "alert.settings", { rule: "above-normal", settings: { months: 1, times: 2, min: 200_000 } });
  await refused(b, "watch", "alert.settings", { rule: "round", settings: { nope: 1 } }, /no setting called nope/);
  const busy = await mk("Busy Bea");
  await pastCashIn(busy.acct, busy.cust, addMonths(D, -1), 200_000);
  await ok(b, "teller", "cash.in", { deposit: busy.acct, amount: 500_000 });
  await until(b, addDays(D, 1));
  const alertOf = (rule: string, cust: string) => one<{ id: number; status: string; owner: string | null }>(b.pool, "select id, status, owner from alert where rule = $1 and customer = $2 and status <> 'closed' order by id desc limit 1", [rule, cust]);
  for (const [rule, cust] of [["cash-below", below.cust], ["fast-in-out", fast.cust], ["small-then-transfer", small.cust], ["round", round.cust], ["new-high", fresh.cust], ["sleeping", sleepy.cust], ["above-normal", busy.cust]] as const) assert.ok(await alertOf(rule, cust), rule);
  // Work list: take, note, finish with a case.
  const a = (await alertOf("cash-below", below.cust))!;
  await ok(b, "watch", "alert.take", { alert: a.id });
  assert.equal((await one<{ owner: string; status: string }>(b.pool, "select owner, status from alert where id = $1", [a.id]))!.owner, "watch");
  await ok(b, "watch", "alert.note", { alert: a.id, note: "Looked at the cash log." });
  assert.equal((await one<{ n: number }>(b.pool, "select count(*)::int n from alert_note where alert = $1", [a.id]))!.n, 1);
  const fin = await ok<{ case: number }>(b, "watch", "alert.finish", { alert: a.id, result: "case", note: "This needs a full case." });
  assert.ok(fin.case > 0);
  const closed = await one<{ status: string; result: string; case_id: number }>(b.pool, "select status, result, case_id from alert where id = $1", [a.id]);
  assert.equal(closed!.status, "closed"); assert.equal(closed!.result, "case"); assert.equal(closed!.case_id, fin.case);
  await refused(b, "watch", "alert.finish", { alert: a.id, result: "nothing", note: "Again" }, /closed already/);
});

test("SAR: secret case, 30/60-day clock, decision, filing, 5-year storage, 90-day review and a draft XML", async () => {
  const D = await dayOf(b);
  sela = await customer(b, "Sela Test");
  const opened = await ok<{ sar: number; due: string }>(b, "watch", "sar.open", { customer: sela, detected: D, hasSuspect: true, category: "structuring", narrative: "SECRET NARRATIVE: cash was split many times.", amount: 950_000, people: "Sela Test" });
  sarId = opened.sar; assert.equal(opened.due, addDays(D, 30));
  const cmd = await one<{ input: Record<string, string> }>(b.pool, "select input from command where type = 'sar.open' order by made_at desc limit 1");
  assert.ok(!JSON.stringify(cmd!.input).includes("SECRET NARRATIVE")); assert.ok(!JSON.stringify(cmd!.input).includes("Sela Test")); assert.equal(cmd!.input["narrative"], "(secret)");
  const task = await one<{ due: string; page: string }>(b.pool, "select due, page from task where area = 'crime' and text = 'Suspicious activity report' and about = $1", [`sar-${sarId}`]);
  assert.equal(task!.due, addDays(D, 30)); assert.equal(task!.page, "cases");
  // No suspect gives 60 days, and adding a suspect brings it back to 30.
  const second = await ok<{ sar: number; due: string }>(b, "watch", "sar.open", { customer: sela, detected: D, hasSuspect: false, category: "other", narrative: "Second secret text.", amount: 100_000, people: "Sela Test" });
  assert.equal(second.due, addDays(D, 60));
  const upd = await ok<{ sar: number; due: string }>(b, "watch", "sar.update", { sar: second.sar, hasSuspect: true });
  assert.equal(upd.due, addDays(D, 30));
  const no = await ok<{ status: string }>(b, "watch", "sar.decide", { sar: second.sar, file: false, reason: "The customer explained it." });
  assert.equal(no.status, "closed-no-file");
  await ok(b, "watch", "sar.update", { sar: sarId, narrative: "UPDATED SECRET NARRATIVE.", amount: 980_000, people: "Sela Test, and one other person" });
  const filed = await ok<{ status: string; keepUntil: string; reviewDue: string }>(b, "watch", "sar.decide", { sar: sarId, file: true, reason: "It meets the filing rule.", bsaId: "31000000000099" });
  assert.equal(filed.status, "filed"); assert.equal(filed.keepUntil, addMonths(D, 60)); assert.equal(filed.reviewDue, addDays(D, 90));
  const row = await one<{ status: string; filed_day: string; keep_until: string; review_due: string; amount: number }>(b.pool, "select status, filed_day, keep_until, review_due, amount from sar where id = $1", [sarId]);
  assert.equal(row!.status, "filed"); assert.equal(row!.filed_day, D); assert.equal(row!.keep_until, addMonths(D, 60)); assert.equal(row!.review_due, addDays(D, 90)); assert.equal(row!.amount, 980_000);
  assert.equal((await one<{ n: number }>(b.pool, "select count(*)::int n from task where area = 'crime' and about = $1 and text = 'Suspicious activity report' and done is null", [`sar-${sarId}`]))!.n, 0);
  assert.equal((await one<{ n: number }>(b.pool, "select count(*)::int n from task where area = 'crime' and about = $1 and text = 'SAR repeat review' and done is null", [`sar-${sarId}`]))!.n, 1);
  const rev = await ok<{ reviewDue: string }>(b, "watch", "sar.review", { sar: sarId, continued: true, note: "Activity went on in the next 90 days." });
  assert.equal(rev.reviewDue, addDays(D, 90));
  assert.equal((await one<{ n: number }>(b.pool, "select count(*)::int n from task where area = 'crime' and about = $1 and text = 'SAR repeat review' and done is null", [`sar-${sarId}`]))!.n, 1);
  await refused(b, "watch", "sar.decide", { sar: sarId, file: true, reason: "Again" }, /decided before/);
  const xml = sarDraft({ bank: { name: "Test Bank", routing: "990000111" }, filingDay: D, detectedDay: D, category: "structuring", subjectName: "Sela Test", amount: 950_000, narrative: "Line one & more", continuing: false });
  assert.match(xml, /^<\?xml/); assert.match(xml, /FormTypeCode>SARX/); assert.match(xml, /PartyCount="1"/); assert.match(xml, /ActivityPartyTypeCode>33/); assert.match(xml, /SuspiciousActivityTypeID>1/); assert.match(xml, /SuspiciousActivitySubtypeID>114/); assert.match(xml, /TotalSuspiciousAmountText>9500/); assert.match(xml, /DRAFT ONLY/); assert.match(xml, /Line one &amp; more/);
  const seqs = [...xml.matchAll(/SeqNum="(\d+)"/g)].map((m) => Number(m[1])); assert.equal(new Set(seqs).size, seqs.length);
});

test("314(a): search 12 months of accounts and 6 months of transactions, answer in 14 days, and keep it secret", async () => {
  const D = await dayOf(b);
  const zed = await customer(b, "Zed Quillfeather");
  const check = await open(b, zed, "checking", 500_000), closed = await open(b, zed, "savings", 100_000);
  await ok(b, "teller", "check.in", { deposit: check, amount: 100_000 });
  await ok(b, "teller", "deposit.close", { deposit: closed });
  const loaded = await ok<{ request: number; due: string; matchedNames: number; matches: number }>(b, "watch", "request.load", { agency: "Made-up Office", posted: D, note: "SECRET NOTE", names: ["Zed Quillfeather", "Nobody Here"] });
  reqId = loaded.request;
  assert.equal(loaded.due, addDays(D, 14)); assert.equal(loaded.matchedNames, 1); assert.ok(loaded.matches >= 4);
  const cmd = await one<{ input: Record<string, string> }>(b.pool, "select input from command where type = 'request.load' order by made_at desc limit 1");
  assert.ok(!JSON.stringify(cmd!.input).includes("Zed Quillfeather")); assert.ok(!JSON.stringify(cmd!.input).includes("SECRET NOTE"));
  const g = await one<{ due_day: string; status: string }>(b.pool, "select due_day, status from gov_request where id = $1", [reqId]);
  assert.equal(g!.due_day, addDays(D, 14));
  assert.ok(await one(b.pool, "select 1 from task where area = 'crime' and text = 'Answer government name request' and about = $1 and due = $2", [`req-${reqId}`, addDays(D, 14)]));
  assert.deepEqual(await many(b.pool, "select n, matched from gov_request_name where request = $1 order by n", [reqId]), [{ n: 1, matched: true }, { n: 2, matched: false }]);
  const kinds = await many<{ kind: string; n: number }>(b.pool, "select kind, count(*)::int n from gov_match where request = $1 group by kind order by kind", [reqId]);
  assert.deepEqual(kinds, [{ kind: "account", n: 2 }, { kind: "transaction", n: kinds.find((k) => k.kind === "transaction")!.n }]);
  assert.ok(kinds[1]!.n > 0);
  // 7 months later: transactions of 6 months are outside the window, both accounts of 12 months are inside.
  const seven = await ok<{ request: number; matches: number }>(b, "watch", "request.load", { agency: "Made-up Office", posted: addMonths(D, 7), names: ["Zed Quillfeather"] });
  assert.equal(seven.matches, 2);
  assert.deepEqual(await many(b.pool, "select kind, count(*)::int n from gov_match where request = $1 group by kind", [seven.request]), [{ kind: "account", n: 2 }]);
  // 13 months later: the closed account is older than 12 months and drops out; the open one stays.
  const thirteen = await ok<{ request: number; matches: number }>(b, "watch", "request.load", { agency: "Made-up Office", posted: addMonths(D, 13), names: ["Zed Quillfeather"] });
  assert.equal(thirteen.matches, 1);
  const oneAcct = await one<{ deposit: string }>(b.pool, "select deposit from gov_match where request = $1 and kind = 'account'", [thirteen.request]);
  assert.equal(oneAcct!.deposit, check);
  await ok(b, "watch", "request.answer", { request: reqId, answer: "SECRET ANSWER sent on the secure portal." });
  const ans = await one<{ status: string; answered_day: string; answer: string }>(b.pool, "select status, answered_day, answer from gov_request where id = $1", [reqId]);
  assert.equal(ans!.status, "answered"); assert.equal(ans!.answered_day, D); assert.equal(ans!.answer, "SECRET ANSWER sent on the secure portal.");
  await refused(b, "watch", "request.answer", { request: reqId, answer: "Again" }, /answered already/);
  const ansCmd = await one<{ input: Record<string, string> }>(b.pool, "select input from command where type = 'request.answer' order by made_at desc limit 1");
  assert.ok(!JSON.stringify(ansCmd!.input).includes("SECRET ANSWER"));
});

test("fraud: alert, hold, loss with a second person, recovery, totals and a rule alert", async () => {
  const D = await dayOf(b);
  const fiona = await customer(b, "Fiona Fraud");
  const acct = await open(b, fiona, "checking", 1_000_000);
  const f = await ok<{ fraud: number }>(b, "teller", "fraud.open", { customer: fiona, deposit: acct, kind: "forged check", summary: "The customer says this check was not theirs.", amount: 200_000 });
  assert.equal((await one<{ source: string; status: string }>(b.pool, "select source, status from fraud where id = $1", [f.fraud]))!.source, "person");
  await ok(b, "watch", "fraud.take", { fraud: f.fraud });
  await ok(b, "watch", "fraud.note", { fraud: f.fraud, note: "Called the customer." });
  await ok(b, "watch", "fraud.hold", { fraud: f.fraud, mode: "amount", amount: 100_000, until: addDays(D, 10), why: "Hold while we look" });
  const d = await one<DepositRow>(b.pool, `${DEPOSIT} where d.id = $1`, [acct]);
  assert.equal(available(d!), 900_000);
  await refused(b, "watch", "fraud.hold", { fraud: f.fraud, mode: "amount", amount: 999_999_999, until: addDays(D, 10), why: "Too much" }, /can be held/);
  // Block a different account.
  const bob = await customer(b, "Blocked Bob");
  const bobAcct = await open(b, bob, "checking", 200_000);
  const bf = await ok<{ fraud: number }>(b, "teller", "fraud.open", { customer: bob, deposit: bobAcct, kind: "transfer fraud", summary: "A transfer looks wrong.", amount: 50_000 });
  await ok(b, "watch", "fraud.hold", { fraud: bf.fraud, mode: "account", why: "Stop money leaving" });
  await refused(b, "teller", "cash.out", { deposit: bobAcct, amount: 1000 }, /blocked/);
  // Loss needs a second person.
  const asked = await act(b, "watch", "fraud.loss", { fraud: f.fraud, amount: 150_000, payTo: "cash" });
  assert.equal(asked.status, "waiting");
  const done = await answer(b, "boss", asked.key, true);
  assert.equal(done.status, "done", done.error ?? "");
  assert.equal(await bal(b, GL.coFraud), 150_000);
  await ok(b, "watch", "fraud.recover", { fraud: f.fraud, amount: 50_000, from: "cash" });
  assert.equal(await bal(b, GL.coFraud), 100_000);
  await ok(b, "watch", "fraud.close", { fraud: f.fraud, outcome: "Part came back." });
  const postings = await many<{ kind: string; amount: number }>(b.pool, "select kind, amount from fraud_posting where fraud = $1 order by id", [f.fraud]);
  assert.deepEqual(postings, [{ kind: "loss", amount: 150_000 }, { kind: "recovery", amount: 50_000 }]);
  // A returned transfer makes a fraud alert from a rule at night.
  const rita = await customer(b, "Rule Rita");
  const ritaAcct = await open(b, rita, "checking", 100_000);
  await tx(b.pool, async (q) => { const c: Ctx = { q, bank: b, day: D, staff: "system", command: null }; await post(c, { kind: "transfer-back", memo: "Returned transfer", customer: rita }, [[GL.fed, 30_000], [ritaAcct, -30_000]]); });
  await until(b, addDays(D, 1));
  const rule = await one<{ source: string; kind: string; amount: number }>(b.pool, "select source, kind, amount from fraud where customer = $1 order by id desc limit 1", [rita]);
  assert.deepEqual(rule, { source: "rule", kind: "transfer returned", amount: 30_000 });
});

test("secret cases get 404 for other jobs, only the board gets a count, drafts are XML, and the action log keeps no secrets", async () => {
  const app = buildServer(new Map([["crime", b]]), { web: "/nowhere" });
  const cookie = async (staff: string): Promise<string> => { const t = randomUUID(); await b.pool.query("insert into session (token_hash, staff, expires) values ($1,$2,now() + interval '5 minutes')", [sha256(t), staff]); return `cb_crime=${t}`; };
  const get = (path: string, ck?: string): ReturnType<typeof app.inject> => app.inject({ url: `/api/crime/${path}`, headers: ck ? { cookie: ck } : {} }) as never;
  const watch = await cookie("watch");
  for (const p of ["crime", "sanctions", "large-cash", "cases", "fraud", `cases/${blockCase}`, `sars/${sarId}`, `sars/${sarId}/xml`, `requests/${reqId}`, `large-cash/${ctrId}/xml`, `risk/${ada}`, "sar-count"]) {
    const r = await get(p, watch); assert.equal(r.statusCode, 200, `${p}: ${r.body.slice(0, 200)}`);
  }
  const sarXml = await get(`sars/${sarId}/xml`, watch);
  assert.match(sarXml.body, /FormTypeCode>SARX/); assert.match(sarXml.body, /DRAFT ONLY/); assert.match(sarXml.headers["content-disposition"] as string, /sar-.*-draft\.xml/);
  const ctrXml = await get(`large-cash/${ctrId}/xml`, watch);
  assert.match(ctrXml.body, /FormTypeCode>CTRX/); assert.match(ctrXml.body, /RawIndividualFirstName>Tobin/); assert.match(ctrXml.body, /RawEntityIndividualLastName>Marsh/); assert.match(ctrXml.body, /D9981234/); assert.match(ctrXml.body, /DRAFT ONLY/);
  const secret = ["cases", `cases/${blockCase}`, `sars/${sarId}`, `sars/${sarId}/xml`, `requests/${reqId}`, `large-cash/${ctrId}/xml`];
  for (const staff of ["teller", "boss", "admin", "auditor", "board"]) {
    const ck = await cookie(staff);
    for (const p of secret) { const r = await get(p, ck); assert.equal(r.statusCode, 404, `${staff} ${p}: ${r.statusCode}`); }
  }
  const teller = await cookie("teller"), auditor = await cookie("auditor"), board = await cookie("board");
  assert.equal((await get("crime", teller)).statusCode, 403);
  assert.equal((await get("crime", auditor)).statusCode, 200);
  assert.equal((await get("sanctions", auditor)).statusCode, 200);
  assert.equal((await get("large-cash", auditor)).statusCode, 200);
  assert.equal((await get("fraud", auditor)).statusCode, 200);
  assert.equal((await get("cases")).statusCode, 401);
  const boardCount = await get("sar-count", board); assert.equal(boardCount.statusCode, 200);
  assert.ok(!boardCount.body.includes("Sela Test") && !boardCount.body.includes("SECRET"));
  const boardToday = await get("today", board);
  assert.equal(boardToday.statusCode, 200); assert.match(boardToday.body, /Suspicious activity reports filed this year: 1/);
  assert.ok(!boardToday.body.includes("Sela Test") && !boardToday.body.includes("SECRET"));
  const report = await get("reports/sar-summary", board);
  assert.equal(report.statusCode, 200); assert.ok(!report.body.includes("Sela Test"));
  // Action log text never has the secret words or the full ID number.
  for (const word of ["SECRET NARRATIVE", "UPDATED SECRET", "SECRET NOTE", "SECRET ANSWER", "D9981234"]) {
    assert.equal((await one<{ n: number }>(b.pool, "select count(*)::int n from command where input::text like $1", [`%${word}%`]))!.n, 0, word);
  }
  assert.equal((await one<{ n: number }>(b.pool, "select count(*)::int n from command where type in ('sar.open','sar.update','sar.decide','sar.review','request.load','request.answer','case.decide') and input::text like '%Sela Test%'"))!.n, 0);
  // The full copy has the crime tables and the ID number with its open column name, not id_secret.
  const text = (await Array.fromAsync(exportAll(b.pool))).join("");
  assert.ok(text.includes('"id_number":"D9981234"') && !text.includes("id_secret"));
  assert.ok(text.includes('"table":"sar"') && text.includes('"table":"gov_request"') && text.includes('"table":"ctr"') && text.includes('"table":"alert"'));
  await app.close();
});
