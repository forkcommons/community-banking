import assert from "node:assert/strict";
import { test } from "node:test";
import { against, BANK_WEIGHTS, bondPrice, bondQuote, bondValue, capitalRatios, cashBucket, ceclCalc, creClass, curveYield, exposureClass, MADE_UP_CURVE, nevClass, rateWhatIf, RATE_DEFAULTS, riskWeightedAssets, schedule, uninsured, warmYears } from "../src/index.ts";
import type { CeclGroup, RateItem } from "../src/index.ts";

const close = (a: number, b: number, eps = 1e-9): void => assert.ok(Math.abs(a - b) < eps, `${a} is not ${b}`);

test("bond price: a 5% bond at a 5% yield is 100, and at 4% for 3 years is 102.7751", () => {
  assert.equal(bondPrice("5", "5", 3), "100.0000");
  assert.equal(bondPrice("5", "4", 3), "102.7751");
  // 5/1.04 + 5/1.04^2 + 105/1.04^3 = 4.807692 + 4.622781 + 93.344618
  assert.equal(bondValue(1_000_000, "102.7751"), 1_027_751);
  assert.equal(bondPrice("5", "5", 0), "100.0000");
  // A part of a year counts as a part: 30 days left, 5% coupon, 3.2% yield.
  // 105 / 1.032^(30/365) = 104.7283. Accrued = 5 x (1 - 30/365) = 4.5890. Clean = 100.1395.
  assert.equal(bondPrice("5", "3.2", 30 / 365), "100.1395");
  // A 1% coupon with 30 days left, 3.2% yield: 101 / 1.032^(30/365) - 0.9178 = 99.8210, a small discount. The old ceil gave 97.87.
  assert.equal(bondPrice("1", "3.2", 30 / 365), "99.8210");
  assert.equal(curveYield(MADE_UP_CURVE, 1.5), "3.5000");
  assert.equal(curveYield(MADE_UP_CURVE, 0.1), "3.2000");
  assert.equal(curveYield(MADE_UP_CURVE, 30), "4.8000");
});

test("monthly bond quote: coupons match close.ts; a par bond is about 100; earned interest matches the books", () => {
  // 5% coupon, 5% yield, priced 2026-10-31, ends 2027-04-30: 6 monthly coupons of 5/12 and 100 at the end, discounted at 5%/12.
  // At a month end today's coupon is still paid at close, so clean is 100 + one day's coupon less rounding: 100.0057.
  const par = bondQuote("5", "5", "2026-10-31", "2027-04-30");
  assert.equal(par.clean, "100.0057");
  assert.equal(par.accrued, "0.410959"); // 5 x (31 - 1) / 365, the same as close.ts earns from the first of the month
  // 30 days left, 5% coupon, 3.2% yield: the price is near par, not 105/1.032 = 101.74.
  const short = bondQuote("5", "3.2", "2026-11-20", "2026-12-20");
  close(Number(short.clean), 100.16, 0.05);
  // 1% coupon with 30 days left repays 100, so its clean price is a little below 100, not 97.87.
  const low = bondQuote("1", "3.2", "2026-11-20", "2026-12-20");
  close(Number(low.clean), 99.82, 0.05);
  // Buy and sell on the same day on the same curve gives the same quote: gain is zero.
  assert.deepEqual(bondQuote("20", "4.5", "2026-11-20", "2056-06-30"), bondQuote("20", "4.5", "2026-11-20", "2056-06-30"));
});

test("cash buckets and uninsured money above the limit", () => {
  assert.equal(cashBucket("2027-01-01", "2027-01-08"), "days");
  assert.equal(cashBucket("2027-01-01", "2027-01-09"), "weeks");
  assert.equal(cashBucket("2027-01-01", "2027-01-31"), "weeks");
  assert.equal(cashBucket("2027-01-01", "2027-02-01"), "year");
  assert.equal(cashBucket("2027-01-01", "2028-01-01"), "year");
  assert.equal(cashBucket("2027-01-01", "2028-01-02"), "later");
  assert.equal(uninsured([30_000_000, 25_000_000, 10_000_000], 25_000_000), 5_000_000);
});

