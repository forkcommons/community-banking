import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import type { FastifyInstance } from "fastify";
import { bondPrice, bondValue, curveYield, daysBetween, dec, GL, MADE_UP_CURVE, nightInterest, toCents } from "@cb/engine";
import { one } from "../src/db.ts";
import type { Bank } from "../src/db.ts";
import { AREAS } from "../src/registry.ts";
import { sha256 } from "../src/secrets.ts";
import { buildServer } from "../src/server.ts";
import { ceclNow } from "../src/areas/risk.ts";
import { act, answer, bal, bank, clean, customer, dayOf, loan, ok, open, refused, until } from "./helpers.ts";

let b: Bank, cbank: Bank, cub: Bank, app: FastifyInstance;
before(async () => {
  [b, cbank, cub] = await Promise.all([bank("risk", "bank", "2026-10-01"), bank("cbank", "bank", "2026-10-01"), bank("cub", "cu", "2026-10-01", [], 100_000_000)]);
  app = buildServer(new Map([[b.id, b], [cbank.id, cbank], [cub.id, cub]]), { web: "/nowhere" });
});
after(async () => { await app.close(); for (const x of [b, cbank, cub]) { await clean(x); await x.pool.end(); } });
const session = async (x: Bank, staff: string): Promise<string> => { const t = randomUUID(); await x.pool.query("insert into session (token_hash, staff, expires) values ($1, $2, now() + interval '5 minutes')", [sha256(t), staff]); return `cb_${x.id}=${t}`; };
const get = async (x: Bank, path: string, staff = "auditor"): Promise<{ status: number; body: Record<string, never> }> => { const r = await app.inject({ url: `/api/${x.id}/${path}`, headers: { cookie: await session(x, staff) } }); return { status: r.statusCode, body: r.json() }; };

let B1 = "", B2 = "", priceOfSale = "", valueOfSale = 0, gainOfSale = 0, fed0 = 0;
const glSum = async (x: Bank, code: string): Promise<number> => (await one<{ n: number }>(x.pool, "select coalesce(sum(balance), 0)::bigint n from acct where gl = $1", [code]))!.n;

