import assert from "node:assert/strict";
import { test } from "node:test";
import { AchError, changeData, checkAll, checkLoan, readAch, readChange, readCsv, RETURN_REASONS, routing, routingOk, ruleOn, RULES, writeAch } from "../src/index.ts";
import type { AchEntry, AchFile, Standing } from "../src/index.ts";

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

test("a strange entry is marked at the door, but a broken file is refused", () => {
  const make = (e: object): string => writeAch({ ...FILE, batches: [{ ...FILE.batches[0]!, entries: [{ ...FILE.batches[0]!.entries[0]!, ...e }] }] });
  const oneBad = (x: string): string | undefined => readAch(x).batches[0]!.entries[0]!.bad;
  assert.match(oneBad(make({ code: 21 }))!, /return/); assert.match(oneBad(make({ returns: { reason: "R01", trace: "102000010000009" } }))!, /return/);
  assert.match(oneBad(make({}).replace("0000123456", "0000000000").replaceAll("000000123456", "000000000000"))!, /zero/);
  assert.throws(() => readAch(make({}).replaceAll("091000020000001", "ABC000020000001")), /trace/);
});

const one = FILE.batches[0]!.entries[0]!;
const file = (entries: AchEntry[], kind = "PPD"): string => writeAch({ ...FILE, batches: [{ ...FILE.batches[0]!, kind, entries }] });
test("ACH: payment notes, prenotes, change notices and every company kind read back", () => {
  const entries: AchEntry[] = [
    { ...one, notes: ["Invoice 7", "Second line"] }, { ...one, code: 23, amount: 0, trace: "091000020000002" }, { ...one, code: 38, amount: 0, trace: "091000020000003" },
    { ...one, code: 24, amount: 0, notes: ["Only a note"], trace: "091000020000004" },
    { ...one, code: 21, amount: 0, trace: "091000020000005", change: { code: "C01", trace: "102000010000009", data: "7000000009" } },
    { ...one, code: 26, amount: 0, trace: "091000020000006", returns: { reason: "R03", trace: "102000010000008" } },
  ];
  for (const kind of ["PPD", "CCD", "CTX", "WEB", "TEL"]) assert.deepEqual(readAch(file(entries, kind)).batches[0]!.entries, entries.map((e) => (e.notes ? { ...e, notes: e.notes.map((n) => n.toUpperCase()) } : e)));
});
test("ACH: one strange entry is marked and the others are kept, but a wrong count refuses the file", () => {
  const text = file([one, { ...one, trace: "091000020000002" }]);
  const lines = text.split("\n");
  lines[3] = "642" + lines[3]!.slice(3);
  const read = readAch(lines.join("\n")).batches[0]!.entries;
  assert.equal(read[0]!.bad, undefined); assert.match(read[1]!.bad!, /code 42/);
  assert.throws(() => readAch(text.replace("8220000002", "8220000003")), /totals/);
  assert.throws(() => file([{ ...one, amount: 0 }]), /more than zero/);
});
test("ACH: corrected facts and a company's list", () => {
  assert.deepEqual(readChange("C06", changeData("C06", { routing: R1, account: "123", code: 32 })), { account: "123", code: 32 });
  assert.deepEqual(readChange("C03", changeData("C03", { routing: R1, account: "123", code: 22 })), { routing: R1, account: "123" });
  assert.deepEqual(readCsv(`name,routing,account,type,amount\nAda,${R1},12-3,Savings,5.50\n`), [{ name: "Ada", routing: R1, account: "12-3", type: "savings", amount: 550 }]);
  for (const bad of ["", `Ada,123456789,1,checking,5.00`, `Ada,${R1},1,checking,0.00`, `Ada,${R1},1,cheque,5.00`, `Ada,${R1},1,checking,1,000.00`]) assert.throws(() => readCsv(bad), AchError);
});
test("ACH: every return reason has a name and a time limit", () => {
  for (const r of RETURN_REASONS) assert.ok(r.name && /^R\d\d$/.test(r.code));
  assert.equal(RETURN_REASONS.find((r) => r.code === "R10")!.days, 60);
});

test("ACH: a zero amount, an unknown addenda kind and a missing return note mark only that entry", () => {
  const base = file([one, { ...one, trace: "091000020000002" }]);
  const lines = base.trimEnd().split("\n"); let k = 0;
  for (let i = 0; i < lines.length; i++) if (lines[i]!.startsWith("6")) { k++; if (k === 2) lines[i] = lines[i]!.slice(0, 29) + "0000000000" + lines[i]!.slice(39); }
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]!; if (l === "9".repeat(94)) continue;
    if (l.startsWith("8")) lines[i] = l.slice(0, 32) + String(Number(l.slice(32, 44)) - 123_456).padStart(12, "0") + l.slice(44);
    else if (l.startsWith("9")) lines[i] = l.slice(0, 43) + String(Number(l.slice(43, 55)) - 123_456).padStart(12, "0") + l.slice(55);
  }
  const z = readAch(lines.join("\n") + "\n").batches[0]!.entries;
  assert.equal(z[0]!.bad, undefined); assert.match(z[1]!.bad!, /zero/);
  const withNote = file([{ ...one, notes: ["note"] }, { ...one, trace: "091000020000002" }]);
  const note = withNote.trimEnd().split("\n"); const at = note.findIndex((l) => l.startsWith("705"));
  note[at] = "702" + note[at]!.slice(3);
  const a = readAch(note.join("\n") + "\n").batches[0]!.entries;
  assert.match(a[0]!.bad!, /addenda/); assert.equal(a[1]!.bad, undefined);
  const ret = file([one, { ...one, trace: "091000020000002" }]).trimEnd().split("\n");
  let j = 0;
  for (let i = 0; i < ret.length; i++) if (ret[i]!.startsWith("6")) { j++; if (j === 1) ret[i] = ret[i]!.slice(0, 1) + "21" + ret[i]!.slice(3); }
  const r = readAch(ret.join("\n") + "\n").batches[0]!.entries;
  assert.match(r[0]!.bad!, /return/); assert.equal(r[1]!.bad, undefined);
});
