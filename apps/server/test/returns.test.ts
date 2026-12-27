import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { after, before, test } from "node:test";
import { GL, routing } from "@cb/engine";
import type { FastifyInstance } from "fastify";
import { databaseExists, madeByLoader, many, one, tx } from "../src/db.ts";
import type { Bank } from "../src/db.ts";
import { newBank } from "../src/setup.ts";
import type { Product } from "../src/setup.ts";
import { proof } from "../src/close.ts";
import { post, totals, trial } from "../src/ledger.ts";
import { buildServer } from "../src/server.ts";
import { sha256 } from "../src/secrets.ts";
import { quarterRead } from "../src/areas/returns/quarter.ts";
import { buildReport, draftCsv, loadDefs, quarterEndOf, signedPrior } from "../src/areas/returns/form.ts";
import { communityRead, placeOf } from "../src/areas/returns/community.ts";
import { parentRead } from "../src/areas/returns/parent.ts";
import { compareOld, loadOld, movingRead } from "../src/areas/returns/moving.ts";
import { act, answer, bank, clean, customer, dayOf, loan, ok, open, refused, until, explainWarnings } from "./helpers.ts";

let b: Bank, cu: Bank, npo: Bank, q2: Bank, mb: Bank, mb2: Bank, mb3: Bank, app: FastifyInstance;
let ann = "", chk = "", sav = "", L = "", biz = "", bizAcct = "", SL = "", BL = "";
const data = (name: string): string => readFileSync(new URL(`../../../data/old-system/${name}`, import.meta.url), "utf8");
const moveProducts: Product[] = [
  { id: "checking", name: "Checking", type: "checking", rate: "0" },
  { id: "savings", name: "Savings", type: "savings", rate: "3.65" },
  { id: "cd12", name: "12-month certificate", type: "certificate", months: 12, penaltyDays: 90, min: 0, rate: "3.65" }
];
const movingCfg = (id: string) => ({ id, kind: "bank" as const, name: "Old System Bank (test)", what: "", people: { one: "Customer", many: "customers" }, tellerLimit: 500_000, reservePercent: "1.25", demo: true, routing: routing("99000077"), partners: [] });
const newMoving = (name: string): Promise<Bank> => newBank(name, movingCfg(name), "2026-10-01", moveProducts, { capital: 1_000_000_000, kept: 0 }, true);
const flowResult = async (x: Bank, from: string, to: string): Promise<number> => {
  const rows = await many<{ code: string; total: number }>(x.pool, "select g.code, sum(l.amount)::bigint total from line l join entry e on e.id = l.entry join acct a on a.id = l.acct join gl g on g.code = a.gl where e.day >= $1 and e.day <= $2 and e.kind <> 'year-end' and (left(g.code, 1) = '4' or left(g.code, 1) = '5') group by g.code", [from, to]);
  return -rows.filter((r) => r.code[0] === "4").reduce((n, r) => n + r.total, 0) - rows.filter((r) => r.code[0] === "5").reduce((n, r) => n + r.total, 0);
};

before(async () => {
  b = await bank("returns", "bank", "2026-10-05");
  ann = await customer(b, "Ann Arbor", "person", { address: "12 Aspen Street, Vista Verde", taxId: "900112222" });
  chk = await open(b, ann, "checking", 2_000_000); sav = await open(b, ann, "savings", 5_000_000);
  await open(b, ann, "cd12", 1_000_000);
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

  mb = await newMoving("test_returns_moving");
  mb2 = await newMoving("test_returns_moving2");
  mb3 = await newMoving("test_returns_moving3");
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
  const c051 = loadDefs("051").schedules.flatMap((s) => s.lines.map((l) => l.code));
  assert.ok(c051.includes("RCOA A223") && !c051.includes("RCON A223"), "risk-weighted assets uses the RCOA prefix printed on the form");
});

