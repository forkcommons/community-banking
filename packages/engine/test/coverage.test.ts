import assert from "node:assert/strict";
import { test } from "node:test";
import { benefitLines, coverage, garnish, lookback, writeAch, routing } from "../src/index.ts";
import type { Insured } from "../src/index.ts";

const M = 25_000_000, at = (amount: number, more: Partial<Insured> = {}): Insured => ({ amount, holder: "person", checking: false, retirement: false, owner: "a", joint: [], beneficiaries: [], ...more });
test("each owner group has its own limit", () => {
  const c = coverage("a", [at(20_000_000), at(10_000_001), at(60_000_001, { joint: ["b"] }), at(40_000_000, { retirement: true })], M, 5);
  assert.deepEqual(c.parts.map((p) => [p.group, p.total, p.over]), [["single", 30_000_001, 5_000_001], ["joint", 30_000_001, 5_000_001], ["retirement", 40_000_000, 15_000_000]]);
  assert.equal(coverage("b", [at(60_000_001, { joint: ["b"] })], M, 5).total, 30_000_000);
});
test("beneficiaries count once each, up to five, over all accounts of the owner", () => {
  const two = [at(40_000_000, { beneficiaries: ["x"] }), at(20_000_000, { beneficiaries: ["x", "y"] })];
  assert.deepEqual(coverage("a", two, M, 5).parts, [{ group: "trust", total: 60_000_000, limit: 50_000_000, over: 10_000_000 }]);
  assert.equal(coverage("a", [at(200_000_000, { beneficiaries: ["1", "2", "3", "4", "5", "6", "7"] })], M, 5).over, 75_000_000);
  assert.equal(coverage("a", [at(60_000_000, { joint: ["b"], beneficiaries: ["b"] })], M, 5).parts[0]!.group, "joint");
});
test("business and government money", () => {
  assert.equal(coverage("a", [at(30_000_000, { holder: "business" })], M, 5).over, 5_000_000);
  assert.equal(coverage("a", [at(30_000_000, { holder: "government", checking: true }), at(20_000_000, { holder: "government" })], M, 5).over, 5_000_000);
});
test("two months back, and the order takes only what is not protected", () => {
  assert.deepEqual(lookback("2027-09-01", 2), ["2027-06-30", "2027-08-31"]);
  assert.deepEqual(lookback("2027-03-17", 2), ["2027-01-16", "2027-03-16"]);
  assert.deepEqual(garnish(500_000, 0, 450_000, 800_000), { protected: 450_000, held: 50_000 });
  assert.deepEqual(garnish(100_000, 0, 250_000, 200_000), { protected: 100_000, held: 0 });
  assert.deepEqual(garnish(500_000, 100_000, 0, 800_000), { protected: 0, held: 400_000 });
});
test("a benefit payment is known by XX and the sender code 2", () => {
  const r = routing("99000001"), e = (n: number) => ({ code: 22, routing: r, account: "7000000001", amount: 100, id: "1", name: "Ann", trace: `9900000100000${String(n).padStart(2, "0")}` });
  const text = writeAch({ to: r, from: r, toName: "A", fromName: "B", day: "2026-10-01", modifier: "A", batches: [{ company: "Payroll", companyId: "1", kind: "PPD", what: "PAYROLL", effective: "2026-10-01", odfi: "99000001", entries: [e(1)] }, { company: "US Treasury", companyId: "2", kind: "PPD", what: "XXSOC SEC", effective: "2026-10-01", odfi: "99000001", entries: [e(2)] }] });
  assert.equal(benefitLines(text).size, 0, "the sender code is 1");
  const gov = text.split("\n").map((l) => (l.startsWith("5") ? `${l.slice(0, 78)}2${l.slice(79)}` : l)).join("\n");
  assert.deepEqual([...benefitLines(gov)], [2]);
});
