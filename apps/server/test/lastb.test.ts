import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { after, before, test } from "node:test";
import type { FastifyInstance } from "fastify";
import { many, one } from "../src/db.ts";
import type { Bank } from "../src/db.ts";
import { totals, trial } from "../src/ledger.ts";
import { buildServer } from "../src/server.ts";
import { sha256 } from "../src/secrets.ts";
import { buildReport, loadDefs, formFor } from "../src/areas/returns/form.ts";
import { quarterRead } from "../src/areas/returns/quarter.ts";
import { parentRead, PARENT_FIELDS } from "../src/areas/returns/parent.ts";
import { act, answer, bank, clean, customer, dayOf, loan, ok, open, refused, until } from "./helpers.ts";

let b: Bank, cu: Bank, npo: Bank, city: Bank, app: FastifyInstance;
const flowResult = async (x: Bank, from: string, to: string): Promise<number> => {
  const rows = await many<{ code: string; total: number }>(x.pool, "select g.code, sum(l.amount)::bigint total from line l join entry e on e.id = l.entry join acct a on a.id = l.acct join gl g on g.code = a.gl where e.day >= $1 and e.day <= $2 and e.kind <> 'year-end' and (left(g.code, 1) = '4' or left(g.code, 1) = '5') group by g.code", [from, to]);
  return -rows.filter((r) => r.code[0] === "4").reduce((n, r) => n + r.total, 0) - rows.filter((r) => r.code[0] === "5").reduce((n, r) => n + r.total, 0);
};

before(async () => {
  b = await bank("lastb_bank", "bank", "2026-12-28");
  const ann = await customer(b, "Last B Person", "person");
  const chk = await open(b, ann, "checking", 2_000_000), sav = await open(b, ann, "savings", 5_000_000);
  await open(b, ann, "cd12", 1_000_000);
  const L = await loan(b, ann, { amount: 500_000, rate: "6", count: 24, purpose: "Car" });
  await ok(b, "lender", "loan.fund", { loan: L, to: chk });
  const biz = await customer(b, "Last B Bakery", "business");
  const ba = await open(b, biz, "checking", 1_500_000);
  const BL = await loan(b, biz, { amount: 3_000_000, rate: "7", count: 36, purpose: "Small business", dueDay: 10 });
  await ok(b, "lender", "loan.fund", { loan: BL, to: ba });
  assert.ok(chk && sav); await until(b, "2027-01-01");

  cu = await bank("lastb_cu", "cu", "2026-12-28");
  const mia = await customer(cu, "Last B Member", "person");
  await open(cu, mia, "share", 1_000_000); await open(cu, mia, "checking", 500_000); await open(cu, mia, "cd12", 1_000_000);
  const CL = await loan(cu, mia, { amount: 300_000, rate: "8", count: 24, purpose: "Car" });
  await ok(cu, "lender", "loan.fund", { loan: CL, to: (await many<{ id: string }>(cu.pool, "select d.id from deposit d join product p on p.id = d.product where p.type = 'checking' limit 1"))[0]!.id });
  await until(cu, "2027-01-01");

  npo = await bank("lastb_npo", "npo", "2026-12-28"); npo.cfg.owner = "Last B Neighbors Fund (test)";
  const nwho = await customer(npo, "Last B Neighbor", "person");
  await open(npo, nwho, "savings", 1_000_000);
  await until(npo, "2027-01-01");

  city = await bank("lastb_city", "city", "2026-12-28");
  const cityFund = await customer(city, "City of Last B", "government");
  await open(city, cityFund, "savings", 1_000_000);
  app = buildServer(new Map([["lastb_bank", b], ["lastb_npo", npo]]), { web: "/nowhere" });
});
after(async () => {
  await app.close();
  for (const x of [b, cu, npo, city]) { await clean(x); await x.pool.end(); }
});

