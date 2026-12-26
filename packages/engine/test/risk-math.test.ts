import assert from "node:assert/strict";
import { test } from "node:test";
import { against, BANK_WEIGHTS, bondPrice, bondValue, capitalRatios, cashBucket, ceclCalc, creClass, curveYield, exposureClass, MADE_UP_CURVE, nevClass, rateWhatIf, RATE_DEFAULTS, riskWeightedAssets, uninsured } from "../src/index.ts";
import type { CeclGroup, RateItem } from "../src/index.ts";

const close = (a: number, b: number, eps = 1e-9): void => assert.ok(Math.abs(a - b) < eps, `${a} is not ${b}`);

test("bond price: a 5% bond at a 5% yield is 100, and at 4% for 3 years is 102.7751", () => {
  assert.equal(bondPrice("5", "5", 3), "100.0000");
  assert.equal(bondPrice("5", "4", 3), "102.7751");
  // 5/1.04 + 5/1.04^2 + 105/1.04^3 = 4.807692 + 4.622781 + 93.344618
  assert.equal(bondValue(1_000_000, "102.7751"), 1_027_751);
  assert.equal(bondPrice("5", "5", 0), "100.0000");
  assert.equal(curveYield(MADE_UP_CURVE, 1.5), "3.5000");
  assert.equal(curveYield(MADE_UP_CURVE, 0.1), "3.2000");
  assert.equal(curveYield(MADE_UP_CURVE, 30), "4.8000");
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

const flat5 = [{ years: 1, yield: "5" }, { years: 5, yield: "5" }];
const ASK = { ...RATE_DEFAULTS, betaChecking: 0.5, betaSavings: 0.5, nmdLife: 2, discountSpread: 0 };
const TWO: RateItem[] = [
  { kind: "loan", balance: 10_000_000, rate: "6", matures: "2028-01-01" },
  { kind: "checking", balance: 10_000_000, rate: "1" },
];

test("what if rates rise 1 point: 12-month income falls $500, 24-month income is flat", () => {
  // Loan $100,000 at 6% amortized straight-line over 12 months: 6%/12 x 650,000 = 3,250.
  // Checking $100,000 at 1%: 1,000. Base = 2,250. After +1 point, checking pays 1.5%: 1,750. Fall = 500.
  const one = rateWhatIf({ day: "2027-01-01", shock: 1, mode: "once", months: 12, curve: flat5, assumptions: ASK, items: TWO });
  assert.equal(one.incomeBase, 225_000);
  assert.equal(one.incomeShock, 175_000);
  assert.equal(one.incomeDelta, -50_000);
  const two = rateWhatIf({ day: "2027-01-01", shock: 1, mode: "once", months: 24, curve: flat5, assumptions: ASK, items: TWO });
  // Year 2: loan is paid off and lent again at 5% (base) or 6% (shock); checking pays 1% or 1.5%.
  assert.equal(two.incomeBase, 625_000);
  assert.equal(two.incomeShock, 625_000);
  assert.equal(two.incomeDelta, 0);
  const slow = rateWhatIf({ day: "2027-01-01", shock: 1, mode: "slow", months: 12, curve: flat5, assumptions: ASK, items: TWO });
  // The extra 0.5 point arrives in twelve steps: 100,000 x 0.5/100 x (1+...+12)/12 / 12 = $270.83.
  assert.equal(slow.incomeDelta, -27_083);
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

test("full risk test: risk weights and the three ratios", () => {
  const rwa = riskWeightedAssets([
    { cls: "cash", amount: 100_000 }, { cls: "govt", amount: 1_000_000 }, { cls: "depository", amount: 500_000 },
    { cls: "loan_residential", amount: 2_000_000 }, { cls: "loan_commercial", amount: 3_000_000 }, { cls: "past_due", amount: 200_000 },
  ], BANK_WEIGHTS);
  // 500,000 x 20% = 100,000; 2,000,000 x 50% = 1,000,000; 3,000,000 x 100%; 200,000 x 150% = 300,000.
  assert.equal(rwa, 4_400_000);
  assert.deepEqual(capitalRatios(440_000, rwa), { cet1: 10, tier1: 10, total: 10 });
  assert.equal(exposureClass("Home", 95), "other");
  assert.equal(exposureClass("Business", 95), "past_due");
  assert.equal(exposureClass("Business", 10), "loan_commercial");
  assert.equal(exposureClass("Car", 10), "loan_consumer");
  assert.equal(exposureClass("Building", 10), "loan_construction");
});

test("concentration classes, colours and the NCUA NEV test", () => {
  assert.equal(creClass("Building"), "construction");
  assert.equal(creClass("Small business"), "cre");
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
