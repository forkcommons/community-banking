import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { makeUli, ruleOn, uliValid } from "@cb/engine";
import { loadRules, many, one } from "../src/db.ts";
import type { Bank } from "../src/db.ts";
import { sha256 } from "../src/secrets.ts";
import { buildServer } from "../src/server.ts";
import { buildReport, checksFor, loadDefs } from "../src/areas/returns/form.ts";
import { irisFile } from "../src/areas/letters/tax.ts";
import { hmdaReport } from "../src/areas/origination/hmda.ts";
import { PARENT_FIELDS, parentRead } from "../src/areas/returns/parent.ts";
import { militaryOf, specificDays } from "../src/areas/origination/math.ts";
import { act, answer, bank, clean, customer, dayOf, ok, open, refused, until, papersDone } from "./helpers.ts";

/** A path from the top folder, so that the test works from any folder. */
const WEB = (path: string): string => fileURLToPath(new URL(`../../../${path}`, import.meta.url));

const cookieFor = async (b: Bank, staff: string): Promise<string> => {
  const t = randomUUID();
  await b.pool.query("insert into session (token_hash, staff, expires) values ($1, $2, now() + interval '5 minutes')", [sha256(t), staff]);
  return `cb_${b.id}=${t}`;
};

test("ULI check digit follows Appendix C of Regulation C", () => {
  const body = "10Bx939c5543TqA1144M999143X";
  assert.equal(makeUli(body), body + "38");
  assert.equal(uliValid(body + "38"), true);
  assert.equal(uliValid(body + "37"), false);
  assert.equal(uliValid("not-a-uli"), false);
});

test("C8/N3/L9: forms 1099-DIV, 1099-R and 5498 with customer copies, corrections and IRS files", async () => {
  const b = await bank("resta_tax", "bank", "2026-12-29");
  try {
    await ok(b, "boss", "product.make", { id: "ira", template: "ira-traditional" });
    await ok(b, "boss", "product.make", { id: "roth", template: "ira-roth" });
    const div = await customer(b, "Dividend Dana", "person", { taxId: "900111222", address: "2 Aspen Street, Vista Verde, CO 80000" });
    await open(b, div, "savings", 1_000_000);
    await ok(b, "boss", "books.hand", { memo: "Fees", lines: [{ account: "1005", amount: 60_000_000 }, { account: "4100", amount: -60_000_000 }] });
    await ok(b, "teller", "letter.prefs", { customer: div, language: "es", large: false });
    const dec = await ok<{ dividend: string }>(b, "office", "dividend.declare", { vote: "2026-1", voteDay: "2026-12-29", payees: [{ customer: div, amount: 5_000 }] });
    await ok(b, "office", "dividend.pay", { dividend: dec.dividend });
    const bea = await customer(b, "Retire Bea", "person", { taxId: "900222333", born: "1960-05-01", address: "4 Aspen Street, Vista Verde, CO 80000" });
    const trad = (await ok<{ deposit: string }>(b, "teller", "ira.open", { customer: bea, product: "ira", amount: 500_000, taxYear: 2026 })).deposit;
    const roth = (await ok<{ deposit: string }>(b, "teller", "ira.open", { customer: bea, product: "roth", amount: 100_000, taxYear: 2026 })).deposit;
    await ok(b, "teller", "ira.take", { deposit: trad, amount: 100_000, reason: "normal", to: "cash" });
    await until(b, "2027-01-02");
    const made = await ok<{ made: number; corrected: number }>(b, "office", "tax.make", { year: 2026 });
    assert.ok(made.made >= 3, JSON.stringify(made));
    type Row = { type: string; customer: string; about: string; boxes: Record<string, string | number>; version: number; letter: number };
    const rows = await many<Row>(b.pool, "select type, customer, about, boxes, version, letter from tax_form where year = 2026 order by id");
    const divForm = rows.find((r) => r.type === "1099-DIV" && r.customer === div)!;
    assert.equal(Number(divForm.boxes["1a"]), 5_000);
    const copy = (await one<{ title: string; body: string }>(b.pool, "select title, body from letter where id = $1", [divForm.letter]))!;
    assert.match(copy.title, /^Formulario 1099-DIV/); assert.match(copy.body, /Recuadro/); assert.match(copy.body, /no ha sido revisada por un traductor/);
    const rForm = rows.find((r) => r.type === "1099-R" && r.customer === bea)!;
    assert.deepEqual([Number(rForm.boxes["1"]), Number(rForm.boxes["4"]), rForm.boxes["7"]], [100_000, 10_000, "7"]);
    const pTrad = rows.find((r) => r.type === "5498" && r.about === trad)!, pRoth = rows.find((r) => r.type === "5498" && r.about === roth)!;
    assert.deepEqual([Number(pTrad.boxes["1"]), Number(pTrad.boxes["10"]), pTrad.boxes["7"]], [500_000, 0, "IRA"]);
    assert.deepEqual([Number(pRoth.boxes["1"]), Number(pRoth.boxes["10"]), pRoth.boxes["7"]], [0, 100_000, "Roth IRA"]);
    const prior = (await one<{ prior_value: number | null }>(b.pool, "select prior_value from ira where deposit = $1", [trad]))!.prior_value;
    assert.equal(Number(pTrad.boxes["5"]), prior);
    // A late contribution for 2026 made in 2027 corrects Form 5498 and puts a mark on the copy.
    assert.deepEqual(await ok(b, "office", "tax.make", { year: 2026 }), { made: 0, corrected: 0 });
    await ok(b, "teller", "ira.put", { deposit: trad, amount: 100_000, taxYear: 2026 });
    assert.deepEqual(await ok(b, "office", "tax.make", { year: 2026 }), { made: 0, corrected: 1 });
    const fixed = (await one<Row>(b.pool, "select type, customer, about, boxes, version, letter from tax_form where year = 2026 and type = '5498' and about = $1 order by version desc limit 1", [trad]))!;
    assert.equal(fixed.version, 2); assert.equal(Number(fixed.boxes["1"]), 600_000);
    assert.match((await one<{ title: string }>(b.pool, "select title from letter where id = $1", [fixed.letter]))!.title, /^CORRECTED Form 5498/);
    // The IRS draft files have the column counts and fields of the TY2025 IRIS CSV templates.
    const fileDiv = (await irisFile(b.pool, b, 2026, "1099-DIV", false)).trim().split("\r\n");
    const fileR = (await irisFile(b.pool, b, 2026, "1099-R", false)).trim().split("\r\n");
    const file5498 = (await irisFile(b.pool, b, 2026, "5498", false)).trim().split("\r\n");
    assert.equal(fileDiv[0]!.split(",").length, 69); assert.equal(fileR[0]!.split(",").length, 67); assert.equal(file5498[0]!.split(",").length, 64);
    assert.match(fileR[0]!, /Box 1 - Gross distribution/); assert.match(file5498[0]!, /Participant TIN Type/); assert.match(file5498[0]!, /Box 10 - ROTH IRA Contributions/);
    for (const f of [fileDiv, fileR, file5498]) for (const line of f) assert.equal(line.split(",").length, f[0]!.split(",").length);
    assert.ok(fileR.some((l) => l.includes("900-22-2333") && l.includes("1000.00") && l.includes(",7,")));
    assert.ok(file5498.some((l) => l.includes("900-22-2333") && l.includes("5000.00") && l.includes(",IRA,")));
    const file5498Corr = (await irisFile(b.pool, b, 2026, "5498", true)).trim().split("\r\n");
    assert.ok(file5498Corr.some((l) => l.includes("900-22-2333") && l.includes("6000.00") && l.includes(",IRA,")));
    assert.ok(fileDiv.some((l) => l.includes("900-11-1222") && l.includes("50.00")));
    const waiting = await act(b, "office", "tax.file", { year: 2026, type: "5498" });
    assert.equal(waiting.status, "waiting", "the file has full tax numbers, so it needs a second person");
    assert.equal((await answer(b, "boss2", waiting.key)).status, "done");
    assert.ok(await one(b.pool, "select 1 from task where area = 'letters' and about = 'tax-file-5498-2026'"));
    await clean(b);
  } finally { await b.pool.end(); }
});

