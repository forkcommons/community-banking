import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import type { FastifyInstance } from "fastify";
import { bondQuote, bondValue, curveYield, daysBetween, dec, GL, MADE_UP_CURVE, nightInterest, split, toCents } from "@cb/engine";
import { one } from "../src/db.ts";
import type { Bank } from "../src/db.ts";
import { proof } from "../src/close.ts";
import { AREAS } from "../src/registry.ts";
import { sha256 } from "../src/secrets.ts";
import { buildServer } from "../src/server.ts";
import { ceclNow } from "../src/areas/risk.ts";
import { deliver } from "../src/deliver.ts";
import { act, answer, bal, bank, clean, customer, dayOf, loan, ok, open, refused, until, papersDone } from "./helpers.ts";

let b: Bank, cbank: Bank, cub: Bank, hb: Bank, lb: Bank, pb: Bank, cashb: Bank, p1: Bank, p2: Bank, app: FastifyInstance;
let bankMap: Map<string, Bank>;
before(async () => {
  [b, cbank, cub, hb, lb, pb, cashb, p1, p2] = await Promise.all([
    bank("risk", "bank", "2026-10-01"), bank("cbank", "bank", "2026-10-01"), bank("cub", "cu", "2026-10-01", [], 500_000_000),
    bank("hb", "bank", "2026-11-20"), bank("lb", "bank", "2026-10-01"), bank("pb", "bank", "2026-10-01"), bank("cashb", "bank", "2026-12-09"),
    bank("p1", "bank", "2026-10-01", [{ id: "p2", name: "Partner Bank" }]), bank("p2", "bank", "2026-10-01", [{ id: "p1", name: "Lead Bank" }]),
  ]);
  bankMap = new Map([b, cbank, cub, hb, lb, pb, cashb, p1, p2].map((x) => [x.id, x]));
  app = buildServer(bankMap, { web: "/nowhere" });
});
after(async () => { await app.close(); for (const x of [b, cbank, cub, hb, lb, pb, cashb, p1, p2]) await x.pool.end(); });
const session = async (x: Bank, staff: string): Promise<string> => { const t = randomUUID(); await x.pool.query("insert into session (token_hash, staff, expires) values ($1, $2, now() + interval '5 minutes')", [sha256(t), staff]); return `cb_${x.id}=${t}`; };
const get = async (x: Bank, path: string, staff = "auditor"): Promise<{ status: number; body: Record<string, never> }> => { const r = await app.inject({ url: `/api/${x.id}/${path}`, headers: { cookie: await session(x, staff) } }); return { status: r.statusCode, body: r.json() }; };
const quote = (coupon: string, day: string, matures: string): { clean: string; accrued: string } => { const years = daysBetween(day, matures) / 365; return bondQuote(coupon, curveYield(MADE_UP_CURVE, years), day, matures); };

let B1 = "", B2 = "", priceOfSale = "", valueOfSale = 0, gainOfSale = 0, fed0 = 0;
const glSum = async (x: Bank, code: string): Promise<number> => (await one<{ n: number }>(x.pool, "select coalesce(sum(balance), 0)::bigint n from acct where gl = $1", [code]))!.n;