test("FFIEC 051: the draft is filled from the books at the end of the quarter, checked, signed with a second person and frozen", async () => {
  // A report is made after its quarter ends. Close every day through December 31 first.
  await until(b, "2027-01-01");
  const day = await dayOf(b);
  await refused(b, "office", "quarter.make", { period: "2027-03-31" }, /after its quarter ends/);
  await refused(b, "office", "quarter.make", { period: "2026-09-30" }, /not closed yet/);
  const made = await ok<{ report: number; version: number; amended: boolean; form: string; fingerprint: string }>(b, "office", "quarter.make", { period: "2026-12-31" });
  assert.equal(made.version, 1); assert.equal(made.amended, false); assert.equal(made.form, "051");
  const x = await quarterRead(b.pool, b, day);
  assert.ok(x.view);
  assert.equal(x.period, "2026-12-31"); assert.equal(x.preview, false); assert.equal(x.due, "2027-01-30"); assert.equal(x.unit, "thousands of dollars");
  assert.equal(x.fingerprint, made.fingerprint);
  const lines = x.view.lines, map = Object.fromEntries(lines.map((l) => [l.code, l]));
  const t = totals(await trial(b.pool));
  const yearResult = await flowResult(b, "2026-01-01", "2026-12-31");
  assert.equal(lines.length, loadDefs("051").schedules.reduce((n, s) => n + s.lines.length, 0));
  assert.equal(map["RCON 2170"]!.value, t.assets);
  assert.equal(map["RCON 3210"]!.value, t.ownersMoney);
  assert.equal(map["RCON 2200"]!.value, t.deposits);
  assert.equal(map["RCON 3123"]!.value, Math.abs(t.reserve));
  assert.equal(map["RCON 2122"]!.value, t.loans);
  assert.equal(map["RCON B528"]!.value, t.loans);
  assert.equal(map["RCON 1754"]!.value, (map["RCON 0211"]!.value ?? 0) + (map["RCON 8496"]!.value ?? 0));
  assert.ok((map["RCON 3368"]!.value ?? 0) > 0, "RC-K average total assets comes from day_balance");
  assert.equal(map["RIAD 4340"]!.value, yearResult);
  assert.ok(yearResult > 0);
  // Deposit lines come from the account list and its rates.
  assert.equal((map["RCON 6631"]!.value ?? 0) + (map["RCON 6636"]!.value ?? 0), t.deposits);
  assert.ok((map["RCON 6631"]!.value ?? 0) > 0 && (map["RCON 6636"]!.value ?? 0) > 0);
  const certAt = await one<{ total: number }>(b.pool, "select coalesce(sum(-x.bal), 0)::bigint total from deposit d join product p on p.id = d.product join lateral (select sum(l.amount)::bigint bal from line l join entry e on e.id = l.entry where l.acct = d.id and e.day <= '2026-12-31') x on true where p.type = 'certificate'");
  assert.equal(map["RCON 6648"]!.value, certAt!.total);
  assert.equal(map["RCON J473"]!.value, 0); assert.equal(map["RCON J474"]!.value, 0);
  assert.ok(x.view.report.counts.filled > 50 && x.view.report.counts.zero > 10 && x.view.report.counts.unknown > 5);
  assert.equal(x.view.report.counts.filled + x.view.report.counts.zero + x.view.report.counts.unknown, lines.length);
  assert.equal(x.view.report.unplaced.length, 0);
  const checks = Object.fromEntries(x.view.checks.map((c) => [c.id, c]));
  assert.equal(checks["balance"]!.pass, true); assert.equal(checks["rc-c"]!.pass, true); assert.equal(checks["rc-b"]!.pass, true);
  assert.equal(checks["rc-e"]!.pass, true, checks["rc-e"]!.text); assert.equal(checks["ri"]!.pass, true, checks["ri"]!.text); assert.equal(checks["ri-bottom"]!.pass, true, checks["ri-bottom"]!.text);
  assert.equal(checks["placed"]!.pass, true);
  assert.equal(checks["last-quarter"]!.pass, null, "no signed report for the last quarter yet");
  const csv = draftCsv({ form: "051", lines });
  assert.match(csv, /^code,value,unit\r\n/); assert.match(csv, new RegExp(`RCON 2170,${Math.round(t.assets / 100_000)},thousands of dollars`)); assert.ok(!csv.includes("Ann Arbor") && !csv.includes("900112222"));

  // Signing needs two different managers and the fingerprint of the content.
  await refused(b, "boss", "quarter.sign", { report: made.report, fingerprint: "wrong" }, /changed|fingerprint/i);
  await explainWarnings(b, made.report);
  const first = await act(b, "boss", "quarter.sign", { report: made.report, fingerprint: made.fingerprint });
  assert.equal(first.status, "waiting", JSON.stringify(first));
  await assert.rejects(answer(b, "boss", first.key, true), /second person/i);
  const signed = await answer(b, "boss2", first.key, true);
  assert.equal(signed.status, "done", signed.error ?? "");
  const row = (await one<{ signed_by: string; second_by: string; signed_day: string }>(b.pool, "select signed_by, second_by, signed_day from quarter_report where id = $1", [made.report]))!;
  assert.equal(row.signed_by, "boss"); assert.equal(row.second_by, "boss2"); assert.equal(row.signed_day, day);
  await assert.rejects(b.pool.query("update quarter_report set lines = '[]'::jsonb where id = $1", [made.report]), /signed and cannot change/);
  await assert.rejects(b.pool.query("delete from quarter_report where id = $1", [made.report]), /signed and cannot change/);
  await refused(b, "boss", "quarter.sign", { report: made.report, fingerprint: made.fingerprint }, /already/);

  // A change after signing is a new amended version.
  const amend = await ok<{ report: number; version: number; amended: boolean; fingerprint: string }>(b, "office", "quarter.make", { period: "2026-12-31" });
  assert.equal(amend.version, 2); assert.equal(amend.amended, true); assert.notEqual(amend.report, made.report);
  assert.equal((await one<{ amends: number }>(b.pool, "select amends from quarter_report where id = $1", [amend.report]))!.amends, made.report);
  await explainWarnings(b, amend.report);
  const second = await act(b, "boss", "quarter.sign", { report: amend.report, fingerprint: amend.fingerprint }); assert.equal(second.status, "waiting");
  assert.equal((await answer(b, "boss2", second.key, true)).status, "done");
});

