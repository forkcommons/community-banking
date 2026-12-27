import assert from "node:assert/strict";
import { draftXbrl, loadEdits, officialChecks, parse as parseEdit } from "../src/areas/returns/edits.ts";
import type { LineResult } from "../src/areas/returns/form.ts";
import { hmdaLine, hmdaReport, hmdaRows, hmdaSetup } from "../src/areas/origination/hmda.ts";
import { fairGroups } from "../src/areas/origination/views.ts";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { after, before, test } from "node:test";
import type { FastifyInstance } from "fastify";
import { many, one } from "../src/db.ts";
import type { Bank } from "../src/db.ts";
import { totals, trial } from "../src/ledger.ts";
import { buildServer } from "../src/server.ts";
import { sha256 } from "../src/secrets.ts";
import { buildReport, draftCsv, loadDefs, formFor } from "../src/areas/returns/form.ts";
import * as form from "../src/areas/returns/form.ts";
import { draftOf, quarterRead } from "../src/areas/returns/quarter.ts";
import { loadOld } from "../src/areas/returns/moving.ts";
import { parentRead, PARENT_FIELDS } from "../src/areas/returns/parent.ts";
import { act, answer, bank, clean, customer, dayOf, deliver, loan, ok, open, refused, until, papersDone, explainWarnings } from "./helpers.ts";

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
  await papersDone(b, L); await ok(b, "lender", "loan.fund", { loan: L, to: chk });
  const biz = await customer(b, "Last B Bakery", "business");
  const ba = await open(b, biz, "checking", 1_500_000);
  const BL = await loan(b, biz, { amount: 3_000_000, rate: "7", count: 36, purpose: "Small business", dueDay: 10 });
  await papersDone(b, BL); await ok(b, "lender", "loan.fund", { loan: BL, to: ba });
  assert.ok(chk && sav); await until(b, "2027-01-01");

  cu = await bank("lastb_cu", "cu", "2026-12-28");
  const mia = await customer(cu, "Last B Member", "person");
  await open(cu, mia, "share", 1_000_000); await open(cu, mia, "checking", 500_000); await open(cu, mia, "cd12", 1_000_000);
  const CL = await loan(cu, mia, { amount: 300_000, rate: "8", count: 24, purpose: "Car" });
  await papersDone(cu, CL); await ok(cu, "lender", "loan.fund", { loan: CL, to: (await many<{ id: string }>(cu.pool, "select d.id from deposit d join product p on p.id = d.product where p.type = 'checking' limit 1"))[0]!.id });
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
  assert.deepEqual(d051.schedules.map((s) => s.id), ["COVER", "RI", "RI-A", "RI-B", "RI-C", "RI-E", "RC", "RC-B", "RC-C", "RC-E", "RC-F", "RC-G", "RC-K", "RC-L", "RC-M", "RC-N", "RC-O", "RC-R", "RC-T", "SU"]);
  assert.deepEqual(d5300.schedules.map((s) => s.id), ["Assets", "Liabilities", "Income", "A-1", "A-2", "A-3", "A-4", "A-5", "A-6", "A-7", "A-8", "B-1", "B-2", "B-3", "B-4", "C-1", "C-2", "C-3", "C-4", "C-5", "D", "E", "F", "G", "H", "I"]);
  for (const form of ["051", "5300"] as const) {
    const d = loadDefs(form), codes = d.schedules.flatMap((s) => s.lines.map((l) => l.code));
    assert.equal(new Set(codes).size, codes.length, `duplicate code in ${form}`);
    assert.ok(codes.length > (form === "051" ? 1300 : 1100), `${form} has ${codes.length} lines`);
    for (const s of d.schedules) {
      assert.ok(s.lines.length > 0, `${form} ${s.id} is empty`);
      for (const l of s.lines) {
        const okHow = l.how === "typed" || (l.how !== null && (l.how.startsWith("fn:") || l.how.startsWith("gl:") || l.how.startsWith("bank:"))) || (l.how === null && l.report === "zero");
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
  const tl = d53.schedules.flatMap((s) => s.lines).find((l) => l.code === "AS0007")!;
  const cs = await ok<{ value: number }>(cu, "office", "quarter.typed", { period, code: tl.code, value: "42" });
  assert.equal(cs.value, 4200); // money, kept in cents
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
    await explainWarnings(eb, made.report);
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
  // FR Y-9SP is in thousands of dollars.
  assert.equal(y9["BHSP 3239"]!.value, Math.round(t.ownersMoney / 100_000).toLocaleString("en-US"));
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
  assert.equal(qd.officialChecks, 24 + loadEdits("051").edits.length, "the sums of the instructions and the official list");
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

// ---- The review findings, one test each. ----
interface PPaper { period: string; filed?: { day: string }; rows: { label: string; value: string; source: string; code?: string; name?: string; by?: string | null }[]; checks: { id: string; pass: boolean | null }[] }
type PData = { papers: Record<"Y-6" | "Y-9SP" | "Y-10", PPaper> };
const owner = async (x: Bank, period?: string): Promise<PData> => await (parentRead as (...args: unknown[]) => Promise<unknown>)(x.pool, x, await dayOf(x), period) as PData;
const lineOf = (rep: { lines: { code: string; value: number | null; text?: string | null; state: string; unit: string; typed_by?: string | null }[] }, code: string) => rep.lines.find((l) => l.code === code)!;
const report = async (x: Bank, form: "051" | "5300" = "051") => buildReport(x.pool, x, await dayOf(x), form, "2026-12-31");
const src = (path: string): string => readFileSync(new URL(path, import.meta.url), "utf8");
const csvOf = async (x: Bank, id: number): Promise<string> => (await draftOf(x.pool, id))!;
const sign = async (x: Bank, id: number, fingerprint: string): Promise<void> => {
  await explainWarnings(x, id);
  const o = await act(x, "boss", "quarter.sign", { report: id, fingerprint });
  assert.equal(o.status, "waiting", o.error ?? "");
  assert.equal((await answer(x, "boss2", o.key, true)).status, "done");
};
async function fresh(id: string, run: (x: Bank, who: string) => Promise<void>): Promise<void> {
  const x = await bank(id, "bank", "2026-12-28");
  try {
    const who = await customer(x, "Finding Person", "person");
    await open(x, who, "savings", 3_000_000);
    await run(x, who);
    await clean(x);
  } finally { await x.pool.end(); }
}

test("1 and 10: the form belongs to the line shown; a typed value can be corrected and cleared, and old values stay", async () => {
  // The screen: the form is made again for each line and value, and it offers lines that have a value too.
  const web = src("../../web/src/areas/returns.tsx");
  assert.match(web, /const key = `\$\{period\} \$\{line\.code\} \$\{inputOf\(line\)\}`/);
  assert.match(web, /<Act key=\{key\} type="quarter\.typed"/);
  assert.match(web, /\[\.\.\.toType, \.\.\.typedHere\.filter/);
  const period = "2026-12-31", code = "RIAD 4012";
  await ok(b, "office", "quarter.typed", { period, code, value: "10" });
  await ok(b, "office", "quarter.typed", { period, code, value: "20" });
  assert.equal(lineOf(await report(b), code).value, 2000);
  await ok(b, "office", "quarter.typed", { period, code, value: "" });
  const l = lineOf(await report(b), code) as unknown as { state: string; history: { value: number }[] };
  assert.equal(l.state, "unknown");
  assert.deepEqual(l.history.map((h) => h.value), [2000, 1000]);
});

test("2 and 3: signing works out the draft again; an amended draft is open for typing; signed versions stay", async () => {
  await fresh("lastb_sign", async (x) => {
    await until(x, "2027-01-01");
    const period = "2026-12-31", code = "RIAD 4012";
    const made = await ok<{ report: number; fingerprint: string }>(x, "office", "quarter.make", { period });
    await ok(x, "office", "quarter.typed", { period, code, value: "7000" });
    await refused(x, "boss", "quarter.sign", { report: made.report, fingerprint: made.fingerprint }, /out of date.*RIAD 4012/);
    const again = await ok<{ report: number; fingerprint: string }>(x, "office", "quarter.make", { period });
    await sign(x, again.report, again.fingerprint);
    assert.match(await csvOf(x, again.report), /RIAD 4012,"?7"?,/);
    const v2 = await ok<{ report: number; version: number; fingerprint: string }>(x, "office", "quarter.make", { period });
    assert.equal(v2.version, 2);
    await ok(x, "office", "quarter.typed", { period, code, value: "9000" });
    assert.match(await csvOf(x, again.report), /RIAD 4012,"?7"?,/);
    const v2b = await ok<{ report: number; fingerprint: string }>(x, "office", "quarter.make", { period });
    await sign(x, v2b.report, v2b.fingerprint);
    assert.match(await csvOf(x, v2.report), /RIAD 4012,"?9"?,/);
    await refused(x, "office", "quarter.typed", { period, code, value: "1" }, /signed and cannot change/);
  });
});

test("4: every field of each owner form has its own name", async () => {
  for (const f of ["Y-6", "Y-9SP", "Y-10"] as const) assert.equal(new Set(PARENT_FIELDS[f].map((x) => x.name)).size, PARENT_FIELDS[f].length, f);
  const period = (await owner(npo)).papers["Y-9SP"].period, cfo = PARENT_FIELDS["Y-9SP"].find((f) => f.code === "BHSP C490")!.name;
  await ok(npo, "office", "parent.fill", { form: "Y-9SP", period, values: { [cfo]: "Made Up Officer" } });
  assert.equal((await owner(npo)).papers["Y-9SP"].rows.filter((r) => r.value === "Made Up Officer").length, 1);
});

test("5: each line has a kind, is typed in that kind and is sent in that kind", async () => {
  const all = [...loadDefs("051").schedules.flatMap((s) => s.lines), ...loadDefs("5300").schedules.flatMap((s) => s.lines)];
  const unit = (code: string): string | undefined => all.find((l) => l.code === code)!.unit as string | undefined;
  assert.deepEqual(["RIAD 4150", "RCON 8678", "RCON FT00", "TEXT 4087", "RCOA 7204", "876", "LR0001", "NW0001", "966"].map(unit), ["count", "date", "yesno", "text", "percent", "text", "yesno", "date", "count"]);
  await fresh("lastb_kind", async (x) => {
    await until(x, "2027-01-01");
    const period = "2026-12-31";
    for (const [code, value] of [["RIAD 4150", "150"], ["RCON 8678", "2026-12-31"], ["RCON FT00", "no"], ["TEXT 4087", "www.example.test"]]) await ok(x, "office", "quarter.typed", { period, code, value });
    await refused(x, "office", "quarter.typed", { period, code: "RIAD 4150", value: "1.5" }, /whole number/);
    await refused(x, "office", "quarter.typed", { period, code: "RCON 8678", value: "2026-02-30" }, /date/);
    await refused(x, "office", "quarter.typed", { period, code: "RCON FT00", value: "maybe" }, /yes or no/);
    const made = await ok<{ report: number }>(x, "office", "quarter.make", { period });
    const csv = await csvOf(x, made.report);
    for (const want of [/RIAD 4150,"?150"?,"?count/, /RCON 8678,"?2026-12-31"?,"?date/, /RCON FT00,"?0"?,"?yes\/no/, /TEXT 4087,"?www\.example\.test"?,"?text/]) assert.match(csv, want);
  });
});

test("6: bonds to sell, pledged bonds and the allowance are worked out from the books", async () => {
  await fresh("lastb_bond", async (x) => {
    const buy = async (bookName: string, amount: number): Promise<string> => (await ok<{ bond: string }>(x, "boss", "bond.buy", { issuer: "United States (made up)", what: "Note", safe: true, amount, rate: "4", matures: "2029-12-31", book: bookName })).bond;
    const hold = await buy("hold", 1_000_000), sale = await buy("sale", 2_000_000);
    await ok(x, "boss", "bond.pledge", { bond: hold, to: "public" });
    await until(x, "2027-01-01");
    const rep = await report(x), v = (c: string): number => lineOf(rep, c).value!;
    assert.ok(sale);
    assert.equal(v("RCON JJ34"), 1_000_000);
    assert.equal(v("RCON 1754"), 1_000_000);
    assert.ok(v("RCON 1772") >= 1_900_000 && v("RCON 1773") > 0);
    assert.equal(v("RCOA B530"), v("RCON 1773") - v("RCON 1772"));
    assert.equal(v("RCON 0416"), 1_000_000);
    assert.equal(v("RCON 3300"), v("RCON 2170"));
    for (const c of rep.checks.filter((k) => ["balance", "rc-b", "rc-assets", "rc-liab-eq"].includes(k.id))) assert.notEqual(c.pass, false, `${c.id}: ${c.text}`);
  });
  // Every "we do not do this" says its own reason.
  for (const form of ["051", "5300"] as const) {
    const reasons = new Set(loadDefs(form).schedules.flatMap((s) => s.lines).filter((l) => l.report === "zero").map((l) => l.zeroRule));
    assert.ok(reasons.size > 10, `${form} has ${reasons.size} reasons`);
  }
  for (const code of ["RCON 1773", "RCON 0416", "RCON B539", "AS0067", "AS0048", "008"]) assert.notEqual([...loadDefs("051").schedules, ...loadDefs("5300").schedules].flatMap((s) => s.lines).find((l) => l.code === code)!.report, "zero", code);
});

test("7, 12 and 14: the sums of the forms can come out, and FR Y-9SP is in thousands", async () => {
  const fields = PARENT_FIELDS["Y-9SP"], name = (code: string): string => fields.find((f) => f.code === code)!.name;
  const period = (await owner(npo)).papers["Y-9SP"].period;
  let paper = (await owner(npo)).papers["Y-9SP"];
  const value = (code: string): number => Number(paper.rows.find((r) => r.code === code)!.value.replace(/,/g, ""));
  const income = value("BHSP 3156"); // SI 13.a, the bank's result
  assert.equal(value("BHSP 3239"), Math.round(totals(await trial(npo.pool)).ownersMoney / 100_000));
  // Items 5 and 14 are totals of the form. A person types them, and then every income sum comes out.
  const values: Record<string, string> = {};
  for (const c of ["0508", "2111", "0523", "0530", "0206", "1283", "0447", "4000", "4073", "4093", "4130", "HT69", "HT70", "4250", "FT28", "4302", "0496", "2112", "3513"]) values[name(`BHSP ${c}`)] = "0";
  values[name("BHSP 4340")] = String(income);
  await ok(npo, "office", "parent.fill", { form: "Y-9SP", period, values });
  paper = (await owner(npo)).papers["Y-9SP"];
  for (const id of ["Y9-V-1", "Y9-V-2", "Y9-V-3", "Y9-V-4", "Y9-V-5", "Y9-V-6"]) assert.equal(paper.checks.find((c) => c.id === id)!.pass, true, id);
  // A split typed by a person is not counted again in the worked "other" line.
  await fresh("lastb_split", async (x) => {
    await until(x, "2027-01-01");
    const before = lineOf(await report(x), "RIAD B497").value!;
    await ok(x, "office", "quarter.typed", { period: "2026-12-31", code: "RIAD 4070", value: "12" });
    const rep = await report(x);
    assert.equal(lineOf(rep, "RIAD B497").value, before - 1200);
  });
});

test("8: every caption is the full one from the dictionary and no line is a page heading", () => {
  const lines = loadDefs("051").schedules.flatMap((s) => s.lines);
  assert.equal(lines.filter((l) => / row \d/.test(l.line)).length, 0);
  assert.ok(!lines.some((l) => l.code === "RCON 1250"));
  assert.match(lines.find((l) => l.code === "RCON HT52")!.name, /exclud[a-z]* mortgage/i);
  assert.equal(lines.filter((l) => /\.{4}|^TEXT$|^Transactions\)|^[a-z]/.test(l.name)).length, 0);
});

test("9: who and when change only on the changed field, and a worked field cannot be typed", async () => {
  const period = (await owner(npo)).papers["Y-6"].period, [f1, f2] = PARENT_FIELDS["Y-6"].filter((f) => f.code.startsWith("FDHC")).map((f) => f.name) as [string, string];
  await ok(npo, "office", "parent.fill", { form: "Y-6", period, values: { [f1]: "first" } });
  await ok(npo, "watch", "parent.fill", { form: "Y-6", period, values: { [f1]: "first", [f2]: "second" } });
  const rows = (await owner(npo)).papers["Y-6"].rows, by = (v: string): string | null | undefined => rows.find((r) => r.value === v)!.by;
  assert.equal(by("first"), "office"); assert.equal(by("second"), "watch");
  const worked = PARENT_FIELDS["Y-6"].find((f) => f.code === "RSSD 9017")!.name;
  await refused(npo, "office", "parent.fill", { form: "Y-6", period, values: { [worked]: "Other" } }, /cannot be typed/);
});

test("11: a past paper uses that day's books and does not change after it is marked as filed", async () => {
  await fresh("lastb_filed", async (x, who) => {
    await until(x, "2027-01-01");
    const period = "2026-12-31", cash = (p: PData): string => p.papers["Y-9SP"].rows.find((r) => r.code === "BHSP 8519")!.value;
    const atEnd = cash(await owner(x, period));
    await open(x, who, "checking", 50_000_000);
    assert.equal(cash(await owner(x, period)), atEnd);
    await refused(x, "office", "parent.send", { form: "Y-9SP", period }, /not filled/);
    // Staff write 0 for every item that is still empty.
    const empty = (await owner(x, period)).papers["Y-9SP"].rows.filter((r) => r.source === "not filled");
    await ok(x, "office", "parent.fill", { form: "Y-9SP", period, values: Object.fromEntries(empty.map((r) => [(r as { name?: string }).name!, "0"])) });
    // With zeros the asset parts do not add to total assets, so it is still not filed. Then the missing amount is typed.
    await refused(x, "office", "parent.send", { form: "Y-9SP", period }, /did not pass: .*Y9-V-8/);
    const rule = (JSON.parse(readFileSync(new URL("../../../data/parent-forms.json", import.meta.url), "utf8")) as object), text = JSON.stringify(rule);
    const parts = /"id":"Y9-V-8","kind":"formula","target":"([^"]+)","expression":"([^"]+)"/.exec(text)!;
    const rows = (await owner(x, period)).papers["Y-9SP"].rows as { code?: string; name?: string; value: string }[];
    const amount = (code: string): number => Number((rows.find((r) => r.code === code)?.value ?? "0").replaceAll(",", "")) || 0;
    const codes = parts[2]!.split(" + "), open9 = codes.find((c) => empty.some((r) => (r as { code?: string }).code === c))!;
    await ok(x, "office", "parent.fill", { form: "Y-9SP", period, values: { [rows.find((r) => r.code === open9)!.name!]: String(amount(parts[1]!) - codes.filter((c) => c !== open9).reduce((n, c) => n + amount(c), 0)) } });
    await ok(x, "office", "parent.send", { form: "Y-9SP", period });
    await refused(x, "office", "parent.send", { form: "Y-9SP", period }, /already/);
    const field = PARENT_FIELDS["Y-9SP"].find((f) => f.code === "BHSP C490")!.name;
    await refused(x, "office", "parent.fill", { form: "Y-9SP", period, values: { [field]: "Late" } }, /does not change/);
    const p = await owner(x, period);
    assert.ok(p.papers["Y-9SP"].filed); assert.equal(cash(p), atEnd);
    await refused(x, "office", "parent.send", { form: "Y-9SP", period: "2027-06-30" }, /after its period ends/);
  });
});

test("13: a city bank can fill none of the owner company forms", async () => {
  await refused(city, "office", "parent.fill", { form: "Y-6", period: "2026-12-31", values: {} }, /city-owned/);
  await refused(city, "office", "parent.event", { kind: "other", name: "Change", day: await dayOf(city) }, /city-owned/);
  assert.match(src("../../web/src/areas/returns.tsx"), /d\.cityBank \? null/);
});

test("15: every check that is data passes on right data and fails on wrong data", () => {
  const run = (form as unknown as { dataChecks: (f: string, m: object) => { id: string; pass: boolean | null }[] }).dataChecks;
  const codesIn = (e: string): [number, string][] => e.split(/\s+([+-])\s+/).reduce<[number, string][]>((out, p, i, all) => (i % 2 ? out : [...out, [all[i - 1] === "-" ? -1 : 1, p.trim()]]), []);
  for (const f of ["051", "5300"] as const) for (const c of loadDefs(f).validityChecks!) {
    const map: Record<string, { value: number; state: "filled" }> = {}, set = (code: string, value: number): void => { map[code] = { value, state: "filled" }; };
    let target: string;
    if (c.kind === "sum" || c.kind === "formula") {
      const terms: [number, string][] = c.kind === "sum" ? c.parts!.map((p) => [1, p]) : codesIn(c.expression!);
      terms.forEach(([, code]) => set(code, 100));
      set(c.total!, terms.reduce((n, [sign]) => n + sign * 100, 0)); target = c.total!;
    } else { set(c.left!, 100); set(c.right!, 100); target = c.left!; }
    const pass = (): boolean | null => run(f, map).find((r) => r.id === c.id)!.pass;
    assert.equal(pass(), true, `${c.id} right data`);
    set(target, map[target]!.value + 1);
    assert.equal(pass(), false, `${c.id} wrong data`);
  }
});

/** The lines of RC-C that add up to its total, item 12. 2123 (unearned income) is taken off. */
const RC_C = ["RCON F158", "RCON F159", "RCON 1420", "RCON 1797", "RCON 5367", "RCON 5368", "RCON 1460", "RCON F160", "RCON F161", "RCON 1288", "RCON 1590", "RCON 1766", "RCON B538", "RCON B539", "RCON K137", "RCON K207", "RCON 2107", "RCON J454", "RCON J464", "RCON 2165"];

/** A home line needs the house, the signed agreement and the three business days to cancel. */
async function houseAndPapers(x: Bank, line: string, waited = "2027-01-02"): Promise<void> {
  await ok(x, "lender", "col.add", { loan: line, kind: "house", what: "3 Dry Hill Road", value: 30_000_000, valuedBy: "Pretend Appraisers", claimNo: "DT-9", insuredBy: "Pretend Mutual", insuredUntil: "2027-12-28", insured: 20_000_000, building: 20_000_000 });
  const give = async (kind: string): Promise<void> => { for (const l of await many<{ id: number }>(x.pool, "select id from letter where about = $1 and kind = $2 order by id", [line, kind])) await ok(x, "lender", "papers.give", { letter: l.id, way: "window" }); };
  await give("line-application");
  await give("line-opening");
  await ok(x, "lender", "papers.sign", { loan: line });
  await give("right-to-cancel");
  await until(x, waited);
}

test("credit lines in use land on their loan line, and every data check passes", async () => {
  const names = [{ id: "rcl", name: "Lead" }, { id: "rcu", name: "Union" }];
  const [lead, union] = await Promise.all([bank("rcl", "bank", "2026-12-28", [names[1]!]), bank("rcu", "cu", "2026-12-28", [names[0]!])]);
  lead.id = "rcl"; union.id = "rcu";
  const banks = new Map([["rcl", lead], ["rcu", union]]);
  const made = async (x: Bank, f: "051" | "5300") => buildReport(x.pool, x, await dayOf(x), f, "2027-03-31");
  try {
    const idx = new Map<Bank, string>();
    for (const x of [lead, union]) {
      const who = await customer(x, "Line Person", "person"), shop = await customer(x, "Line Shop", "business");
      if (x.cfg.kind === "cu") for (const c of [who, shop]) await open(x, c, "share", 500);
      const chk = await open(x, who, "checking", 100_000), to = await open(x, shop, "checking", 100_000);
      idx.set(x, (await ok<{ index: string }>(x, "lender", "index.add", { name: "Home rate", source: "Made up" })).index);
      await ok(x, "office", "index.value", { index: idx.get(x)!, day: "2026-12-28", value: "6" });
      const use = async (ask: object, amount: number, into: string): Promise<void> => {
        const line = (await ok<{ line: string }>(x, "lender", "line.ask", ask)).line;
        await ok(x, "boss", "line.decide", { line, yes: true });
        if ((ask as { kind: string }).kind === "home") await houseAndPapers(x, line);
        await papersDone(x, line); await ok(x, "teller", "line.draw", { line, amount, to: into });
      };
      await use({ customer: who, kind: "home", purpose: "Repairs", limit: 1_000_000, index: idx.get(x)!, margin: "0.5", maxRate: "12", months: 120, drawMonths: 60 }, 300_000, chk);
      await use({ customer: shop, kind: "business", purpose: "Stock", limit: 1_000_000, rate: "7.3", months: 12 }, 200_000, to);
      await use({ customer: who, kind: "overdraft", purpose: "Cover", limit: 500_000, rate: "14", months: 24, deposit: chk }, 40_000, chk);
    }
    const c = await customer(lead, "Shared Shop", "business"), acct = await open(lead, c, "checking", 100_000);
    const shared = await loan(lead, c, { purpose: "Business", amount: 3_000_000, parts: [{ lender: "rcu", amount: 1_000_000 }] });
    await deliver(banks);
    await ok(union, "boss", "part.answer", { part: (await one<{ id: string }>(union.pool, "select id from bought"))!.id, yes: true });
    await deliver(banks);
    await papersDone(lead, shared); await ok(lead, "lender", "loan.fund", { loan: shared, to: acct });
    await deliver(banks);
    // The credit union works out money for bad loans the CECL way, as the practice one does.
    await ok(union, "boss", "cecl.method", { method: "cecl" });
    // The second quarter end of these books, so that the end of last year is known.
    for (const x of [lead, union]) await until(x, "2027-04-01");
    await deliver(banks);
    for (const [x, f] of [[lead, "051"], [union, "5300"]] as const) {
      // What the books cannot say, a person types. Here there is none of it.
      for (const def of loadDefs(f).validityChecks!) {
        const rep = await made(x, f);
        for (const code of [def.total, def.left, def.right, ...(def.parts ?? []), ...(def.expression?.split(/\s+[+-]\s+/) ?? [])]) {
          const l = code ? rep.lines.find((r) => r.code === code.trim()) : undefined;
          if (l && l.how === "typed" && l.state === "unknown") await ok(x, "office", "quarter.typed", { period: "2027-03-31", code: l.code, value: "0" });
        }
      }
      // It adopted CECL, so the official checks ask for the day.
      if (f === "5300") await ok(x, "office", "quarter.typed", { period: "2027-03-31", code: "NW0001", value: "2023-01-01" });
      const rep = await made(x, f), map = Object.fromEntries(rep.lines.map((l) => [l.code, l]));
      const failed = form.dataChecks(f, map).filter((r) => r.pass !== true).map((r) => `${r.id} ${r.pass} ${r.text}`);
      assert.deepEqual(failed, [], `${f} data checks`);
      assert.deepEqual(rep.checks.filter((k) => k.pass === false && k.kind !== "warning" && k.kind !== "summary").map((k) => `${k.id}: ${k.text}`), [], `${f} checks`);
      const v = (code: string): number => lineOf(rep, code).value ?? 0;
      const inUse = async (kind: string): Promise<number> => (await one<{ n: number }>(x.pool, "select coalesce(sum((state->>'principal')::bigint), 0)::bigint n from credit_line where kind = $1", [kind]))!.n;
      const [home, business, cover] = [await inUse("home"), await inUse("business"), await inUse("overdraft")];
      const owed = async (sql: string): Promise<number> => (await one<{ n: number }>(x.pool, sql))!.n;
      assert.ok(home > 0 && business > 0 && cover > 0, "all three lines are in use");
      if (f === "051") {
        assert.equal(RC_C.reduce((n, code) => n + v(code), 0) - v("RCON 2123"), v("RCON 2122"), "the loans in RC-C add up to its total");
        assert.equal(v("RCON 2122"), v("RCON B528"), "RC-C agrees with the balance sheet");
        const commercial = await owed("select coalesce(sum(balance), 0)::bigint n from acct where gl in ('1200', '1205')");
        assert.deepEqual([v("RCON 1797"), v("RCON 1766"), v("RCON B539")], [home, business + commercial, cover]);
      } else {
        // A home equity line stands behind a first mortgage; the business line and the part we bought are commercial.
        const part = await owed("select coalesce(sum(balance), 0)::bigint n from acct where gl = '1210'");
        assert.deepEqual([v("703A"), v("386A"), v("400P"), v("397")], [0, home, business + part, cover]);
        assert.equal(v("025B1"), home + business + cover + part);
        assert.ok(v("AS0048") > 0, "there is money set aside, which the assets check must take off");
      }
    }
    for (const x of [lead, union]) await clean(x);
  } finally { for (const x of [lead, union]) await x.pool.end(); }
});

test("home loans: the place on the house is written down once, and the report uses it", async () => {
  const names = [{ id: "plc", name: "Lead" }, { id: "plu", name: "Union" }];
  const [lead, union] = await Promise.all([bank("plc", "bank", "2026-12-28", [names[1]!]), bank("plu", "cu", "2026-12-28", [names[0]!])]);
  lead.id = "plc"; union.id = "plu";
  const banks = new Map([["plc", lead], ["plu", union]]);
  const app2 = buildServer(banks, { web: "/nowhere" });
  try {
    const who = await customer(lead, "Home Owner", "person"), acct = await open(lead, who, "checking", 100_000);
    const own = await loan(lead, who, { purpose: "Home", amount: 2_000_000 }), car = await loan(lead, who, { purpose: "Car", amount: 500_000 });
    await papersDone(lead, own); await ok(lead, "lender", "loan.fund", { loan: own, to: acct });
    await papersDone(lead, car); await ok(lead, "lender", "loan.fund", { loan: car, to: acct });
    const shared = await loan(lead, who, { purpose: "Home", amount: 3_000_000, parts: [{ lender: "plu", amount: 1_000_000 }] });
    await deliver(banks);
    const part = (await one<{ id: string }>(union.pool, "select id from bought"))!.id;
    await ok(union, "boss", "part.answer", { part, yes: true });
    await deliver(banks);
    await papersDone(lead, shared); await ok(lead, "lender", "loan.fund", { loan: shared, to: acct });
    await deliver(banks);
    let rep = await report(lead);
    assert.equal(lineOf(rep, "RCON 5367").value, null);
    assert.deepEqual(rep.noPlace!.map((l) => l.id), [own, shared].sort());
    assert.match((lineOf(rep, "RCON 5367") as unknown as { why: string }).why, new RegExp(`write down the place for these loans: .*${own}`));
    assert.deepEqual((await report(union, "5300")).noPlace!.map((l) => l.id), [part], "our part of a partner's home loan is asked too");
    await refused(lead, "lender", "home.place", { loan: car, place: "first" }, /not a home loan/);
    await ok(lead, "lender", "home.place", { loan: own, place: "first" });
    await ok(lead, "lender", "home.place", { loan: shared, place: "first" });
    await ok(lead, "lender", "home.place", { loan: shared, place: "junior" });
    await ok(union, "office", "home.place", { loan: part, place: "junior" });
    rep = await report(lead);
    assert.deepEqual([lineOf(rep, "RCON 5367").value, lineOf(rep, "RCON 5368").value, rep.noPlace!.length], [2_000_000, 2_000_000, 0]);
    const theirs = await report(union, "5300");
    assert.deepEqual([lineOf(theirs, "703A").value, lineOf(theirs, "386A").value], [0, 1_000_000]);
    const log = await many<{ old: string | null; new: string | null }>(lead.pool, "select old, new from change where what = 'place of a home loan' and id = $1 order by n", [shared]);
    assert.deepEqual(log.map((r) => [r.old, r.new]), [[null, "first"], ["first", "junior"]]);
    const token = randomUUID();
    await lead.pool.query("insert into session (token_hash, staff, expires) values ($1, 'teller', now() + interval '5 minutes')", [sha256(token)]);
    const panel = async (id: string): Promise<unknown> => (await app2.inject({ method: "GET", url: `/api/plc/returns/home-place/${id}`, headers: { cookie: `cb_plc=${token}` } })).json();
    assert.deepEqual(await panel(shared), { home: true, place: "junior" });
    assert.deepEqual(await panel(car), { home: false, place: null });
    const web = src("../../web/src/areas/returns.tsx");
    assert.match(web, /loan: HomePlace/);
    assert.match(web, /Write down the place for these loans/);
    for (const x of [lead, union]) await clean(x);
  } finally { await app2.close(); for (const x of [lead, union]) await x.pool.end(); }
});

test("moving: the file may say if a home loan is first or junior", async () => {
  const x = await bank("plm", "bank", "2026-12-28");
  try {
    const head = "loan_id,customer_id,purpose,principal,rate,payments_left,next_due,due_day,autopay_account,place";
    const row = (n: number, place: string): string => `L-9000${n},C-90001,Home,10000.00,6,120,2027-01-15,15,,${place}`;
    const rep = await loadOld(x, {
      customers: "id,name,kind,address,tax_last4,since\nC-90001,Moving Mary,person,1 Mesa Street,1234,2020-01-01\n",
      accounts: "account_id,customer_id,product,opened\nA-90001,C-90001,checking,2020-01-01\n",
      balances: "account_id,balance,accrued_interest,as_of\nA-90001,100.00,0.00,2026-12-28\n",
      loans: [head, row(1, "first"), row(2, "junior"), row(3, ""), row(4, "second")].join("\n")
    }, { day: "2026-12-28" });
    assert.deepEqual(rep.failures.map((f) => f.key), ["L-90004"], JSON.stringify(rep.failures));
    const rows = await many<{ old: string; place: number }>(x.pool, "select m.old, p.place from home_place p join moving_id m on m.kind = 'loan' and m.new = p.id order by m.old");
    assert.deepEqual(rows.map((r) => [r.old, r.place]), [["L-90001", 1], ["L-90002", 2]]);
    assert.equal((await report(x)).noPlace!.length, 1);
  } finally { await x.pool.end(); }
});

test("a credit union with a farm loan can finish the 5300 loan check", async () => {
  const x = await bank("plf", "cu", "2026-12-28");
  try {
    const who = await customer(x, "Farm Person", "person");
    await open(x, who, "share", 500);
    const acct = await open(x, who, "checking", 100_000);
    const l = await loan(x, who, { purpose: "Farm equipment", amount: 1_000_000 });
    await papersDone(x, l); await ok(x, "lender", "loan.fund", { loan: l, to: acct });
    await until(x, "2027-01-01");
    let rep = await report(x, "5300");
    assert.equal(lineOf(rep, "718A5").value, null);
    await ok(x, "office", "quarter.typed", { period: "2026-12-31", code: "718A5", value: "4000" });
    rep = await report(x, "5300");
    assert.deepEqual([lineOf(rep, "718A5").value, lineOf(rep, "400P").value], [400_000, 600_000]);
    assert.equal(rep.checks.find((c) => c.id === "loans")!.pass, true, rep.checks.find((c) => c.id === "loans")!.text);
    await clean(x);
  } finally { await x.pool.end(); }
});

test("late and stopped home loans land on the first or junior line that was written down", async () => {
  const x = await bank("pll", "bank", "2026-12-28");
  try {
    const who = await customer(x, "Late Person", "person"), acct = await open(x, who, "checking", 100_000);
    const home = async (amount: number, dueDay: number, place: string): Promise<string> => {
      const l = await loan(x, who, { purpose: "Home", amount, dueDay });
      await papersDone(x, l); await ok(x, "lender", "loan.fund", { loan: l, to: acct });
      await ok(x, "lender", "home.place", { loan: l, place });
      return l;
    };
    const oldFirst = await home(1_000_000, 1, "first");
    await home(2_000_000, 1, "junior");
    await until(x, "2027-04-15");
    await home(400_000, 20, "first");
    await home(800_000, 20, "junior");
    await until(x, "2027-07-01");
    const made = async (f: "051" | "5300") => buildReport(x.pool, x, await dayOf(x), f, "2027-06-30");
    const bankRep = await made("051"), cuRep = await made("5300");
    const v = (codes: string[], rep = bankRep): (number | null)[] => codes.map((c) => lineOf(rep, c).value);
    assert.deepEqual(v(["RCON C236", "RCON C237", "RCON C229"]), [400_000, 0, 1_000_000], "first: 30 to 89, 90 and more, stopped");
    assert.deepEqual(v(["RCON C238", "RCON C239", "RCON C230"]), [800_000, 0, 2_000_000], "junior");
    assert.deepEqual(v(["DL0057", "DL0058", "DL0059", "DL0062", "DL0063"], cuRep), [400_000, 0, 1_000_000, 1_000_000, 1], "the reportable total starts at 60 days");
    assert.deepEqual(v(["DL0064", "DL0065", "DL0066", "DL0069", "DL0070"], cuRep), [800_000, 0, 2_000_000, 2_000_000, 1]);
    assert.notEqual(bankRep.checks.find((c) => c.id === "rc-n")!.pass, false);
    await x.pool.query("delete from home_place where id = $1", [oldFirst]);
    const without = await made("051");
    assert.deepEqual(v(["RCON C229", "RCON C230", "RCON C236"], without), [null, null, 400_000], "only the lines that a loan without a place could belong to are unknown");
    await clean(x);
  } finally { await x.pool.end(); }
});

test("N7: shareholders, insiders and Y-10 events are separate entries, and a sent Y-10 is kept", async () => {
  const x = await bank("n7", "bank", "2026-12-28");
  try {
    const big = await customer(x, "Big Holder", "person"), small = await customer(x, "Small Holder", "person"), boss = await customer(x, "Inside Person", "person");
    await x.pool.query("update customer set insider = true where id = $1", [boss]);
    await ok(x, "admin", "shares.total", { total: 1000 });
    for (const [to, shares] of [[big, 600], [small, 40], [boss, 50]] as const) await ok(x, "office", "share.move", { from: null, to, shares, why: "Start" });
    await until(x, "2027-01-01");
    type Row = { name?: string; code?: string; value: string; source: string; label: string };
    const read = async (want?: string) => (await parentRead(x.pool, x, await dayOf(x), want)) as { papers: Record<"Y-6" | "Y-10", { period: string; rows: Row[]; filed?: object }> };
    const rowsOf = (rows: Row[], code: string, schedule: string): [string, string][] => rows.filter((r) => !!r.code?.endsWith(code) && !!r.name?.startsWith(schedule)).map((r) => [r.name!.split("#")[1]!, r.value]);
    let y6 = (await read("2026-12-31")).papers["Y-6"].rows;
    assert.deepEqual(rowsOf(y6, "PV73", "Report Item 3(1)"), [[big, "Big Holder"], [boss, "Inside Person"]], "5% or more, not 4%");
    assert.deepEqual(rowsOf(y6, "PV81", "Report Item 3(1)").map((r) => r[1]), ["60.00% (600 shares)", "5.00% (50 shares)"]);
    assert.deepEqual(rowsOf(y6, "PW00", "Report Item 4"), [[boss, "Inside Person"]]);
    const nameField = PARENT_FIELDS["Y-6"].find((f) => f.code.endsWith("PW00"))!.name, stateField = PARENT_FIELDS["Y-6"].find((f) => f.code.endsWith("PW02"))!.name;
    await ok(x, "office", "parent.fill", { form: "Y-6", period: "2026-12-31", values: { [`${nameField}#1`]: "Second Insider", [`${stateField}#1`]: "CO", [`${stateField}#${boss}`]: "NM" } });
    y6 = (await read("2026-12-31")).papers["Y-6"].rows;
    assert.deepEqual(rowsOf(y6, "PW00", "Report Item 4"), [[boss, "Inside Person"], ["1", "Second Insider"]]);
    assert.deepEqual(rowsOf(y6, "PW02", "Report Item 4"), [[boss, "NM"], ["1", "CO"]]);
    await refused(x, "office", "parent.fill", { form: "Y-6", period: "2026-12-31", values: { "cover 9110#2": "x" } }, /not a field/);

    const company = PARENT_FIELDS["Y-10"].find((f) => f.code === "SCNB 9017")!.name, street = PARENT_FIELDS["Y-10"].find((f) => f.code === "SCCP 9028")!.name;
    const event = async (name: string): Promise<number> => (await ok<{ event: number }>(x, "office", "parent.event", { kind: "nonbank-interest", name, day: "2026-12-30" })).event;
    const one1 = await event("Bought a company"), two = await event("Sold a company");
    await ok(x, "office", "parent.fill", { form: "Y-10", period: "2027", values: { [street]: "12 Made Up Street" } });
    await ok(x, "office", "parent.fill", { form: "Y-10", period: `E${one1}`, values: { [`${company}#1`]: "First Co", [`${company}#2`]: "Other Co" } });
    await ok(x, "office", "parent.fill", { form: "Y-10", period: `E${two}`, values: { [`${company}#1`]: "Sold Co" } });
    const y10 = async (n: number) => (await read(`E${n}`)).papers["Y-10"];
    assert.deepEqual(rowsOf((await y10(one1)).rows, "SCNB 9017", "SCNB").map((r) => r[1]), ["First Co", "Other Co"]);
    assert.deepEqual(rowsOf((await y10(two)).rows, "SCNB 9017", "SCNB").map((r) => r[1]), ["Sold Co"]);
    await ok(x, "office", "parent.filed", { event: one1 });
    const sent = await y10(one1);
    assert.ok(sent.filed);
    await refused(x, "office", "parent.fill", { form: "Y-10", period: `E${one1}`, values: { [`${company}#1`]: "Changed" } }, /does not change/);
    await ok(x, "office", "parent.fill", { form: "Y-10", period: "2027", values: { [street]: "99 New Street" } });
    assert.deepEqual((await y10(one1)).rows, sent.rows, "what was sent stays as it was");
    assert.equal((await y10(two)).rows.find((r) => r.name === street)!.value, "99 New Street");
    await clean(x);
  } finally { await x.pool.end(); }
});

test("credit lines that are late are in the late lines of both reports", async () => {
  const x = await bank("late_lines", "bank", "2026-12-18");
  try {
    const who = await customer(x, "Line Person", "person"), shop = await customer(x, "Line Shop", "business");
    const acct = await open(x, who, "checking", 100_000), to = await open(x, shop, "checking", 100_000);
    const index = (await ok<{ index: string }>(x, "lender", "index.add", { name: "Home rate", source: "Made up" })).index;
    await ok(x, "office", "index.value", { index, day: "2026-12-18", value: "6" });
    const use = async (ask: object, amount: number, into: string): Promise<void> => {
      const line = (await ok<{ line: string }>(x, "lender", "line.ask", ask)).line;
      await ok(x, "boss", "line.decide", { line, yes: true });
      if ((ask as { kind: string }).kind === "home") await houseAndPapers(x, line, "2026-12-24");
      else await papersDone(x, line);
      await ok(x, "teller", "line.draw", { line, amount, to: into });
    };
    await use({ customer: who, kind: "home", purpose: "Repairs", limit: 1_000_000, index, margin: "0.5", maxRate: "12", months: 120, drawMonths: 60 }, 300_000, acct);
    await use({ customer: shop, kind: "business", purpose: "Stock", limit: 1_000_000, rate: "7.3", months: 24 }, 200_000, to);
    await until(x, "2027-04-01");
    const lines = await many<{ kind: string; principal: number }>(x.pool, "select kind, (state->>'principal')::bigint principal from credit_line order by kind");
    const [business, home] = [lines[0]!.principal, lines[1]!.principal];
    const made = async (f: "051" | "5300") => buildReport(x.pool, x, await dayOf(x), f, "2027-03-31");
    const a = await made("051"), b = await made("5300"), v = (rep: typeof a, c: string): number => lineOf(rep, c).value!;
    assert.equal(v(a, "RCON 5398") + v(a, "RCON 5399") + v(a, "RCON 5400"), home, "the home line is late in one bucket");
    assert.equal(v(a, "RCON 1606") + v(a, "RCON 1607") + v(a, "RCON 1608"), business);
    assert.equal(v(a, "RCON 1406") + v(a, "RCON 1407") + v(a, "RCON 1403"), home + business);
    assert.deepEqual([v(b, "041B"), v(b, "041A"), v(b, "DL0069"), v(b, "DL0070"), v(b, "DL0062")], [home + business, 2, home, 1, 0]);
    assert.notEqual(a.checks.find((c) => c.id === "rc-n")!.pass, false);
    await clean(x);
  } finally { await x.pool.end(); }
});

test("the official checks run as data, and what is not known is never a pass", async () => {
  const at = { period: "2026-09-30", get: (code: string, back: string) => (({ a: 5, b: 0, "a:P1Q": 3, "a:PYE": 1, A: 5, B: 0, "A:P1Q": 3 }) as Record<string, number>)[back ? `${code}:${back}` : code] };
  const run = (f: string): unknown => parseEdit(f)(at, "");
  assert.equal(run('A("a")>A("a", 1)'), true);
  assert.equal(run('ANN("a") / PYE("a")'), 6.66666667);
  assert.equal(run('IF(MONTH(CycleDate())=9, A("zz")>0, false)'), undefined, "a line that is not known");
  assert.equal(run('A("zz")>0 AND A("b")>0'), false, "one false settles an and");
  assert.equal(run("If(cc:a1[-P1Q] <= ExistingOf(cc:a1[P0], 0) And (abs(cc:b1[P0] - cc:a1[P0]) >= 5), TRUE, FALSE)".replace(/cc:([ab])1/g, (_, c: string) => `cc:${c.toUpperCase()}`)), true);
  for (const f of ["051", "5300"] as const) for (const [code, , formula] of loadEdits(f).edits) assert.doesNotThrow(() => parseEdit(formula), code);
  assert.ok(loadEdits("051").edits.length > 1000 && loadEdits("5300").edits.length > 900);
});

test("a saved 051 has the official checks and an XBRL draft in dollars", async () => {
  const x = await bank("xbrl051", "bank", "2026-09-28");
  try {
    const who = await customer(x, "Money Person", "person");
    await open(x, who, "checking", 123_456_700);
    await until(x, "2026-10-02");
    const rep = await buildReport(x.pool, x, await dayOf(x), "051", "2026-09-30");
    const all = rep.checks.find((c) => c.id === "official-edits")!;
    assert.match(all.text, /^\d\d\d+ passed/);
    assert.deepEqual(rep.checks.filter((c) => c.id !== "official-edits" && c.name.startsWith("Official check") && c.pass === false && c.kind !== "warning").map((c) => c.id), []);
    const file = draftXbrl("2026-09-30", rep.lines)!;
    assert.match(file, /<cc:RCON2170 contextRef="CI_STAND-IN-000000_2026-09-30" unitRef="USD" decimals="0">\d+000<\/cc:RCON2170>/);
    assert.match(file, /<cc:RIAD4340 contextRef="CD_STAND-IN-000000_2026-09-30"/);
    assert.match(file, /report051\/2026-09-30\/v301/);
    assert.equal(draftXbrl("2026-06-30", rep.lines), null);
    await clean(x);
  } finally { await x.pool.end(); }
});

test("H10: home equity and refinancing loans keep the Appendix B answers, also of a co-applicant, and the file and the fair page use them", async () => {
  const x = await bank("appendix_b", "bank", "2026-09-28");
  try {
    const who = await customer(x, "First Applicant", "person"), too = await customer(x, "Second Applicant", "person");
    const loan = (await ok<{ loan: string }>(x, "lender", "loan.ask", { customer: who, purpose: "Home", amount: 2_000_000, count: 60, rate: "7", dueDay: 1 })).loan;
    await ok(x, "lender", "app.numbers", { loan, income: 900_000, debts: 100_000, use: "home-equity", summary: "Fits.", papers: ["id", "income", "debts", "appraisal"] });
    const plain = { loan, ethnicity: "not-given", race: "not-given", sex: "not-given", marital: "not-given" };
    await refused(x, "lender", "fair.answers", { ...plain, taken: "in-person" }, /sight or surname/);
    await refused(x, "lender", "fair.answers", { ...plain, co: { ethnicity: "hispanic", race: "white", sex: "male" } }, /no co-borrower/);
    await ok(x, "lender", "app.party.add", { loan, customer: too, role: "co", share: 50 });
    await ok(x, "lender", "fair.answers", { loan, ethnicity: "not-hispanic", race: "asian", sex: "female", marital: "married", taken: "in-person", seen: ["race"], co: { ethnicity: "not-given", race: "not-given", sex: "not-given" } });
    const file = async (): Promise<string[]> => (await hmdaReport(x.pool, x, await dayOf(x), "2026-01-01", "2026-12-31", true)).lines.find((l) => l.row.id === loan)!.fields;
    const f = await file(), at = (n: number): string => f[n - 1]!;
    assert.deepEqual([at(19), at(33), at(51), at(31), at(49), at(53)], ["2", "2", "2", "2", "1", "2"]);
    assert.deepEqual([at(25), at(41), at(52), at(32), at(50), at(54)], ["3", "6", "3", "2", "2", "2"]);
    const hidden = (await hmdaReport(x.pool, x, await dayOf(x), "2026-01-01", "2026-12-31")).lines.find((l) => l.row.id === loan)!.fields;
    assert.equal(hidden[32], "hidden");
    const index = (await ok<{ index: string }>(x, "lender", "index.add", { name: "Home rate", source: "Made up" })).index;
    await ok(x, "office", "index.value", { index, day: "2026-09-28", value: "6" });
    const line = (await ok<{ line: string }>(x, "lender", "line.ask", { customer: who, kind: "home", purpose: "Repairs", limit: 1_000_000, index, margin: "0.5", maxRate: "12", months: 120, drawMonths: 60 })).line;
    await ok(x, "lender", "line.answers", { line, ethnicity: "both", race: "black", sex: "both", marital: "married" });
    await ok(x, "boss", "line.decide", { line, yes: true });
    const groups = await fairGroups(x.pool), g = (by: string, group: string) => groups.find((r) => r.by === by && r.group === group);
    assert.equal(g("Ethnicity", "both")?.yes, 1, "the line is counted");
    assert.equal(g("Race", "asian")?.applications, 1);
    await clean(x);
  } finally { await x.pool.end(); }
});

test("review 2 to 4: dates are compared as dates, sums as the report shows them, and a required blank line fails", async () => {
  const line = (code: string, unit: string, value: number | null, text: string | null = null, how = "typed"): [string, LineResult] => [code, { code, schedule: "", line: "", name: code, how, why: null, unit: unit as LineResult["unit"], state: value === null && text === null ? "unknown" : "filled", value, text }];
  const run = (form: "5300" | "051", lines: [string, LineResult][]): Map<string, boolean | null> => new Map(officialChecks(form, "2026-09-30", Object.fromEntries(lines), new Map()).map((c) => [c.id, c.pass]));
  const cecl = (date: string | null) => run("5300", [line("AS0010", "yesno", 1), line("NW0001", "date", null, date)]);
  assert.equal(cecl("2026-01-01").has("E92286"), false, "a date in this year is not after the cycle date");
  assert.equal(cecl("2027-01-01").get("E92286"), false);
  assert.equal(cecl(null).get("E1534"), false, "CECL adopted and no date: the check fails");
  assert.equal(run("5300", [line("AS0073", "cents", 123_456_789, null, "fn:x"), line("NV0081", "cents", 123_456_800)]).has("E92148"), false, "both show 1234568");
  const at = { period: "2026-09-30", get: (code: string) => ({ blank: null, gone: undefined } as Record<string, null | undefined>)[code] };
  assert.equal(parseEdit('ExistingOf(cc:RCON1[P0], 0) = 0')({ ...at, get: () => null }, ""), true);
  assert.equal(parseEdit('A("x")+1>0')({ ...at, get: () => null }, ""), undefined, "money that nobody typed stays not checked");
  assert.equal(parseEdit('ExistingOf(cc:RCON1[-P1Q], 0) = 0')(at, ""), undefined, "a quarter that was never signed is not a 0");
});

test("review 6: every 051 line has the kind that the taxonomy gives it", () => {
  const concepts = (JSON.parse(src("../../../data/call-report-051-xbrl.json")) as { concepts: Record<string, [string, string]> }).concepts;
  const fits: Record<string, RegExp> = { cents: /monetary/i, percent: /^pure$/, count: /integer/i, yesno: /^boolean$|integer/i, text: /^string$/, date: /integer/i };
  const wrong = loadDefs("051").schedules.flatMap((s) => s.lines).filter((l) => { const c = concepts[l.code.replace(" ", "")]; return c && !fits[l.unit ?? "cents"]!.test(c[0]); }).map((l) => l.code);
  assert.deepEqual(wrong, []);
});

test("review 1 and 5: a failed check stops signing until it is explained or passed by hand by two officers", async () => {
  const x = await bank("sign_checks", "cu", "2026-09-28");
  try {
    await until(x, "2026-10-02");
    const period = "2026-09-30";
    await ok(x, "office", "quarter.typed", { period, code: "875", value: "yes" });
    const made = await ok<{ report: number }>(x, "office", "quarter.make", { period });
    const seen = async () => quarterRead(x.pool, x, await dayOf(x), period);
    let view = await seen();
    const open = view.report.checks.filter((c) => c.pass === false && c.kind !== "summary");
    assert.ok(open.some((c) => c.id === "E0328"), "another insurer and no name");
    const sign = { report: made.report, fingerprint: view.fingerprint };
    await refused(x, "boss", "quarter.sign", sign, /did not pass: .*pass a check by hand/);
    await refused(x, "office", "quarter.explain", { report: made.report, check: "E0328", explanation: "This is only a try." }, /Only a warning/);
    for (const c of open) {
      if (c.kind === "warning") await ok(x, "office", "quarter.explain", { report: made.report, check: c.id, explanation: "Made-up books of a practice bank." });
      else { const q = await act(x, "boss", "quarter.pass", { report: made.report, check: c.id, reason: "Made-up books of a practice bank." }); assert.equal(q.status, "waiting", "a second officer is asked"); await answer(x, "boss2", q.key); }
    }
    view = await seen();
    assert.equal(view.report.checks.find((c) => c.id === "E0328")!.hand!.how, "passed");
    await ok(x, "boss", "quarter.sign", { report: made.report, fingerprint: view.fingerprint });
    const signed = await seen();
    assert.ok(signed.signed_by);
    const kept = signed.report.checks.find((c) => c.id === "E0328")!.hand!;
    assert.ok(kept.note.startsWith("Made-up") && kept.second_by, "the reason stays with the signed report");
    await clean(x);
  } finally { await x.pool.end(); }
});

test("review 8 and 9: subcategories and own words go into the file, and more than one race needs the marks", async () => {
  const x = await bank("subs", "bank", "2026-09-28");
  try {
    const who = await customer(x, "First Applicant", "person"), too = await customer(x, "Second Applicant", "person");
    const loan = (await ok<{ loan: string }>(x, "lender", "loan.ask", { customer: who, purpose: "Home", amount: 2_000_000, count: 60, rate: "7", dueDay: 1 })).loan;
    await ok(x, "lender", "app.numbers", { loan, income: 900_000, debts: 100_000, use: "home-equity", summary: "Fits.", papers: ["id", "income", "debts", "appraisal"] });
    await ok(x, "lender", "app.party.add", { loan, customer: too, role: "co", share: 50 });
    const first = { loan, ethnicity: "hispanic", race: "asian", sex: "female", marital: "married", ethnicitySubs: ["mexican"], ethnicityText: "Dominican", raceSubs: ["korean", "other-asian"], asianText: "Hmong" };
    await refused(x, "lender", "fair.answers", { ...first, co: { ethnicity: "not-hispanic", race: "more", sex: "male" } }, /mark which ones/);
    await ok(x, "lender", "fair.answers", { ...first, co: { ethnicity: "not-given", race: "not-given", sex: "male", raceSubs: ["samoan"], tribe: "Navajo" } });
    const f = (await hmdaReport(x.pool, x, await dayOf(x), "2026-01-01", "2026-12-31", true)).lines.find((l) => l.row.id === loan)!.fields, at = (...n: number[]): string[] => n.map((i) => f[i - 1]!);
    assert.deepEqual(at(19, 20, 24), ["1", "11", "Dominican"]);
    assert.deepEqual(at(33, 34, 35, 39), ["2", "25", "27", "Hmong"]);
    assert.deepEqual(at(25, 41, 46), ["3", "43", "Navajo"]);
    await clean(x);
  } finally { await x.pool.end(); }
});

test("review 10: a Y-10 sent in a later year keeps the items of its cover", async () => {
  const x = await bank("y10_years", "bank", "2026-12-28");
  try {
    const cover = PARENT_FIELDS["Y-10"].find((f) => f.schedule === "Cover")!;
    await ok(x, "office", "parent.fill", { form: "Y-10", period: "2026", values: { [cover.name]: "Cover of 2026" } });
    const event = (await ok<{ event: number }>(x, "office", "parent.event", { kind: "domestic-branch", name: "Hours changed", day: await dayOf(x), note: "Made up." })).event;
    await until(x, "2027-01-05");
    const paper = await parentRead(x.pool, x, await dayOf(x), `E${event}`);
    assert.match(JSON.stringify(paper), /Cover of 2026/);
    await clean(x);
  } finally { await x.pool.end(); }
});

test("again-3 faults A, C, E and price: the written place and the person on the file decide what the home loan file says", async () => {
  const x = await bank("again3", "bank", "2026-09-28");
  try {
    const who = await customer(x, "First Applicant", "person"), ann = await customer(x, "Ann Co", "person"), bob = await customer(x, "Bob Co", "person");
    const l = (await ok<{ loan: string }>(x, "lender", "loan.ask", { customer: who, purpose: "Home", amount: 2_000_000, count: 60, rate: "7", dueDay: 1 })).loan;
    await ok(x, "lender", "app.numbers", { loan: l, income: 900_000, debts: 100_000, use: "home-equity", summary: "Fits.", papers: ["id", "income", "debts", "appraisal"] });
    await ok(x, "lender", "app.party.add", { loan: l, customer: ann, role: "co", share: 50 });
    await ok(x, "lender", "fair.answers", { loan: l, ethnicity: "not-hispanic", race: "not-given", raceSubs: ["korean"], sex: "female", marital: "married", co: { ethnicity: "hispanic", race: "white", sex: "male" } });
    const file = async () => hmdaLine((await hmdaRows(x.pool, await dayOf(x), false)).find((r) => r.id === l)!, await hmdaSetup(x.pool, x));
    assert.equal((await file()).fields[60], "2", "a home equity loan is junior until staff say otherwise");
    await ok(x, "office", "home.place", { loan: l, place: "first" });
    assert.equal((await file()).fields[60], "1", "A: the written place is what the file says");
    assert.equal((await file()).fields[51], "1", "Ann's answers");
    await ok(x, "lender", "app.party.remove", { loan: l, customer: ann });
    await ok(x, "lender", "app.party.add", { loan: l, customer: bob, role: "co", share: 50 });
    await ok(x, "boss", "loan.decide", { loan: l, yes: false, why: "Too much debt", reasons: ["debts-high"] });
    const now = await file();
    assert.ok(now.missing.includes("the co-applicant's answers"), "C: Ann's answers are not Bob's");
    assert.notEqual(now.fields[51], "1");
    // Price is compared on loans that got a yes.
    const two = (await ok<{ loan: string }>(x, "lender", "loan.ask", { customer: who, purpose: "Home", amount: 1_000_000, count: 60, rate: "7", dueDay: 1 })).loan;
    await ok(x, "lender", "app.numbers", { loan: two, income: 900_000, debts: 100_000, use: "home-equity", summary: "Fits.", papers: ["id", "income", "debts", "appraisal"] });
    await ok(x, "lender", "fair.answers", { loan: two, ethnicity: "not-hispanic", race: "not-given", raceSubs: ["korean"], sex: "female", marital: "married" });
    await ok(x, "boss", "loan.decide", { loan: two, yes: true });
    await ok(x, "lender", "hmda.set", { loan: two, rateSpread: "1.25", totalCosts: 150_000, originationCharges: 90_000 });
    const groups = await fairGroups(x.pool), g = groups.find((r) => r.by === "Race" && r.group === "asian");
    assert.ok(g, "E: a subcategory alone counts in its category");
    assert.deepEqual([g.spread, g.costs, g.charges, g.lineRate], [1.25, 150_000, 90_000, null]);
  } finally { await x.pool.end(); }
});

test("again-3 fault B, finding 5 and N1: a note is for its figures, OK needs everything checked, and the held checks are counted", async () => {
  const line = (code: string, value: number): LineResult => ({ code, schedule: "A", line: "1", name: code, how: "typed", unit: "cents", state: "filled", value, why: null });
  const e92303 = (early: number) => officialChecks("5300", "2026-09-30", Object.fromEntries([line("DL0064", early), line("DL0069", 500), line("386A", 100)].map((l) => [l.code, l])), new Map());
  const [one1, two] = [e92303(500), e92303(700)];
  const f = (rows: typeof one1) => rows.find((r) => r.id === "E92303")!;
  assert.equal(f(one1).text, f(two).text, "the official message does not say the figures");
  assert.notEqual(f(one1).basis, f(two).basis, "B: the note is kept for the figures, so it drops when they change");
  const summary = one1.find((r) => r.id === "official-edits")!;
  assert.match(summary.result!, /^\d+ failed, \d+ not checked$/);
  assert.equal(officialChecks("5300", "2026-09-30", {}, new Map()).find((r) => r.id === "official-edits")!.pass, null, "nothing failed and much unchecked is not OK");

  const def = loadEdits("051");
  assert.equal(def.total, 3615);
  assert.ok(def.edits.length > 1900, `held ${def.edits.length}`);
  assert.equal(Object.values(def.notHeld!).reduce((a, n) => a + n, 0), def.total! - def.edits.length);
  assert.equal(readFileSync(new URL("../../../data/call-report-051-checks-not-held.csv", import.meta.url), "utf8").trim().split("\n").length, def.total! - def.edits.length + 1);

  const warning = def.edits.find((e) => e[1] === "warning" && /^R\d/.test(e[0]))![0];
  const file = draftXbrl("2026-09-30", [], [{ id: warning, name: warning, pass: false, text: "x", kind: "warning", hand: { how: "explained", note: "A & B merged.", by: "office", second_by: null, day: "2026-10-02", code: 8 } }])!;
  assert.ok(file.includes(`<ffiec051:${warning}_ExplanationText contextRef="CI_STAND-IN-000000_2026-09-30">A &amp; B merged.</ffiec051:${warning}_ExplanationText>`));
  assert.ok(file.includes(`<ffiec051:${warning}_ExplanationCode`));
});

test("again-3 N1 and fault D: the charter kind runs its checks, the cover lines come from the bank, and an unfinished paper is not filed", async () => {
  const x = await bank("charter", "cu", "2026-09-28");
  try {
    await until(x, "2026-10-02");
    const unknown = async () => Number(/(\d+) not checked/.exec((await quarterRead(x.pool, x, await dayOf(x), "2026-09-30")).report.checks.find((c) => c.id === "official-edits")!.text)![1]);
    const before = await unknown();
    await refused(x, "teller", "quarter.charter", { charter: "FCU" }, /job does not include/).catch(() => undefined);
    await ok(x, "boss", "quarter.charter", { charter: "FCU", lowIncome: true });
    assert.ok((await unknown()) < before, "checks for one kind of charter now run or drop out");
    const y = await bank("cover", "bank", "2026-09-28");
    try {
      await until(y, "2027-01-02");
      const rep = await buildReport(y.pool, y, await dayOf(y), "051", "2026-12-31"), t = (c: string) => rep.lines.find((l) => l.code === c)!.text;
      assert.deepEqual([t("RSSD 9017"), t("RCON C752"), t("RCON 9999")], [y.cfg.name, "FFIEC051", "2026-12-31"]);
      await refused(y, "office", "parent.send", { form: "Y-9SP", period: "2026-12-31" }, /not filled|did not pass/);
    } finally { await y.pool.end(); }
  } finally { await x.pool.end(); }
});

test("again-4 N1: the descriptions of the large other items and the certificate number are on the form, in the files and in the checks", async () => {
  const x = await bank("texts", "bank", "2026-09-28");
  try {
    await until(x, "2026-10-02");
    const period = "2026-09-30", codes = [3549, 3550, 3551, 3552, 3553, 3554, 3555, 3556, 3557, 5592, 5593, 5594, 5595];
    const build = async () => buildReport(x.pool, x, await dayOf(x), "051", period);
    const rep = await build(), line = (c: string) => rep.lines.find((l) => l.code === c)!;
    for (const n of codes) assert.equal(line(`TEXT ${n}`).name, line(`RCON ${n}`).name, `TEXT ${n}`);
    assert.deepEqual([line("RSSD 9050").value, line("RSSD 9050").why], [999999, "a made-up stand-in, not a real FDIC certificate number"]);
    // The form's own rule: an amount needs its description.
    await ok(x, "office", "quarter.typed", { period, code: "RCON 3549", value: "150000.00" });
    // A check that passes is not listed by itself; it is one more in the count of passed ones.
    const checks = async () => { const all = (await build()).checks; return { listed: all.some((c) => c.id === "S3549.5057"), passed: Number(/(\d+) passed/.exec(all.find((c) => c.id === "official-edits")!.text)![1]) }; };
    const without = await checks();
    assert.ok(without.listed, "an amount with no description is a warning");
    await ok(x, "office", "quarter.typed", { period, code: "TEXT 3549", value: "Made-up prepaid license" });
    const told = await checks();
    assert.ok(!told.listed && told.passed > without.passed);
    await ok(x, "boss", "quarter.cert", { cert: 123456 });
    const now = await build();
    assert.equal(now.lines.find((l) => l.code === "RSSD 9050")!.value, 123456);
    assert.ok(draftCsv(now).includes("Made-up prepaid license"));
    const file = draftXbrl(period, now.lines)!;
    assert.ok(file.includes(">Made-up prepaid license</cc:TEXT3549>") && file.includes(">123456</cc:RSSD9050>"));
    assert.equal(loadEdits("051").edits.length, 2002);
  } finally { await x.pool.end(); }
});