test("M2 bonds: buy and sell with a second person, monthly price, gain and loss, interest stops on the sale day", async () => {
  fed0 = await bal(b, GL.fed);
  const asked = await act(b, "boss", "bond.buy", { issuer: "US Treasury", what: "Short test bond", safe: true, amount: 10_000_000, rate: "5", matures: "2030-01-01", book: "sale" });
  assert.equal(asked.status, "waiting"); assert.match(asked.why ?? "", /second person/);
  const done = await answer(b, "boss2", asked.key); assert.equal(done.status, "done", done.error ?? "");
  B1 = (done.result as { bond: string }).bond; assert.equal(B1, "B-100");
  const q0 = quote("5", "2026-10-01", "2030-01-01"), clean0 = bondValue(10_000_000, q0.clean), premium0 = clean0 - 10_000_000;
  assert.ok(premium0 > 0, "the 5% coupon is above the made-up curve, so the bond costs more than face");
  assert.equal(q0.accrued, "0.000000"); // first day of a month: close.ts has earned no interest yet
  assert.equal(await bal(b, GL.safeBonds), 10_000_000); assert.equal(await bal(b, GL.fed), fed0 - clean0);
  const b1 = await one<{ cost: number; book: string; bought: string; amount: number }>(b.pool, "select * from bond where id = $1", [B1]);
  assert.deepEqual([b1!.cost, b1!.book, b1!.bought, b1!.amount], [clean0, "sale", "2026-10-01", 10_000_000]);
  const book0 = await one<{ premium: number; left: number }>(b.pool, "select premium, unamortized as left from bond_book where bond = $1", [B1]);
  assert.deepEqual([book0!.premium, book0!.left], [premium0, premium0]);
  assert.equal(await bal(b, GL.bondPremium), premium0);
  await until(b, "2026-11-02");
  const priced = await one<{ price: string; value: number; day: string }>(b.pool, "select price, value, day from bond_price where bond = $1 and day = '2026-10-31'", [B1]);
  assert.ok(priced, "month-end price must be saved");
  const qOct = quote("5", "2026-10-31", "2030-01-01");
  assert.equal(Number(priced!.price), Number(qOct.clean)); assert.equal(priced!.value, bondValue(10_000_000, qOct.clean));
  // One night from November 1 to November 2: 10,000,000 x 5 / 36500 = 1369.86 cents -> 1370.
  assert.equal(await bal(b, GL.bondInterest), 1370);
  // The premium is spread in equal parts by day: 32 days from 2026-10-01 to 2026-11-02 of 1188 days to the end.
  const daysToEnd = daysBetween("2026-10-01", "2030-01-01"), left32 = toCents(dec(premium0).times(daysToEnd - 32).div(daysToEnd));
  assert.equal((await one<{ left: number }>(b.pool, "select unamortized as left from bond_book where bond = $1", [B1]))!.left, left32);
  assert.equal(await bal(b, GL.bondPremium), left32);
  const fedBeforeSale = await bal(b, GL.fed);
  const sell = await act(b, "boss", "bond.sell", { bond: B1 }); assert.equal(sell.status, "waiting");
  const sold = await answer(b, "boss2", sell.key); assert.equal(sold.status, "done", sold.error ?? "");
  const r = sold.result as { price: string; value: number; accrued: number; gain: number };
  const qS = quote("5", "2026-11-02", "2030-01-01");
  priceOfSale = qS.clean; valueOfSale = bondValue(10_000_000, priceOfSale); gainOfSale = valueOfSale - (10_000_000 + left32);
  assert.equal(r.price, priceOfSale); assert.equal(r.value, valueOfSale); assert.equal(r.accrued, 1370); assert.equal(r.gain, gainOfSale);
  assert.ok(gainOfSale > 0, "the market value is above the book value (face plus the premium left)");
  assert.equal(await bal(b, GL.fed), fedBeforeSale + valueOfSale + 1370);
  assert.equal(await bal(b, GL.safeBonds), 0); assert.equal(await bal(b, GL.bondInterest), 0); assert.equal(await bal(b, GL.bondPremium), 0); assert.equal(await bal(b, GL.inGains), -gainOfSale); assert.equal(await bal(b, GL.coLosses), 0);
  const row = await one<{ amount: number; accrued: string; sold: string; pledged: string | null }>(b.pool, "select * from bond where id = $1", [B1]);
  assert.deepEqual([row!.amount, Number(row!.accrued), row!.sold, row!.pledged], [0, 0, "2026-11-02", null]);
  await until(b, "2026-11-05");
  assert.equal(await bal(b, GL.bondInterest), 0, "interest must stop on the sale day");
  assert.equal(await bal(b, GL.safeBonds), 0);
  // A loss: a 1% coupon bond sold after the curve moves up to 8%.
  B2 = (await ok<{ bond: string }>(b, "boss", "bond.buy", { issuer: "Alder County", what: "Low coupon test", safe: false, amount: 10_000_000, rate: "1", matures: "2028-01-01", book: "hold" })).bond;
  await b.pool.query("insert into risk_yield (years, yield) values (1, 8)");
  await ok(b, "boss", "bond.sell", { bond: B2 });
  await b.pool.query("delete from risk_yield");
  const loss = (await one<{ gain: number }>(b.pool, "select gain from bond_trade where bond = $1 and side = 'sell'", [B2]))!.gain;
  assert.ok(loss < 0, "after the curve moves to 8%, the 1% bond sells below its book value");
  assert.equal(await bal(b, GL.coLosses), -loss); assert.equal(await bal(b, GL.safeBonds), 0); assert.equal(await bal(b, GL.bondInterest), 0); assert.equal(await bal(b, GL.bondPremium), 0);
});