test("the form files have the official schedules and every line has one source", () => {
  const d051 = loadDefs("051"), d5300 = loadDefs("5300");
  assert.deepEqual(d051.schedules.map((s) => s.id), ["RI", "RI-A", "RI-B", "RI-C", "RI-E", "RC", "RC-B", "RC-C", "RC-E", "RC-F", "RC-G", "RC-K", "RC-L", "RC-M", "RC-N", "RC-O", "RC-R", "RC-T", "SU"]);
  assert.deepEqual(d5300.schedules.map((s) => s.id), ["Assets", "Liabilities", "Income", "A-1", "A-2", "A-3", "A-4", "A-5", "A-6", "A-7", "A-8", "B-1", "B-2", "B-3", "B-4", "C-1", "C-2", "C-3", "C-4", "C-5", "D", "E", "F", "G", "H", "I"]);
  for (const form of ["051", "5300"] as const) {
    const d = loadDefs(form), codes = d.schedules.flatMap((s) => s.lines.map((l) => l.code));
    assert.equal(new Set(codes).size, codes.length, `duplicate code in ${form}`);
    assert.ok(codes.length > (form === "051" ? 1300 : 1100), `${form} has ${codes.length} lines`);
    for (const s of d.schedules) {
      assert.ok(s.lines.length > 0, `${form} ${s.id} is empty`);
      for (const l of s.lines) {
        const okHow = l.how === "typed" || (l.how !== null && (l.how.startsWith("fn:") || l.how.startsWith("gl:"))) || (l.how === null && l.report === "zero");
        assert.ok(okHow, `${form} ${l.code} has no source: ${String(l.how)}`);
        if (l.report === "zero") { assert.equal(l.why, "we do not do this"); assert.ok(l.zeroRule && l.zeroRule.length > 10, `${form} ${l.code} zero needs a rule`); }
        assert.ok(l.code && l.line && l.name.length > 2, `${form} line needs code, line and caption`);
      }
    }
    assert.ok((d.validityChecks ?? []).length >= 20, `${form} official validity checks are data`);
    assert.ok(d.source.includes("http") && (d.sendFormat?.accepted.length ?? 0) > 20 && (d.sendFormat?.missing.length ?? 0) > 20, `${form} source and send format are written`);
  }
  const c51 = d051.schedules.flatMap((s) => s.lines.map((l) => l.code));
  for (const code of ["RCON 0081", "RCON 2170", "RIAD 4107", "RIAD 4340", "RIAD 3210", "RCON 2122", "RCON 2215", "RCON 3381", "RCON 3814", "RCON 6164", "RCON 1406", "RCON F236", "RCOA P742", "RCOA A223", "RCON B556", "RCON 3645", "RCON FT00", "RCON A345", "RIAD C013", "RCON JJ04"]) assert.ok(c51.includes(code), `051 is missing ${code}`);
  const c53 = d5300.schedules.flatMap((s) => s.lines.map((l) => l.code));
  for (const code of ["010", "025B", "013", "SH0013", "661A", "997", "041B", "396", "703A", "400P", "SH0018", "IN0001", "618A", "SL0015", "RL0016", "RB0112", "LQ0860"]) assert.ok(c53.includes(code), `5300 is missing ${code}`);
  // Order: RC-1 starts with cash, then money at banks, then bonds; total assets comes after the parts.
  const rc = d051.schedules.find((s) => s.id === "RC")!.lines.map((l) => l.code);
  assert.ok(rc.indexOf("RCON 0081") < rc.indexOf("RCON 0071") && rc.indexOf("RCON 0071") < rc.indexOf("RCON JJ34") && rc.indexOf("RCON JJ34") < rc.indexOf("RCON 2170"));
});