test("M7: NAICS two-digit sector on a business customer, on the customer page, the spread and the report", async () => {
  const b = await bank("resta_naics", "bank", "2026-12-29");
  try {
    await refused(b, "teller", "customer.add", { name: "Shop No Kind", kind: "business", naics: "99" }, /from the list/);
    await refused(b, "teller", "customer.add", { name: "Person Kind", kind: "person", naics: "44" }, /only for a business/);
    const biz = await customer(b, "Maple Hardware", "business", { naics: "44" });
    const acct = await open(b, biz, "checking", 5_000_000);
    const L = (await ok<{ loan: string }>(b, "lender", "loan.ask", { customer: biz, purpose: "Shop", amount: 10_000_000, rate: "7", count: 60, dueDay: 10 })).loan;
    await ok(b, "boss", "loan.decide", { loan: L, yes: true });
    await papersDone(b, L); await ok(b, "lender", "loan.fund", { loan: L, to: acct });
    const app = buildServer(new Map([["resta_naics", b]]), { web: "/nowhere" });
    const cookie = await cookieFor(b, "teller");
    const get = (p: string): ReturnType<typeof app.inject> => app.inject({ url: `/api/resta_naics/${p}`, headers: { cookie } }) as never;
    const cust = await get(`customers/${biz}`); assert.equal(cust.statusCode, 200); assert.equal((cust.json() as { naics: string }).naics, "44");
    const sp = (await get("spread")).json() as unknown as { industry: { name: string; amount: number; share: number }[] };
    assert.ok(sp.industry.some((x) => x.name.includes("44") && x.name.includes("Retail trade") && x.amount === 10_000_000), JSON.stringify(sp.industry));
    const rep = await get("reports/concentration"); assert.equal(rep.statusCode, 200); assert.match(rep.body, /By kind of business \(NAICS\)/); assert.match(rep.body, /Retail trade/);
    await app.close();
    await clean(b);
  } finally { await b.pool.end(); }
});

test("H10: HMDA fields, ULI check digit, pipe file with checks, and the small lender part-exemption", async () => {
  const b = await bank("resta_hmda", "bank", "2026-10-05");
  const app = buildServer(new Map([["resta_hmda", b]]), { web: "/nowhere" });
  try {
    const who = await customer(b, "Home Hana", "person", { taxId: "900555444", born: "1980-02-03", address: "3 River Road, Vista Verde, CO 80000" });
    const acct = await open(b, who, "savings", 10_000_000);
    const l = (await ok<{ loan: string }>(b, "lender", "loan.ask", { customer: who, purpose: "Home", amount: 5_000_000, rate: "6.75", count: 240, dueDay: 5 })).loan;
    await ok(b, "lender", "app.numbers", { loan: l, use: "buy-home", income: 900_000, debts: 45_000, summary: "Steady work.", papers: ["id", "income", "debts", "appraisal"] });
    await ok(b, "lender", "fair.answers", { loan: l, ethnicity: "not-hispanic", race: "white", sex: "female", marital: "married" });
    await ok(b, "lender", "col.add", { loan: l, kind: "house", what: "House at 12 River Road", value: 25_000_000, valuedBy: "Appraiser", building: 20_000_000 });
    await ok(b, "boss", "loan.decide", { loan: l, yes: true });
    const giveKind = async (kind: string): Promise<void> => {
      const ls = await many<{ id: number }>(b.pool, "select id from letter where about = $1 and kind = $2 and sent is null order by id", [l, kind]);
      for (const x of ls) await ok(b, "lender", "papers.give", { letter: x.id, way: "window" });
    };
    const day0 = await dayOf(b);
    await giveKind("loan-estimate");
    await until(b, specificDays(day0, 7));
    await giveKind("closing-disclosure");
    const cdDay = await dayOf(b);
    await until(b, specificDays(cdDay, 3));
    await ok(b, "lender", "papers.sign", { loan: l });
    for (let i = 0; i < 5; i++) {
      const o = await act(b, "lender", "loan.fund", { loan: l, to: acct });
      if (o.status === "done") break;
      if (o.status === "refused" && /Work out the cost papers again/.test(o.error ?? "")) { await ok(b, "lender", "papers.again", { loan: l }); await giveKind("closing-disclosure"); const d = await dayOf(b); await until(b, specificDays(d, 3)); continue; }
      const m = o.status === "refused" ? /money can go out on (\d{4}-\d{2}-\d{2})/.exec(o.error ?? "") : null;
      if (m) { await until(b, m[1]!); continue; }
      assert.fail(`loan.fund: ${o.status} ${o.error}`);
    }
    const no = await customer(b, "Home Noel", "person", { taxId: "900555555", born: "1985-04-05" });
    const l2 = (await ok<{ loan: string }>(b, "lender", "loan.ask", { customer: no, purpose: "Home", amount: 4_000_000, rate: "7", count: 240, dueDay: 5 })).loan;
    await ok(b, "lender", "app.numbers", { loan: l2, use: "refinance-home", income: 700_000, debts: 30_000, summary: "Fits.", papers: ["id", "income", "debts"] });
    await ok(b, "lender", "fair.answers", { loan: l2, ethnicity: "hispanic", race: "black", sex: "male", marital: "married" });
    await ok(b, "lender", "col.add", { loan: l2, kind: "house", what: "House at 44 Oak Street", value: 20_000_000, valuedBy: "Appraiser", building: 16_000_000 });
    await ok(b, "boss", "loan.decide", { loan: l2, yes: false, why: "Debts too high", reasons: ["debts-high"] });
    const rules = await loadRules(b.pool, "bank");
    assert.equal(ruleOn(rules, "hmda-partial-closed", "bank", await dayOf(b))?.value, "500");
    const before = await hmdaReport(b.pool, b, await dayOf(b), "2026-01-01", "2026-12-31");
    assert.equal(before.checks.find((c) => c.id === "missing")!.pass, false, "fields that staff must type are missing at first");
    await assert.rejects(act(b, "teller", "hmda.set", { loan: l, propertyCity: "Vista Verde" }), /job does not include/);
    await ok(b, "office", "hmda.setup", { lei: "9999TESTBANK00000001", contact: "Pat Q. Public", phone: "303-555-0123", email: "hmda@example.test", street: "1 Main Street", city: "Vista Verde", state: "CO", zip: "80000", agency: "3" });
    await ok(b, "lender", "hmda.set", { loan: l, propertyStreet: "12 River Road", propertyCity: "Vista Verde", propertyState: "CO", propertyZip: "80000", county: "08999", censusTract: "08999000100", occupancy: "1", rateSpread: "0.428", totalCosts: 120_000, originationCharges: 100_000, discountPoints: 10_000, lenderCredits: 5_000, nmlsr: "123456" });
    await ok(b, "office", "hmda.set", { loan: l2, propertyStreet: "44 Oak Street", propertyCity: "Vista Verde", propertyState: "CO", propertyZip: "80000", county: "08999", censusTract: "08999000200", occupancy: "1" });
    const cookie = await cookieFor(b, "watch");
    const r = await app.inject({ url: "/api/resta_hmda/hmda?year=2026", headers: { cookie } });
    assert.equal(r.statusCode, 200, r.body);
    const data = r.json() as { checks: { id: string; pass: boolean | null; text: string }[]; partial: { applies: boolean; closed: number[] }; counts: { filed: number; missing: number } };
    const ck = Object.fromEntries(data.checks.map((c) => [c.id, c]));
    for (const id of ["syntax", "uli", "dates", "location", "rate-spread", "points", "cltv", "nmlsr", "denial", "missing"]) assert.equal(ck[id]!.pass, true, `${id}: ${ck[id]!.text}`);
    assert.equal(data.counts.missing, 0); assert.equal(data.counts.filed, 2); assert.equal(data.partial.applies, true);
    const file = await app.inject({ url: "/api/resta_hmda/hmda/file?year=2026", headers: { cookie } });
    assert.equal(file.statusCode, 200, file.body);
    const lines = file.body.trim().split("\n");
    assert.equal(lines.length, 1 + data.counts.filed);
    const ts = lines[0]!.split("|");
    assert.equal(ts.length, 15); assert.deepEqual([ts[0], ts[1], ts[2], ts[3], ts[12], ts[13], ts[14]], ["1", "Test resta_hmda", "2026", "4", "2", "90-0000000", "9999TESTBANK00000001"]);
    for (const row of lines.slice(1)) {
      const f = row.split("|");
      assert.equal(f.length, 110); assert.equal(f[0], "2"); assert.ok(f[2]!.startsWith("9999TESTBANK00000001")); assert.ok(uliValid(f[2]!), f[2]);
    }
    const made = lines.slice(1).map((x) => x.split("|"));
    const loanRow = made.find((f) => f[10] === "1")!, deniedRow = made.find((f) => f[10] === "3")!;
    assert.deepEqual([loanRow[3], loanRow[12], loanRow[16], loanRow[17], loanRow[58], loanRow[72], loanRow[75], loanRow[94]], ["20261005", "12 River Road", "08999", "08999000100", "0.428", "1200", "100", "123456"]);
    assert.equal(deniedRow[67], "1"); assert.equal(loanRow[67], "10");
    await app.close();
    await clean(b);
  } finally { await app.close(); await b.pool.end(); }
});