test("NCUA 5300: the credit union report uses account codes and the same checks", async () => {
  // Accrued deposit interest is its own line and is not counted again in other liabilities.
  const pvDay = await dayOf(cu), pv = await buildReport(cu.pool, cu, pvDay, "5300", quarterEndOf(pvDay));
  const pvm = Object.fromEntries(pv.lines.map((l) => [l.code, l]));
  assert.ok((pvm["820A"]!.value ?? 0) > 0, "accrued deposit interest in the middle of a month");
  assert.equal((pvm["825"]!.value ?? 0) + pvm["820A"]!.value! + (pvm["860C"]!.value ?? 0) + (pvm["018"]!.value ?? 0), pvm["LI0069"]!.value);
  assert.equal(pv.checks.find((k) => k.id === "liabilities")!.pass, true);
  await until(cu, "2027-01-01");
  const day = await dayOf(cu), made = await ok<{ report: number; form: string; fingerprint: string }>(cu, "office", "quarter.make", { period: "2026-12-31" });
  assert.equal(made.form, "5300");
  const x = await quarterRead(cu.pool, cu, day); assert.ok(x.view);
  const lines = x.view.lines, map = Object.fromEntries(lines.map((l) => [l.code, l]));
  const t = totals(await trial(cu.pool)), yearResult = await flowResult(cu, "2026-01-01", "2026-12-31");
  assert.equal(lines.length, loadDefs("5300").schedules.reduce((n, s) => n + s.lines.length, 0));
  assert.equal(map["010"]!.value, t.assets);
  assert.equal(map["025B"]!.value, t.loans);
  assert.equal(map["025B1"]!.value, t.loans);
  assert.equal(map["013"]!.value, t.deposits);
  assert.equal(map["SH0013"]!.value, t.deposits);
  assert.equal(map["997"]!.value, t.ownersMoney);
  assert.equal(map["661A"]!.value, yearResult);
  assert.equal(map["083"]!.value, 1, "one member with an open account");
  assert.ok((map["998"]!.value ?? 0) > 0, "net worth ratio is a percent");
  assert.equal(map["370"]!.value, null, "we do not know new from used vehicles");
  assert.equal(map["385"]!.value, null);
  assert.equal(map["370"]!.state, "unknown");
  const checks = Object.fromEntries(x.view.checks.map((c) => [c.id, c]));
  assert.equal(checks["balance"]!.pass, true); assert.equal(checks["loans"]!.pass, null, "a split is not known");
  assert.equal(checks["loans-list"]!.pass, true);
  assert.equal(checks["shares"]!.pass, true); assert.equal(checks["shares-2"]!.pass, true); assert.equal(checks["shares-3"]!.pass, true);
  assert.equal(checks["income"]!.pass, true, checks["income"]!.text); assert.equal(checks["liabilities"]!.pass, true, checks["liabilities"]!.text);
  assert.equal(checks["last-quarter"]!.pass, null);
  const csv = draftCsv({ form: "5300", lines });
  assert.match(csv, /^code,value,unit\r\n/); assert.match(csv, new RegExp(`010,${Math.round(t.assets / 100)},whole dollars`));
});

