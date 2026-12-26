import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { after, before, test } from "node:test";
import { routing } from "@cb/engine";
import type { FastifyInstance } from "fastify";
import { many, one } from "../src/db.ts";
import type { Bank } from "../src/db.ts";
import { newBank } from "../src/setup.ts";
import type { Product } from "../src/setup.ts";
import { proof } from "../src/close.ts";
import { totals, trial } from "../src/ledger.ts";
import { buildServer } from "../src/server.ts";
import { sha256 } from "../src/secrets.ts";
import { quarterRead } from "../src/areas/returns/quarter.ts";
import { draftCsv, loadDefs } from "../src/areas/returns/form.ts";
import { communityRead, placeOf } from "../src/areas/returns/community.ts";
import { parentRead } from "../src/areas/returns/parent.ts";
import { compareOld, loadOld, movingRead } from "../src/areas/returns/moving.ts";
import { act, answer, bank, clean, customer, dayOf, loan, ok, open, refused, until } from "./helpers.ts";

let b: Bank, cu: Bank, npo: Bank, q2: Bank, mb: Bank, mb2: Bank, mb3: Bank, app: FastifyInstance;
let ann = "", chk = "", sav = "", L = "", biz = "", bizAcct = "", SL = "", BL = "";
const data = (name: string): string => readFileSync(new URL(`../../../data/old-system/${name}`, import.meta.url), "utf8");

before(async () => {
  b = await bank("returns", "bank", "2026-10-05");
  ann = await customer(b, "Ann Arbor", "person", { address: "12 Aspen Street, Vista Verde", taxId: "900112222" });
  chk = await open(b, ann, "checking", 2_000_000); sav = await open(b, ann, "savings", 5_000_000);
  L = await loan(b, ann, { amount: 500_000, rate: "6", count: 24, purpose: "Car" });
  await ok(b, "lender", "loan.fund", { loan: L, to: chk });
  biz = await customer(b, "Main Street Bakery", "business", { address: "9 Main Street, Vista Verde" });
  bizAcct = await open(b, biz, "checking", 1_000_000);
  SL = await loan(b, biz, { amount: 2_000_000, rate: "7", count: 36, purpose: "Small business", dueDay: 10 });
  await ok(b, "lender", "loan.fund", { loan: SL, to: bizAcct });
  BL = await loan(b, biz, { amount: 120_000_000, rate: "6", count: 60, purpose: "Business", dueDay: 10 });
  await ok(b, "lender", "loan.fund", { loan: BL, to: bizAcct });
  await customer(b, "Rita River", "person", { address: "5 River Road, Vista Verde" });
  await customer(b, "Owen Out", "person", { address: "1 Nowhere Lane, Far Town" });
  await until(b, "2026-10-10");

  cu = await bank("returns_cu", "cu", "2026-10-05");
  const mia = await customer(cu, "Mia School", "person", { address: "3 School Street, Vista Verde" });
  const sh = await open(cu, mia, "share", 1_000_000), dr = await open(cu, mia, "checking", 500_000);
  await open(cu, mia, "cd12", 1_000_000);
  const CL = await loan(cu, mia, { amount: 300_000, rate: "8", count: 24, purpose: "Car" });
  await ok(cu, "lender", "loan.fund", { loan: CL, to: dr });
  assert.ok(sh); await until(cu, "2026-10-08");

  npo = await bank("returns_npo", "npo", "2026-12-26"); npo.cfg.owner = "Larkspur Neighbors Fund (test)";
  q2 = await bank("returns_q", "bank", "2027-03-28");
  const lee = await customer(q2, "Lee Spring", "person"); await open(q2, lee, "savings", 1_000_000);

  const moveProducts: Product[] = [
    { id: "checking", name: "Checking", type: "checking", rate: "0" },
    { id: "savings", name: "Savings", type: "savings", rate: "3.65" },
    { id: "cd12", name: "12-month certificate", type: "certificate", months: 12, penaltyDays: 90, min: 0, rate: "3.65" }
  ];
  const cfg = (id: string) => ({ id, kind: "bank" as const, name: "Old System Bank (test)", what: "", people: { one: "Customer", many: "customers" }, tellerLimit: 500_000, reservePercent: "1.25", demo: true, routing: routing("99000077"), partners: [] });
  mb = await newBank("test_returns_moving", cfg("moving"), "2026-10-01", moveProducts, { capital: 1_000_000_000, kept: 0 }, true);
  mb2 = await newBank("test_returns_moving2", cfg("moving2"), "2026-10-01", moveProducts, { capital: 1_000_000_000, kept: 0 }, true);
  mb3 = await newBank("test_returns_moving3", cfg("moving3"), "2026-10-01", moveProducts, { capital: 1_000_000_000, kept: 0 }, true);
  app = buildServer(new Map([["returns", b], ["returns_cu", cu], ["returns_npo", npo]]), { web: "/nowhere" });
});
after(async () => {
  await app.close();
  for (const x of [b, cu, npo, q2]) await clean(x);
  for (const x of [mb, mb2, mb3]) assert.deepEqual(await proof(x.pool, true), []);
  for (const x of [b, cu, npo, q2, mb, mb2, mb3]) await x.pool.end();
});