test("CECL: loss rate over remaining life, and late loans by themselves", () => {
  const groups: CeclGroup[] = [{ id: "commercial", name: "Business", purposes: ["Business"], historyRate: "0.5", forecast: "2", reason: "Short history" }];
  const late = { lateDays: 30, late30: "20", late90: "50" };
  // 2029-01-01 to 2032-01-01 has no February 29: exactly 3 years. $10,000 x 0.5% x 2 x 3 = $300.
  const r = ceclCalc([
    { id: "L-1", group: "commercial", principal: 1_000_000, daysLate: 0, matures: "2032-01-01" },
    { id: "L-2", group: "commercial", principal: 500_000, daysLate: 45, matures: "2032-01-01" },
    { id: "L-3", group: "commercial", principal: 200_000, daysLate: 95, matures: "2032-01-01" },
  ], groups, "2029-01-01", late);
  assert.equal(r.rows[0]!.allowance, 30_000);
  assert.equal(r.rows[1]!.allowance, 100_000); // 20% of $5,000
  assert.equal(r.rows[2]!.allowance, 100_000); // 50% of $2,000
  assert.equal(r.total, 230_000);
  assert.equal(r.byGroup.find((g) => g.id === "commercial")!.allowance, 30_000);
  assert.equal(r.byGroup.find((g) => g.id === "late")!.allowance, 200_000);
});

test("WARM: average remaining life of principal payments, not years to the final payment", () => {
  // $1,000 paid back $200 a year for five years: average = (200 x (1+2+3+4+5)) / 1000 = 3.0 years (a little more with the leap day).
  close(warmYears("2027-01-01", [
    { due: "2028-01-01", principal: 200 }, { due: "2029-01-01", principal: 200 }, { due: "2030-01-01", principal: 200 },
    { due: "2031-01-01", principal: 200 }, { due: "2032-01-01", principal: 200 },
  ]), 3.001, 0.01);
  // A $100,000 five-year level-payment loan at 6%, paid monthly: the principal-weighted average is about 2.67 years (the old code used 5).
  const s = schedule({ principal: 10_000_000, rate: "6", basis: "actual/365", start: "2027-01-01", firstDue: "2027-02-01", count: 60, dueDay: 1 });
  let before = 10_000_000;
  const pays = s.rows.map((x) => { const part = before - x.left; before = x.left; return { due: x.due, principal: part }; });
  close(warmYears("2027-01-01", pays), 2.666, 0.01);
  // A loan past its end date has no principal payment left to wait for: WARM is 0.
  assert.equal(warmYears("2033-01-01", pays), 0);
  // CECL uses the WARM years: $100,000 x 0.5% x 2 x 2.666 = $2,666.
  const groups: CeclGroup[] = [{ id: "commercial", name: "Business", purposes: ["Business"], historyRate: "0.5", forecast: "2", reason: "Short history" }];
  const r = ceclCalc([{ id: "L-1", group: "commercial", principal: 10_000_000, daysLate: 0, matures: "2032-01-01", warmYears: warmYears("2027-01-01", pays) }], groups, "2027-01-01", { lateDays: 30, late30: "20", late90: "50" });
  assert.equal(r.rows[0]!.years, warmYears("2027-01-01", pays));
  assert.equal(r.rows[0]!.allowance, 266_600); // 10,000,000 x 0.01 x 2.666004 = 266,600.4 cents
  // A loan one month past its end date and under 30 days late gets 0 years and 0 money set aside.
  const past = ceclCalc([{ id: "L-2", group: "commercial", principal: 10_000_000, daysLate: 10, matures: "2026-12-01", warmYears: 0 }], groups, "2027-01-01", { lateDays: 30, late30: "20", late90: "50" });
  assert.equal(past.rows[0]!.years, 0); assert.equal(past.rows[0]!.allowance, 0);
});

const flat5 = [{ years: 1, yield: "5" }, { years: 5, yield: "5" }];
const ASK = { ...RATE_DEFAULTS, betaChecking: 0.5, betaSavings: 0.5, nmdLife: 2, discountSpread: 0 };
const TWO: RateItem[] = [
  { kind: "loan", balance: 10_000_000, rate: "6", matures: "2028-01-01" },
  { kind: "checking", balance: 10_000_000, rate: "1" },
];