test("the schedules add up with made-up data for a bank, a credit union and a nonprofit", async () => {
  for (const x of [b, npo]) {
    const day = await dayOf(x), rep = await buildReport(x.pool, x, day, "051", "2026-12-31");
    const map = Object.fromEntries(rep.lines.map((l) => [l.code, l]));
    const t = totals(await trial(x.pool));
    assert.equal(rep.lines.length, loadDefs("051").schedules.reduce((n, s) => n + s.lines.length, 0));
    assert.equal(map["RCON 2170"]!.value, t.assets);
    assert.equal(map["RCON 3210"]!.value, t.ownersMoney);
    assert.equal(map["RCON 2200"]!.value, t.deposits);
    assert.equal(map["RCON 2122"]!.value, t.loans);
    assert.equal(map["RCON B528"]!.value, t.loans);
    assert.equal((map["RCON B528"]!.value ?? 0) - (map["RCON 3123"]!.value ?? 0), map["RCON B529"]!.value);
    assert.equal((map["RIAD 4107"]!.value ?? 0) - (map["RIAD 4073"]!.value ?? 0), map["RIAD 4074"]!.value);
    assert.equal(map["RIAD 4340"]!.value, await flowResult(x, "2026-01-01", "2026-12-31"));
    assert.equal((map["RCON 2948"]!.value ?? 0) + (map["RCON G105"]!.value ?? 0), map["RCON 3300"]!.value);
    assert.equal(map["RCON 3300"]!.value, map["RCON 2170"]!.value);
    const checks = Object.fromEntries(rep.checks.map((c) => [c.id, c]));
    for (const id of ["balance", "rc-c", "rc-b", "rc-e", "ri", "ri-bottom"]) assert.equal(checks[id]!.pass, true, `${id}: ${checks[id]!.text}`);
    // No published data check may fail with these books.
    for (const c of rep.checks.filter((k) => /^V-051-/.test(k.id))) assert.notEqual(c.pass, false, `${c.id} ${c.name}: ${c.text}`);
    // Every schedule has its full set of lines for this institution.
    for (const s of rep.schedules) assert.equal(rep.lines.filter((l) => l.schedule === s.id).length, loadDefs("051").schedules.find((x) => x.id === s.id)!.lines.length, `${s.id} lines`);
  }
  const day = await dayOf(cu), rep = await buildReport(cu.pool, cu, day, "5300", "2026-12-31");
  const map = Object.fromEntries(rep.lines.map((l) => [l.code, l]));
  const t = totals(await trial(cu.pool));
  assert.equal(rep.lines.length, loadDefs("5300").schedules.reduce((n, s) => n + s.lines.length, 0));
  assert.equal(map["010"]!.value, t.assets);
  assert.equal(map["025B"]!.value, t.loans);
  assert.equal(map["013"]!.value, t.deposits);
  assert.equal(map["SH0013"]!.value, t.deposits);
  assert.equal(map["018"]!.value, t.deposits);
  assert.equal(map["997"]!.value, t.ownersMoney);
  assert.equal(map["661A"]!.value, await flowResult(cu, "2026-01-01", "2026-12-31"));
  const checks = Object.fromEntries(rep.checks.map((c) => [c.id, c]));
  for (const id of ["balance", "loans-list", "shares", "shares-2", "shares-3", "liabilities", "income"]) assert.equal(checks[id]!.pass, true, `${id}: ${checks[id]!.text}`);
  for (const c of rep.checks.filter((k) => /^V-5300-/.test(k.id))) assert.notEqual(c.pass, false, `${c.id} ${c.name}: ${c.text}`);
  for (const s of rep.schedules) assert.equal(rep.lines.filter((l) => l.schedule === s.id).length, loadDefs("5300").schedules.find((x) => x.id === s.id)!.lines.length, `${s.id} lines`);
  // The data checks are in the form file, not written one by one in code.
  const src = readFileSync(new URL("../src/areas/returns/form.ts", import.meta.url), "utf8");
  assert.ok(!src.includes("V-051-1"), "checks come from the data file");
});

