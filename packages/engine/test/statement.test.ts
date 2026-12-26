import assert from "node:assert/strict";
import { test } from "node:test";
import { CHART, GL, groupOf, incomeTax, readStatement, writeStatement } from "../src/index.ts";

test("a statement goes out and comes back the same", () => {
  const s = { account: "1005", day: "2026-10-01", opening: 1000, closing: 700, items: [{ amount: -500, kind: "transfer|x", ref: "E5" }, { amount: 200, kind: "in", ref: "E6" }] };
  assert.deepEqual(readStatement(writeStatement(s)), { ...s, items: [{ ...s.items[0]!, kind: "transfer x" }, s.items[1]!] });
});
test("a statement that does not add up is refused", () => {
  assert.throws(() => readStatement("STATEMENT|2026-10-01|1005|PRETEND\nOPENING|1000\nITEM|1|a|b\nCLOSING|1000\n"), /do not give the closing/);
  assert.throws(() => readStatement("STATEMENT|2026-02-30|1005|PRETEND\nOPENING|0\nCLOSING|0\n"), /real date/);
  assert.throws(() => readStatement("STATEMENT|2026-10-01|PRETEND\nOPENING|1000\nCLOSING|1000\n"), /name the account/);
  assert.throws(() => readStatement("hello"), /STATEMENT line/);
});
const rates = { federalPercent: "21", statePercent: "4.4", lossUsePercent: "80" };
test("income tax: state first, federal on what is left; free interest and losses", () => {
  assert.deepEqual(incomeTax({ result: 1_100_000, freeInterest: 100_000, lossLeft: 0, ...rates }), { taxable: 1_000_000, lossUsed: 0, state: 44_000, federal: 200_760, total: 244_760 });
  assert.equal(incomeTax({ result: -5_000, freeInterest: 0, lossLeft: 0, ...rates }).total, 0);
  assert.equal(incomeTax({ result: 100_000, freeInterest: 0, lossLeft: 1_000_000, ...rates }).lossUsed, 80_000);
});
test("the longer list of lines: each code once, in the right group, and the main lines stay", () => {
  assert.equal(new Set(CHART.map((a) => a.code)).size, CHART.length);
  assert.ok(CHART.length >= 150, String(CHART.length));
  for (const a of CHART) assert.equal(a.group, groupOf(a.code));
  for (const code of Object.values(GL)) assert.ok(CHART.some((a) => a.code === code), code);
});