test("N7: owner company forms are filled from the program and staff fields, with a draft paper to print", async () => {
  const b = await bank("resta_parent", "npo", "2026-12-26");
  b.cfg.owner = "Larkspur Test Owner (made up)";
  try {
    const field = (form: "Y-9SP" | "Y-10", code: string): string => PARENT_FIELDS[form].find((f) => f.code === code)!.name;
    await refused(b, "office", "parent.fill", { form: "Y-9SP", period: "2026-12-31", values: { notAField: "x" } }, /not a field/);
    await ok(b, "office", "parent.fill", { form: "Y-9SP", period: "2026-12-31", values: { [field("Y-9SP", "BHSP 0508")]: "1000", [field("Y-9SP", "BHSP 3158")]: "25" } });
    await ok(b, "office", "parent.fill", { form: "Y-9SP", period: "2026-12-31", values: { [field("Y-9SP", "BHSP C490")]: "A made-up officer" } });
    const ev = await ok<{ event: number }>(b, "office", "parent.event", { kind: "domestic-branch", name: "Moved the main office", day: "2026-12-26" });
    type P = { papers: Record<"Y-6" | "Y-9SP" | "Y-10", { title: string; period: string; draft: string; rows: { name?: string; code?: string; label: string; value: string; source: string }[] }> };
    const p = await parentRead(b.pool, b, await dayOf(b)) as unknown as P;
    assert.match(p.papers["Y-6"].title, /FR Y-6/); assert.match(p.papers["Y-6"].draft, /DRAFT/);
    assert.ok(p.papers["Y-6"].rows.some((r) => r.code === "RSSD 9017" && r.value === "Larkspur Test Owner (made up)" && r.source === "from the program"));
    const y9 = p.papers["Y-9SP"]; assert.equal(y9.period, "2026-12-31");
    const has = (code: string, value: string): boolean => y9.rows.some((r) => r.code === code && r.value === value && r.source === "typed by staff");
    assert.ok(y9.rows.some((r) => r.code === "BHSP 3239" && r.source === "from the program"));
    assert.ok(has("BHSP 0508", "1000") && has("BHSP 3158", "25") && has("BHSP C490", "A made-up officer"));
    assert.ok(p.papers["Y-10"].rows.some((r) => r.label.startsWith(`Recorded event ${ev.event}`) && r.source === "from the program"));
    assert.match(p.papers["Y-10"].title, /FR Y-10/); assert.match(p.papers["Y-10"].draft, /DRAFT/);
    const address = field("Y-10", "SCCP 9028");
    await ok(b, "office", "parent.fill", { form: "Y-10", period: "2026", values: { [address]: "12 Made Up Street" } });
    const p2 = await parentRead(b.pool, b, await dayOf(b)) as unknown as P;
    assert.ok(p2.papers["Y-10"].rows.some((r) => r.name === address && r.value === "12 Made Up Street" && r.source === "typed by staff"));
    assert.equal(p2.papers["Y-10"].period, "2026", "Y-10 values are kept for each year");
    // A typed value can be taken out again, on the server and on the page.
    assert.match(readFileSync(WEB("apps/web/src/areas/returns.tsx"), "utf8"), /button="Clear the item"/);
    await ok(b, "office", "parent.fill", { form: "Y-10", period: "2026", values: { [address]: "" } });
    const p3 = await parentRead(b.pool, b, await dayOf(b)) as unknown as P;
    assert.ok(p3.papers["Y-10"].rows.some((r) => r.name === address && r.source === "not filled"));
    const p4 = await parentRead(b.pool, b, "2027-01-04") as unknown as P;
    assert.equal(p4.papers["Y-10"].period, "2027");
    await clean(b);
  } finally { await b.pool.end(); }
});

test("N1: call report lines filled from existing data and the official math checks", async () => {
  const b = await bank("resta_call", "bank", "2026-12-29");
  try {
    const who = await customer(b, "Call Carla", "person", { taxId: "900666777", address: "12 Mesa Street, Vista Verde" });
    const chk = await open(b, who, "checking", 5_000_000);
    await open(b, who, "savings", 20_000_000);
    await ok(b, "boss", "product.make", { id: "mm", template: "money-market" });
    const mm = await open(b, who, "mm", 30_000_000);
    const biz = await customer(b, "Call Bakery", "business");
    const bAcct = await open(b, biz, "checking", 2_000_000);
    const L = (await ok<{ loan: string }>(b, "lender", "loan.ask", { customer: biz, purpose: "Business", amount: 10_000_000, rate: "7", count: 60, dueDay: 10 })).loan;
    await ok(b, "boss", "loan.decide", { loan: L, yes: true });
    await papersDone(b, L); await ok(b, "lender", "loan.fund", { loan: L, to: bAcct });
    const idx = (await ok<{ index: string }>(b, "lender", "index.add", { name: "Home rate", source: "Made up" })).index;
    await ok(b, "office", "index.value", { index: idx, day: "2026-12-29", value: "6" });
    const home = (await ok<{ line: string }>(b, "lender", "line.ask", { customer: who, kind: "home", purpose: "Repairs", limit: 1_000_000, index: idx, margin: "0.5", maxRate: "12", months: 120, drawMonths: 60 })).line;
    await ok(b, "boss", "line.decide", { line: home, yes: true });
    const bl = (await ok<{ line: string }>(b, "lender", "line.ask", { customer: biz, kind: "business", purpose: "Stock", limit: 1_000_000, rate: "7.3", months: 12 })).line;
    await ok(b, "boss", "line.decide", { line: bl, yes: true });
    const od = (await ok<{ line: string }>(b, "lender", "line.ask", { customer: who, kind: "overdraft", purpose: "Cover", limit: 500_000, rate: "14", months: 24, deposit: chk })).line;
    await ok(b, "boss", "line.decide", { line: od, yes: true }); await papersDone(b, od);
    const line = (await ok<{ line: string }>(b, "boss", "borrow.line", { lender: "FHLB", name: "Test line", limit: 50_000_000, rate: "4.2", bondCut: 2, loanCut: 20 })).line;
    await ok(b, "boss", "borrow.take", { line, amount: 1_000_000, loans: [L], matures: "2027-06-29" });
    await until(b, "2027-01-01");
    const rep = await buildReport(b.pool, b, "2027-01-01", "051", "2026-12-31");
    assert.equal(rep.lines.length, loadDefs("051").schedules.reduce((n, s) => n + s.lines.length, 0));
    const map = Object.fromEntries(rep.lines.map((l) => [l.code, l]));
    for (const code of ["RCON 3814", "RCON J457", "RCON J459", "RCON 2210", "RCON 6810", "RCON 0352", "RCON 0213", "RCON 8497", "RCON 1771", "RCON 6165", "RCON 5597", "RCOA A223", "RCOA P793", "RCOA 7206", "RCOA 7205", "RCON F055", "RCON 3493", "RCON C236", "RCON 1606", "RCON K213", "RCON K216", "RCON 5459", "RIAD 4638"]) {
      assert.ok(map[code], `${code} is in the form`); assert.notEqual(map[code]!.state, "unknown", `${code}: ${map[code]!.why}`);
    }
    assert.equal(map["RCON 3814"]!.value, 1_000_000); assert.equal(map["RCON J457"]!.value, 1_000_000); assert.equal(map["RCON J459"]!.value, 500_000);
    assert.equal(map["RCON 6810"]!.value, -(await one<{ balance: number }>(b.pool, "select balance from acct where id = $1", [mm]))!.balance); assert.equal(map["RCON F055"]!.value, 1_000_000);
    assert.ok((map["RCON 2210"]!.value ?? 0) >= 7_000_000, "checking accounts that pay no interest are demand deposits");
    const ck = Object.fromEntries(rep.checks.map((c) => [c.id, c]));
    for (const id of ["rc-liab-eq", "rc-b-fair", "rc-e-checking", "rc-e-savings", "rc-n", "rc-o", "rc-r-parts", "rc-r-cet1", "rc-r-ratios", "placed"]) assert.equal(ck[id]!.pass, true, `${id}: ${ck[id]!.text}`);
    assert.notEqual(ck["rc-assets"]!.pass, false, ck["rc-assets"]!.text);
    await clean(b);
  } finally { await b.pool.end(); }
  const cu = await bank("resta_call_cu", "cu", "2026-12-29");
  try {
    const mem = await customer(cu, "Call Mia", "person", { taxId: "900777888" });
    const sh = await open(cu, mem, "share", 5_000_000);
    await ok(cu, "boss", "product.make", { id: "mmcu", template: "money-market" });
    const mmc = await open(cu, mem, "mmcu", 7_000_000);
    await ok(cu, "boss", "product.make", { id: "clubcu", template: "club" });
    const club = await open(cu, mem, "clubcu", 3_000_000);
    await until(cu, "2027-01-01");
    const balOf = async (id: string): Promise<number> => -(await one<{ balance: number }>(cu.pool, "select balance from acct where id = $1", [id]))!.balance;
    const rep = await buildReport(cu.pool, cu, "2027-01-01", "5300", "2026-12-31");
    assert.equal(rep.lines.length, loadDefs("5300").schedules.reduce((n, s) => n + s.lines.length, 0));
    const m = Object.fromEntries(rep.lines.map((l) => [l.code, l]));
    assert.equal(m["657"]!.value, await balOf(sh), "regular shares");
    assert.equal(m["911"]!.value, await balOf(mmc), "money market shares");
    assert.equal(m["630"]!.value, await balOf(club), "all other shares");
    assert.ok(await balOf(mmc) >= 7_000_000 && await balOf(club) >= 3_000_000);
    const ck = Object.fromEntries(rep.checks.map((c) => [c.id, c]));
    for (const id of ["shares", "shares-2", "shares-3", "assets", "equity-parts", "net-worth", "delinquent", "income-net"]) {
      assert.ok(ck[id], id); assert.equal(ck[id]!.pass, true, `${id}: ${ck[id]!.text}`);
    }
    await clean(cu);
  } finally { await cu.pool.end(); }
});