test("M2 bonds: buy and sell with a second person, monthly price, gain and loss, interest stops on the sale day", async () => {
  fed0 = await bal(b, GL.fed);
  const asked = await act(b, "boss", "bond.buy", { issuer: "US Treasury", what: "Short test bond", safe: true, amount: 10_000_000, rate: "5", matures: "2030-01-01", book: "sale" });
  assert.equal(asked.status, "waiting"); assert.match(asked.why ?? "", /second person/);
  const done = await answer(b, "boss2", asked.key); assert.equal(done.status, "done", done.error ?? "");
  B1 = (done.result as { bond: string }).bond; assert.equal(B1, "B-100");
  assert.equal(await bal(b, GL.safeBonds), 10_000_000); assert.equal(await bal(b, GL.fed), fed0 - 10_000_000);
  const b1 = await one<{ cost: number; book: string; bought: string; amount: number }>(b.pool, "select * from bond where id = $1", [B1]);
  assert.deepEqual([b1!.cost, b1!.book, b1!.bought, b1!.amount], [10_000_000, "sale", "2026-10-01", 10_000_000]);
  await until(b, "2026-11-02");
  const priced = await one<{ price: string; value: number; day: string }>(b.pool, "select price, value, day from bond_price where bond = $1 and day = '2026-10-31'", [B1]);
  assert.ok(priced, "month-end price must be saved");
  assert.equal(Number(priced!.price), Number(bondPrice("5", curveYield(MADE_UP_CURVE, daysBetween("2026-10-31", "2030-01-01") / 365), daysBetween("2026-10-31", "2030-01-01") / 365)));
  // One night from November 1 to November 2: 10,000,000 x 5 / 36500 = 1369.86 cents -> 1370.
  assert.equal(await bal(b, GL.bondInterest), 1370);
  const fedBeforeSale = await bal(b, GL.fed);
  const sell = await act(b, "boss", "bond.sell", { bond: B1 }); assert.equal(sell.status, "waiting");
  const sold = await answer(b, "boss2", sell.key); assert.equal(sold.status, "done", sold.error ?? "");
  const r = sold.result as { price: string; value: number; accrued: number; gain: number };
  const years = daysBetween("2026-11-02", "2030-01-01") / 365;
  priceOfSale = bondPrice("5", curveYield(MADE_UP_CURVE, years), years); valueOfSale = bondValue(10_000_000, priceOfSale); gainOfSale = valueOfSale - 10_000_000;
  assert.equal(r.price, priceOfSale); assert.equal(r.value, valueOfSale); assert.equal(r.accrued, 1370); assert.equal(r.gain, gainOfSale);
  assert.ok(gainOfSale > 0, "the 5% coupon is above the made-up curve, so this is a gain");
  assert.equal(await bal(b, GL.fed), fedBeforeSale + valueOfSale + 1370);
  assert.equal(await bal(b, GL.safeBonds), 0); assert.equal(await bal(b, GL.bondInterest), 0); assert.equal(await bal(b, GL.inGains), -gainOfSale); assert.equal(await bal(b, GL.coLosses), 0);
  const row = await one<{ amount: number; accrued: string; sold: string; pledged: string | null }>(b.pool, "select * from bond where id = $1", [B1]);
  assert.deepEqual([row!.amount, Number(row!.accrued), row!.sold, row!.pledged], [0, 0, "2026-11-02", null]);
  await until(b, "2026-11-05");
  assert.equal(await bal(b, GL.bondInterest), 0, "interest must stop on the sale day");
  assert.equal(await bal(b, GL.safeBonds), 0);
  // A loss: a 1% coupon against a yield of about 3.4%.
  B2 = (await ok<{ bond: string }>(b, "boss", "bond.buy", { issuer: "Alder County", what: "Low coupon test", safe: false, amount: 10_000_000, rate: "1", matures: "2028-01-01", book: "hold" })).bond;
  await ok(b, "boss", "bond.sell", { bond: B2 });
  const loss = (await one<{ gain: number }>(b.pool, "select gain from bond_trade where bond = $1 and side = 'sell'", [B2]))!.gain;
  assert.ok(loss < 0, "the 1% coupon is below the curve, so this is a loss");
  assert.equal(await bal(b, GL.coLosses), -loss); assert.equal(await bal(b, GL.safeBonds), 0); assert.equal(await bal(b, GL.bondInterest), 0);
});

test("M2 bonds: pledged bond cannot be sold, monthly price stays out of the books, report says so", async () => {
  const hold = (await ok<{ bond: string }>(b, "boss", "bond.buy", { issuer: "US Treasury", what: "Held to the end", safe: true, amount: 10_000_000, rate: "4.0625", matures: "2031-06-30", book: "hold" })).bond;
  await ok(b, "boss", "bond.pledge", { bond: hold, to: "public" });
  assert.equal((await one<{ pledged: string }>(b.pool, "select pledged from bond where id = $1", [hold]))!.pledged, "public");
  await refused(b, "boss", "bond.sell", { bond: hold }, /protects government money/);
  await until(b, "2026-12-01");
  const row = await one<{ value: number; priced: string; valued: string; accrued: string }>(b.pool, "select value::bigint, price::text priced, valued, accrued::text from bond where id = $1", [hold]);
  const years = daysBetween("2026-11-30", "2031-06-30") / 365, price = bondPrice("4.0625", curveYield(MADE_UP_CURVE, years), years);
  assert.equal(row!.valued, "2026-11-30"); assert.equal(row!.value, bondValue(10_000_000, price)); assert.equal(Number(row!.priced), Number(price));
  assert.ok(Math.abs(Number(row!.accrued)) < 1e-9, "interest is paid at month end");
  const report = await AREAS.find((a) => a.id === "risk")!.reports!["bond-valuation"]!.run(b.pool, b, "2026-10-01", "2026-11-30");
  assert.match(report.note, /not in the books/);
  const line = report.rows.find((r) => r[0] === hold)!;
  assert.equal(line[3], "Hold to end"); assert.equal(line[8], row!.value!);
  // Pledging to nothing lets it go later.
  await ok(b, "boss", "bond.pledge", { bond: hold, to: "none" });
});