test("what if rates rise 1 point: repaid principal is lent again at the new rate", () => {
  // Loan $100,000 at 6%, straight-line over 12 months: 6% x 650,000 / 12 = $3,250.
  // Principal paid back is lent again at the market rate from the next month: $100,000 x 66/12 x 5% = $2,291.67.
  // Checking $100,000 at 1% costs $1,000. Base income = 3,250 + 2,291.67 - 1,000 = $4,541.67 = 454,167 cents.
  const one = rateWhatIf({ day: "2027-01-01", shock: 1, mode: "once", months: 12, curve: flat5, assumptions: ASK, items: TWO });
  assert.equal(one.incomeBase, 454_167);
  // After +1 point: the same loan, repaid money at 6% ($2,750), checking costs 1.5% ($1,500). 3,250 + 2,750 - 1,500 = $4,500.
  assert.equal(one.incomeShock, 450_000);
  assert.equal(one.incomeDelta, -4_167);
  const two = rateWhatIf({ day: "2027-01-01", shock: 1, mode: "once", months: 24, curve: flat5, assumptions: ASK, items: TWO });
  // Year 2: all of it is lent again at 5% (base) or 6% (shock), and checking costs 1% or 1.5%.
  // Base: 454,167 + 500,000 - 100,000 = 854,167. Shock: 450,000 + 600,000 - 150,000 = 900,000.
  assert.equal(two.incomeBase, 854_167);
  assert.equal(two.incomeShock, 900_000);
  assert.equal(two.incomeDelta, 45_833);
  const slow = rateWhatIf({ day: "2027-01-01", shock: 1, mode: "slow", months: 12, curve: flat5, assumptions: ASK, items: TWO });
  // Slowly, the extra rate arrives in twelve steps; income is $60.18 higher because deposits reprice later than the loan money.
  assert.equal(slow.incomeDelta, 6_018);
});

test("what if rates fall 4 points: no rate goes below zero", () => {
  // Checking at 0.1% with beta 0.5 falls to 0% (not -1.9%), and Fed money at 0% stays at 0% (not -4%).
  // Base: checking costs $100,000 x 0.1% = $100 = -10,000 cents. At -4 points both are 0%, so the delta is +10,000 cents.
  const items: RateItem[] = [{ kind: "checking", balance: 10_000_000, rate: "0.1" }, { kind: "fed", balance: 10_000_000, rate: "0" }];
  const down = rateWhatIf({ day: "2027-01-01", shock: -4, mode: "once", months: 12, curve: flat5, assumptions: ASK, items });
  assert.equal(down.incomeBase, -10_000);
  assert.equal(down.incomeShock, 0);
  assert.equal(down.incomeDelta, 10_000);
  // A loan paid off and lent again at a 3.4% market after -4 points earns 0%, not -0.6%: base $3,400, shock $0.
  const relend = rateWhatIf({ day: "2027-01-01", shock: -4, mode: "once", months: 12, curve: [{ years: 1, yield: "3.4" }, { years: 5, yield: "3.4" }], assumptions: RATE_DEFAULTS, items: [{ kind: "loan", balance: 10_000_000, rate: "6", matures: "2027-01-01" }] });
  assert.equal(relend.incomeBase, 340_000);
  assert.equal(relend.incomeShock, 0);
  assert.equal(relend.incomeDelta, -340_000);
});

test("what if rates rise 1 point: the value of a 1-year 5% bond falls $943.40", () => {
  const r = rateWhatIf({ day: "2027-01-01", shock: 1, mode: "once", months: 12, curve: flat5, assumptions: ASK, items: [{ kind: "bond", balance: 10_000_000, rate: "5", matures: "2028-01-01" }] });
  // 105,000 / 1.05 = 100,000. At 6%: 105,000 / 1.06 = 99,056.60.
  assert.equal(r.eveBase, 10_000_000);
  assert.equal(r.eveShock, 9_905_660);
  assert.equal(r.eveDelta, -94_340);
  close(r.eveDeltaPct, 0.9434, 1e-4);
  close(r.nevSensitivity, 0.9434, 1e-4);
  close(r.nevRatio, 100, 1e-9);
});

test("value of owners' money: a 5-year 4% bond keeps its coupons and pays the face at the end", () => {
  // 4/1.034 + 4/1.034^2 + 4/1.034^3 + 4/1.034^4 + 104/1.034^5 = 102.7167 per 100.
  // At 6.4%: 4/1.064 + 4/1.064^2 + 4/1.064^3 + 4/1.064^4 + 104/1.064^5 = 89.9994 per 100.
  // Fall = (102.71672 - 89.99939) / 102.71672 = 12.38%, about 12.4%. The old equal-part method gave 7.8%.
  const flat34 = [{ years: 1, yield: "3.4" }, { years: 5, yield: "3.4" }];
  const r = rateWhatIf({ day: "2027-01-01", shock: 3, mode: "once", months: 12, curve: flat34, assumptions: RATE_DEFAULTS, items: [{ kind: "bond", balance: 10_000_000, rate: "4", matures: "2031-12-31" }] });
  assert.equal(r.eveBase, 10_271_672);
  assert.equal(r.eveShock, 8_999_939);
  close(r.eveDeltaPct, 12.4, 0.05);
});

