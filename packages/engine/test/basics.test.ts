import assert from "node:assert/strict";
import { test } from "node:test";
import { add, addBusinessDays, apr, apy, apyOfRate, day, holidays, nightInterest, split, toCents, dec, unitPeriods, yearPart, addDays, BASES } from "../src/index.ts";
import { rng } from "./helpers.ts";

test("a split always adds up", () => {
  assert.deepEqual(split(100, [1, 1, 1]), [34, 33, 33]);
  assert.deepEqual(split(-100, [1, 1, 1]), [-34, -33, -33]);
  const r = rng(5);
  for (let i = 0; i < 5000; i++) {
    const total = Math.floor(r() * 1e10) - 5e9, w = Array.from({ length: 1 + Math.floor(r() * 6) }, () => 1 + Math.floor(r() * 1e9));
    assert.equal(add(split(total, w)), total);
  }
});
test("a half cent goes to the even cent", () => { assert.equal(toCents(dec("2.5")), 2); assert.equal(toCents(dec("3.5")), 4); });
test("bad dates are refused", () => { for (const x of ["2026-02-30", "2026-1-1", 5, "", null]) assert.throws(() => day(x)); });

test("Federal Reserve holidays for 2026 and 2027", () => {
  assert.deepEqual(holidays(2026), ["2026-01-01", "2026-01-19", "2026-02-16", "2026-05-25", "2026-06-19", "2026-07-04", "2026-09-07", "2026-10-12", "2026-11-11", "2026-11-26", "2026-12-25"]);
  assert.ok(holidays(2027).includes("2027-07-05"));
  assert.equal(addBusinessDays("2026-12-24", 1), "2026-12-28");
});
test("parts of a year add up for every way to count days", () => {
  const r = rng(9);
  for (const b of BASES) for (let i = 0; i < 300; i++) {
    const a = addDays("2023-01-01", Math.floor(r() * 900)), m = addDays(a, Math.floor(r() * 400)), z = addDays(m, Math.floor(r() * 400));
    assert.ok(yearPart(b, a, m).plus(yearPart(b, m, z)).minus(yearPart(b, a, z)).abs().lt("1e-30"));
  }
});

test("yield: the two worked examples in 12 CFR 1030, Appendix A", () => {
  assert.equal(apy(6168, 100_000, 365), "6.17");
  assert.equal(apy(3037, 100_000, 182), "6.18");
  assert.equal(apyOfRate("0"), "0.00");
  assert.equal(toCents(nightInterest(100_000_00, "3.65")), 1000);
});
test("APR: with no fees and equal months, the APR is the rate", () => {
  const pays = Array.from({ length: 24 }, (_, i) => ({ due: `${1978 + Math.floor((i + 1) / 12)}-${String(((i + 1) % 12) + 1).padStart(2, "0")}-10`, amount: 23_000 }));
  assert.equal(pays[0]!.due, "1978-02-10");
  assert.equal(apr(500_000, "1978-01-10", pays), "9.69");
  assert.deepEqual(unitPeriods("1978-02-10", "1978-04-01"), { full: 1, part: 19 / 30 });
});
