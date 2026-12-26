import assert from "node:assert/strict";
import { test } from "node:test";
import { riskOf } from "../src/index.ts";

test("risk points: kind, country, cash use, business type and age", () => {
  const low = riskOf({ kind: "person", country: "United States", cashUse: "low", businessType: "none", ageYears: 5 });
  assert.equal(low.points, 0); assert.equal(low.level, "low"); assert.equal(low.reviewMonths, 36); assert.equal(low.extraDays, null);
  const one = riskOf({ kind: "business", country: "Other country", cashUse: "medium", businessType: "cash business", ageYears: 0.5 });
  assert.equal(one.points, 10 + 15 + 10 + 20 + 15); assert.equal(one.level, "high"); assert.equal(one.reviewMonths, 12); assert.equal(one.extraDays, 30);
  assert.ok(one.reasons.some((r) => r.text.includes("business")));
  assert.ok(one.reasons.some((r) => r.text.includes("cash")));
  assert.ok(one.reasons.some((r) => r.text.includes("year")));
});

test("risk level boundaries: low under 25, medium under 50, high at 50 or more, with a reason for each point", () => {
  const medium = riskOf({ kind: "business", country: "United States", cashUse: "low", businessType: "none", ageYears: 5 });
  assert.equal(medium.points, 10); assert.equal(medium.level, "low");
  const med = riskOf({ kind: "business", country: "United States", cashUse: "medium", businessType: "cash business", ageYears: 5 });
  assert.equal(med.points, 40); assert.equal(med.level, "medium"); assert.equal(med.reviewMonths, 24);
  const high = riskOf({ kind: "business", country: "United States", cashUse: "high", businessType: "money services", ageYears: 5 });
  assert.equal(high.points, 10 + 25 + 35); assert.equal(high.level, "high");
  assert.equal(high.reasons.reduce((t, r) => t + r.points, 0), high.points);
});