test("the form files have one code each and every code comes from a file", () => {
  for (const form of ["051", "5300"] as const) {
    const d = loadDefs(form), codes = d.schedules.flatMap((s) => s.lines.map((l) => l.code));
    assert.equal(new Set(codes).size, codes.length, `duplicate code in ${form}`);
    assert.ok(d.source.includes("http"), "the source is written in the file");
    for (const l of d.schedules.flatMap((s) => s.lines)) {
      assert.ok(l.code && l.line && l.name, `${form} line without code, line or name`);
      if (l.how === null) assert.ok(l.report === "zero" ? l.why === "we do not do this" : l.why === "we do not have this", `${form} ${l.code} needs a reason`);
    }
  }
  for (const s of ["RC", "RI", "RI-A", "RI-B", "RC-B", "RC-C", "RC-E", "RC-K", "RC-L", "RC-M", "RC-N", "RC-O", "RC-R"]) assert.ok(loadDefs("051").schedules.some((x) => x.id === s), s);
  for (const s of ["Assets", "Liabilities", "Income", "A-1", "A-2", "D", "G"]) assert.ok(loadDefs("5300").schedules.some((x) => x.id === s), s);
});

test("FFIEC 051: the draft is filled from our books, checked, signed with a second person and frozen", async () => {
  const day = await dayOf(b), made = await ok<{ report: number; version: number; amended: boolean; form: string }>(b, "office", "quarter.make", { period: "2026-12-31" });
  assert.equal(made.version, 1); assert.equal(made.amended, false); assert.equal(made.form, "051");
  const x = await quarterRead(b.pool, b, day);
  assert.ok(x.view);
  const lines = x.view.lines, map = Object.fromEntries(lines.map((l) => [l.code, l]));
  const t = totals(await trial(b.pool));
  assert.equal(lines.length, loadDefs("051").schedules.reduce((n, s) => n + s.lines.length, 0));
  assert.equal(map["RCON 2170"]!.value, t.assets);
  assert.equal(map["RCON 3210"]!.value, t.ownersMoney);
  assert.equal(map["RCON 2200"]!.value, t.deposits);
  assert.equal(map["RCON 3123"]!.value, Math.abs(t.reserve));
  assert.equal(map["RCON 2122"]!.value, t.loans);
  assert.equal(map["RCON B528"]!.value, t.loans);
  assert.equal(map["RCON 1754"]!.value, (map["RCON 0211"]!.value ?? 0) + (map["RCON 8496"]!.value ?? 0));
  assert.ok((map["RCON 3368"]!.value ?? 0) > 0, "RC-K average total assets comes from day_balance");
  assert.equal(map["RIAD 4340"]!.value, t.result);
  assert.ok(x.view.report.counts.filled > 50 && x.view.report.counts.zero > 10 && x.view.report.counts.unknown > 5);
  assert.equal(x.view.report.counts.filled + x.view.report.counts.zero + x.view.report.counts.unknown, lines.length);
  const checks = Object.fromEntries(x.view.checks.map((c) => [c.id, c]));
  assert.equal(checks["balance"]!.pass, true); assert.equal(checks["rc-c"]!.pass, true); assert.equal(checks["rc-b"]!.pass, true);
  assert.equal(checks["rc-e"]!.pass, true); assert.equal(checks["ri"]!.pass, true); assert.equal(checks["ri-bottom"]!.pass, true);
  assert.equal(checks["last-quarter"]!.pass, null, "no signed report for the last quarter yet");
  const csv = draftCsv({ lines });
  assert.match(csv, /^code,value\r\n/); assert.match(csv, /RCON 2170,/); assert.ok(!csv.includes("Ann Arbor") && !csv.includes("900112222"));

  // Signing needs two different managers.
  const first = await act(b, "boss", "quarter.sign", { report: made.report });
  assert.equal(first.status, "waiting", JSON.stringify(first));
  await assert.rejects(answer(b, "boss", first.key, true), /second person/i);
  const signed = await answer(b, "boss2", first.key, true);
  assert.equal(signed.status, "done", signed.error ?? "");
  const row = (await one<{ signed_by: string; second_by: string; signed_day: string }>(b.pool, "select signed_by, second_by, signed_day from quarter_report where id = $1", [made.report]))!;
  assert.equal(row.signed_by, "boss"); assert.equal(row.second_by, "boss2"); assert.equal(row.signed_day, day);
  await assert.rejects(b.pool.query("update quarter_report set lines = '[]'::jsonb where id = $1", [made.report]), /signed and cannot change/);
  await assert.rejects(b.pool.query("delete from quarter_report where id = $1", [made.report]), /signed and cannot change/);
  await refused(b, "boss", "quarter.sign", { report: made.report }, /already/);

  // A change after signing is a new amended version.
  const amend = await ok<{ report: number; version: number; amended: boolean }>(b, "office", "quarter.make", { period: "2026-12-31" });
  assert.equal(amend.version, 2); assert.equal(amend.amended, true); assert.notEqual(amend.report, made.report);
  assert.equal((await one<{ amends: number }>(b.pool, "select amends from quarter_report where id = $1", [amend.report]))!.amends, made.report);
  const second = await act(b, "boss", "quarter.sign", { report: amend.report }); assert.equal(second.status, "waiting");
  assert.equal((await answer(b, "boss2", second.key, true)).status, "done");
  // A report for a date that is not this quarter's end is refused.
  await refused(b, "office", "quarter.make", { period: "2026-09-30" }, /quarter that holds the bank day/);
});