test("J3/J6: repeating payment rights and Spanish bodies of the common letters", async () => {
  const b = await bank("resta_lang", "bank", "2026-12-29");
  try {
    const es = await customer(b, "Luz Prueba", "person", { taxId: "900888777", address: "4 Mesa Street, Vista Verde, CO 80000" });
    await ok(b, "teller", "letter.prefs", { customer: es, language: "es", large: false });
    await open(b, es, "savings", 1_000_000);
    const paper = (await one<{ body: string }>(b.pool, "select body from letter where customer = $1 and kind = 'paper-electronic' order by id desc limit 1", [es]))!;
    assert.match(paper.body, /pagos que se repiten solos/); assert.match(paper.body, /tres días hábiles antes/); assert.match(paper.body, /no ha sido revisada por un traductor/);
    const notice = await ok<{ letter: number }>(b, "office", "tax.b-notice", { customer: es, noticeDay: await dayOf(b) });
    const nb = (await one<{ body: string }>(b.pool, "select body from letter where id = $1", [notice.letter]))!;
    assert.match(nb.body, /Primer aviso/); assert.match(nb.body, /no ha sido revisada por un traductor/);
    const c = await ok<{ complaint: string }>(b, "teller", "complaint.add", { customer: es, how: "phone", about: "fee", what: "Un cargo no explicado." });
    const closed = await ok<{ letter: number }>(b, "office", "complaint.close", { complaint: c.complaint, outcome: "agreed", answer: "Devolvimos el cargo." });
    const cb = (await one<{ body: string }>(b.pool, "select body from letter where id = $1", [closed.letter]))!;
    assert.match(cb.body, /Sobre su queja/); assert.match(cb.body, /no ha sido revisada por un traductor/);
    const en = await customer(b, "Ann English", "person", { taxId: "900888778" });
    const enNotice = await ok<{ letter: number }>(b, "office", "tax.b-notice", { customer: en, noticeDay: await dayOf(b) });
    const eb = (await one<{ body: string }>(b.pool, "select body from letter where id = $1", [enNotice.letter]))!;
    assert.match(eb.body, /First backup withholding warning/); assert.doesNotMatch(eb.body, /no ha sido revisada/);
    await open(b, en, "savings", 1_000_000);
    const ep = (await one<{ body: string }>(b.pool, "select body from letter where customer = $1 and kind = 'paper-electronic' order by id desc limit 1", [en]))!;
    assert.match(ep.body, /payments that go again and again by themselves/); assert.match(ep.body, /three business days before/); assert.match(ep.body, /confirm in writing within 14 days/);
    assert.doesNotMatch(ep.body, /does not make payments/);
    await clean(b);
  } finally { await b.pool.end(); }
});

const walk = (dir: string): string[] => readdirSync(dir).flatMap((n) => { const p = `${dir}/${n}`; return statSync(p).isDirectory() ? walk(p) : p.endsWith(".tsx") ? [p] : []; });
function tagEnd(src: string, start: number): number | null {
  let depth = 0, quote = "";
  for (let i = start; i < src.length; i++) {
    const ch = src[i]!;
    if (quote) { if (ch === "\\") i++; else if (ch === quote) quote = ""; continue; }
    if (ch === '"' || ch === "'" || ch === "`") quote = ch;
    else if (ch === "{") depth++;
    else if (ch === "}") depth--;
    else if (ch === ">" && depth === 0) return i;
  }
  return null;
}
function tagsOf(src: string, name: string): { tag: string; start: number; end: number }[] {
  const out: { tag: string; start: number; end: number }[] = [];
  for (const m of src.matchAll(new RegExp(`<${name}\\b`, "g"))) {
    const end = tagEnd(src, m.index! + 1);
    if (end !== null) out.push({ tag: src.slice(m.index!, end + 1), start: m.index!, end });
  }
  return out;
}

/** What a screen reader would miss in one source file. */
function screenReaderFaults(f: string, src: string): string[] {
  const failures: string[] = [];
  const openedLabels = [...src.matchAll(/<label\b/g)].map((m) => m.index!), closedLabels = [...src.matchAll(/<\/label>/g)].map((m) => m.index!);
  const inLabel = (at: number): boolean => { const open = Math.max(-1, ...openedLabels.filter((x) => x < at)), close = Math.max(-1, ...closedLabels.filter((x) => x < at)); return open > close; };
  // An empty name is no name.
  const named = (tag: string): boolean => /aria-label=(?!""|''|\{""\}|\{''\})|aria-labelledby=(?!"")/.test(tag);
  const byId = new Map<string, number>();
  for (const name of ["input", "select", "textarea"]) for (const t of tagsOf(src, name)) {
    if (named(t.tag) || inLabel(t.start)) continue;
    const id = /\sid=(\{[^}]+\}|"[^"]+")/.exec(t.tag)?.[1];
    if (id) byId.set(id, (byId.get(id) ?? 0) + 1);
    else failures.push(`${f}: ${name} has no label: ${t.tag.slice(0, 70)}`);
  }
  // Each control needs a label of its own: one label does not cover two controls that use the same id.
  for (const [id, n] of byId) { const labels = src.split(`htmlFor=${id}`).length - 1; if (labels < n) failures.push(`${f}: ${n} controls use id ${id} but ${labels} labels point to it`); }
  for (const t of tagsOf(src, "button")) {
    const close = t.tag.endsWith("/>") ? -1 : src.indexOf("</button>", t.end);
    const inner = close < 0 ? "" : src.slice(t.end + 1, close).replace(/<[^>]+>|\{\s*("")?\s*\}/g, "").trim();
    if (!inner && !named(t.tag) && !/title=(?!"")/.test(t.tag)) failures.push(`${f}: button has no name: ${t.tag.slice(0, 70)}`);
  }
  for (const m of src.matchAll(/<table\b/g)) {
    const close = src.indexOf("</table>", m.index!);
    if (close < 0 || !/<th\b/.test(src.slice(m.index!, close))) failures.push(`${f}: table has no header`);
  }
  for (const t of tagsOf(src, "img")) if (!/\balt=/.test(t.tag)) failures.push(`${f}: image has no alt text: ${t.tag.slice(0, 70)}`);
  for (const t of tagsOf(src, "svg")) if (/role="img"/.test(t.tag) && !named(t.tag)) failures.push(`${f}: picture has no text: ${t.tag.slice(0, 70)}`);
  return failures;
}