let borrow1 = "", line1 = "", support = 0;
test("M5 borrowing: line, bond cut, one acct row B-00001, interest each night, pay back releases the bond", async () => {
  const col = (await ok<{ bond: string }>(b, "boss", "bond.buy", { issuer: "US Treasury", what: "Collateral bond", safe: true, amount: 10_000_000, rate: "4.0625", matures: "2031-06-30", book: "hold" })).bond;
  line1 = (await ok<{ line: string }>(b, "boss", "borrow.line", { lender: "FHLB", limit: 50_000_000, rate: "4.5", bondCut: 2, loanCut: 20 })).line;
  assert.equal(line1, "FAC-001");
  const years = daysBetween("2026-12-01", "2031-06-30") / 365, value = bondValue(10_000_000, bondPrice("4.0625", curveYield(MADE_UP_CURVE, years), years));
  support = toCents(dec(value).times(98).div(100));
  await refused(b, "boss", "borrow.take", { line: line1, amount: support + 1, bonds: [col] }, /support/);
  const asked = await act(b, "boss", "borrow.take", { line: line1, amount: support, bonds: [col], matures: "2027-12-01" });
  assert.equal(asked.status, "waiting");
  const got = await answer(b, "boss2", asked.key); assert.equal(got.status, "done", got.error ?? "");
  borrow1 = (got.result as { borrow: string }).borrow; assert.equal(borrow1, "B-00001");
  const acct = await one<{ gl: string; balance: number }>(b.pool, "select gl, balance from acct where id = $1", [borrow1]);
  assert.deepEqual(acct, { gl: GL.borrowed, balance: -support });
  assert.equal(await glSum(b, GL.borrowed), -support);
  assert.equal((await one<{ pledged: string }>(b.pool, "select pledged from bond where id = $1", [col]))!.pledged, borrow1);
  await refused(b, "boss", "bond.sell", { bond: col }, new RegExp(`protects borrowing ${borrow1}`));
  const fedBefore = await bal(b, GL.fed);
  await until(b, "2026-12-02");
  const oneNight = toCents(nightInterest(support, "4.5"));
  assert.ok(oneNight > 1100 && oneNight < 1300); // about 9.8 million cents x 4.5 / 36500
  const br = await one<{ accrued: string }>(b.pool, "select accrued::text from borrow where id = $1", [borrow1]);
  assert.equal(Number(br!.accrued), oneNight);
  assert.equal(await bal(b, GL.coBorrowed), oneNight); assert.equal(await bal(b, GL.borrowedInterest), -oneNight);
  await until(b, "2026-12-07");
  assert.equal(await bal(b, GL.borrowedInterest), -6 * oneNight);
  // A part payment pays all interest so far too.
  const part = await ok<{ interest: number; closed: boolean }>(b, "boss", "borrow.pay", { borrow: borrow1, amount: 1_000_000 });
  assert.equal(part.interest, 6 * oneNight); assert.equal(part.closed, false);
  assert.equal(await bal(b, borrow1), -(support - 1_000_000)); assert.equal(await bal(b, GL.borrowedInterest), 0);
  assert.equal(await bal(b, GL.fed), fedBefore - 1_000_000 - 6 * oneNight);
  const rest = support - 1_000_000, done = await ok<{ closed: boolean }>(b, "boss", "borrow.pay", { borrow: borrow1, amount: rest });
  assert.equal(done.closed, true);
  assert.equal(await bal(b, borrow1), 0); assert.equal(await glSum(b, GL.borrowed), 0);
  assert.equal((await one<{ pledged: string | null; closed: string }>(b.pool, "select pledged from bond where id = $1", [col]))!.pledged, null);
  assert.equal((await one<{ closed: string }>(b.pool, "select closed from borrow where id = $1", [borrow1]))!.closed, "2026-12-07");
  await refused(b, "boss", "borrow.pay", { borrow: borrow1, amount: 1 }, /no open borrowing/);
  // A pledged loan gets a 20% cut.
  const cal = await customer(b, "Cal"), l = await loan(b, cal, { amount: 1_000_000 });
  await ok(b, "lender", "loan.fund", { loan: l, to: "cash" });
  await refused(b, "boss", "borrow.take", { line: line1, amount: 800_001, loans: [l] }, /support/);
  const b2 = (await ok<{ borrow: string }>(b, "boss", "borrow.take", { line: line1, amount: 800_000, loans: [l] })).borrow;
  assert.equal(b2, "B-00002");
  await refused(b, "boss", "borrow.take", { line: line1, amount: 1, loans: [l] }, /already pledged/);
  await ok(b, "boss", "borrow.pay", { borrow: b2, amount: 800_000 });
});