test("NCUA 5300: the credit union report uses account codes and the same checks", async () => {
  const day = await dayOf(cu), made = await ok<{ report: number; form: string }>(cu, "office", "quarter.make", { period: "2026-12-31" });
  assert.equal(made.form, "5300");
  const x = await quarterRead(cu.pool, cu, day); assert.ok(x.view);
  const lines = x.view.lines, map = Object.fromEntries(lines.map((l) => [l.code, l]));
  const t = totals(await trial(cu.pool));
  assert.equal(lines.length, loadDefs("5300").schedules.reduce((n, s) => n + s.lines.length, 0));
  assert.equal(map["010"]!.value, t.assets);
  assert.equal(map["025B"]!.value, t.loans);
  assert.equal(map["013"]!.value, t.deposits);
  assert.equal(map["SH0013"]!.value, t.deposits);
  assert.equal(map["997"]!.value, t.ownersMoney);
  assert.equal(map["661A"]!.value, t.result);
  assert.equal(map["083"]!.value, 1, "one member with an open account");
  assert.ok((map["998"]!.value ?? 0) > 0, "net worth ratio is a percent");
  assert.equal(map["370"]!.value, t.loans, "our Car loan goes to used vehicle loans by the page's rule");
  const checks = Object.fromEntries(x.view.checks.map((c) => [c.id, c]));
  assert.equal(checks["balance"]!.pass, true); assert.equal(checks["loans"]!.pass, true);
  assert.equal(checks["shares"]!.pass, true); assert.equal(checks["shares-2"]!.pass, true); assert.equal(checks["income"]!.pass, true);
  assert.equal(checks["last-quarter"]!.pass, null);
});