test("J6: basic screen-reader checks that code can test on the web source", () => {
  for (const bad of ['<label htmlFor={id}>A</label><input id={id}/> <input id={id}/>', '<button onClick={x} /><button>Save</button>', '<button aria-label="">{}</button>', '<input aria-label="" />'])
    assert.ok(screenReaderFaults("bad", bad).length > 0, bad);
  assert.deepEqual(screenReaderFaults("good", '<label htmlFor={id}>A</label><input id={id}/><button aria-label={say} /><button>Save</button>'), []);
  const failures = walk(WEB("apps/web/src")).flatMap((f) => screenReaderFaults(f, readFileSync(f, "utf8")));
  assert.deepEqual(failures, []);
  const html = readFileSync(WEB("apps/web/index.html"), "utf8"); assert.match(html, /<html[^>]*lang="[a-z]{2}"/);
  const css = readFileSync(WEB("apps/web/src/style.css"), "utf8"); assert.match(css, /:focus-visible\{[^}]*outline:\s*[2-9]px/);
  const letters = readFileSync(WEB("apps/web/src/areas/letters.tsx"), "utf8");
  assert.ok(letters.includes("lang={p.lang}") && letters.includes("lang={f.lang}"), "letters and statements state their language");
});

// Repairs after the review of this area. Each test is one finding.
const home = async (b: Bank, name: string, o: { more?: object; use?: string; income?: number; street?: string; house?: number } = {}): Promise<{ who: string; l: string }> => {
  const who = await customer(b, name, "person", { born: "1980-02-03", address: "3 River Road, Vista Verde, CO 80000", ...o.more });
  const l = (await ok<{ loan: string }>(b, "lender", "loan.ask", { customer: who, purpose: "Home", amount: 5_000_000, rate: "6.75", count: 240, dueDay: 5 })).loan;
  await ok(b, "lender", "app.numbers", { loan: l, use: o.use ?? "buy-home", income: o.income ?? 900_000, debts: 45_000, summary: "Steady work.", papers: ["id", "income", "debts", "appraisal"] });
  await ok(b, "lender", "col.add", { loan: l, kind: "house", what: o.street ?? "House at 12 River Road", value: o.house ?? 25_000_000, valuedBy: "Appraiser", building: 20_000_000 });
  return { who, l };
};

test("HMDA: codes and fields follow the action, the year of the action, and only compliance sees the answers", async () => {
  const b = await bank("resta_hm2", "bank", "2026-12-28");
  const app = buildServer(new Map([["resta_hm2", b]]), { web: "/nowhere" });
  try {
    const den = await home(b, "Den Ied", { income: 900_000 });
    await ok(b, "lender", "fair.answers", { loan: den.l, ethnicity: "not-hispanic", race: "more", sex: "female", marital: "married", races: ["asian", "white"] });
    await ok(b, "boss", "loan.decide", { loan: den.l, yes: false, why: "Debts", reasons: ["income-low", "debts-high", "job-short", "job-unknown"] });
    const acc = await home(b, "Not Accepted");
    await ok(b, "boss", "loan.decide", { loan: acc.l, yes: true });
    await ok(b, "lender", "loan.cancel", { loan: acc.l, why: "Went elsewhere", by: "customer", signed: true });
    const gone = await home(b, "With Drawn");
    await ok(b, "lender", "loan.cancel", { loan: gone.l, why: "Changed plans", by: "customer", signed: true });
    const open1 = await home(b, "Open Counter");
    await ok(b, "boss", "app.counter", { loan: open1.l, amount: 4_000_000, rate: "7", count: 240, reasons: ["debts-high"] });
    const open2 = await home(b, "Open Incomplete");
    await ok(b, "lender", "app.incomplete", { loan: open2.l, need: ["income"], days: 30 });
    const cnt = await home(b, "Counter Left");
    await ok(b, "boss", "app.counter", { loan: cnt.l, amount: 4_000_000, rate: "7", count: 240, reasons: ["debts-high"] });
    await ok(b, "lender", "loan.cancel", { loan: cnt.l, why: "No", by: "customer", signed: true });
    const inc = await home(b, "Never Sent Papers");
    await ok(b, "lender", "app.incomplete", { loan: inc.l, need: ["income"], days: 10 });
    await ok(b, "boss", "loan.decide", { loan: inc.l, yes: false, why: "Papers never came", reasons: ["incomplete"] });
    const late = await home(b, "Next Year");
    await until(b, "2027-01-04");
    await ok(b, "boss", "loan.decide", { loan: late.l, yes: false, why: "Debts", reasons: ["debts-high"] });
    await ok(b, "office", "hmda.setup", { lei: "9999TESTBANK00000001" });
    for (const x of [den, acc, gone, cnt, inc]) await ok(b, "office", "hmda.set", { loan: x.l, propertyStreet: "12 River Rd | Unit 2", propertyCity: "Vista Verde", propertyState: "CO", propertyZip: "80000", county: "08999", censusTract: "08999000100", occupancy: "1", rateSpread: "0.428" });

    const get = async (who: string, path: string): Promise<{ body: string; statusCode: number }> => app.inject({ url: `/api/resta_hm2/${path}`, headers: { cookie: await cookieFor(b, who) } }) as never;
    const rows = async (who: string, year: number): Promise<Map<string, string[]>> => {
      const r = await get(who, `hmda/file?year=${year}`); assert.equal(r.statusCode, 200, r.body);
      const out = r.body.trim().split("\n").slice(1).map((x) => x.split("|"));
      for (const f of out) assert.equal(f.length, 110, f.join("|"));
      return new Map(out.map((f) => [f[2]!.slice(20, -2), f]));
    };
    const y26 = await rows("watch", 2026), y27 = await rows("watch", 2027), id = (l: string): string => l.replace("-", "");
    assert.ok(!y26.has(id(late.l)) && y27.has(id(late.l)), "the year of the action, not of the application");
    assert.ok(!y26.has(id(open1.l)) && !y26.has(id(open2.l)) && !y27.has(id(open1.l)), "an open application is not in the file");
    const f = (l: string): string[] => y26.get(id(l))!, at = (l: string, ...n: number[]): string[] => n.map((i) => f(l)[i - 1]!);
    assert.deepEqual(at(den.l, 11, 57), ["3", "108"], "yearly income in thousands");
    assert.deepEqual(at(den.l, 68, 69, 70), ["1", "2", ""], "income too low is code 1 and no code twice");
    assert.deepEqual(at(den.l, 59, 60, 78, 79), ["NA", "3", "NA", "NA"]);
    assert.deepEqual(at(den.l, 33, 34, 35), ["2", "5", ""], "more than one race is each race");
    assert.deepEqual(at(acc.l, 11, 60, 59), ["2", "3", "0.428"]);
    assert.deepEqual(at(gone.l, 11, 59, 62, 64, 65, 78, 80, 81, 88), ["4", "NA", "8888", "9", "", "NA", "NA", "NA", "NA"]);
    assert.deepEqual(at(cnt.l, 11, 10), ["3", "50000"], "a counteroffer not taken is a denial of what was asked");
    assert.deepEqual(at(inc.l, 11, 68, 78), ["5", "10", "NA"]);
    assert.equal(at(den.l, 13)[0], "12 River Rd Unit 2", "a pipe sign typed by staff cannot add a field");
    for (const who of ["lender", "office", "boss"]) {
      const page = JSON.parse((await get(who, "hmda?year=2026")).body) as { heads: string[]; rows: string[][] };
      const row = page.rows.find((r) => r[0] === den.l)!;
      for (const h of ["Ethnicity", "Race", "Sex", "Age"]) assert.equal(row[page.heads.indexOf(h)], "hidden", `${who} ${h}`);
      const file = (await rows(who, 2026)).get(id(den.l))!;
      assert.deepEqual([file[18], file[32], file[50], file[54]], ["hidden", "hidden", "hidden", "hidden"]);
    }
    const seen = JSON.parse((await get("watch", "hmda?year=2026")).body) as { heads: string[]; rows: unknown[][] };
    assert.equal(seen.rows.find((r) => r[0] === den.l)![seen.heads.indexOf("Sex")], "female");
    const rep = JSON.parse((await get("watch", "reports/hmda?from=2026-01-01&to=2026-12-31")).body) as { heads: string[] };
    for (const h of ["$Income a month", "Debt to income", "$Property value", "Loan to value", "Reasons"]) assert.ok(rep.heads.includes(h), h);
    await app.close();
    await clean(b);
  } finally { await app.close(); await b.pool.end(); }
});