test("the last quarter check compares only with the signed report for the quarter just before", async () => {
  await until(q2, "2027-04-01");
  const m1 = await ok<{ report: number; fingerprint: string }>(q2, "office", "quarter.make", { period: "2027-03-31" });
  await explainWarnings(q2, m1.report);
  const req = await act(q2, "boss", "quarter.sign", { report: m1.report, fingerprint: m1.fingerprint });
  assert.equal((await answer(q2, "boss2", req.key, true)).status, "done");
  await until(q2, "2027-07-01");
  await ok(q2, "office", "quarter.make", { period: "2027-06-30" });
  const x = await quarterRead(q2.pool, q2, await dayOf(q2)); assert.ok(x.view);
  const c = x.view.checks.find((k) => k.id === "last-quarter")!;
  assert.equal(c.pass, true, c.text);
  assert.match(c.text, /Last signed equity/);
  // A signed report from an older quarter is never used as "last quarter".
  assert.equal(await signedPrior(b.pool, "051", "2027-06-30"), null);
  assert.equal(await signedPrior(q2.pool, "051", "2027-09-30"), null);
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
    services: unknown[]; comments: { answer: string | null }[]; publicFile: { item: string; status: string }[]; size: { small: number; intermediate: number; assets: (number | null)[]; class: string } | null;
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
  assert.ok(r.size && r.size.class === "unknown" && r.size.small === 164_900_000_000 && r.size.intermediate === 41_200_000_000 && r.size.assets[0] === null && (r.size.assets[1] ?? 0) > 0);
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
  assert.equal(bad.ok, false); assert.equal(bad.failures.length, 8, JSON.stringify(bad.failures));
  assert.deepEqual(bad.failures.map((f) => f.file).sort(), ["accounts", "accounts", "customers", "customers", "history", "holds", "loans", "loans"]);
  assert.equal(bad.totals["customers"]!.oldCount, 5); assert.equal(bad.totals["customers"]!.loadedCount, 3);
  assert.equal(bad.totals["accounts"]!.loadedCount, 3); assert.equal(bad.totals["accounts"]!.oldCents, 1248000); assert.equal(bad.totals["accounts"]!.loadedCents, 1248000);
  assert.equal(bad.totals["loans"]!.loadedCount, 1); assert.equal(bad.totals["loans"]!.oldCount, 3);
  assert.deepEqual(bad.proof, []);
  // A balance below zero loads as an overdrawn account.
  const over = await one<{ bal: number }>(mb.pool, "select (-a.balance)::bigint bal from deposit d join acct a on a.id = d.id join moving_id m on m.kind = 'account' and m.new = d.id where m.old = 'A-90004'");
  assert.equal(over?.bal, -2_000);

  // Fix the rows in memory and load into another new empty database.
  const fixed: Record<string, string> = {
    customers: "id,name,kind,address,tax_last4,since,tax_number\nC-90001,Ada Oldfield,person,12 Aspen Street Vista Verde,1111,2020-03-04,900001111\nC-90002,Ben Oldfield,person,44 River Road Vista Verde,2222,2021-05-06,900002222\nC-90003,Cora Main,person,9 Main Street Vista Verde,3333,2022-01-02,900003333\nC-90004,Cora Oldfield,person,77 Mesa Lane Vista Verde,4444,2023-07-08,900004444\n",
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
  assert.equal(cmp.days, 31); assert.equal(cmp.rows, 217); assert.equal(cmp.mismatches, 0);
  assert.ok(cmp.lines.every((l) => l.match));
  assert.equal(cmp.lines.find((l) => l.account === "A-90002" && l.day === "2026-10-31")!.ourBalance, 1_003_100);
  assert.equal(cmp.lines.find((l) => l.account === "A-90004" && l.day === "2026-10-31")!.ourBalance, 2_006);

  // A column map from the screen lets the old file use another name for a column.
  const renamed = { ...fixed, customers: fixed["customers"]!.replace("id,name", "cust_num,name") };
  const good3 = await loadOld(mb3, renamed, { day: "2026-10-01", map: new Map([["customers:cust_num", "id"]]) }); assert.equal(good3.ok, true);
  const wrong = "account_id,day,balance,accrued_interest\nA-90001,2026-10-01,2500.00,0.00\nA-90002,2026-10-01,10000.00,2.00\nA-90003,2026-10-01,300.00,0.00\nA-90004,2026-10-01,20.00,0.00\nL-90001,2026-10-01,5000.00,0.82\nL-90002,2026-10-01,1200.00,0.26\nL-90003,2026-10-01,1200.00,0.26\n";
  const diff = await compareOld(mb3, wrong);
  assert.equal(diff.ok, false); assert.equal(diff.mismatches, 1); assert.equal(diff.days, 1);
  assert.equal(diff.lines.find((l) => !l.match)!.account, "A-90002");

  // The Moving page read shows the last report and the column map.
  const view = await movingRead(mb2.pool, "moving2", await dayOf(mb2)) as { load: { ok: boolean } | null; compare: { ok: boolean } | null; mapping: { file: string; columns: { ours: string; theirs: string }[] }[]; historyCount: number; sample: string };
  assert.equal(view.load!.ok, true); assert.equal(view.compare!.ok, true); assert.equal(view.historyCount, 2); assert.equal(view.mapping.length, 7);
  assert.ok(!view.sample.includes("--replace"));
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
  // The page reads these fields too. Without them it breaks, and it cannot say how many official checks are not run.
  for (const f of ["officialHeld", "officialTotal", "notHeld", "reasons", "isCu", "changed"]) assert.ok(f in q.json(), `the page needs ${f}`);
  const qd = q.json() as { period: string; preview: boolean; report: { lines: unknown[]; counts: { filled: number; zero: number; unknown: number } }; id: number | null; versions: { id: number }[] };
  assert.equal(qd.period, "2026-12-31"); assert.equal(qd.preview, false); assert.ok(qd.report.lines.length > 100); assert.ok(qd.id !== null);
  assert.equal(qd.versions.length, 2, "the signed version keeps its file link too");
  const csv = await get(`returns/quarter/${qd.id}/draft.csv`, office); assert.equal(csv.statusCode, 200); assert.match(String(csv.headers["content-type"]), /text\/csv/); assert.match(csv.body, /^code,value,unit/);
  const oldCsv = await get(`returns/quarter/${qd.versions[qd.versions.length - 1]!.id}/draft.csv`, office); assert.equal(oldCsv.statusCode, 200);
  assert.equal((await get("returns/quarter/999999/draft.csv", office)).statusCode, 404);
  const com = await get("returns/community", teller); assert.equal(com.statusCode, 200, com.body); assert.ok(com.json().people.length > 0);
  assert.equal((await get("returns/community", board)).statusCode, 403);
  assert.equal((await get("returns/parent", board)).statusCode, 200);
  assert.equal((await get("returns/moving", office)).statusCode, 200);
  assert.equal((await get("returns/moving", board)).statusCode, 403);
  assert.ok(!q.body.includes("Ann Arbor") && !q.body.includes("900112222"));
  // A bank with no ended quarter gets a preview of the running quarter; nobody can sign it.
  const tok = randomUUID();
  await npo.pool.query("insert into session (token_hash, staff, expires) values ($1, 'office', now() + interval '5 minutes')", [sha256(tok)]);
  const preview = await app.inject({ url: "/api/returns_npo/returns/quarter", headers: { cookie: `cb_returns_npo=${tok}` } });
  assert.equal(preview.statusCode, 200, preview.body);
  const pj = preview.json() as { saved: boolean; preview: boolean; id: number | null; report: { lines: unknown[] } };
  assert.equal(pj.saved, false); assert.equal(pj.preview, true); assert.equal(pj.id, null); assert.ok(pj.report.lines.length > 100);
  await refused(npo, "office", "quarter.make", { period: "2026-12-31" }, /after its quarter ends/);
});

test("a changed quarterly report cannot be signed by an old yes (fingerprint)", async () => {
  const fp = await bank("returns_fp", "bank", "2026-10-05");
  try {
    const who = await customer(fp, "Fay Print", "person");
    await open(fp, who, "savings", 1_000_000);
    await until(fp, "2027-01-01");
    const made = await ok<{ report: number; version: number; fingerprint: string }>(fp, "office", "quarter.make", { period: "2026-12-31" });
    await explainWarnings(fp, made.report);
    const first = await act(fp, "boss", "quarter.sign", { report: made.report, fingerprint: made.fingerprint });
    assert.equal(first.status, "waiting");
    // The books at the quarter end change, and the draft is refreshed in place.
    // Money moves between two cash lines, so the books still add up and no check fails.
    await fp.pool.query("update day_balance set balance = balance + case gl when '1000' then 1000 else -1000 end where day = '2026-12-31' and gl in ('1000','1010')");
    const again = await ok<{ report: number; version: number; fingerprint: string }>(fp, "office", "quarter.make", { period: "2026-12-31" });
    assert.equal(again.report, made.report); assert.equal(again.version, 1); assert.notEqual(again.fingerprint, made.fingerprint);
    const yes = await answer(fp, "boss2", first.key, true);
    assert.equal(yes.status, "refused");
    assert.match(yes.error ?? "", /changed/i);
    assert.equal((await one<{ signed_by: string | null }>(fp.pool, "select signed_by from quarter_report where id = $1", [made.report]))!.signed_by, null);
    await explainWarnings(fp, again.report);
    const second = await act(fp, "boss", "quarter.sign", { report: again.report, fingerprint: again.fingerprint });
    assert.equal(second.status, "waiting");
    assert.equal((await answer(fp, "boss2", second.key, true)).status, "done");
    await clean(fp);
  } finally { await fp.pool.end(); }
});

test("moving posts accrued interest at the move and the books match", async () => {
  const m = await newMoving("test_returns_moving4");
  try {
    const r = await loadOld(m, {
      customers: "id,name,kind,address,tax_last4,since\nC-90001,Ines Accrued,person,,,2020-01-01\n",
      accounts: "account_id,customer_id,product,opened\nA-1,C-90001,savings,2020-01-01\n",
      balances: "account_id,balance,accrued_interest,as_of\nA-1,1000.00,1.25,2026-10-01\n"
    }, { day: "2026-10-01" });
    assert.equal(r.ok, true, JSON.stringify(r.failures));
    assert.deepEqual(r.proof, []);
    assert.deepEqual(r.totals["accounts"], { oldCount: 1, loadedCount: 1, oldCents: 100_000, loadedCents: 100_000 });
    const dep = await one<{ accrued: string; balance: number }>(m.pool, "select d.accrued, (-a.balance)::bigint balance from deposit d join acct a on a.id = d.id join moving_id m on m.kind = 'account' and m.new = d.id where m.old = 'A-1'");
    assert.equal(dep!.accrued, "125"); assert.equal(dep!.balance, 100_000);
    const gl = async (code: string): Promise<number> => (await one<{ v: number }>(m.pool, "select coalesce(sum(balance), 0)::bigint v from acct where gl = $1", [code]))!.v;
    assert.equal(await gl("2100"), -125);
    assert.equal(await gl("5000"), 125);
    assert.deepEqual(await proof(m.pool, true), []);
  } finally { await m.pool.end(); }
});

test("moving loads certificate terms, late loans with their amounts, and zero or overdrawn accounts", async () => {
  const m = await newMoving("test_returns_moving5");
  try {
    const r = await loadOld(m, {
      customers: "id,name,kind,address,tax_last4,since\nC-90001,Cora Cert,person,,,2020-01-01\nC-90002,Cal Cash,person,,,2020-01-01\n",
      accounts: "account_id,customer_id,product,opened,matures,rate\nA-1,C-90001,cd12,2025-06-01,2026-12-01,4.5\nA-2,C-90002,savings,2020-01-01,,\nA-3,C-90002,checking,2021-01-01,,\n",
      balances: "account_id,balance,accrued_interest,as_of\nA-1,10000.00,37.50,2026-10-01\nA-2,0.00,0.00,2026-10-01\nA-3,-20.00,0.00,2026-10-01\n",
      loans: "loan_id,customer_id,purpose,principal,rate,payments_left,next_due,due_day,autopay_account,accrued_interest,days_late,late_fees,payment\nL-1,C-90001,Car,5000.00,6,12,2026-09-01,1,,1.23,30,25.00,450.00\nL-2,C-90002,Personal,1000.00,5,6,2026-10-01,1,,0.00,0,0.00,100.00\n"
    }, { day: "2026-10-01" });
    assert.equal(r.ok, true, JSON.stringify({ f: r.failures, p: r.proof }));
    assert.deepEqual(r.failures, []); assert.deepEqual(r.proof, []);
    const dep = await one<{ opened: string; matures: string; rate: string; accrued: string }>(m.pool, "select d.opened, d.matures, d.rate::text rate, d.accrued from deposit d join moving_id m on m.kind = 'account' and m.new = d.id where m.old = 'A-1'");
    assert.equal(dep!.opened, "2025-06-01"); assert.equal(dep!.matures, "2026-12-01"); assert.equal(dep!.rate, "4.5"); assert.equal(dep!.accrued, "3750");
    const term = await one<{ n: number }>(m.pool, "select count(*)::int n from deposit_term dt join moving_id m on m.kind = 'account' and m.new = dt.deposit where m.old = 'A-1' and dt.from_day = '2025-06-01' and dt.rate = 4.5");
    assert.equal(term!.n, 1);
    const balances = await many<{ old: string; bal: number }>(m.pool, "select m.old, (-a.balance)::bigint bal from moving_id m join deposit d on d.id = m.new join acct a on a.id = m.new where m.kind = 'account' order by m.old");
    assert.deepEqual(balances.map((x) => [x.old, x.bal]), [["A-1", 1_000_000], ["A-2", 0], ["A-3", -2_000]]);
    const l1 = await one<{ status: string; state: { day: string; principal: number; accrued: string; fees: number }; owed: { due: string; amount: number }[] }>(m.pool, "select l.status, l.state, l.owed from loan l join moving_id m on m.kind = 'loan' and m.new = l.id where m.old = 'L-1'");
    assert.equal(l1!.status, "active"); assert.equal(l1!.state.day, "2026-10-01"); assert.equal(l1!.state.principal, 500_000);
    assert.equal(l1!.state.accrued, "123"); assert.equal(l1!.state.fees, 2_500);
    assert.equal(l1!.owed[0]!.due, "2026-09-01"); assert.equal(l1!.owed[0]!.amount, 45_000);
    const l2 = await one<{ state: { day: string }; owed: { due: string; amount: number }[] }>(m.pool, "select l.state, l.owed from loan l join moving_id m on m.kind = 'loan' and m.new = l.id where m.old = 'L-2'");
    assert.equal(l2!.owed[0]!.due, "2026-10-01"); assert.equal(l2!.owed[0]!.amount, 10_000);
    const gl = async (code: string): Promise<number> => (await one<{ v: number }>(m.pool, "select coalesce(sum(balance), 0)::bigint v from acct where gl = $1", [code]))!.v;
    assert.equal(await gl("1220"), 123); assert.equal(await gl("1230"), 2_500); assert.equal(await gl("2100"), -3_750);
    assert.deepEqual(await proof(m.pool, true), []);
  } finally { await m.pool.end(); }
});

test("each moving row has its own savepoint, so a failed row leaves nothing", async () => {
  const m = await newMoving("test_returns_moving6");
  try {
    const r = await loadOld(m, {
      customers: "id,name,kind,address,tax_last4,since\nC-90009,City Fund,government,,,2020-01-01\nC-90002,Pat Person,person,,,2020-01-01\n",
      accounts: "account_id,customer_id,product,opened\nA-GOV,C-90009,checking,2020-01-01\nA-OK,C-90002,checking,2020-01-01\n",
      balances: "account_id,balance,accrued_interest,as_of\nA-GOV,600000.00,0.00,2026-10-01\nA-OK,100.00,0.00,2026-10-01\n"
    }, { day: "2026-10-01" });
    assert.equal(r.ok, false);
    assert.ok(r.failures.some((f) => f.key === "A-GOV" && f.file === "balances"), JSON.stringify(r.failures));
    assert.equal((await one<{ n: number }>(m.pool, "select count(*)::int n from deposit where customer = 'C-90009'"))!.n, 0);
    assert.equal((await one<{ n: number }>(m.pool, "select count(*)::int n from moving_id where old = 'A-GOV'"))!.n, 0);
    assert.equal((await one<{ n: number }>(m.pool, "select count(*)::int n from entry where customer = 'C-90009'"))!.n, 0);
    assert.equal((await one<{ n: number }>(m.pool, "select count(*)::int n from moving_id where old = 'A-OK'"))!.n, 1);
    assert.equal(r.totals["accounts"]!.loadedCount, 1);
    assert.deepEqual(r.proof, []); assert.deepEqual(await proof(m.pool, true), []);
  } finally { await m.pool.end(); }
});

test("moving load totals are read back from the books, not from the file", async () => {
  const m = await newMoving("test_returns_moving7");
  try {
    const r = await loadOld(m, {
      customers: "id,name,kind,address,tax_last4,since\nC-90001,Ada Row,person,,,2020-01-01\n",
      accounts: "account_id,customer_id,product,opened\nA-1,C-90001,checking,2020-01-01\nA-2,C-90001,checking,2020-01-01\n",
      balances: "account_id,balance,accrued_interest,as_of\nA-1,100.00,0.00,2026-10-01\nA-2,50.00,0.00,2026-09-30\n"
    }, { day: "2026-10-01" });
    assert.equal(r.ok, false);
    assert.equal(r.totals["accounts"]!.oldCents, 15_000);
    assert.equal(r.totals["accounts"]!.loadedCents, 10_000);
    assert.equal(r.totals["accounts"]!.loadedCount, 1);
    assert.ok(r.failures.some((f) => f.key === "A-2"));
    assert.deepEqual(r.proof, []);
  } finally { await m.pool.end(); }
});

test("the compare flags missing days, missing accounts and a number used by an account and a loan", async () => {
  const m1 = await newMoving("test_returns_moving8");
  const m2 = await newMoving("test_returns_moving9");
  const m3 = await newMoving("test_returns_moving10");
  try {
    const base = {
      customers: "id,name,kind,address,tax_last4,since\nC-90001,Ada Row,person,,,2020-01-01\n",
      loans: "loan_id,customer_id,purpose,principal,rate,payments_left,next_due,due_day,autopay_account\nL-1,C-90001,Personal,1000.00,5,6,2026-11-15,15,\n"
    };
    assert.equal((await loadOld(m1, { ...base, accounts: "account_id,customer_id,product,opened\nA-1,C-90001,checking,2020-01-01\n", balances: "account_id,balance,accrued_interest,as_of\nA-1,1000.00,0.00,2026-10-01\n" }, { day: "2026-10-01" })).ok, true);
    const gap = await compareOld(m1, "account_id,day,balance,accrued_interest\nA-1,2026-10-01,1000.00,0.00\nL-1,2026-10-01,1000.00,0.14\nA-1,2026-10-03,1000.00,0.00\nL-1,2026-10-03,1000.00,0.41\n");
    assert.equal(gap.ok, false);
    assert.ok(gap.failures.some((f) => /no rows for day 2026-10-02/.test(f.why)), JSON.stringify(gap.failures));

    assert.equal((await loadOld(m2, {
      customers: base.customers,
      accounts: "account_id,customer_id,product,opened\nA-1,C-90001,checking,2020-01-01\nA-2,C-90001,checking,2020-01-01\n",
      balances: "account_id,balance,accrued_interest,as_of\nA-1,1000.00,0.00,2026-10-01\nA-2,200.00,0.00,2026-10-01\n"
    }, { day: "2026-10-01" })).ok, true);
    const miss = await compareOld(m2, "account_id,day,balance,accrued_interest\nA-1,2026-10-01,1000.00,0.00\n");
    assert.equal(miss.ok, false);
    assert.ok(miss.failures.some((f) => /Account A-2 has no row/.test(f.why)), JSON.stringify(miss.failures));

    assert.equal((await loadOld(m3, {
      customers: base.customers,
      accounts: "account_id,customer_id,product,opened\nX-1,C-90001,checking,2020-01-01\n",
      balances: "account_id,balance,accrued_interest,as_of\nX-1,1000.00,0.00,2026-10-01\n",
      loans: "loan_id,customer_id,purpose,principal,rate,payments_left,next_due,due_day,autopay_account\nX-1,C-90001,Personal,1000.00,5,6,2026-11-15,15,\n"
    }, { day: "2026-10-01" })).ok, true);
    const both = await compareOld(m3, "account_id,day,balance,accrued_interest\nX-1,2026-10-01,1000.00,0.00\n");
    assert.equal(both.ok, false);
    assert.ok(both.failures.some((f) => /both an account and a loan/.test(f.why)), JSON.stringify(both.failures));
  } finally {
    for (const x of [m1, m2, m3]) assert.deepEqual(await proof(x.pool, true), []);
    for (const x of [m1, m2, m3]) await x.pool.end();
  }
});

test("bought participations count in the 5300 loan list, late loans, count and checks", async () => {
  const cu2 = await bank("returns_cu2", "cu", "2026-10-10");
  try {
    await cu2.pool.query(
      "insert into bought (id, lender, loan, borrower, purpose, rate, matures, whole, amount, status, part, seq, paid_over, days_late) values ('P-1','bank','L-9','Sam Business','Small business','6','2030-01-01',500000,200000,'active',$1,1,0,75)",
      [JSON.stringify({ principal: 200_000, income: 0, interestPaid: 0, collected: 0, lost: 0 })]);
    await tx(cu2.pool, async (q) => { await post({ q, bank: cu2, day: await dayOf(cu2), staff: "system", command: null }, { kind: "part", memo: "Our part of a partner loan" }, [[GL.partsBought, 200_000], [GL.fed, -200_000]]); });
    const day = await dayOf(cu2), rep = await buildReport(cu2.pool, cu2, day, "5300", quarterEndOf(day));
    const map = Object.fromEntries(rep.lines.map((l) => [l.code, l]));
    assert.equal(map["400P"]!.value, 200_000);
    assert.equal(map["025B1"]!.value, 200_000);
    assert.equal(map["025B"]!.value, 200_000);
    assert.equal(map["025A"]!.value, 1);
    assert.equal(map["041B"]!.value, 200_000);
    assert.equal(map["041A"]!.value, 1);
    const checks = Object.fromEntries(rep.checks.map((c) => [c.id, c]));
    assert.equal(checks["loans"]!.pass, true, checks["loans"]!.text);
    assert.equal(checks["loans-list"]!.pass, true);
    assert.equal(checks["placed"]!.pass, true);
    assert.deepEqual(await proof(cu2.pool, true), []);
  } finally { await cu2.pool.end(); }
});

test("bought parts count in 051 insider and late loans, and unknown splits say not known", async () => {
  const pb = await bank("returns_pb", "bank", "2026-10-10");
  try {
    const pam = await customer(pb, "Pam Owner", "person");
    const acct = await open(pb, pam, "checking", 1_000_000);
    const hank = await customer(pb, "Hank Home", "person");
    const hacct = await open(pb, hank, "checking", 1_000_000);
    await pb.pool.query("update customer set insider = true where id = $1", [pam]);
    const hl = await loan(pb, hank, { amount: 1_000_000, rate: "5", count: 24, purpose: "Home" });
    await ok(pb, "lender", "loan.fund", { loan: hl, to: hacct });
    await pb.pool.query(
      "insert into bought (id, lender, loan, borrower, purpose, rate, matures, whole, amount, status, part, seq, paid_over, days_late) values ('P-1','cu','L-9','Pam Owner','Small business','6','2030-01-01',300000,300000,'active',$1,1,0,45)",
      [JSON.stringify({ principal: 300_000, income: 0, interestPaid: 0, collected: 0, lost: 0 })]);
    await tx(pb.pool, async (q) => { await post({ q, bank: pb, day: await dayOf(pb), staff: "system", command: null }, { kind: "part", memo: "Our part of a partner loan" }, [[GL.partsBought, 300_000], [GL.fed, -300_000]]); });
    const day = await dayOf(pb), rep = await buildReport(pb.pool, pb, day, "051", quarterEndOf(day));
    const map = Object.fromEntries(rep.lines.map((l) => [l.code, l]));
    assert.equal(map["RCON 5367"]!.value, null, "first lien split is not known");
    assert.equal(map["RCON 5368"]!.value, null, "junior lien split is not known");
    assert.equal(map["RCON 5367"]!.state, "unknown");
    assert.equal(map["RCON 1766"]!.value, 300_000, "bought commercial part");
    assert.equal(map["RCON 6164"]!.value, 300_000, "bought part of an insider loan");
    assert.equal(map["RCON 1406"]!.value, 300_000, "bought late part");
    assert.equal(map["RCON 2122"]!.value, 1_300_000);
    assert.equal(map["RCON B528"]!.value, 1_300_000);
    const checks = Object.fromEntries(rep.checks.map((c) => [c.id, c]));
    assert.equal(checks["rc-c"]!.pass, true, checks["rc-c"]!.text);
    assert.equal(checks["placed"]!.pass, true);
    assert.deepEqual(await proof(pb.pool, true), []);
  } finally { await pb.pool.end(); }
});

test("charge-offs and recoveries come from the year's loan events, and the allowance rolls forward", async () => {
  const ch = await bank("returns_ch", "bank", "2026-12-01");
  try {
    const who = await customer(ch, "Cara Loss", "person");
    const acct = await open(ch, who, "checking", 500_000);
    const l = await loan(ch, who, { amount: 500_000, rate: "6", count: 24, purpose: "Personal", dueDay: 15 });
    await ok(ch, "lender", "loan.fund", { loan: l, to: acct });
    await until(ch, "2027-01-01");
    await ok(ch, "lender", "loan.lose", { loan: l, why: "test write-off" });
    await ok(ch, "teller", "loan.pay", { loan: l, amount: 100_000, from: acct });
    await until(ch, "2027-04-01");
    const made = await ok<{ report: number; fingerprint: string }>(ch, "office", "quarter.make", { period: "2027-03-31" });
    const x = await quarterRead(ch.pool, ch, await dayOf(ch)); assert.ok(x.view);
    const map = Object.fromEntries(x.view.lines.map((k) => [k.code, k]));
    assert.equal(map["RIAD 4635"]!.value, 500_000);
    assert.equal(map["RIAD C079"]!.value, 500_000);
    assert.equal(map["RIAD 4605"]!.value, 100_000);
    const checks = Object.fromEntries(x.view.checks.map((k) => [k.id, k]));
    assert.equal(checks["rbi"]!.pass, true, checks["rbi"]!.text);
    assert.equal(checks["placed"]!.pass, true);
    assert.ok(made.report > 0);
    await clean(ch);
  } finally { await ch.pool.end(); }
});

test("the moving command line refuses a live database and the admin sees counts only", async () => {
  assert.equal(await databaseExists("test_returns"), true);
  assert.equal(await madeByLoader("test_returns"), false);
  const report = {
    day: "2026-10-01", ok: false,
    files: [{ file: "balances.csv", rows: 1, failed: 1 }],
    totals: { accounts: { oldCount: 1, loadedCount: 0, oldCents: 123456, loadedCents: 0 }, history: { oldCount: 2, loadedCount: 2, oldCents: null, loadedCents: null } },
    failures: [{ file: "balances", row: 2, key: "A-77777", why: "Balance 123456 is not an amount." }], proof: []
  };
  const cmp = { day: "2026-10-31", first: "2026-10-01", last: "2026-10-31", ok: false, days: 1, rows: 1, mismatches: 1, failures: [{ file: "daily", row: 2, key: "A-77777", why: "Balance 123456 differs." }], lines: [{ day: "2026-10-01", account: "A-77777", ourAccount: "A-00001", oldBalance: 123456, ourBalance: 0, oldInterest: 0, ourInterest: 0, match: false }], proof: [] };
  await b.pool.query("insert into moving_run (day, what, ok, made_by, report) values ('2026-10-01','load',false,'command line (test)',$1)", [JSON.stringify(report)]);
  await b.pool.query("insert into moving_run (day, what, ok, made_by, report) values ('2026-10-31','compare',false,'command line (test)',$1)", [JSON.stringify(cmp)]);
  const session = async (staff: string): Promise<string> => { const t = randomUUID(); await b.pool.query("insert into session (token_hash, staff, expires) values ($1, $2, now() + interval '5 minutes')", [sha256(t), staff]); return `cb_returns=${t}`; };
  const get = (path: string, cookie?: string): ReturnType<FastifyInstance["inject"]> => app.inject({ url: `/api/returns/${path}`, headers: cookie ? { cookie } : {} }) as never;
  const admin = await get("returns/moving", await session("admin"));
  assert.equal(admin.statusCode, 200, admin.body);
  assert.ok(!admin.body.includes("A-77777") && !admin.body.includes("123456"), "the admin sees counts only");
  const aj = admin.json() as { historyCount: number; load: { report: { totals: { accounts: { oldCount: number; oldCents: number | null } }; failures: unknown[] } }; compare: { report: { mismatches: number; lines: unknown[] } } };
  assert.equal(aj.historyCount, 2, "history rows from a --report-to load are shown from the report");
  assert.equal(aj.load.report.totals.accounts.oldCount, 1);
  assert.equal(aj.load.report.totals.accounts.oldCents, null);
  assert.equal(aj.load.report.failures.length, 0);
  assert.equal(aj.compare.report.mismatches, 1);
  assert.equal(aj.compare.report.lines.length, 0);
  const office = await get("returns/moving", await session("office"));
  assert.equal(office.statusCode, 200);
  assert.ok(office.body.includes("A-77777"));
});