test("the last quarter check compares with the signed report for the quarter before", async () => {
  const m1 = await ok<{ report: number }>(q2, "office", "quarter.make", { period: "2027-03-31" });
  const req = await act(q2, "boss", "quarter.sign", { report: m1.report });
  assert.equal((await answer(q2, "boss2", req.key, true)).status, "done");
  await until(q2, "2027-04-01");
  await ok(q2, "office", "quarter.make", { period: "2027-06-30" });
  const x = await quarterRead(q2.pool, q2, await dayOf(q2)); assert.ok(x.view);
  const c = x.view.checks.find((k) => k.id === "last-quarter")!;
  assert.equal(c.pass, true, c.text);
  assert.match(c.text, /Last signed equity/);
});

test("community lending: places, income, small business loans, services, comments and the public file", async () => {
  assert.equal(placeOf("12 Aspen Street, Vista Verde").id, "aspen");
  assert.equal(placeOf("5 River Road, Vista Verde").income, "low");
  assert.equal(placeOf("1 Nowhere Lane").id, "outside");
  assert.equal(placeOf(null).id, "outside");
  await ok(b, "lender", "community.income", { customer: biz, income: "unknown", revenue: "under250k" });
  await refused(b, "lender", "community.income", { customer: "C-99999", income: "low", revenue: "unknown" }, /no customer/);
  const sv = await ok<{ service: number }>(b, "office", "community.service", { kind: "class", name: "Home repair class", place: "school", note: "Free." });
  assert.ok(sv.service > 0);
  await refused(b, "office", "community.service", { kind: "class", name: "x", place: "mars" }, /place/);
  const cm = await ok<{ comment: number }>(b, "teller", "community.comment", { who: "School Hill Group", text: "More home repair loans, please.", about: "Home repair" });
  await ok(b, "office", "community.answer", { comment: cm.comment, answer: "We will start a class next month." });
  await refused(b, "office", "community.answer", { comment: cm.comment, answer: "Again" }, /already/);

  const r = await communityRead(b.pool, b, await dayOf(b)) as {
    places: { id: string }[]; people: { place: string; income: string; customers: number; deposits: number; loans: number }[];
    businesses: { place: string; revenue: string; smallCount: number; small: number }[]; byIncome: { income: string; customers: number }[];
    small: { count: number; amount: number; byRevenue: { revenue: string; count: number; amount: number }[] }; totals: { deposits: number; loans: number; govDeposits: number };
    services: unknown[]; comments: { answer: string | null }[]; publicFile: { item: string; status: string }[]; size: { small: number; large: number; assets: number } | null;
  };
  assert.equal(r.places.length, 7);
  assert.ok(r.people.some((p) => p.place === "aspen" && p.income === "upper" && p.customers === 1 && p.deposits > 0 && p.loans > 0));
  assert.ok(r.people.some((p) => p.place === "river" && p.income === "low" && p.customers === 1));
  assert.ok(r.people.some((p) => p.place === "outside" && p.income === "unknown"));
  assert.ok(r.businesses.some((x) => x.place === "main" && x.revenue === "under250k" && x.smallCount === 1 && x.small === 2_000_000));
  assert.equal(r.small.count, 1, "only business loans of $1,000,000 or less when made");
  assert.equal(r.small.amount, 2_000_000);
  assert.deepEqual(r.small.byRevenue.filter((x) => x.count > 0).map((x) => [x.revenue, x.count]), [["under250k", 1]]);
  assert.equal(r.byIncome.find((x) => x.income === "upper")!.customers, 1);
  assert.equal(r.services.length, 1); assert.equal(r.comments[0]!.answer, "We will start a class next month.");
  assert.equal(r.publicFile[0]!.status, "here"); assert.equal(r.publicFile[1]!.status, "missing");
  assert.equal(r.totals.govDeposits, 0);
  assert.ok(r.totals.deposits > 0 && r.totals.loans > 0);
  assert.ok(r.size && r.size.assets < r.size.small && r.size.small === 60_000_000_000 && r.size.large === 200_000_000_000);
});

