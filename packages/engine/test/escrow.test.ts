import assert from "node:assert/strict";
import { test } from "node:test";
import { escrowAnalysis, escrowCushion, escrowLow, escrowMonthly } from "../src/escrow.ts";

const bills = [{ amount: 120_000, due: "2027-11-01" }, { amount: 60_000, due: "2027-06-01" }];

test("the cushion is at most two months of the year's bills", () => {
  assert.equal(escrowCushion(180_000, 2), 30_000);
  assert.equal(escrowCushion(180_000, 0), 0);
  assert.equal(escrowMonthly(180_000, 2), 17_500);
  assert.equal(escrowMonthly(180_000, 0), 15_000);
});

test("bills are paid on their day and the lowest balance is found", () => {
  // Pays 60,000 in June and 120,000 in November; with 15,000 a month the balance dips 15,000 below zero.
  assert.equal(escrowLow("2027-01-01", 30_000, 15_000, bills), 15_000);
  assert.equal(escrowLow("2027-01-01", 0, 15_000, bills), -15_000);
});

test("a surplus of $50 or more is a surplus; a smaller one lowers the next year", () => {
  const big = escrowAnalysis({ from: "2027-01-01", start: 40_000, monthly: 15_000, cushionMonths: 2, bills });
  assert.equal(big.annual, 180_000);
  assert.equal(big.cushion, 30_000);
  assert.equal(big.target, 30_000);
  assert.equal(big.surplus, 10_000);
  assert.equal(big.shortage, 0);
  assert.equal(big.newMonthly, 15_000);
  const small = escrowAnalysis({ from: "2027-01-01", start: 32_000, monthly: 15_000, cushionMonths: 2, bills });
  assert.equal(small.surplus, 2_000);
  assert.equal(small.newMonthly, 14_834);
});

test("a shortage is paid back over 12 monthly payments", () => {
  const r = escrowAnalysis({ from: "2027-01-01", start: 0, monthly: 15_000, cushionMonths: 2, bills });
  assert.equal(r.target, 45_000);
  assert.equal(r.shortage, 45_000);
  assert.equal(r.newMonthly, 18_750);
  // The lowest balance over the next year now sits at the two-month cushion.
  assert.equal(escrowLow("2027-01-01", 0, r.newMonthly, bills), 30_000);
});