test("M2 bonds: pledged bond cannot be sold, monthly price stays out of the books, report says so", async () => {
  const hold = (await ok<{ bond: string }>(b, "boss", "bond.buy", { issuer: "US Treasury", what: "Held to the end", safe: true, amount: 10_000_000, rate: "4.0625", matures: "2031-06-30", book: "hold" })).bond;
  await ok(b, "boss", "bond.pledge", { bond: hold, to: "public" });
  assert.equal((await one<{ pledged: string }>(b.pool, "select pledged from bond where id = $1", [hold]))!.pledged, "public");
  await refused(b, "boss", "bond.sell", { bond: hold }, /protects government money/);
  await until(b, "2026-12-01");
  const row = await one<{ value: number; priced: string; valued: string; accrued: string }>(b.pool, "select value::bigint, price::text priced, valued, accrued::text from bond where id = $1", [hold]);
  const q = quote("4.0625", "2026-11-30", "2031-06-30");
  assert.equal(row!.valued, "2026-11-30"); assert.equal(row!.value, bondValue(10_000_000, q.clean)); assert.equal(Number(row!.priced), Number(q.clean));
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
  const value = bondValue(10_000_000, quote("4.0625", "2026-12-01", "2031-06-30").clean);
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
  await papersDone(b, l); await ok(b, "lender", "loan.fund", { loan: l, to: "cash" });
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
  await papersDone(cbank, l1); await ok(cbank, "lender", "loan.fund", { loan: l1, to: acct });
  await until(cbank, "2026-12-20");
  // Default method is the old simple percent: 1.25% of $100,000 = $1,250.
  assert.equal(await bal(cbank, GL.reserve), -125_000);
  const l2 = await loan(cbank, c, { amount: 5_000_000, purpose: "Home", rate: "6", count: 60, dueDay: 10 });
  await papersDone(cbank, l2); await ok(cbank, "lender", "loan.fund", { loan: l2, to: acct });
  const now = await ceclNow(cbank.pool, cbank, "2026-12-20");
  const lateRow = now.rows.find((r) => r.loan === l1)!;
  assert.equal(lateRow.individual, true); assert.equal(lateRow.allowance, 2_000_000); // 20% of $100,000
  const homeRow = now.rows.find((r) => r.loan === l2)!;
  // A five-year (60 payment) level-payment loan at 6%: WARM is the average remaining life of principal payments, about 2.64 years, not 5.
  // At 0.1% a year: $50,000 x 0.1% x 2.636 = $131.81.
  assert.ok(homeRow.years > 2.6 && homeRow.years < 2.7, `WARM is ${homeRow.years}`);
  const expectHome = toCents(dec(5_000_000).times(0.1).div(100).times(homeRow.years));
  assert.equal(homeRow.allowance, expectHome);
  assert.ok(homeRow.allowance < 20_000, "WARM allowance is far below the old five-year number");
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
  assert.equal(p!.quarter, "2026 Q4"); assert.equal(p!.signed, null);
  assert.match(p!.text, /WARM/); assert.match(p!.text, /manager signs/); assert.match(p!.text, /assumptions/);
  // The 2026-12-31 close asked for the paper for 2026 Q4, and this paper on 2027-01-01 is for the same quarter.
  assert.ok(await one(cbank.pool, "select 1 from task where area = 'risk' and about = '2026 Q4' and done is not null"));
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
  // Saving one role must not remove the other three start roles.
  assert.equal(after.contacts.length, 4);
  assert.ok(after.contacts.some((c) => c.role === "Board chair") && after.contacts.some((c) => c.role.startsWith("Fed contact")) && after.contacts.some((c) => c.role.startsWith("FHLB contact")));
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
  const l1 = await loan(b, big, { amount: 90_000_000, purpose: "Building" }), l2 = await loan(b, shop, { amount: 50_000_000, purpose: "Business" });
  await papersDone(b, l1); await ok(b, "lender", "loan.fund", { loan: l1, to: "cash" }); await papersDone(b, l2); await ok(b, "lender", "loan.fund", { loan: l2, to: "cash" });
  // A big cost lowers the owners' money, so the linked group is now over the 15% one-borrower limit.
  await ok(b, "boss", "books.journal", { memo: "Test cost", lines: [{ account: "5100", amount: 100_000_000 }, { account: "1005", amount: -100_000_000 }] });
  const r = await get(b, "spread"); assert.equal(r.status, 200, JSON.stringify(r.body));
  const d = r.body as unknown as { totalLoans: number; capital: number; purposes: { name: string; status: string }[]; kinds: { name: string; status: string }[]; places: { name: string; status: string }[]; cre: { applicable: boolean; construction: number; creTotal: number; constructionStatus: string; constructionLimit: number; totalLimit: number; constructionGuidance: number; totalGuidance: number }; largestBorrowers: { name: string; amount: number; status: string }[]; largestDepositors: { name: string; status: string }[]; simple: { status: string; now: string } | null; full: { applies: string; rwa: number; capital: number; ratios: { cet1: number; tier1: number; total: number }; status: { cet1: string }; mins: { cet1: number }; withBuffer: { cet1: number } } };
  const group = d.largestBorrowers.find((x) => x.name === "Big Farm")!;
  assert.equal(group.amount, 140_000_000); assert.equal(group.status, "fail");
  assert.ok(d.purposes.find((p) => p.name === "Building")!.status === "fail", "one purpose is above the board limit");
  assert.ok(d.kinds.find((k) => k.name === "Businesses")!.status === "fail");
  assert.ok(d.places.length > 0);
  // 2006 guidance: Building loans are construction (90M). Ordinary Business loans (50M) are not CRE.
  assert.equal(d.cre.applicable, true); assert.equal(d.cre.construction, 90_000_000); assert.equal(d.cre.creTotal, 90_000_000);
  assert.equal(d.cre.constructionGuidance, 100); assert.equal(d.cre.totalGuidance, 300);
  assert.equal(d.simple?.status, "pass");
  assert.equal(d.full.applies, "full"); assert.ok(d.full.rwa > 0);
  // 10,000,000,000 cents of owners' money over about 1,000,000,000 of RWA is near 100%.
  // Total capital adds the allowance for bad loans up to 1.25% of RWA; this bank has no allowance set yet, so all three match.
  assert.ok(d.full.ratios.cet1 > 50 && d.full.ratios.tier1 === d.full.ratios.cet1 && d.full.ratios.total >= d.full.ratios.cet1);
  assert.ok(d.full.ratios.total <= d.full.ratios.cet1 + 1.251, "allowance is capped at 1.25% of RWA");
  assert.equal(d.full.mins.cet1, 4.5); assert.equal(d.full.withBuffer.cet1, 7);
  assert.equal(d.largestDepositors[0]!.name, "Dana Depositor");
  // Board limits are settings with colours; a second person is needed. The guidance stays 100% and 300%.
  const ask = await act(b, "boss", "risk.limits", { creConstruction: 1000, creTotal: 800, purpose: 90, borrowerKind: 60, place: 80, topDepositor: 10, nii12: 10, nii24: 10, eve: 20, nevRatio: 7, nevSensitivity: 40, uninsured: 30 });
  assert.equal(ask.status, "waiting"); assert.equal((await answer(b, "boss2", ask.key)).status, "done");
  const after = (await get(b, "spread")).body as unknown as typeof d & { limits: { value: { purpose: number }; by: string; day: string } };
  assert.equal(after.limits.value.purpose, 90); assert.equal(after.limits.by, "boss");
  assert.equal(after.purposes.find((p) => p.name === "Building")!.status, "pass");
  assert.equal(after.largestDepositors[0]!.status, "fail");
  assert.equal(after.cre.constructionLimit, 1000); assert.equal(after.cre.constructionGuidance, 100);
  assert.equal(after.cre.totalLimit, 800); assert.equal(after.cre.totalGuidance, 300);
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

test("bonds: same-day buy and sell gives no gain; premium is spread by day and the book value is face at the end", async () => {
  const fed0 = await bal(hb, GL.fed);
  const big = (await ok<{ bond: string }>(hb, "boss", "bond.buy", { issuer: "US Treasury", what: "High coupon", safe: true, amount: 100_000_000, rate: "20", matures: "2056-06-30", book: "sale" })).bond;
  assert.ok(await bal(hb, GL.fed) < fed0, "at a 20% coupon the bond costs much more than face");
  const sold = await ok<{ price: string; value: number; accrued: number; gain: number }>(hb, "boss", "bond.sell", { bond: big });
  assert.equal(sold.gain, 0, "bought and sold on one day on one curve: no gain from nothing");
  assert.equal(await bal(hb, GL.fed), fed0);
  assert.equal(await bal(hb, GL.safeBonds), 0); assert.equal(await bal(hb, GL.bondPremium), 0); assert.equal(await bal(hb, GL.bondInterest), 0);
  assert.equal(await bal(hb, GL.inGains), 0); assert.equal(await bal(hb, GL.coLosses), 0);
  // A bond bought at a premium: 5% coupon, matures 2027-01-31. Its book value falls to face day by day.
  const short = (await ok<{ bond: string }>(hb, "boss", "bond.buy", { issuer: "Alder County", what: "Premium short", safe: false, amount: 10_000_000, rate: "5", matures: "2027-01-31", book: "hold" })).bond;
  const q = quote("5", "2026-11-20", "2027-01-31"), cleanVal = bondValue(10_000_000, q.clean), accr = toCents(dec(10_000_000).times(q.accrued).div(100));
  assert.ok(cleanVal > 10_000_000, "5% coupon is above the curve at that date");
  const row = await one<{ cost: number; accrued: string }>(hb.pool, "select cost, accrued::text from bond where id = $1", [short]);
  assert.equal(row!.cost, cleanVal); assert.equal(Number(row!.accrued), accr);
  const premium = cleanVal - 10_000_000, days = daysBetween("2026-11-20", "2027-01-31");
  assert.equal((await one<{ left: number }>(hb.pool, "select unamortized as left from bond_book where bond = $1", [short]))!.left, premium);
  await until(hb, "2026-12-01");
  // 11 days from 2026-11-20 to 2026-12-01 of 72 days to the end: equal parts by day.
  const left = toCents(dec(premium).times(days - 11).div(days));
  assert.equal((await one<{ left: number }>(hb.pool, "select unamortized as left from bond_book where bond = $1", [short]))!.left, left);
  assert.equal(await bal(hb, GL.bondPremium), left);
  await until(hb, "2027-02-01");
  const end = await one<{ amount: number; accrued: string; sold: string | null }>(hb.pool, "select amount, accrued::text, sold from bond where id = $1", [short]);
  assert.deepEqual([end!.amount, Number(end!.accrued), end!.sold], [0, 0, null]);
  assert.equal((await one<{ left: number }>(hb.pool, "select unamortized as left from bond_book where bond = $1", [short]))!.left, 0);
  assert.equal(await bal(hb, GL.bondPremium), 0); assert.equal(await bal(hb, GL.bondInterest), 0); assert.equal(await bal(hb, GL.localBonds), 0);
  await clean(hb);
});

test("bonds: government money cover is kept; only safe bonds count and each bond counts once", async () => {
  type BondsBody = { public: { need: number; safeTotal: number }; borrows: { id: string }[] };
  const safe1 = (await ok<{ bond: string }>(hb, "boss", "bond.buy", { issuer: "US Treasury", what: "Safe one", safe: true, amount: 60_000_000, rate: "4.0625", matures: "2031-06-30", book: "hold" })).bond;
  const gov = await customer(hb, "County Fund", "government"); await open(hb, gov, "checking", 100_000_000);
  let d = (await get(hb, "bonds")).body as unknown as BondsBody;
  // $1,000,000 of government money less $500,000 insured = $500,000; 102% = $510,000 = 51,000,000 cents.
  assert.equal(d.public.need, 51_000_000); assert.equal(d.public.safeTotal, 60_000_000);
  const local = (await ok<{ bond: string }>(hb, "boss", "bond.buy", { issuer: "Alder County", what: "Local bond", safe: false, amount: 100_000_000, rate: "4", matures: "2031-06-30", book: "hold" })).bond;
  d = (await get(hb, "bonds")).body as unknown as BondsBody;
  assert.equal(d.public.safeTotal, 60_000_000, "local bonds do not count toward public cover");
  await refused(hb, "boss", "bond.pledge", { bond: local, to: "public" }, /Only a US government bond/);
  await refused(hb, "boss", "bond.sell", { bond: safe1 }, /below.*protect government money/);
  const line = (await ok<{ line: string }>(hb, "boss", "borrow.line", { lender: "FHLB", limit: 500_000_000, rate: "4", bondCut: 2, loanCut: 20 })).line;
  await refused(hb, "boss", "borrow.take", { line, amount: 1_000_000, bonds: [safe1] }, /below.*protect government money/);
  const safe2 = (await ok<{ bond: string }>(hb, "boss", "bond.buy", { issuer: "US Treasury", what: "Safe two", safe: true, amount: 60_000_000, rate: "4.0625", matures: "2031-06-30", book: "hold" })).bond;
  d = (await get(hb, "bonds")).body as unknown as BondsBody;
  assert.equal(d.public.safeTotal, 120_000_000);
  const br = (await ok<{ borrow: string }>(hb, "boss", "borrow.take", { line, amount: 1_000_000, bonds: [safe1], matures: "2028-01-01" })).borrow;
  d = (await get(hb, "bonds")).body as unknown as BondsBody;
  assert.equal(d.public.safeTotal, 60_000_000, "a safe bond pledged to a borrowing counts once, not again toward public cover");
  await refused(hb, "boss", "borrow.take", { line, amount: 1_000_000, bonds: [safe2] }, /below.*protect government money/);
  await refused(hb, "boss", "bond.sell", { bond: safe1 }, new RegExp(`protects borrowing ${br}`));
  const sp = (await get(hb, "spread")).body as unknown as { simple: { status: string } | null };
  assert.equal(sp.simple?.status, "pass");
  await clean(hb);
});

test("borrowings: the end date pays it back; short Fed money makes a late task and the day still closes; Fed checks", async () => {
  const col = (await ok<{ bond: string }>(lb, "boss", "bond.buy", { issuer: "Alder County", what: "Borrow collateral", safe: false, amount: 10_000_000, rate: "4", matures: "2030-01-01", book: "hold" })).bond;
  const line = (await ok<{ line: string }>(lb, "boss", "borrow.line", { lender: "FHLB", limit: 100_000_000, rate: "4", bondCut: 2, loanCut: 20 })).line;
  const b1 = (await ok<{ borrow: string }>(lb, "boss", "borrow.take", { line, amount: 1_000_000, bonds: [col], matures: "2026-10-15" })).borrow;
  await until(lb, "2026-10-15"); // the night of October 14 has next day October 15, the end date
  const r1 = await one<{ drawn: number; accrued: string; closed: string | null }>(lb.pool, "select drawn, accrued::text, closed from borrow where id = $1", [b1]);
  assert.deepEqual([r1!.drawn, Number(r1!.accrued), r1!.closed], [0, 0, "2026-10-15"]);
  assert.equal((await one<{ pledged: string | null }>(lb.pool, "select pledged from bond where id = $1", [col]))!.pledged, null);
  assert.equal(await bal(lb, GL.borrowed), 0); assert.equal(await bal(lb, GL.borrowedInterest), 0);
  const b2 = (await ok<{ borrow: string }>(lb, "boss", "borrow.take", { line, amount: 1_000_000, bonds: [col], matures: "2026-10-25" })).borrow;
  const fedNow = await bal(lb, GL.fed), drain = fedNow - 1000;
  await ok(lb, "boss", "books.journal", { memo: "Move money out", lines: [{ account: "5100", amount: drain }, { account: "1005", amount: -drain }] });
  await until(lb, "2026-10-26"); // a late borrowing must not stop the close
  const r2 = await one<{ drawn: number; closed: string | null }>(lb.pool, "select drawn, closed from borrow where id = $1", [b2]);
  assert.equal(r2!.drawn, 1_000_000); assert.equal(r2!.closed, null);
  const late = await one<{ n: number }>(lb.pool, "select count(*)::int n from task where area = 'risk' and about = $1 and done is null and text like '%late%'", [b2]);
  assert.equal(late!.n, 1, "one late task, not a new one each night");
  await refused(lb, "boss", "borrow.pay", { borrow: b2, amount: 1_000_000 }, /not enough money at the Federal Reserve/);
  await refused(lb, "boss", "bond.buy", { issuer: "US Treasury", what: "Too big", safe: true, amount: 50_000_000, rate: "4", matures: "2030-01-01" }, /not enough money at the Federal Reserve/);
  await clean(lb);
});

test("cash plan: deposit runoff starts tomorrow and is spread by days", async () => {
  const c = await customer(cashb, "Cash Customer"); await open(cashb, c, "checking", 100_000_000); await open(cashb, c, "savings", 50_000_000);
  type CashBody = { scenarios: { buckets: { days: { in: number; out: number }; weeks: { in: number; out: number }; year: { in: number; out: number } }; sources: { name: string; amount: number }[] }[]; upcoming: { day: string; what: string; amount: number }[] };
  const d = (await get(cashb, "cash-plan")).body as unknown as CashBody, base = d.scenarios[0]!;
  // Checking 3% and savings 2% a month = 12/365 of that a day: 100,000,000 x 0.03 x 12/365 = 98,630 cents and
  // 50,000,000 x 0.02 x 12/365 = 32,877 cents. Seven days gives about 920,000 cents, starting 2026-12-10.
  assert.ok(base.buckets.days.out > 800_000 && base.buckets.days.out < 1_100_000, `days out ${base.buckets.days.out}`);
  assert.ok(base.buckets.weeks.out > 2_000_000, "days 8 to 30 also have runoff");
  assert.ok(d.upcoming.some((f) => f.what.includes("money that can leave") && f.day === "2026-12-10"));
  const sev = d.scenarios[2]!;
  assert.ok(sev.buckets.days.out + sev.buckets.weeks.out > (base.buckets.days.out + base.buckets.weeks.out) * 2, "a severe bad time has much more runoff in 30 days");
});

test("cash plan: borrowings owed, bonds and lines not counted twice, lines need collateral", async () => {
  const line = (await ok<{ line: string }>(cashb, "boss", "borrow.line", { lender: "FHLB", limit: 1_000_000_000, rate: "4", bondCut: 2, loanCut: 20 })).line;
  type CashBody = { scenarios: { buckets: { year: { in: number; out: number } }; sources: { name: string; amount: number }[]; totalSources: number }[]; upcoming: { day: string; what: string; amount: number }[] };
  let d = (await get(cashb, "cash-plan")).body as unknown as CashBody;
  // Nothing to pledge: the line counts as $0, not the whole limit.
  assert.equal(d.scenarios[0]!.sources[4]!.amount, 0);
  // A bond ending within a year is money in, not also a sale source.
  const shortBond = (await ok<{ bond: string }>(cashb, "boss", "bond.buy", { issuer: "Alder County", what: "Ends next year", safe: false, amount: 10_000_000, rate: "4", matures: "2027-06-30", book: "hold" })).bond;
  d = (await get(cashb, "cash-plan")).body as unknown as CashBody;
  assert.equal(d.scenarios[0]!.sources[3]!.amount, 0, "no sale source for a bond that ends this year");
  assert.equal(d.scenarios[0]!.buckets.year.in, 10_000_000, "the face is counted once, as money in");
  // A longer bond is a sale source; it is not counted again as line collateral.
  await ok(cashb, "boss", "bond.buy", { issuer: "Alder County", what: "Longer bond", safe: false, amount: 20_000_000, rate: "4", matures: "2030-01-01", book: "hold" });
  d = (await get(cashb, "cash-plan")).body as unknown as CashBody;
  assert.ok(d.scenarios[0]!.sources[3]!.amount > 0);
  assert.equal(d.scenarios[0]!.sources[4]!.amount, 0, "the same bond is not also line collateral");
  // A borrowing due next month is money out, with its interest.
  const cust = await customer(cashb, "Borrower Here"), l = await loan(cashb, cust, { amount: 2_000_000, purpose: "Business" });
  await papersDone(cashb, l); await ok(cashb, "lender", "loan.fund", { loan: l, to: "cash" });
  const outBefore = ((await get(cashb, "cash-plan")).body as unknown as CashBody).scenarios[0]!;
  const typeBefore = { totalOut: (outBefore as unknown as { totalOut: number }).totalOut, yearOut: outBefore.buckets.year.out };
  const br = (await ok<{ borrow: string }>(cashb, "boss", "borrow.take", { line, amount: 1_000_000, loans: [l], matures: "2027-01-09" })).borrow;
  d = (await get(cashb, "cash-plan")).body as unknown as CashBody;
  // 31 days from 2026-12-09 to 2027-01-09 at 4% on $10,000 = $33.97; total $10,033.97 = 1,003,397 cents.
  assert.equal((d.scenarios[0] as unknown as { totalOut: number }).totalOut, typeBefore.totalOut + 1_003_397);
  assert.equal(d.scenarios[0]!.buckets.year.out, typeBefore.yearOut + 1_003_397);
  assert.ok(br);
  await clean(cashb);
});

test("partner loans: our bought parts count in income, value and cash flow; the lead counts only our part", async () => {
  const cust = await customer(p1, "Shared Borrower", "business"), acct = await open(p1, cust, "checking", 20_000_000);
  const asked = await ok<{ loan: string }>(p1, "lender", "loan.ask", { customer: cust, purpose: "Business", amount: 10_000_000, rate: "6", count: 60, dueDay: 15, parts: [{ lender: "p2", amount: 4_000_000 }] });
  const lid = asked.loan;
  await ok(p1, "boss", "loan.decide", { loan: lid, yes: true }); await deliver(bankMap);
  const offer = (await one<{ id: string }>(p2.pool, "select id from bought where lender = 'p1' and loan = $1", [lid]))!;
  await ok(p2, "boss", "part.answer", { part: offer.id, yes: true }); await deliver(bankMap);
  await papersDone(p1, lid); await ok(p1, "lender", "loan.fund", { loan: lid, to: acct }); await deliver(bankMap);
  const bought = await one<{ id: string; part: { principal: number }; status: string }>(p2.pool, "select id, part, status from bought where lender = 'p1' and loan = $1", [lid]);
  assert.equal(bought!.status, "active"); assert.equal(bought!.part.principal, 4_000_000);
  // p2 income and value include the bought part.
  const rd = (await get(p2, "rates-what-if")).body as unknown as { base: { income12: number; eve: number }; repricing: { kind: string; name: string; balance: number }[] };
  assert.ok(rd.repricing.some((x) => x.kind === "loan" && x.name === bought!.id && x.balance === 4_000_000), "bought part on the rate page");
  assert.ok(rd.base.income12 > 0, "bought part earns income");
  // p2 cash plan gets payments from the bought part (p2 has no other loans).
  const cp2 = (await get(p2, "cash-plan")).body as unknown as { scenarios: { totalIn: number }[] };
  assert.ok(cp2.scenarios[0]!.totalIn > 0, "bought part pays money in");
  // p1 cash plan counts only our 60% of each payment, not the partner's 40%.
  const st = await one<{ state: { owed: { amount: number; paid: number; due: string }[] }; weights: number[] }>(p1.pool, "select state || jsonb_build_object('owed', owed) state, weights from loan where id = $1", [lid]);
  const own = st!.state.owed.filter((o) => o.due >= "2026-10-01" && o.due <= "2027-10-01").reduce((t, o) => t + split(o.amount - o.paid, st!.weights)[0]!, 0);
  const cp1 = (await get(p1, "cash-plan")).body as unknown as { scenarios: { totalIn: number }[] };
  assert.equal(cp1.scenarios[0]!.totalIn, own, "money in from the shared loan is our part only");
  await clean(p1); await clean(p2);
});

test("permissions and plain errors: bad-loan groups and late rules need a second person; bad rates get a sentence", async () => {
  const ask = await act(cbank, "boss", "cecl.group", { id: "commercial", name: "Business", purposes: ["Business"], historyRate: 0.45, forecast: 1, reason: "Test reason for a group." });
  assert.equal(ask.status, "waiting"); assert.match(ask.why ?? "", /second person/);
  assert.equal((await answer(cbank, "boss2", ask.key)).status, "done");
  await refused(cbank, "boss", "cecl.group", { id: "commercial", name: "Business", purposes: ["Business"], historyRate: 100, forecast: 1, reason: "Bad rate test." }, /less than 100 percent/);
  const ask2 = await act(cbank, "boss", "cecl.assume", { lateDays: 30, late30: 20, late90: 50 });
  assert.equal(ask2.status, "waiting"); assert.match(ask2.why ?? "", /second person/);
  assert.equal((await answer(cbank, "boss2", ask2.key)).status, "done");
  await refused(lb, "boss", "borrow.line", { lender: "FHLB", limit: 50_000_000, rate: "30", bondCut: 2, loanCut: 20 }, /less than 30 percent/);
  await clean(cbank);
});

test("bonds: a pledged bond that ends leaves the borrowing short, makes a task, and the proof sees it", async () => {
  const bond = (await ok<{ bond: string }>(pb, "boss", "bond.buy", { issuer: "Alder County", what: "Short pledge", safe: false, amount: 10_000_000, rate: "4", matures: "2026-10-15", book: "hold" })).bond;
  const line = (await ok<{ line: string }>(pb, "boss", "borrow.line", { lender: "FHLB", limit: 50_000_000, rate: "4", bondCut: 2, loanCut: 20 })).line;
  const br = (await ok<{ borrow: string }>(pb, "boss", "borrow.take", { line, amount: 1_000_000, bonds: [bond], matures: "2027-01-01" })).borrow;
  await until(pb, "2026-10-16"); // the bond ends at the close of October 14
  const row = await one<{ amount: number; pledged: string | null }>(pb.pool, "select amount, pledged from bond where id = $1", [bond]);
  assert.deepEqual([row!.amount, row!.pledged], [0, br], "the ended bond keeps its pledge on the open borrowing");
  const bd = (await get(pb, "bonds")).body as unknown as { borrows: { id: string; capacity: number; missing: number; closed: string | null }[] };
  const brd = bd.borrows.find((x) => x.id === br)!;
  assert.equal(brd.closed, null); assert.equal(brd.capacity, 0); assert.equal(brd.missing, 1_000_000);
  const task = await one<{ text: string }>(pb.pool, "select text from task where area = 'risk' and about = $1 and done is null", [br]);
  assert.match(task!.text, /lost collateral/); assert.match(task!.text, /\$10,000/);
  assert.deepEqual(await proof(pb.pool), []);
  await pb.pool.query("delete from task where area = 'risk' and about = $1", [br]);
  const bad = await proof(pb.pool);
  assert.ok(bad.some((x) => /no open task about the missing collateral/.test(x)), JSON.stringify(bad));
  await pb.pool.query("insert into task (area, text, who, page, about, made) values ('risk','Borrowing lost collateral again','manager','bonds',$1,'2026-10-15')", [br]);
  assert.deepEqual(await proof(pb.pool), []);
  await clean(pb);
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
  for (const x of [b, cbank, cub, hb, lb, pb, cashb, p1, p2]) await clean(x);
});