test("value of owners' money: when the base value is zero or less, a fall is not shown as zero", () => {
  // A bank with only a certificate owed: base value is negative. A 4 point fall makes it worse, so the fall is 100%, not 0%.
  const items: RateItem[] = [{ kind: "certificate", balance: 10_000_000, rate: "4", matures: "2028-01-01" }];
  const down = rateWhatIf({ day: "2027-01-01", shock: -4, mode: "once", months: 12, curve: [{ years: 1, yield: "3.4" }, { years: 5, yield: "3.4" }], assumptions: RATE_DEFAULTS, items });
  assert.ok(down.eveBase < 0);
  assert.equal(down.eveDeltaPct, 100);
  assert.equal(down.nevSensitivity, 100);
  // A rise in rates helps this bank, so there is no fall.
  const up = rateWhatIf({ day: "2027-01-01", shock: 4, mode: "once", months: 12, curve: [{ years: 1, yield: "3.4" }, { years: 5, yield: "3.4" }], assumptions: RATE_DEFAULTS, items });
  assert.equal(up.eveDeltaPct, 0);
});

test("full risk test: risk weights and the three ratios; total capital adds the allowance up to 1.25% of RWA", () => {
  const rwa = riskWeightedAssets([
    { cls: "cash", amount: 100_000 }, { cls: "govt", amount: 1_000_000 }, { cls: "depository", amount: 500_000 },
    { cls: "loan_residential", amount: 2_000_000 }, { cls: "loan_commercial", amount: 3_000_000 }, { cls: "past_due", amount: 200_000 },
  ], BANK_WEIGHTS);
  // 500,000 x 20% = 100,000; 2,000,000 x 50% = 1,000,000; 3,000,000 x 100%; 200,000 x 150% = 300,000.
  assert.equal(rwa, 4_400_000);
  assert.deepEqual(capitalRatios(440_000, rwa), { cet1: 10, tier1: 10, total: 10 });
  // Owners' money $1,000, RWA $10,000: common equity and tier 1 are 10%. Allowance $200 is capped at 1.25% x 10,000 = $125,
  // so total capital is (1,000 + 125) / 10,000 = 11.25%. With allowance $50, total is 10.5%.
  assert.deepEqual(capitalRatios(100_000, 1_000_000, 20_000), { cet1: 10, tier1: 10, total: 11.25 });
  assert.deepEqual(capitalRatios(100_000, 1_000_000, 5_000), { cet1: 10, tier1: 10, total: 10.5 });
  assert.equal(exposureClass("Home", 95), "other");
  assert.equal(exposureClass("Business", 95), "past_due");
  assert.equal(exposureClass("Business", 10), "loan_commercial");
  assert.equal(exposureClass("Car", 10), "loan_consumer");
  assert.equal(exposureClass("Building", 10), "loan_construction");
});

test("concentration classes, colours and the NCUA NEV test", () => {
  assert.equal(creClass("Building"), "construction");
  assert.equal(creClass("Land"), "construction");
  // 2006 guidance: ordinary business, farm and owner-occupied loans are not CRE. Rental and nonfarm nonresidential are.
  assert.equal(creClass("Business"), "none");
  assert.equal(creClass("Farm"), "none");
  assert.equal(creClass("Small business"), "none");
  assert.equal(creClass("Owner-occupied shop"), "none");
  assert.equal(creClass("Commercial real estate rental"), "cre");
  assert.equal(creClass("Nonfarm nonresidential"), "cre");
  assert.equal(creClass("Multifamily"), "cre");
  assert.equal(creClass("Home"), "none");
  assert.equal(against(9, 10, "max"), "pass");
  assert.equal(against(9.5, 10, "max"), "watch");
  assert.equal(against(10, 10, "max"), "watch");
  assert.equal(against(10.01, 10, "max"), "fail");
  assert.equal(against(11, 10, "min"), "pass");
  assert.equal(against(10.5, 10, "min"), "watch");
  assert.equal(against(10, 10, "min"), "watch");
  assert.equal(against(9.9, 10, "min"), "fail");
  assert.equal(nevClass(7.5, 39), "low");
  assert.equal(nevClass(7, 10), "moderate");
  assert.equal(nevClass(6, 50), "moderate");
  assert.equal(nevClass(3.9, 10), "high");
  assert.equal(nevClass(7.5, 66), "high");
});