test("HMDA: business applicants, all debts on the house, and home equity lines when they must be reported", async () => {
  const b = await bank("resta_hm3", "bank", "2026-10-05");
  try {
    const biz = await customer(b, "House Buyers LLC", "business");
    const bl = (await ok<{ loan: string }>(b, "lender", "loan.ask", { customer: biz, purpose: "Home", amount: 5_000_000, rate: "7", count: 120, dueDay: 5 })).loan;
    await ok(b, "lender", "app.numbers", { loan: bl, use: "buy-home", income: 0, debts: 0, businessCash: 9_000_000, summary: "Rents.", papers: ["id", "statements", "tax"] });
    await ok(b, "boss", "loan.decide", { loan: bl, yes: false, why: "Cash flow", reasons: ["debts-high"] });
    // Two loans on one house: the second one counts the first in the combined loan to value.
    const one1 = await home(b, "Two Loans", { house: 20_000_000 });
    await ok(b, "boss", "loan.decide", { loan: one1.l, yes: true });
    const second = (await ok<{ loan: string }>(b, "lender", "loan.ask", { customer: one1.who, purpose: "Home", amount: 3_000_000, rate: "7", count: 120, dueDay: 5 })).loan;
    await ok(b, "lender", "app.numbers", { loan: second, use: "home-equity", income: 900_000, debts: 45_000, summary: "Fits.", papers: ["id", "income", "debts", "appraisal"] });
    const house = (await one<{ collateral: number }>(b.pool, "select collateral from pledge where loan = $1", [one1.l]))!.collateral;
    await ok(b, "lender", "col.pledge", { collateral: house, loan: second });
    await ok(b, "boss", "loan.decide", { loan: second, yes: false, why: "Too much on the house", reasons: ["collateral"] });
    const idx = (await ok<{ index: string }>(b, "lender", "index.add", { name: "Home rate", source: "Made up" })).index;
    await ok(b, "office", "index.value", { index: idx, day: "2026-10-05", value: "6" });
    const eq = (await ok<{ line: string }>(b, "lender", "line.ask", { customer: one1.who, kind: "home", purpose: "Repairs", limit: 1_000_000, index: idx, margin: "0.5", maxRate: "12", months: 120, drawMonths: 60 })).line;
    await ok(b, "boss", "line.decide", { line: eq, yes: true });
    const report = async (): Promise<Awaited<ReturnType<typeof hmdaReport>>> => hmdaReport(b.pool, b, await dayOf(b), "2026-01-01", "2026-12-31", true);
    let r = await report();
    const fld = (id: string, n: number): string => r.lines.find((x) => x.row.id === id)!.fields[n - 1]!;
    assert.deepEqual([19, 25, 31, 33, 41, 49, 51, 53, 55, 56, 57, 62, 64, 80, 110].map((n) => fld(bl, n)), ["4", "5", "3", "7", "8", "3", "4", "3", "8888", "9999", "NA", "8888", "9", "NA", "1"]);
    assert.equal(fld(second, 81), "40.00", "(5,000,000 + 3,000,000) / 20,000,000");
    assert.ok(!r.lines.some((x) => x.row.id === eq), "fewer than 200 lines in the two years before: not in");
    // With enough lines opened in 2024 and 2025 the line is reported.
    await b.pool.query("update rule set value = '1' where id = 'hmda-open-min'");
    for (const year of ["2024", "2025"]) {
      const old = (await ok<{ line: string }>(b, "lender", "line.ask", { customer: await customer(b, `Old Line ${year}`), kind: "home", purpose: "Repairs", limit: 100_000, index: idx, margin: "0.5", maxRate: "12", months: 120, drawMonths: 60 })).line;
      await ok(b, "boss", "line.decide", { line: old, yes: true });
      await b.pool.query("update credit_line set terms = jsonb_set(terms, '{start}', to_jsonb($2::text)) where id = $1", [old, `${year}-03-01`]);
    }
    await ok(b, "lender", "hmda.set", { loan: eq, propertyStreet: "12 River Road" });
    r = await report();
    assert.deepEqual([1, 10, 11, 12, 13, 109].map((n) => fld(eq, n)), ["2", "10000", "1", "20261005", "12 River Road", "1"]);
    await clean(b);
  } finally { await b.pool.end(); }
});

test("HMDA: a home loan that got new terms is in the file once, with the value of the house", async () => {
  const b = await bank("resta_hm4", "bank", "2026-10-05");
  try {
    const x = await home(b, "Later Terms", { house: 20_000_000, more: { taxId: [1, 2, 3, 4, 5, 6, 7, 8, 9].map((i) => String(900300000 + i)).find((t) => !militaryOf(t))! } }), acct = await open(b, x.who, "checking", 100_000);
    await payOut(b, x.l, acct);
    const read = async (): Promise<[string, string, string | null][]> => (await hmdaReport(b.pool, b, await dayOf(b), "2026-01-01", "2026-12-31", true)).lines.map((l) => [l.row.id, l.action!, l.row.value === null ? null : String(l.row.value)]);
    assert.deepEqual(await read(), [[x.l, "1", "20000000"]]);
    await ok(b, "lender", "help.terms", { loan: x.l, rate: "6", note: "Lost work" });
    assert.equal((await many(b.pool, "select 1 from loan_help where old_loan = $1", [x.l])).length, 1);
    assert.deepEqual(await read(), [[x.l, "1", "20000000"]]);
    await clean(b);
  } finally { await b.pool.end(); }
});
/** Gives each paper when its time comes: the estimate, seven days, the yes, the closing paper, three days, the money. */
const payOut = async (b: Bank, l: string, to: string): Promise<void> => {
  const give = async (kind: string): Promise<void> => { await ok(b, "lender", "papers.give", { letter: (await one<{ id: number }>(b.pool, "select id from letter where about = $1 and kind = $2 order by id desc limit 1", [l, kind]))!.id, way: "window" }); };
  await give("loan-estimate"); await until(b, specificDays(await dayOf(b), 7));
  await ok(b, "boss", "loan.decide", { loan: l, yes: true });
  await give("closing-disclosure"); await until(b, specificDays(await dayOf(b), 3));
  await ok(b, "lender", "papers.sign", { loan: l });
  // New terms on the way ask for a new closing paper and three more days.
  for (let i = 0; i < 4; i++) {
    const o = await act(b, "lender", "loan.fund", { loan: l, to });
    if (o.status === "done") return;
    assert.match(o.error ?? "", /Work out the cost papers again/);
    await ok(b, "lender", "papers.again", { loan: l }); await give("closing-disclosure"); await until(b, specificDays(await dayOf(b), 3));
  }
  assert.fail("The loan was not paid out.");
};

type TaxRow = { type: string; customer: string; about: string; boxes: Record<string, string | number>; version: number; letter: number };
const forms = (b: Bank, type: string): Promise<TaxRow[]> => many<TaxRow>(b.pool, "select type, customer, about, boxes, version, letter from tax_form where year = 2026 and type = $1 order by id", [type]);
const ira = async (b: Bank, who: string, product: string, amount: number): Promise<string> => (await ok<{ deposit: string }>(b, "teller", "ira.open", { customer: who, product, amount, taxYear: 2026 })).deposit;
const file = async (b: Bank, type: string, corrected: boolean, key?: string): Promise<string[]> => (await irisFile(b.pool, b, 2026, type as "5498", corrected, key)).trim().split("\r\n");
const column = (lines: string[], head: RegExp, row: string): string => { const i = lines[0]!.split(",").findIndex((h) => head.test(h)); return lines.find((l) => l.includes(row))!.split(",")[i]!; };