test("owner company: FR Y-6, FR Y-9SP and FR Y-10 numbers and clocks", async () => {
  const p = await parentRead(npo.pool, npo, await dayOf(npo)) as {
    owner: string; example: boolean; underLimit: boolean | null; limit: number | null; needsAudit: boolean | null;
    forms: { id: string; next: { asOf: string; due: string; daysLeft: number } | null }[];
    numbers: { item: string; value: number }[]; events: { id: number; state: string; due: string; daysLeft: number }[];
  };
  assert.equal(p.owner, "Larkspur Neighbors Fund (test)"); assert.equal(p.example, false);
  assert.equal(p.underLimit, true); assert.equal(p.limit, 300_000_000_000);
  const y6 = p.forms.find((f) => f.id === "Y-6")!, y9 = p.forms.find((f) => f.id === "Y-9SP")!, y10 = p.forms.find((f) => f.id === "Y-10")!;
  assert.equal(y6.next!.asOf, "2026-12-31"); assert.equal(y6.next!.due, "2027-03-31"); assert.equal(y6.next!.daysLeft, 95);
  assert.equal(y9.next!.asOf, "2026-12-31"); assert.equal(y9.next!.due, "2027-02-14"); assert.equal(y9.next!.daysLeft, 50);
  assert.equal(y10.next, null);
  const t = totals(await trial(npo.pool));
  assert.ok(p.numbers.some((n) => n.item.includes("Investment in bank subsidiary") && n.value === t.ownersMoney));
  assert.ok(p.numbers.some((n) => n.item.includes("Total consolidated assets") && n.value === t.assets));

  const ev = await ok<{ event: number; due: string }>(npo, "office", "parent.event", { kind: "domestic-branch", name: "Moved the main office", day: "2026-12-26" });
  assert.equal(ev.due, "2027-01-25");
  const task = await one<{ n: number; due: string }>(npo.pool, "select count(*) n, min(due) due from task where area = 'returns' and about = $1 and done is null", [`parent-event-${ev.event}`]);
  assert.equal(task!.n, 1); assert.equal(task!.due, "2027-01-25");
  const after1 = await parentRead(npo.pool, npo, await dayOf(npo)) as { events: { id: number; state: string; daysLeft: number; due: string }[] };
  assert.equal(after1.events.find((e) => e.id === ev.event)!.state, "open");
  assert.equal(after1.events.find((e) => e.id === ev.event)!.daysLeft, 30);
  await refused(npo, "office", "parent.event", { kind: "domestic-branch", name: "Too late", day: "2027-01-05" }, /on or before the bank day/);
  await ok(npo, "office", "parent.filed", { event: ev.event });
  assert.equal((await one<{ n: number }>(npo.pool, "select count(*) n from task where area = 'returns' and about = $1 and done is null", [`parent-event-${ev.event}`]))!.n, 0);
  const after2 = await parentRead(npo.pool, npo, await dayOf(npo)) as { events: { id: number; state: string; filed: string }[] };
  assert.equal(after2.events.find((e) => e.id === ev.event)!.state, "filed");
  await refused(npo, "office", "parent.filed", { event: ev.event }, /already/);
});