test("M6 CECL: groups by WARM, late loans alone, default simple method, cecl method and signed paper", async () => {
  const c = await customer(cbank, "Celly"), acct = await open(cbank, c, "checking", 50_000_000);
  await ok(cbank, "boss", "cecl.group", { id: "commercial", name: "Business", purposes: ["Business"], historyRate: 0.5, forecast: 2, reason: "Short history: start rate is an assumption." });
  await ok(cbank, "boss", "cecl.group", { id: "residential", name: "Home", purposes: ["Home"], historyRate: 0.1, forecast: 1, reason: "Short history: start rate is an assumption." });
  const l1 = await loan(cbank, c, { amount: 10_000_000, purpose: "Business", rate: "6", count: 60, dueDay: 10 });
  await ok(cbank, "lender", "loan.fund", { loan: l1, to: acct });
  await until(cbank, "2026-12-20");
  // Default method is the old simple percent: 1.25% of $100,000 = $1,250.
  assert.equal(await bal(cbank, GL.reserve), -125_000);
  const l2 = await loan(cbank, c, { amount: 5_000_000, purpose: "Home", rate: "6", count: 60, dueDay: 10 });
  await ok(cbank, "lender", "loan.fund", { loan: l2, to: acct });
  const now = await ceclNow(cbank.pool, cbank, "2026-12-20");
  const lateRow = now.rows.find((r) => r.loan === l1)!;
  assert.equal(lateRow.individual, true); assert.equal(lateRow.allowance, 2_000_000); // 20% of $100,000
  const homeRow = now.rows.find((r) => r.loan === l2)!;
  // 2031-12-10 minus 2026-12-20, at 0.1% a year.
  const years = daysBetween("2026-12-20", "2031-12-10") / 365, expectHome = toCents(dec(5_000_000).times(0.1).div(100).times(years));
  assert.equal(homeRow.allowance, expectHome);
  assert.equal(now.total, 2_000_000 + expectHome);
  assert.equal(now.simple, 187_500); // 1.25% of $150,000
  // Choose the new method; it needs a second person.
  const ask = await act(cbank, "boss", "cecl.method", { method: "cecl" }); assert.equal(ask.status, "waiting");
  assert.equal((await answer(cbank, "boss2", ask.key)).status, "done");
  assert.equal((await one<{ value: string }>(cbank.pool, "select value from setting where key = 'reserve.method'"))!.value, "cecl");
  await until(cbank, "2027-01-01"); // closes December
  const target = await ceclNow(cbank.pool, cbank, "2026-12-31");
  assert.equal(await bal(cbank, GL.reserve), -target.total);
  assert.ok(target.total > now.simple, "the CECL number is larger than the simple percent here");
  const paper = await ok<{ paper: string; total: number }>(cbank, "boss", "cecl.paper", {});
  const fresh = await ceclNow(cbank.pool, cbank, "2027-01-01");
  assert.equal(paper.total, fresh.total);
  const p = await one<{ text: string; signed: string | null; quarter: string }>(cbank.pool, "select * from cecl_paper where id = $1", [paper.paper]);
  assert.equal(p!.quarter, "2027 Q1"); assert.equal(p!.signed, null);
  assert.match(p!.text, /WARM/); assert.match(p!.text, /manager signs/); assert.match(p!.text, /assumptions/);
  // The quarter-end close asked for this paper as a task with a due date.
  assert.ok(await one(cbank.pool, "select 1 from task where area = 'risk' and about = '2027 Q1' and done is not null"));
  await ok(cbank, "boss", "cecl.sign", { paper: paper.paper });
  const signed = await one<{ signed: string; signed_by: string }>(cbank.pool, "select signed, signed_by from cecl_paper where id = $1", [paper.paper]);
  assert.deepEqual(signed, { signed: "2027-01-01", signed_by: "boss" });
  await refused(cbank, "boss", "cecl.sign", { paper: paper.paper }, /already/);
});

