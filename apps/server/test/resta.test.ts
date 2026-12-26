import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { test } from "node:test";
import { makeUli, ruleOn, uliValid } from "@cb/engine";
import { loadRules, many, one } from "../src/db.ts";
import type { Bank } from "../src/db.ts";
import { sha256 } from "../src/secrets.ts";
import { buildServer } from "../src/server.ts";
import { buildReport, loadDefs } from "../src/areas/returns/form.ts";
import { irisFile } from "../src/areas/letters/tax.ts";
import { hmdaReport } from "../src/areas/origination/hmda.ts";
import { parentRead } from "../src/areas/returns/parent.ts";
import { specificDays } from "../src/areas/origination/math.ts";
import { act, answer, bank, clean, customer, dayOf, ok, open, refused, until } from "./helpers.ts";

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
    await ok(b, "lender", "loan.fund", { loan: L, to: acct });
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
    await refused(b, "office", "parent.fill", { form: "Y-9SP", period: "2026-12-31", values: { notAField: "x" } }, /not a field/);
    await ok(b, "office", "parent.fill", { form: "Y-9SP", period: "2026-12-31", values: { deposits: "1000000", dividendsPaid: "25000" } });
    await ok(b, "office", "parent.fill", { form: "Y-9SP", period: "2026-12-31", values: { otherNote: "No nonbank subsidiaries." } });
    const ev = await ok<{ event: number }>(b, "office", "parent.event", { kind: "domestic-branch", name: "Moved the main office", day: "2026-12-26" });
    type P = { papers: Record<"Y-6" | "Y-9SP" | "Y-10", { title: string; period: string; draft: string; rows: { label: string; value: string; source: string }[] }> };
    const p = await parentRead(b.pool, b, await dayOf(b)) as unknown as P;
    assert.match(p.papers["Y-6"].title, /FR Y-6/); assert.match(p.papers["Y-6"].draft, /DRAFT/);
    assert.ok(p.papers["Y-6"].rows.some((r) => r.label === "Top-tier holding company" && r.value === "Larkspur Test Owner (made up)" && r.source === "from the program"));
    const y9 = p.papers["Y-9SP"]; assert.equal(y9.period, "2026-12-31");
    assert.ok(y9.rows.some((r) => r.label.includes("Investment in bank subsidiary") && r.source === "from the program"));
    assert.ok(y9.rows.some((r) => r.label.includes("Deposits (item 6)") && r.value === "1000000" && r.source === "typed by staff"));
    assert.ok(y9.rows.some((r) => r.label.includes("Dividends paid to the company's own owners") && r.value === "25000" && r.source === "typed by staff"));
    assert.ok(y9.rows.some((r) => r.label.includes("Other items") && r.value === "No nonbank subsidiaries." && r.source === "typed by staff"));
    assert.ok(p.papers["Y-10"].rows.some((r) => r.label.startsWith(`Event ${ev.event}`) && r.source === "from the program"));
    assert.match(p.papers["Y-10"].title, /FR Y-10/); assert.match(p.papers["Y-10"].draft, /DRAFT/);
    await ok(b, "office", "parent.fill", { form: "Y-10", period: "events", values: { company: "Larkspur Test Owner (made up), RSSD 123456" } });
    const p2 = await parentRead(b.pool, b, await dayOf(b)) as unknown as P;
    assert.ok(p2.papers["Y-10"].rows.some((r) => r.label.includes("Company name") && r.value.includes("RSSD 123456") && r.source === "typed by staff"));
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
    await ok(b, "lender", "loan.fund", { loan: L, to: bAcct });
    const idx = (await ok<{ index: string }>(b, "lender", "index.add", { name: "Home rate", source: "Made up" })).index;
    await ok(b, "office", "index.value", { index: idx, day: "2026-12-29", value: "6" });
    const home = (await ok<{ line: string }>(b, "lender", "line.ask", { customer: who, kind: "home", purpose: "Repairs", limit: 1_000_000, index: idx, margin: "0.5", maxRate: "12", months: 120, drawMonths: 60 })).line;
    await ok(b, "boss", "line.decide", { line: home, yes: true });
    const bl = (await ok<{ line: string }>(b, "lender", "line.ask", { customer: biz, kind: "business", purpose: "Stock", limit: 1_000_000, rate: "7.3", months: 12 })).line;
    await ok(b, "boss", "line.decide", { line: bl, yes: true });
    const od = (await ok<{ line: string }>(b, "lender", "line.ask", { customer: who, kind: "overdraft", purpose: "Cover", limit: 500_000, rate: "14", months: 24, deposit: chk })).line;
    await ok(b, "boss", "line.decide", { line: od, yes: true });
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

test("J6: basic screen-reader checks that code can test on the web source", () => {
  const failures: string[] = [];
  for (const f of walk("apps/web/src")) {
    const src = readFileSync(f, "utf8");
    const openedLabels = [...src.matchAll(/<label\b/g)].map((m) => m.index!), closedLabels = [...src.matchAll(/<\/label>/g)].map((m) => m.index!);
    const inLabel = (at: number): boolean => { const open = Math.max(-1, ...openedLabels.filter((x) => x < at)), close = Math.max(-1, ...closedLabels.filter((x) => x < at)); return open > close; };
    for (const name of ["input", "select", "textarea"]) for (const t of tagsOf(src, name)) {
      if (/aria-label=|aria-labelledby=/.test(t.tag) || inLabel(t.start)) continue;
      const idExpr = /id=\{([^}]+)\}/.exec(t.tag)?.[1], idStr = /id="([^"]+)"/.exec(t.tag)?.[1];
      if (idExpr && src.includes(`htmlFor={${idExpr.trim()}}`)) continue;
      if (idStr && new RegExp(`htmlFor="${idStr.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"`).test(src)) continue;
      failures.push(`${f}: ${name} has no label: ${t.tag.slice(0, 70)}`);
    }
    for (const t of tagsOf(src, "button")) {
      const close = src.indexOf("</button>", t.end);
      const inner = close < 0 ? "" : src.slice(t.end + 1, close).replace(/<[^>]+>/g, "").trim();
      if (!inner && !/aria-label=|title=/.test(t.tag)) failures.push(`${f}: button has no name: ${t.tag.slice(0, 70)}`);
    }
    for (const m of src.matchAll(/<table\b/g)) {
      const close = src.indexOf("</table>", m.index!);
      if (close < 0 || !/<th\b/.test(src.slice(m.index!, close))) failures.push(`${f}: table has no header`);
    }
    for (const t of tagsOf(src, "img")) if (!/\balt=/.test(t.tag)) failures.push(`${f}: image has no alt text: ${t.tag.slice(0, 70)}`);
    for (const t of tagsOf(src, "svg")) if (/role="img"/.test(t.tag) && !/aria-label=/.test(t.tag)) failures.push(`${f}: picture has no text: ${t.tag.slice(0, 70)}`);
  }
  assert.deepEqual(failures, []);
  const html = readFileSync("apps/web/index.html", "utf8"); assert.match(html, /<html[^>]*lang="[a-z]{2}"/);
  const css = readFileSync("apps/web/src/style.css", "utf8"); assert.match(css, /:focus-visible\{[^}]*outline:\s*[2-9]px/);
  const letters = readFileSync("apps/web/src/areas/letters.tsx", "utf8");
  assert.ok(letters.includes("lang={p.lang}") && letters.includes("lang={f.lang}"), "letters and statements state their language");
});
