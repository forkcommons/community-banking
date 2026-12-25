import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { addMonths, dayOfMonth, dec, schedule, toCents } from "../src/index.ts";
import type { Basis } from "../src/index.ts";

interface Case { name: string; basis: string; principal: string; rate: string; start: string; n: number; rows: [string, string, string, string][] }
const cases = JSON.parse(readFileSync(new URL("../../../checker/fixtures/fineract-schedules.json", import.meta.url), "utf8")) as Case[];
const BASIS: Record<string, Basis> = { "360_30": "30/360", "365_ACTUAL": "actual/365", "360_ACTUAL": "actual/360", ACTUAL_ACTUAL: "actual/actual" };
const c = (s: string): number => Math.round(Number(s.replaceAll(",", "")) * 100);

test("schedules match the worked examples from Apache Fineract", () => {
  const bad: string[] = [];
  for (const x of cases) {
    const got = schedule({ principal: c(x.principal), rate: x.rate, basis: BASIS[x.basis]!, start: x.start, firstDue: addMonths(x.start, 1), count: x.n, dueDay: dayOfMonth(x.start) });
    const a = got.rows.map((r) => [r.due, r.principal, r.interest, r.left].join(" ")).join("\n");
    const b = x.rows.map((r) => [r[0], c(r[1]), c(r[2]), c(r[3])].join(" ")).join("\n");
    if (a !== b) bad.push(`${x.name} (${x.basis} ${x.principal} ${x.rate} ${x.start} day ${dayOfMonth(x.start)} n=${x.n})\n  ours ${a.split("\n").slice(0, 2).join(" | ")} ... ${a.split("\n").at(-1)}\n  want ${b.split("\n").slice(0, 2).join(" | ")} ... ${b.split("\n").at(-1)}`);
  }
  assert.equal(bad.length, 0, `${bad.length} of ${cases.length} differ:\n${bad.join("\n")}`);
});

test("exactly half a cent of interest goes to the even cent", () => {
  // The Python checker found this loan. A rounding error far behind the point used to decide, and the payment was one cent too low.
  const s = schedule({ principal: 10_444_258, rate: "7.25", basis: "actual/365", start: "2026-10-20", firstDue: "2026-11-23", count: 120, dueDay: 23 });
  assert.equal(s.payment, 122_719);
  assert.equal(toCents(dec(1).div(3).times(1.5)), 0); assert.equal(toCents(dec(1).div(3).times(4.5)), 2);
});