test("a typed line is saved for the quarter with who and when; a worked line cannot be typed", async () => {
  const day = await dayOf(b), period = "2026-12-31";
  const def = loadDefs("051");
  const typedLine = def.schedules.flatMap((s) => s.lines).find((l) => l.how === "typed" && schedOfCode(def, l.code) !== "RC-R")!;
  const before = Object.fromEntries((await buildReport(b.pool, b, day, "051", period)).lines.map((l) => [l.code, l]));
  assert.equal(before[typedLine.code]!.state, "unknown");
  assert.equal(before[typedLine.code]!.why, "a person types it");
  const saved = await ok<{ form: string; period: string; code: string; value: number; day: string; made_by: string }>(b, "office", "quarter.typed", { period, code: typedLine.code, value: "125.50" });
  assert.equal(saved.form, "051"); assert.equal(saved.value, 12550); assert.equal(saved.made_by, "office"); assert.equal(saved.day, day);
  const after = Object.fromEntries((await buildReport(b.pool, b, day, "051", period)).lines.map((l) => [l.code, l]));
  assert.equal(after[typedLine.code]!.state, "filled");
  assert.equal(after[typedLine.code]!.value, 12550);
  assert.equal(after[typedLine.code]!.typed_by, "office");
  assert.equal(after[typedLine.code]!.typed_day, day);
  const row = await one<{ made_by: string; day: string }>(b.pool, "select made_by, day from quarter_typed where form = '051' and period = $1 and code = $2", [period, typedLine.code]);
  assert.equal(row!.made_by, "office"); assert.equal(row!.day, day);
  await refused(b, "office", "quarter.typed", { period, code: "RCON 2170", value: "5" }, /worked out from the books/);
  await refused(b, "office", "quarter.typed", { period: "2027-01-31", code: typedLine.code, value: "5" }, /quarter/);
  await refused(b, "office", "quarter.typed", { period: "2026-12-31", code: "NOT A CODE", value: "5" }, /not a line/);
  // A credit union typed line works the same way.
  const d53 = loadDefs("5300");
  const tl = d53.schedules.flatMap((s) => s.lines).find((l) => l.how === "typed")!;
  const cs = await ok<{ value: number }>(cu, "office", "quarter.typed", { period, code: tl.code, value: "42" });
  assert.equal(cs.value, 42);
  assert.equal((await one<{ made_by: string }>(cu.pool, "select made_by from quarter_typed where form = '5300' and code = $1", [tl.code]))!.made_by, "office");
});

function schedOfCode(def: ReturnType<typeof loadDefs>, code: string): string {
  return def.schedules.find((s) => s.lines.some((l) => l.code === code))?.id ?? "";
}

test("an ended quarter does not change after later books or after signing", async () => {
  const eb = await bank("lastb_end", "bank", "2026-12-28");
  try {
    const who = await customer(eb, "End Quarter Person", "person");
    await open(eb, who, "savings", 1_000_000);
    await until(eb, "2027-01-01");
    const period = "2026-12-31", day = await dayOf(eb);
    const made = await ok<{ report: number; fingerprint: string }>(eb, "office", "quarter.make", { period });
    const signedReq = await act(eb, "boss", "quarter.sign", { report: made.report, fingerprint: made.fingerprint });
    assert.equal(signedReq.status, "waiting");
    assert.equal((await answer(eb, "boss2", signedReq.key, true)).status, "done");
    const fixed = await quarterRead(eb.pool, eb, day); assert.ok(fixed.view);
    const assets = fixed.view.lines.find((l) => l.code === "RCON 2170")!.value!;
    const line = fixed.view.lines.find((l) => l.how === "typed")!;
    // A later book on the next day and a typed value for the same quarter do not change the signed report.
    await open(eb, who, "checking", 7_000_000);
    const day2 = await dayOf(eb);
    await refused(eb, "office", "quarter.typed", { period, code: line.code, value: "10" }, /signed and cannot change/);
    const again = await quarterRead(eb.pool, eb, day2); assert.ok(again.view);
    assert.equal(again.view.lines.find((l) => l.code === "RCON 2170")!.value, assets);
    const built = await buildReport(eb.pool, eb, day2, "051", period);
    assert.equal(built.lines.find((l) => l.code === "RCON 2170")!.value, assets);
    assert.equal((await one<{ lines: unknown[] }>(eb.pool, "select lines from quarter_report where id = $1", [made.report]))!.lines.length, fixed.view.lines.length);
  } finally { await clean(eb); await eb.pool.end(); }
});