test("M3 cash plan: real dates, three cases, sources in order, uninsured deposits, largest depositors, contacts", async () => {
  const dana = await customer(b, "Dana Depositor");
  const chk = await open(b, dana, "checking", 40_000_000), sav = await open(b, dana, "savings", 5_000_000), cd = await open(b, dana, "cd12", 10_000_000);
  assert.ok(chk && sav && cd);
  const r = await get(b, "cash-plan"); assert.equal(r.status, 200, JSON.stringify(r.body));
  const d = r.body as unknown as { uninsured: { total: number; limit: number }; customers: { name: string; amount: number; insured: number; uninsured: number }[]; scenarios: { name: string; sources: { name: string }[]; coverage: number; shortfall: number }[]; ratios: { uninsuredPct: number; uninsuredStatus: string; coverage30: number }; assumptions: { value: { checking: number }; day: string | null; by: string | null }; contacts: { role: string; phone: string }[]; steps: string[]; upcoming: unknown[] };
  assert.equal(d.uninsured.limit, 25_000_000);
  assert.equal(d.uninsured.total, 30_000_000); // $550,000 less $250,000
  const top = d.customers.find((c) => c.name === "Dana Depositor")!;
  assert.deepEqual([top.amount, top.insured, top.uninsured], [55_000_000, 25_000_000, 30_000_000]);
  assert.deepEqual(d.scenarios.map((s) => s.name), ["Base", "Moderate bad time", "Severe bad time"]);
  assert.deepEqual(d.scenarios[0]!.sources.map((s) => s.name), ["Cash in the vault and drawers", "Money at the Federal Reserve", "Money at other banks", "Bonds not pledged (after 0% cut in a sale)", "Credit lines (100% can be used)"]);
  assert.ok(d.scenarios[0]!.coverage > 0);
  assert.equal(d.ratios.uninsuredStatus, "fail");
  assert.ok(d.steps.length >= 5 && d.contacts.length >= 4);
  await ok(b, "boss", "cash.assume", { checking: 5, savings: 2, certAtMaturity: 100, moderateMult: 2, severeMult: 4, moderateMiss: 10, severeMiss: 25, moderateLine: 50, severeLine: 0, moderateHaircut: 5, severeHaircut: 10 });
  await ok(b, "boss", "plan.contact", { role: "Manager", name: "Mina Okonjo", phone: "303-555-0199" });
  const after = (await get(b, "cash-plan")).body as unknown as typeof d;
  assert.equal(after.assumptions.value.checking, 5); assert.equal(after.assumptions.day, await dayOf(b)); assert.equal(after.assumptions.by, "boss");
  assert.equal(after.contacts.find((c) => c.role === "Manager")!.phone, "303-555-0199");
});