test("tax forms: year-end value from the ledger, box 2a and 1b, death payout, copies, empty accounts and files", async () => {
  const b = await bank("resta_tax2", "bank", "2026-12-29");
  try {
    await ok(b, "boss", "product.make", { id: "ira", template: "ira-traditional" });
    await ok(b, "boss", "product.make", { id: "roth", template: "ira-roth" });
    await ok(b, "boss", "books.hand", { memo: "Fees", lines: [{ account: "1005", amount: 60_000_000 }, { account: "4100", amount: -60_000_000 }] });
    const person = (name: string, tin: string, born: string): Promise<string> => customer(b, name, "person", { taxId: tin, born, address: "4 Aspen Street, Vista Verde, CO 80000" });
    const div = await person("-2 cmd Dana", "900111333", "1980-01-01");
    await open(b, div, "savings", 1_000_000);
    const dec = await ok<{ dividend: string }>(b, "office", "dividend.declare", { vote: "2026-1", voteDay: "2026-12-29", payees: [{ customer: div, amount: 5_000 }] });
    await ok(b, "office", "dividend.pay", { dividend: dec.dividend });
    const old = await person("Early Eve", "900222444", "1990-05-01");
    const trad = await ira(b, old, "ira", 500_000), roth = await ira(b, old, "roth", 100_000);
    await ok(b, "teller", "ira.take", { deposit: trad, amount: 100_000, reason: "early", to: "cash" });
    await ok(b, "teller", "ira.take", { deposit: roth, amount: 10_000, reason: "early", to: "cash" });
    const dead = await person("Dead Dan", "900333555", "1950-05-01"), heir = await person("Heir Hal", "900444666", "1985-05-01");
    const his = await ira(b, dead, "ira", 300_000);
    await refused(b, "teller", "ira.take", { deposit: his, amount: 100_000, reason: "death", to: "cash" }, /who gets the money/);
    await refused(b, "teller", "ira.take", { deposit: his, amount: 100_000, reason: "death", to: "cash", beneficiary: dead }, /another/);
    await ok(b, "teller", "ira.take", { deposit: his, amount: 100_000, reason: "death", to: "cash", beneficiary: heir });
    // An account that was closed before the year gets no Form 5498.
    const shut = await ira(b, await person("Shut Sue", "900555777", "1960-05-01"), "ira", 100_000);
    await b.pool.query("update deposit set status = 'closed', opened = '2024-03-01', closed = '2025-03-01' where id = $1", [shut]);
    await b.pool.query("update ira_move set day = '2024-03-01', tax_year = 2024 where deposit = $1", [shut]);
    await until(b, "2027-01-02");
    // A later year end has been written over the value of 2026.
    const value2026 = (await one<{ prior_value: number }>(b.pool, "select prior_value from ira where deposit = $1", [trad]))!.prior_value;
    await b.pool.query("update ira set prior_year = 2027, prior_value = 999 where deposit = $1", [trad]);
    await ok(b, "office", "tax.make", { year: 2026 });

    const p = (await forms(b, "5498")).find((r) => r.about === trad)!;
    assert.equal(Number(p.boxes["5"]), value2026, "the value on December 31 from the ledger");
    assert.ok(!(await forms(b, "5498")).some((r) => r.about === shut), "closed all year: no Form 5498");
    const all = await forms(b, "1099-R"), t = all.find((r) => r.about === `${trad}:1`)!, j = all.find((r) => r.about.startsWith(`${roth}:`))!;
    assert.deepEqual([Number(t.boxes["2a"]), t.boxes["2b"], t.boxes["7b"]], [100_000, "Y", "Y"]);
    assert.deepEqual([j.boxes["2a"], j.boxes["7b"]], [undefined, undefined], "Roth: no taxable amount and no IRA mark");
    const death = all.find((r) => r.about === `${his}:4`)!;
    assert.equal(death.customer, heir, "a death payout is reported for the beneficiary");
    const fileR = await file(b, "1099-R", false);
    assert.equal(column(fileR, /IRA\/SEP\/SIMPLE/i, ",J,"), "N");
    assert.ok(fileR.some((l) => l.includes("900-44-4666")) && !fileR.some((l) => l.includes("900-33-3555")));
    const d = (await forms(b, "1099-DIV")).find((r) => r.customer === div)!;
    assert.equal(Number(d.boxes["1b"]), 5_000);
    const fileDiv = await file(b, "1099-DIV", false);
    assert.equal(column(fileDiv, /^Box 1b/, "900-11-1333"), "50.00");
    assert.ok(fileDiv.some((l) => l.includes(",'-2 cmd")), "text that starts like a formula is shown as text");
    for (const r of [t, p]) {
      const body = (await one<{ body: string }>(b.pool, "select body from letter where id = $1", [r.letter]))!.body;
      assert.match(body, /Account A-\d+/); assert.doesNotMatch(body, /Loan A-|A-\d+:\d/);
    }

    // Each correction goes to the IRS once, and a form first made after filing does not repeat the old ones.
    const send = async (corrected: boolean): Promise<string> => { const w = await act(b, "office", "tax.file", { year: 2026, type: "5498", corrected }); assert.equal(w.status, "waiting", `${corrected} ${w.error} ${JSON.stringify(await many(b.pool, "select about, version, batch is null unfiled from tax_form where type = '5498' order by id"))}`); assert.equal((await answer(b, "boss2", w.key)).status, "done", w.error ?? ""); return w.key; };
    const first = await send(false), n = (await file(b, "5498", false, first)).length;
    await ok(b, "teller", "ira.put", { deposit: trad, amount: 100_000, taxYear: 2026 });
    await ok(b, "office", "tax.make", { year: 2026 });
    const one1 = await send(true);
    await ok(b, "teller", "ira.put", { deposit: roth, amount: 20_000, taxYear: 2026 });
    const late = await ira(b, await person("Late Lou", "900666888", "1970-05-01"), "ira", 100_000);
    await ok(b, "office", "tax.make", { year: 2026 });
    const two = await send(true);
    assert.equal((await file(b, "5498", true, one1)).length, 2);
    const second = await file(b, "5498", true, two);
    assert.equal(second.length, 2, second.join("\n")); assert.ok(second[1]!.includes("900-22-2444") && second[1]!.includes(",Roth IRA,"));
    const newOnes = await send(false);
    const only = await file(b, "5498", false, newOnes);
    assert.equal(only.length, 2, only.join("\n")); assert.ok(only[1]!.includes("900-66-6888"), late);
    assert.equal((await file(b, "5498", false, first)).length, n, "a file can be taken again as it was");
    await clean(b);
  } finally { await b.pool.end(); }
});