test("moving: the sample load shows every mistake, a fixed load works, and the month compares day by day", async () => {
  const names = ["customers.csv", "accounts.csv", "balances.csv", "loans.csv", "holds.csv", "history.csv"];
  const files: Record<string, string> = {}; for (const n of names) files[n.replace(".csv", "")] = data(n);
  const bad = await loadOld(mb, files, { day: "2026-10-01" });
  assert.equal(bad.ok, false); assert.equal(bad.failures.length, 9, JSON.stringify(bad.failures));
  assert.deepEqual(bad.failures.map((f) => f.file).sort(), ["accounts", "accounts", "balances", "customers", "customers", "history", "holds", "loans", "loans"]);
  assert.equal(bad.totals["customers"]!.oldCount, 5); assert.equal(bad.totals["customers"]!.loadedCount, 3);
  assert.equal(bad.totals["accounts"]!.loadedCount, 2); assert.equal(bad.totals["accounts"]!.oldCents, 1248000); assert.equal(bad.totals["accounts"]!.loadedCents, 1250000);
  assert.equal(bad.totals["loans"]!.loadedCount, 1); assert.equal(bad.totals["loans"]!.oldCount, 3);
  assert.deepEqual(bad.proof, []);

  // Fix the rows in memory and load into another new empty database.
  const fixed: Record<string, string> = {
    customers: "id,name,kind,address,tax_last4,since\nC-90001,Ada Oldfield,person,12 Aspen Street Vista Verde,1111,2020-03-04\nC-90002,Ben Oldfield,person,44 River Road Vista Verde,2222,2021-05-06\nC-90003,Cora Main,person,9 Main Street Vista Verde,3333,2022-01-02\nC-90004,Cora Oldfield,person,77 Mesa Lane Vista Verde,4444,2023-07-08\n",
    accounts: "account_id,customer_id,product,opened\nA-90001,C-90001,checking,2020-03-04\nA-90002,C-90002,savings,2021-05-06\nA-90003,C-90003,checking,2022-01-02\nA-90004,C-90004,savings,2023-07-08\n",
    balances: "account_id,balance,accrued_interest,as_of\nA-90001,2500.00,0.00,2026-10-01\nA-90002,10000.00,0.00,2026-10-01\nA-90003,300.00,0.00,2026-10-01\nA-90004,20.00,0.00,2026-10-01\n",
    loans: "loan_id,customer_id,purpose,principal,rate,payments_left,next_due,due_day,autopay_account\nL-90001,C-90001,Car,5000.00,6,24,2026-11-15,15,A-90001\nL-90002,C-90002,Personal,1200.00,8,12,2026-11-10,10,\nL-90003,C-90001,Personal,1200.00,8,12,2026-11-10,10,\n",
    holds: "account_id,amount,until,why\nA-90001,250.00,2026-10-15,Check deposit\nA-90003,100.00,2026-10-10,Legal hold\n",
    history: "account_id,day,amount,memo\nA-90001,2026-09-20,120.00,Payroll\nA-90001,2026-02-15,50.00,Bonus\n"
  };
  const good = await loadOld(mb2, fixed, { day: "2026-10-01" });
  assert.equal(good.ok, true, JSON.stringify(good.failures)); assert.deepEqual(good.failures, []); assert.deepEqual(good.proof, []);
  assert.deepEqual(good.totals["customers"], { oldCount: 4, loadedCount: 4, oldCents: null, loadedCents: null });
  assert.deepEqual(good.totals["accounts"], { oldCount: 4, loadedCount: 4, oldCents: 1_282_000, loadedCents: 1_282_000 });
  assert.deepEqual(good.totals["loans"], { oldCount: 3, loadedCount: 3, oldCents: 740_000, loadedCents: 740_000 });
  assert.deepEqual(good.totals["holds"], { oldCount: 2, loadedCount: 2, oldCents: 35_000, loadedCents: 35_000 });
  assert.deepEqual(good.totals["history"], { oldCount: 2, loadedCount: 2, oldCents: 17_000, loadedCents: 17_000 });
  assert.equal((await one<{ n: number }>(mb2.pool, "select count(*) n from moving_history"))!.n, 2);

  const daily = data("daily.csv"), cmp = await compareOld(mb2, daily);
  assert.equal(cmp.ok, true, JSON.stringify({ failures: cmp.failures.slice(0, 3), diff: cmp.lines.filter((l) => !l.match).slice(0, 5), proof: cmp.proof }));
  assert.equal(cmp.days, 31); assert.equal(cmp.rows, 93); assert.equal(cmp.mismatches, 0);
  assert.ok(cmp.lines.every((l) => l.match));
  assert.equal(cmp.lines.find((l) => l.account === "A-90002" && l.day === "2026-10-31")!.ourBalance, 1_003_100);

  // A column map from the screen lets the old file use another name for a column.
  const renamed = { ...fixed, customers: fixed["customers"]!.replace("id,name", "cust_num,name") };
  const good3 = await loadOld(mb3, renamed, { day: "2026-10-01", map: new Map([["customers:cust_num", "id"]]) }); assert.equal(good3.ok, true);
  const wrong = "account_id,day,balance,accrued_interest\nA-90001,2026-10-01,2500.00,0.00\nA-90002,2026-10-01,10000.00,2.00\nL-90001,2026-10-01,5000.00,0.82\n";
  const diff = await compareOld(mb3, wrong);
  assert.equal(diff.ok, false); assert.equal(diff.mismatches, 1); assert.equal(diff.days, 1);
  assert.equal(diff.lines.find((l) => !l.match)!.account, "A-90002");

  // The Moving page read shows the last report and the column map.
  const view = await movingRead(mb2.pool, "moving2", await dayOf(mb2)) as { load: { ok: boolean } | null; compare: { ok: boolean } | null; mapping: { file: string; columns: { ours: string; theirs: string }[] }[]; historyCount: number };
  assert.equal(view.load!.ok, true); assert.equal(view.compare!.ok, true); assert.equal(view.historyCount, 2); assert.equal(view.mapping.length, 7);
  await ok(b, "admin", "moving.map", { file: "customers", theirs: "cust_num", ours: "id" });
  const view2 = await movingRead(b.pool, b.id, await dayOf(b)) as { mapping: { file: string; columns: { ours: string; theirs: string }[] }[] };
  assert.equal(view2.mapping.find((m) => m.file === "customers")!.columns.find((c) => c.ours === "id")!.theirs, "cust_num");
  await refused(b, "admin", "moving.map", { file: "customers", theirs: "x", ours: "not_a_column" }, /Our name/);
});

