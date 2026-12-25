import assert from "node:assert/strict";
import { test } from "node:test";
import { AchError, checkAll, checkLoan, readAch, routing, routingOk, ruleOn, RULES, writeAch } from "../src/index.ts";
import type { AchFile, Standing } from "../src/index.ts";

const ask = { ownPart: 100, rate: "7", owesNow: 0, isShared: false, toOwner: false };
const status = (kind: "bank" | "cu" | "npo", own: number, more = {}): Record<string, string> => Object.fromEntries(checkLoan(RULES, kind, "2026-12-25", 10_000_000, { ...ask, ownPart: own, ...more }).map((f) => [f.id, f.status]));

test("one-borrower limits: at the limit is fine, one cent more is not", () => {
  assert.equal(status("bank", 1_500_000)["one-borrower"], "watch");
  assert.equal(status("bank", 1_500_001)["one-borrower"], "fail");
  assert.equal(status("cu", 1_000_001)["one-borrower"], "fail");
  assert.equal(status("cu", 1_500_000, { isShared: true })["shared-borrower"], "watch");
  assert.equal(status("npo", 1_000_001, { toOwner: true })["owner-loans"], "fail");
  assert.equal(status("bank", 1_000_000, { owesNow: 600_000 })["one-borrower"], "fail");
});
test("a rule changes on its date, with no new code", () => {
  assert.equal(ruleOn(RULES, "top-rate", "cu", "2027-09-10")?.value, "18");
  assert.equal(ruleOn(RULES, "top-rate", "cu", "2027-09-11")?.value, "15");
  assert.equal(ruleOn(RULES, "top-rate", "bank", "2027-01-01"), undefined);
});
test("whole-institution checks", () => {
  const s: Standing = { assets: 100_000_000, ownersMoney: 8_000_000, topBorrower: { name: "X", cents: 0 }, topShared: { name: "", cents: 0 }, topRate: "7", toOwner: 0, publicMoney: [60_000_000], safeBonds: 10_200_000 };
  const of = (kind: "bank" | "cu", x: Partial<Standing> = {}): Record<string, string> => Object.fromEntries(checkAll(RULES, kind, "2026-12-25", { ...s, ...x }).map((f) => [f.id, f.status]));
  assert.equal(of("bank")["capital"], "fail", "exactly 8% is not more than 8%");
  assert.equal(of("bank")["public-cover"], "watch");
  assert.equal(of("bank", { safeBonds: 10_199_999 })["public-cover"], "fail");
  assert.equal(of("cu")["no-public-money"], "fail");
  assert.equal(of("cu", { publicMoney: [] })["no-public-money"], "pass");
});

const R1 = routing("10200001"), R2 = routing("09100002");
const FILE: AchFile = { to: R1, from: R2, toName: "Alder County Bank", fromName: "Big Bank", day: "2026-12-24", modifier: "A", batches: [{ company: "Prairie Bakery", companyId: "1234567890", kind: "PPD", what: "PAYROLL", effective: "2026-12-28", odfi: R2.slice(0, 8), entries: [
  { code: 22, routing: R1, account: "7000000001", amount: 123_456, id: "E1", name: "ADA FARROW", trace: "091000020000001" },
  { code: 26, routing: R1, account: "7000000002", amount: 5_000, id: "E2", name: "BEN JESSUP", trace: "091000020000002", returns: { reason: "R01", trace: "102000010000009" } },
] }] };
test("ACH: what we write, we read back the same", () => {
  assert.ok(routingOk("021000021") && !routingOk("021000022"));
  const text = writeAch(FILE), lines = text.trimEnd().split("\n");
  assert.equal(lines.length % 10, 0);
  assert.ok(lines.every((l) => l.length === 94));
  assert.deepEqual(readAch(text), { ...FILE, toName: "ALDER COUNTY BANK", fromName: "BIG BANK", batches: [{ ...FILE.batches[0], company: "PRAIRIE BAKERY" }] });
});
test("ACH: a changed, cut or strange file is refused", () => {
  const text = writeAch(FILE);
  for (const x of [text.replace("0000123456", "0000123457"), text.split("\n").slice(0, 5).join("\n"), text.split("\n").slice(0, 4).join("\n") + "\n" + ("9".repeat(94) + "\n").repeat(6), "hello", "", text + ("5".repeat(94) + "\n").repeat(10)]) assert.throws(() => readAch(x), AchError);
});

test("a transfer that we could not send back later is stopped at the door", () => {
  const make = (e: object): string => writeAch({ ...FILE, batches: [{ ...FILE.batches[0]!, entries: [{ ...FILE.batches[0]!.entries[0]!, ...e }] }] });
  assert.throws(() => readAch(make({ code: 21 })), /return/); assert.throws(() => readAch(make({ returns: { reason: "R01", trace: "102000010000009" } })), /return/);
  assert.throws(() => readAch(make({}).replace("0000123456", "0000000000").replaceAll("000000123456", "000000000000")), /zero/);
  assert.throws(() => readAch(make({}).replaceAll("091000020000001", "ABC000020000001")), /trace/);
});