test("owner company forms list every item in form order, save typed fields with who and when, and a city bank has neither form", async () => {
  const day = await dayOf(npo), p = await parentRead(npo.pool, npo, day) as {
    forms: { id: string }[]; papers: Record<"Y-6" | "Y-9SP" | "Y-10", { period: string; rows: { label: string; value: string; source: string; code?: string; by?: string | null; day?: string | null }[]; checks?: { pass: boolean | null }[] }>;
    parentFields: Record<"Y-6" | "Y-9SP" | "Y-10", { name: string }[]>; checks: Record<string, unknown[]>; cityBank?: boolean;
  };
  assert.deepEqual(p.forms.map((f) => f.id), ["Y-6", "Y-9SP", "Y-10"]);
  for (const f of ["Y-6", "Y-9SP", "Y-10"] as const) {
    assert.ok(PARENT_FIELDS[f].length >= (f === "Y-10" ? 250 : f === "Y-9SP" ? 120 : 60), `${f} item list is complete`);
    assert.equal(p.papers[f].rows.length, PARENT_FIELDS[f].length, `${f} draft has every item`);
    assert.equal(p.papers[f].rows[0]!.label, PARENT_FIELDS[f][0]!.label, `${f} draft is in form order`);
  }
  // Worked Y-9SP items come from the books; Y-6 cover name and report date come from the program.
  const y9 = Object.fromEntries(p.papers["Y-9SP"].rows.filter((r) => r.code).map((r) => [r.code!, r]));
  const t = totals(await trial(npo.pool));
  assert.equal(y9["BHSP 3239"]!.source, "from the program");
  assert.ok(y9["BHSP 3239"]!.value.includes((t.ownersMoney / 100).toLocaleString("en-US", { minimumFractionDigits: 2 })));
  assert.equal(y9["BHSP 8519"]!.source, "from the program");
  assert.equal(p.papers["Y-9SP"].checks!.length, 14);
  const y6 = Object.fromEntries(p.papers["Y-6"].rows.filter((r) => r.code).map((r) => [r.code!, r]));
  assert.equal(y6["RSSD 9017"]!.value, "Last B Neighbors Fund (test)");
  assert.equal(y6["RSSD 9999"]!.value, p.papers["Y-6"].period);
  // Typed fields are saved for that period with who and when.
  const field = "Report Item 2a PV67";
  assert.ok(PARENT_FIELDS["Y-6"].some((f) => f.name === field));
  await ok(npo, "office", "parent.fill", { form: "Y-6", period: p.papers["Y-6"].period, values: { [field]: "Yes" } });
  const p2 = await parentRead(npo.pool, npo, day) as typeof p;
  const row = p2.papers["Y-6"].rows.find((r) => r.label === PARENT_FIELDS["Y-6"].find((f) => f.name === field)!.label)!;
  assert.equal(row.source, "typed by staff"); assert.equal(row.value, "Yes"); assert.equal(row.by, "office"); assert.equal(row.day, await dayOf(npo));
  // A city owns its bank directly: no FR Y-6, no FR Y-9SP, no FR Y-10.
  const cityP = await parentRead(city.pool, city, await dayOf(city)) as typeof p;
  assert.equal(cityP.cityBank, true);
  assert.equal(cityP.forms.length, 0);
  for (const f of ["Y-6", "Y-9SP", "Y-10"] as const) assert.equal(cityP.papers[f].rows.length, 0);
});

test("the report and owner pages open with the full line lists and the typed line command", async () => {
  const session = async (staff: string): Promise<string> => { const t = randomUUID(); await b.pool.query("insert into session (token_hash, staff, expires) values ($1, $2, now() + interval '5 minutes')", [sha256(t), staff]); return `cb_lastb_bank=${t}`; };
  const office = await session("office");
  const q = await app.inject({ url: "/api/lastb_bank/returns/quarter", headers: { cookie: office } });
  assert.equal(q.statusCode, 200, q.body);
  const qd = q.json() as { officialChecks: number; report: { lines: unknown[]; schedules: { id: string }[] }; period: string };
  assert.equal(qd.officialChecks, 24);
  assert.ok(qd.report.lines.length > 1300);
  assert.equal(qd.period, "2026-12-31");
  const p = await app.inject({ url: "/api/lastb_bank/returns/parent", headers: { cookie: office } });
  assert.equal(p.statusCode, 200, p.body);
  const pd = p.json() as { papers: { "Y-6": { rows: unknown[] }; "Y-9SP": { rows: unknown[] }; "Y-10": { rows: unknown[] } }; parentFields: Record<string, unknown[]> };
  assert.ok(pd.papers["Y-6"].rows.length >= 60 && pd.papers["Y-9SP"].rows.length >= 120 && pd.papers["Y-10"].rows.length >= 250);
  // The screen must have the new command in its action list.
  const webActions = readFileSync(new URL("../../web/src/areas/returns.tsx", import.meta.url), "utf8");
  assert.ok(webActions.includes("quarter.typed") && webActions.includes("Still to type") && webActions.includes("Search by code"));
});