test("call report: an ended quarter does not move with today's balances, checks can pass and fail, late home loans are not placed", async () => {
  const b = await bank("resta_q", "bank", "2026-10-28");
  try {
    const who = await customer(b, "Quarter Quinn", "person", { taxId: "900666111", address: "12 Mesa Street, Vista Verde" });
    const biz = await customer(b, "Quarter Bakery", "business");
    const bAcct = await open(b, biz, "checking", 2_000_000);
    await open(b, who, "savings", 30_000_000);
    const made = async (purpose: string): Promise<string> => {
      const l = (await ok<{ loan: string }>(b, "lender", "loan.ask", { customer: biz, purpose, amount: 4_000_000, rate: "7", count: 60, dueDay: 5 })).loan;
      await ok(b, "boss", "loan.decide", { loan: l, yes: true });
      await papersDone(b, l); await ok(b, "lender", "loan.fund", { loan: l, to: bAcct });
      return l;
    };
    const homeLoan = await made("Home"), buildingLoan = await made("Building");
    const fhlb = (await ok<{ line: string }>(b, "boss", "borrow.line", { lender: "FHLB", name: "Test line", limit: 50_000_000, rate: "4.2", bondCut: 2, loanCut: 20 })).line;
    await ok(b, "boss", "borrow.take", { line: fhlb, amount: 1_000_000, loans: [homeLoan], matures: "2027-06-29" });
    const bl = (await ok<{ line: string }>(b, "lender", "line.ask", { customer: biz, kind: "business", purpose: "Stock", limit: 1_000_000, rate: "7.3", months: 12 })).line;
    await ok(b, "boss", "line.decide", { line: bl, yes: true });
    await until(b, "2027-01-02");
    const report = (): ReturnType<typeof buildReport> => dayOf(b).then((d) => buildReport(b.pool, b, d, "051", "2026-12-31"));
    const before = await report();
    const values = (r: typeof before): [string, number | null][] => r.lines.map((l) => [l.code, l.value]);
    const map = Object.fromEntries(before.lines.map((l) => [l.code, l]));
    const ck = (id: string): boolean | null => before.checks.find((c) => c.id === id)!.pass;
    assert.equal(ck("rc-assets"), true, before.checks.find((c) => c.id === "rc-assets")!.text);
    const wrong = { ...map, "RCON B529": { ...map["RCON B529"]!, value: map["RCON B529"]!.value! + 1 } };
    assert.equal(checksFor("051", wrong, { unplaced: [], t: new Map(), period: "2026-12-31" }, null).find((c) => c.id === "rc-assets")!.pass, false);
    // New money, borrowing, lines and bonds after the quarter end.
    await open(b, who, "savings", 100_000_000);
    await ok(b, "boss", "borrow.take", { line: fhlb, amount: 2_000_000, loans: [buildingLoan], matures: "2027-07-29" });
    await papersDone(b, bl); await ok(b, "lender", "line.draw", { line: bl, amount: 500_000, to: bAcct });
    const bl2 = (await ok<{ line: string }>(b, "lender", "line.ask", { customer: biz, kind: "business", purpose: "More", limit: 700_000, rate: "7.3", months: 12 })).line;
    await ok(b, "boss", "line.decide", { line: bl2, yes: true });
    await ok(b, "boss", "bond.buy", { issuer: "US Treasury", what: "Note", amount: 5_000_000, rate: "4", matures: "2029-12-31" });
    // A part of a partner's loan that we paid for after the quarter end.
    const part = JSON.stringify({ principal: 3_000_000 });
    await b.pool.query("insert into bought (id, lender, loan, borrower, purpose, rate, matures, whole, amount, status, part) values ('P-9', 'x', 'L-9', 'Somebody', 'Business', '7', '2030-01-01', 9000000, 3000000, 'active', $1)", [part]);
    await b.pool.query("insert into bought_history (bought, day, part, status, days_late) values ('P-9', '2027-01-02', $1, 'active', 0)", [part]);
    assert.deepEqual(values(await report()), values(before));
    await b.pool.query("delete from bought_history where bought = 'P-9'");
    await b.pool.query("delete from bought where id = 'P-9'");
    // By March the home loan is late. Which lien it has is not kept, so those lines are not known.
    await until(b, "2027-04-02");
    const q1 = await buildReport(b.pool, b, "2027-04-02", "051", "2027-03-31");
    const m = Object.fromEntries(q1.lines.map((l) => [l.code, l]));
    const late = [["C236", "C237", "C229"], ["5459", "5460", "5461"]].map((codes) => codes.map((c) => m[`RCON ${c}`]!.state));
    assert.ok(late[0]!.includes("unknown"), JSON.stringify(late));
    assert.ok(late[1]!.includes("unknown"), "a late building loan is real estate, not an other loan");
    await clean(b);
  } finally { await b.pool.end(); }
});

test("risk page: manufacturing and retail are one row each, and Not known has no limit", async () => {
  const b = await bank("resta_sect", "bank", "2026-12-29");
  const app = buildServer(new Map([["resta_sect", b]]), { web: "/nowhere" });
  try {
    for (const naics of ["31", "32", "33", undefined]) {
      const biz = await customer(b, `Maker ${naics ?? "none"}`, "business", naics ? { naics } : {});
      const acct = await open(b, biz, "checking", 100_000);
      const L = (await ok<{ loan: string }>(b, "lender", "loan.ask", { customer: biz, purpose: "Shop", amount: 1_000_000, rate: "7", count: 60, dueDay: 10 })).loan;
      await ok(b, "boss", "loan.decide", { loan: L, yes: true });
      await papersDone(b, L); await ok(b, "lender", "loan.fund", { loan: L, to: acct });
    }
    const sp = (await app.inject({ url: "/api/resta_sect/spread", headers: { cookie: await cookieFor(b, "boss") } })).json() as { industry: { name: string; share: number; status: string; limit: number | null }[] };
    assert.deepEqual(sp.industry.map((x) => [x.name, x.share, x.status, x.limit]), [["31-33 Manufacturing", 75, "fail", 30], ["Not known", 25, "none", null]]);
    await app.close();
    await clean(b);
  } finally { await app.close(); await b.pool.end(); }
});

test("common letters from other areas are in Spanish with the same numbers and the translator mark", async () => {
  const b = await bank("resta_es", "bank", "2026-12-29");
  try {
    const idx = (await ok<{ index: string }>(b, "lender", "index.add", { name: "Test rate", source: "Made up" })).index;
    await ok(b, "office", "index.value", { index: idx, day: "2026-12-29", value: "6" });
    const people: string[] = [];
    for (const language of ["en", "es"]) {
      const who = await customer(b, `Same Person ${language}`, "person", { born: "1980-01-01", address: "1 Mesa Street, Vista Verde" });
      await ok(b, "teller", "letter.prefs", { customer: who, language, large: false });
      const acct = await open(b, who, "checking", 1_000_000), other = await open(b, who, "checking", 1_000_000);
      const cert = await open(b, who, "cd12", 100_000);
      await b.pool.query("update deposit set matures = '2027-02-20' where id = $1", [cert]);
      await ok(b, "teller", "card.issue", { deposit: acct });
      await ok(b, "teller", "check.in", { deposit: acct, amount: 900_000, kind: "other", number: `P${language}`, doubtful: "The signature looks wrong" });
      for (const purpose of ["Home", "Car"]) {
        const l = (await ok<{ loan: string }>(b, "lender", "loan.ask", { customer: who, purpose, amount: 1_000_000, rate: "7", count: 36, dueDay: 20 })).loan;
        await ok(b, "boss", "loan.decide", { loan: l, yes: true });
        for (const x of await many<{ id: number }>(b.pool, "select id from letter where about = $1 and sent is null and kind in ('truth-in-lending','loan-estimate')", [l])) await ok(b, "lender", "papers.give", { letter: x.id, way: "window" });
        if (purpose === "Car") { await ok(b, "lender", "papers.sign", { loan: l }); await papersDone(b, l); await ok(b, "lender", "loan.fund", { loan: l, to: other }); }
      }
      const line = (await ok<{ line: string }>(b, "lender", "line.ask", { customer: who, kind: "business", purpose: "Stock", limit: 1_000_000, rate: "7.3", months: 24 })).line;
      await ok(b, "boss", "line.decide", { line, yes: true });
      await papersDone(b, line); await ok(b, "teller", "line.draw", { line, amount: 200_000, to: acct });
      await ok(b, "lender", "line.freeze", { line, on: true, reason: "Late on other debts" });
      await ok(b, "boss", "line.limit", { line, limit: 900_000, reason: "Late on other debts" });
      people.push(who);
    }
    await until(b, "2027-01-05");
    for (const item of await many<{ id: number }>(b.pool, "select id from check_item where number in ('Pen','Pes') order by number")) await ok(b, "office", "check.return", { check: item.id, reason: "Not enough money" });
    await until(b, "2027-03-05");
    const kinds = ["card", "hold", "return", "bill", "collect", "certificate-end", "statement", "line"];
    const read = (who: string, kind: string): Promise<{ body: string; lang: string }[]> => many(b.pool, "select l.body, coalesce(i.lang, 'en') lang from letter l left join letter_info i on i.letter = l.id where l.customer = $1 and l.kind like $2 order by l.id", [who, kind === "bill" ? "%bill%" : kind]);
    // Numbers and legal parts, without the numbers of accounts, loans and cards, which are not the same for two people.
    const numbers = (text: string): string[] => (text.replace(/\b[A-Z]-\d+\b/g, "").replace(/ending in \d+|termina en \d+|ends in \d+|\bP(en|es)\b/g, "").match(/\$?\d[\d,.]*\d|\$?\d/g) ?? []).sort();
    for (const kind of kinds) {
      const en = await read(people[0]!, kind), es = await read(people[1]!, kind);
      assert.ok(en.length > 0 && en.length === es.length, `${kind}: ${en.length} and ${es.length} letters`);
      for (const [i, x] of es.entries()) {
        assert.equal(x.lang, "es", `${kind} ${x.body}`);
        assert.match(x.body, /no ha sido revisada por un traductor/);
      }
      if (kind !== "card") assert.deepEqual(numbers(es[0]!.body.replace("Esta traducción no ha sido revisada por un traductor.", "")), numbers(en[0]!.body), `${kind}\n${en[0]!.body}\n${es[0]!.body}`);
    }
    await clean(b);
  } finally { await b.pool.end(); }
});