test("M4 what if rates change: real dates, 1 to 4 points at once and slowly, stored assumptions, no NEV for a bank", async () => {
  const r = await get(b, "rates-what-if"); assert.equal(r.status, 200, JSON.stringify(r.body));
  const d = r.body as unknown as { rows: { shock: number; once12: number; evePct: number; status: { nii12: string } }[]; base: { income12: number; income24: number; eve: number }; nev: unknown; assumptions: { value: { betaChecking: number }; day: string | null; by: string | null }; repricing: { kind: string; matures: string | null }[] };
  assert.deepEqual(d.rows.map((x) => x.shock), [-4, -3, -2, -1, 1, 2, 3, 4]);
  assert.ok(d.rows.every((x) => x.status.nii12 === "pass" || x.status.nii12 === "watch" || x.status.nii12 === "fail"));
  assert.ok(d.base.income12 > 0 && d.base.eve > 0);
  assert.equal(d.nev, null);
  assert.ok(d.repricing.some((x) => x.kind === "loan" && x.matures) && d.repricing.some((x) => x.kind === "certificate" && x.matures) && d.repricing.some((x) => x.kind === "checking" && x.matures === null));
  await ok(b, "boss", "rate.assume", { betaChecking: 0.4, betaSavings: 0.6, loanBeta: 1, bondBeta: 1, nmdLife: 4, discountSpread: 0 });
  const after = (await get(b, "rates-what-if")).body as unknown as typeof d;
  assert.equal(after.assumptions.value.betaChecking, 0.4); assert.equal(after.assumptions.by, "boss");
  assert.equal(after.assumptions.day, await dayOf(b));
  // A credit union sees the NCUA NEV test in simple form.
  const cleo = await customer(cub, "Cleo Member"); await open(cub, cleo, "share", 30_000_000);
  await ok(cub, "boss", "bond.buy", { issuer: "US Treasury", what: "CU bond", safe: true, amount: 10_000_000, rate: "4.0625", matures: "2031-06-30", book: "hold" });
  const cu = (await get(cub, "rates-what-if")).body as unknown as { nev: { ratio: number; sensitivity: number; classification: string; shock: number } | null };
  assert.ok(cu.nev, "credit union must have the NEV test");
  assert.equal(cu.nev!.shock, 3);
  assert.ok(["low", "moderate", "high"].includes(cu.nev!.classification));
  assert.ok(cu.nev!.ratio > 0 && cu.nev!.sensitivity >= 0);
});