test("the four pages open to the right jobs and the draft file downloads as CSV", async () => {
  const session = async (staff: string): Promise<string> => { const t = randomUUID(); await b.pool.query("insert into session (token_hash, staff, expires) values ($1, $2, now() + interval '5 minutes')", [sha256(t), staff]); return `cb_returns=${t}`; };
  const get = (path: string, cookie?: string): ReturnType<FastifyInstance["inject"]> => app.inject({ url: `/api/returns/${path}`, headers: cookie ? { cookie } : {} }) as never;
  assert.equal((await get("returns/quarter")).statusCode, 401);
  const office = await session("office"), board = await session("board"), teller = await session("teller");
  const q = await get("returns/quarter", office); assert.equal(q.statusCode, 200, q.body);
  const qd = q.json() as { period: string; report: { lines: unknown[]; counts: { filled: number; zero: number; unknown: number } }; id: number | null };
  assert.equal(qd.period, "2026-12-31"); assert.ok(qd.report.lines.length > 100); assert.ok(qd.id !== null);
  const csv = await get(`returns/quarter/${qd.id}/draft.csv`, office); assert.equal(csv.statusCode, 200); assert.match(String(csv.headers["content-type"]), /text\/csv/); assert.match(csv.body, /^code,value/);
  assert.equal((await get("returns/quarter/999999/draft.csv", office)).statusCode, 404);
  const com = await get("returns/community", teller); assert.equal(com.statusCode, 200, com.body); assert.ok(com.json().people.length > 0);
  assert.equal((await get("returns/community", board)).statusCode, 403);
  assert.equal((await get("returns/parent", board)).statusCode, 200);
  assert.equal((await get("returns/moving", office)).statusCode, 200);
  assert.equal((await get("returns/moving", board)).statusCode, 403);
  assert.ok(!q.body.includes("Ann Arbor") && !q.body.includes("900112222"));
  // A bank with no saved report gets a live draft that is not saved.
  const tok = randomUUID();
  await npo.pool.query("insert into session (token_hash, staff, expires) values ($1, 'office', now() + interval '5 minutes')", [sha256(tok)]);
  const preview = await app.inject({ url: "/api/returns_npo/returns/quarter", headers: { cookie: `cb_returns_npo=${tok}` } });
  assert.equal(preview.statusCode, 200, preview.body);
  const pj = preview.json() as { saved: boolean; id: number | null; report: { lines: unknown[] } };
  assert.equal(pj.saved, false); assert.equal(pj.id, null); assert.ok(pj.report.lines.length > 100);
});
