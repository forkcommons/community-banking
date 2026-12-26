import assert from "node:assert/strict";
import { test } from "node:test";
import { escrowAnalysis, escrowCushion, escrowLow, escrowMonthly } from "../src/escrow.ts";

const bills = [{ amount: 120_000, due: "2027-11-01" }, { amount: 60_000, due: "2027-06-01" }];

test("the cushion is at most two months of the year's bills; the monthly part is one-twelfth of the bills", () => {
  assert.equal(escrowCushion(180_000, 2), 30_000);
  assert.equal(escrowCushion(180_000, 0), 0);
  // 12 CFR 1024.17(d)(2)(i)(A): monthly payments equal one-twelfth of the year's bills. The cushion is held apart.
  assert.equal(escrowMonthly(180_000), 15_000);
  assert.equal(escrowMonthly(102_000), 8_500);
});

test("bills are paid on their day and the lowest balance is found", () => {
  // Pays 60,000 in June and 120,000 in November; with 15,000 a month the balance dips 15,000 below zero.
  assert.equal(escrowLow("2027-01-01", 30_000, 15_000, bills), 15_000);
  assert.equal(escrowLow("2027-01-01", 0, 15_000, bills), -15_000);
});

test("a surplus of $50 or more is a surplus; a smaller one lowers the next year", () => {
  // Annual 180,000, cushion 30,000, trial low -15,000, so needed start = 30,000 + 15,000 = 45,000.
  const big = escrowAnalysis({ from: "2027-01-01", start: 55_000, cushionMonths: 2, bills });
  assert.equal(big.annual, 180_000);
  assert.equal(big.cushion, 30_000);
  assert.equal(big.low, -15_000);
  assert.equal(big.target, 45_000);
  assert.equal(big.surplus, 10_000);
  assert.equal(big.shortage, 0);
  assert.equal(big.newMonthly, 15_000);
  const small = escrowAnalysis({ from: "2027-01-01", start: 47_000, cushionMonths: 2, bills });
  assert.equal(small.surplus, 2_000);
  assert.equal(small.newMonthly, 14_834, "one-twelfth of 178,000, rounded up");
});

test("the reviewer's case: start $400 with bills of $600 in June and $1,200 in November is a $50 shortage", () => {
  const r = escrowAnalysis({ from: "2027-01-01", start: 40_000, cushionMonths: 2, bills });
  assert.equal(r.low, -15_000);
  assert.equal(r.target, 45_000);
  assert.equal(r.surplus, 0);
  assert.equal(r.shortage, 5_000);
  assert.equal(r.deficiency, 0);
  assert.equal(r.newMonthly, 15_417, "one-twelfth of 185,000, rounded up");
});

test("the reviewer's single-bill case: $1,000 held against a $1,200 June bill is a $200 surplus", () => {
  const one = [{ amount: 120_000, due: "2027-06-01" }];
  const r = escrowAnalysis({ from: "2027-01-01", start: 100_000, cushionMonths: 2, bills: one });
  assert.equal(r.annual, 120_000);
  assert.equal(r.low, -60_000);
  assert.equal(r.target, 80_000);
  assert.equal(r.surplus, 20_000);
  assert.equal(r.shortage, 0);
  assert.equal(r.newMonthly, 10_000);
});

test("a shortage is paid back over 12 monthly payments; below zero is a deficiency", () => {
  const r = escrowAnalysis({ from: "2027-01-01", start: 0, cushionMonths: 2, bills });
  assert.equal(r.target, 45_000);
  assert.equal(r.shortage, 45_000);
  assert.equal(r.newMonthly, 18_750);
  // With the larger monthly payment the trial balance never goes below zero.
  assert.ok(escrowLow("2027-01-01", 0, r.newMonthly, bills) >= 0);
  const negative = escrowAnalysis({ from: "2027-01-01", start: -5_000, cushionMonths: 2, bills });
  assert.equal(negative.deficiency, 5_000);
  assert.equal(negative.shortage, 50_000);
});