test("M1 and M7: full risk test, simple test, concentration by purpose, kind, place, CRE, linked borrowers, limits and report", async () => {
  const big = await customer(b, "Big Farm", "business"), shop = await customer(b, "Big Farm Shop", "business", { linkedTo: big });
  const l1 = await loan(b, big, { amount: 100_000_000, purpose: "Building" }), l2 = await loan(b, shop, { amount: 50_000_000, purpose: "Business" });
  await ok(b, "lender", "loan.fund", { loan: l1, to: "cash" }); await ok(b, "lender", "loan.fund", { loan: l2, to: "cash" });
  // A big cost lowers the owners' money, so the linked group is now over the 15% one-borrower limit.
  await ok(b, "boss", "books.journal", { memo: "Test cost", lines: [{ account: "5100", amount: 100_000_000 }, { account: "1005", amount: -100_000_000 }] });
  const r = await get(b, "spread"); assert.equal(r.status, 200, JSON.stringify(r.body));
  const d = r.body as unknown as { totalLoans: number; capital: number; purposes: { name: string; status: string }[]; kinds: { name: string; status: string }[]; places: { name: string; status: string }[]; cre: { applicable: boolean; construction: number; creTotal: number; constructionStatus: string }; largestBorrowers: { name: string; amount: number; status: string }[]; largestDepositors: { name: string; status: string }[]; simple: { status: string; now: string } | null; full: { applies: string; rwa: number; ratios: { cet1: number; tier1: number; total: number }; status: { cet1: string }; mins: { cet1: number }; withBuffer: { cet1: number } } };
  const group = d.largestBorrowers.find((x) => x.name === "Big Farm")!;
  assert.equal(group.amount, 150_000_000); assert.equal(group.status, "fail");
  assert.ok(d.purposes.find((p) => p.name === "Building")!.status === "fail", "one purpose is above the board limit");
  assert.ok(d.kinds.find((k) => k.name === "Businesses")!.status === "fail");
  assert.ok(d.places.length > 0);
  assert.equal(d.cre.applicable, true); assert.equal(d.cre.construction, 100_000_000); assert.equal(d.cre.creTotal, 150_000_000);
  assert.equal(d.simple?.status, "pass");
  assert.equal(d.full.applies, "full"); assert.ok(d.full.rwa > 0);
  // 10,000,000,000 cents of owners' money over about 1,000,000,000 of RWA is near 100%.
  assert.ok(d.full.ratios.cet1 > 50 && d.full.ratios.tier1 === d.full.ratios.cet1 && d.full.ratios.total === d.full.ratios.cet1);
  assert.equal(d.full.mins.cet1, 4.5); assert.equal(d.full.withBuffer.cet1, 7);
  assert.equal(d.largestDepositors[0]!.name, "Dana Depositor");
  // Board limits are settings with colours; a second person is needed.
  const ask = await act(b, "boss", "risk.limits", { creConstruction: 1000, creTotal: 800, purpose: 90, borrowerKind: 60, place: 80, topDepositor: 10, nii12: 10, nii24: 10, eve: 20, nevRatio: 7, nevSensitivity: 40, uninsured: 30 });
  assert.equal(ask.status, "waiting"); assert.equal((await answer(b, "boss2", ask.key)).status, "done");
  const after = (await get(b, "spread")).body as unknown as typeof d & { limits: { value: { purpose: number }; by: string; day: string } };
  assert.equal(after.limits.value.purpose, 90); assert.equal(after.limits.by, "boss");
  assert.equal(after.purposes.find((p) => p.name === "Building")!.status, "pass");
  assert.equal(after.largestDepositors[0]!.status, "fail");
  const report = await get(b, "reports/concentration"); assert.equal(report.status, 200);
  const rep = report.body as unknown as { rows: (string | number)[][] };
  assert.ok(rep.rows.some((x) => x[0] === "By purpose" && x[1] === "Building"));
  assert.ok(rep.rows.some((x) => x[0] === "Largest borrower (with linked)" && x[1] === "Big Farm"));
  // A credit union below $500 million says the risk-based test does not apply.
  const cu = (await get(cub, "spread")).body as unknown as { full: { applies: string; netWorth: number; riskBasedApplies: boolean; risk: unknown; complexLimit: number }; cre: { applicable: boolean } };
  assert.equal(cu.full.applies, "cu"); assert.equal(cu.full.riskBasedApplies, false); assert.equal(cu.full.risk, null);
  assert.equal(cu.full.complexLimit, 50_000_000_000); assert.ok(cu.full.netWorth > 0);
  assert.equal(cu.cre.applicable, false);
});

test("risk pages: the auditor sees every page, the board sees no customer names, and the books match", async () => {
  for (const p of ["bonds", "cash-plan", "rates-what-if", "loss-money", "spread"]) {
    assert.equal((await get(b, p)).status, 200, p);
    assert.equal((await get(b, p, "board")).status, 403, `${p} for the board`);
    assert.equal((await app.inject({ url: `/api/${b.id}/${p}` })).statusCode, 401, p);
  }
  const bonds = (await get(b, "bonds")).body as unknown as { bonds: { id: string }[]; trades: unknown[]; lines: { id: string }[]; borrows: { id: string }[]; loans: { id: string }[]; public: { need: number } };
  assert.ok(bonds.bonds.length >= 2 && bonds.trades.length >= 6 && bonds.lines.length === 1 && bonds.borrows.length >= 2 && bonds.loans.length >= 2);
  assert.equal(bonds.public.need, 0);
  const loss = (await get(cbank, "loss-money")).body as unknown as { method: string; total: number; papers: { signed: string | null }[] };
  assert.equal(loss.method, "cecl"); assert.ok(loss.total > 0); assert.ok(loss.papers.some((p) => p.signed));
  await clean(b); await clean(cbank); await clean(cub);
});
