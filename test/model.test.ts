import test from "node:test";
import assert from "node:assert/strict";
import { audit, build, totals } from "../src/model.ts";
import type { Config, Kind } from "../src/model.ts";
import { CONFIGS } from "../src/institutions.ts";
import { checks } from "../src/rules.ts";
import { explain, PAGES } from "../src/guide.ts";
import type { Law } from "../src/rules.ts";
import { csv, estimate, FILES, startMoney, tenYears } from "../src/tools.ts";

const ALL: Kind[] = ["bank", "cu", "npo", "city"];
for (const k of ALL) {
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
test("every page explains itself for every kind", () => {
  for (const { id, asks } of PAGES) {
    assert.ok(asks);
    if (id === "start") continue;
    for (const k of ALL) { const e = explain(id, k); assert.ok(e.what && e.why && e.go && e.words.length > 0, `${id} ${k}`); }
  }
});
test("the tour's tips work: each kind has a shared loan to open", () => {
  for (const k of ALL) assert.ok(build(CONFIGS[k]).loans.some((l) => l.shares && (l.balances[11] as number) > 0), k);
});
const RESULT: Record<Kind, [number, number]> = { bank: [1.12, 1.13], cu: [0.34, 0.35], npo: [3.55, 3.65], city: [-1.61, -1.59] };
for (const k of ALL) test(`${k}: the year's result matches docs/real-costs.md`, () => {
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
const { city, bank, cu, npo } = CONFIGS;
const RULES: [string, Config, Config][] = [
  ["Safe bonds", city, { ...city, safeBonds: 40_000_000 }],
  ["Owners' money", city, { ...city, capital: 8_000_000, safeBonds: 20_000_000, cityBonds: 20_000_000 }],
  ["Not too much", city, { ...city, capital: 15_000_000, safeBonds: 36_000_000 }],
  ["Owners' money", bank, { ...bank, capital: 11_000_000 }],
  ["Not too much", bank, { ...bank, capital: 9_000_000 }],
  ["Owners' money", npo, { ...npo, capital: 15_000_000 }],
  ["Loans to its own owner", npo, { ...npo, owner: "Riverbend Affordable Homes", capital: 20_000_000 }],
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
test("ten years: with no growth and no change, a year repeats the real one", () => {
  // The credit union pays no tax, so year 1 is close to the finished year. New profit earns a little more.
  const i = build(cu), t = totals(i), y = tenYears(i, 0, 0, (t.loss / t.loans) * 100, false);
  assert.equal(y.length, 10);
  assert.ok(Math.abs(y[0]!.result - t.result) < t.income * 0.03, `${y[0]!.result} ${t.result}`);
});
test("ten years: owners' money moves only by each year's result", () => {
  for (const k of ALL) { const i = build(CONFIGS[k]); let left = startMoney(i); for (const y of tenYears(i, 3, 3, 0.4, true)) { left += y.result; assert.equal(y.left, left); } }
});
test("ten years: a hard time and higher costs make it worse", () => {
  const i = build(npo), end = (c: number, h: boolean): number => tenYears(i, 3, c, 0.13, h)[9]!.left;
  assert.ok(end(3, true) < end(3, false)); assert.ok(end(4, false) < end(3, false));
});
test("ten years: it stops when the owners' money is gone", () => {
  const y = tenYears(build({ ...city, capital: 9_000_000, safeBonds: 30_000_000 }), 3, 3, 1, false);
  assert.ok(y.length < 10); assert.ok(y[y.length - 1]!.left <= 0);
});
test("ten years: taxed banks pay tax, the credit union does not", () => {
  const n = build(npo), t = totals(n);
  assert.equal(startMoney(n), t.ownersMoney - Math.round(t.result * 0.276));
  assert.equal(startMoney(build(cu)), totals(build(cu)).ownersMoney);
  assert.ok(tenYears(build(npo), 3, 3, 0.1, false)[0]!.tax > 0);
  assert.equal(tenYears(build(cu), 3, 3, 0.1, false)[0]!.tax, 0);
});
test("shared loans: every lender shows the same parts", () => {
  const parts = ALL.map((k) => build(CONFIGS[k]).loans.find((l) => l.id === "S-001")?.shares);
  for (const p of parts) assert.deepEqual(p, parts[0]);
  assert.equal(build(city).loans.filter((l) => l.shares).length, 1);
});
test("csv protects commas and quotes", () => assert.equal(csv([["a,b", 'c"d']]), '"a,b","c""d"\n'));
