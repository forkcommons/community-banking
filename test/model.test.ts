import test from "node:test";
import assert from "node:assert/strict";
import { audit, build, totals } from "../src/model.ts";
import type { Config, Kind } from "../src/model.ts";
import { CONFIGS } from "../src/institutions.ts";
import { checks } from "../src/rules.ts";
import type { Law } from "../src/rules.ts";
import { csv, estimate, FILES } from "../src/tools.ts";

for (const k of ["city", "bank", "cu"] as Kind[]) {
  const i = build(CONFIGS[k]), t = totals(i);
  test(`${k}: the books match every month`, () => assert.deepEqual(audit(i), []));
  test(`${k}: same seed gives the same data`, () => assert.equal(JSON.stringify(build(CONFIGS[k])), JSON.stringify(i)));
  test(`${k}: no legal limit is broken`, () => assert.deepEqual(checks(i, "today").filter((c) => c.status === "fail"), []));
  test(`${k}: what-if with no change gives the real year`, () => {
    const e = estimate(i, t.running / 100, (t.loss / t.loans) * 100, CONFIGS[k].depositRate * 100);
    assert.ok(Math.abs(e.result - t.result) <= 2);
    assert.ok(Math.abs(e.left - t.ownersMoney) <= 2);
  });
  test(`${k}: each saved file adds up to its stated total`, () => {
    const col: Record<string, string> = { accounts: "balance", loans: "still_owed", "loan-shares": "amount", journal: "amount" };
    for (const f of FILES) {
      const [head, ...rows] = f.rows(i), n = head!.indexOf(col[f.id]!);
      assert.equal(rows.reduce((s, r) => s + Math.round(Number(r[n]) * 100), 0), f.total(i), f.id);
    }
  });
}
const RESULT: Record<Kind, [number, number]> = { city: [-0.365, -0.355], bank: [1.115, 1.125], cu: [0.335, 0.345] };
for (const k of ["city", "bank", "cu"] as Kind[]) test(`${k}: the year's result matches docs/real-costs.md`, () => {
  const t = totals(build(CONFIGS[k])), r = t.result / 1e8;
  assert.ok(r >= RESULT[k][0] && r <= RESULT[k][1], String(r));
  assert.equal(t.running, CONFIGS[k].costYear * 100);
});
test("audit catches a wrong entry", () => {
  const i = build(CONFIGS.cu); i.journal[5]!.lines[0]!.cents += 1;
  assert.ok(audit(i).length > 0);
});
test("a late borrower stops paying", () => {
  const late = build(CONFIGS.bank).loans.filter((l) => l.daysLate >= 90);
  assert.ok(late.length > 0);
  for (const l of late) { assert.deepEqual(l.payments.slice(9), [0, 0, 0]); assert.ok((l.payments[8] as number) > 0); }
});

const status = (cfg: Config, name: string, law: Law = "today"): string | undefined => checks(build(cfg), law).find((c) => c.name.startsWith(name))?.status;
const { city, bank, cu } = CONFIGS;
const RULES: [string, Config, Config][] = [
  ["Safe bonds", city, { ...city, safeBonds: 40_000_000 }],
  ["Owners' money", city, { ...city, capital: 8_000_000, safeBonds: 20_000_000, cityBonds: 20_000_000 }],
  ["Not too much", city, { ...city, capital: 15_000_000, safeBonds: 36_000_000 }],
  ["Owners' money", bank, { ...bank, capital: 11_000_000 }],
  ["Not too much", bank, { ...bank, capital: 14_000_000 }],
  ["Net worth", cu, { ...cu, capital: 2_000_000 }],
  ["Highest loan rate", cu, { ...cu, loanRate: 0.19 }],
  ["Shared loans", cu, { ...cu, capital: 2_000_000 }],
];
for (const [name, good, bad] of RULES) test(`${good.kind}: "${name}" passes now and fails when the limit is broken`, () => {
  assert.ok(["pass", "watch"].includes(status(good, name) ?? "missing"));
  assert.equal(status(bad, name), "fail");
});
test("the city page says that ownership and insurance are open questions", () => {
  assert.equal(status(city, "May a city own a bank?"), "watch");
  assert.equal(status(city, "May a city own a bank?", "bill"), "watch");
  assert.equal(status(city, "Federal insurance"), "watch");
});
test("the draft bill needs 10% starting money", () => {
  assert.equal(status(city, "Starting money", "bill"), "pass");
  assert.equal(status({ ...city, capital: 1_500_000 }, "Starting money", "bill"), "fail");
});
test("csv protects commas and quotes", () => assert.equal(csv([["a,b", 'c"d']]), '"a,b","c""d"\n'));
