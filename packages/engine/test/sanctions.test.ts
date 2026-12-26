import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { jaroWinkler, NameMatcher, normalizeName, parseSdnCsv, scoreName, sdnCsvLine } from "../src/index.ts";

test("a name has a normal form: no case, no accents, words sorted, small words dropped", () => {
  assert.equal(normalizeName("  José  de la CRUZ "), "cruz jose");
  assert.equal(normalizeName("CRUZ, Jose"), "cruz jose");
  assert.equal(normalizeName("John Smith Jr."), "john smith");
  assert.equal(normalizeName("Al"), "al");
  assert.equal(normalizeName("The Doe"), "doe");
});

test("Jaro-Winkler matches the well-known examples", () => {
  assert.ok(Math.abs(jaroWinkler("martha", "marhta") - 0.961111) < 1e-5);
  assert.ok(Math.abs(jaroWinkler("dwayne", "duane") - 0.84) < 1e-5);
  assert.ok(Math.abs(jaroWinkler("dixon", "dicksonx") - 0.813333) < 1e-5);
  assert.equal(jaroWinkler("same", "same"), 1);
  assert.equal(jaroWinkler("abc", "xyz"), 0);
});

test("name scores: equal normal forms are 1, a small spelling change is high, other names are low", () => {
  assert.equal(scoreName("Smith, John", "John Smith"), 1);
  assert.equal(scoreName("José de la Cruz", "Cruz Jose"), 1);
  assert.ok(scoreName("Viktor Sorokov", "Viktor Sorokin") > 0.9);
  assert.ok(scoreName("Jon Smith", "John Smith") > 0.9);
  assert.ok(scoreName("John Smith", "Mary Jones") < 0.8);
  assert.ok(scoreName("Ada Farrow", "Vasil Haddad") < 0.7);
});

test("OFAC sdn.csv: 12 columns, quotes, commas, doubled quotes and -0- for none", () => {
  const csv = '7,"DOE, JOHN ""JACK""",individual,"SDGT",-0-,-0-,-0-,-0-,-0-,-0-,-0-,"A note, with a comma"\r\n8,"ACME, INC.",-0-,"CUBA",-0-,-0-,-0-,-0-,-0-,-0-,-0-,-0-\r\n';
  const e = parseSdnCsv(csv);
  assert.equal(e.length, 2);
  assert.equal(e[0]!.entNum, "7"); assert.equal(e[0]!.name, 'DOE, JOHN "JACK"'); assert.equal(e[0]!.type, "individual"); assert.equal(e[0]!.program, "SDGT"); assert.equal(e[0]!.remarks, "A note, with a comma");
  assert.equal(e[1]!.name, "ACME, INC."); assert.equal(e[1]!.type, "");
  const line = sdnCsvLine(e[0]!);
  assert.equal(parseSdnCsv(line + "\r\n")[0]!.name, 'DOE, JOHN "JACK"');
});

test("a middle name does not hide a listed name, and a common first name does not match alone", () => {
  assert.equal(scoreName("Sela Marie Corvane", "Sela Corvane"), 1);
  assert.ok(scoreName("Abdul Rahman Karimi", "Abdulrahman Karimi") >= 0.88);
  const entries = parseSdnCsv(readFileSync(new URL("../../../data/pretend-sanctions.csv", import.meta.url), "utf8"));
  const m = new NameMatcher(entries);
  assert.equal(m.best("Viktor Aleksandrovich Sorokin", 0.88)!.entry.name, "Viktor Sorokin");
  assert.equal(m.best("Viktor Ivan Petrovich Sorokin", 0.88)!.entry.name, "Viktor Sorokin");
  const sela = new NameMatcher([{ entNum: "1", name: "Sela Corvane", type: "", program: "", title: "", callSign: "", vesselType: "", tonnage: "", grt: "", vesselFlag: "", vesselOwner: "", remarks: "" }]);
  assert.equal(sela.best("Sela Marie Corvane", 0.92)!.entry.name, "Sela Corvane");
  const abdul = new NameMatcher([{ entNum: "1", name: "Abdulrahman Karimi", type: "", program: "", title: "", callSign: "", vesselType: "", tonnage: "", grt: "", vesselFlag: "", vesselOwner: "", remarks: "" }]);
  assert.equal(abdul.best("Abdul Rahman Karimi", 0.88)!.entry.name, "Abdulrahman Karimi");
});

test("the made-up list has 200 names and does not match normal practice names by accident", () => {
  const entries = parseSdnCsv(readFileSync(new URL("../../../data/pretend-sanctions.csv", import.meta.url), "utf8"));
  assert.equal(entries.length, 200);
  assert.ok(entries.every((e) => e.remarks.startsWith("Made-up")));
  const m = new NameMatcher(entries);
  const FIRST = ["Ada", "Ben", "Carla", "Dev", "Elena", "Farid", "Grace", "Hugo", "Imani", "Jonas", "Kira", "Leo", "Mina", "Noel", "Opal", "Pablo", "Quinn", "Rosa", "Sam", "Tess", "Uma", "Victor", "Wren", "Yusuf", "Zoe"];
  const LAST = ["Abernethy", "Bolanos", "Castellan", "Dunmore", "Eastwick", "Farrow", "Greenlee", "Hathorne", "Iverley", "Jessup", "Kowalke", "Lindqvist", "Marchetti", "Norcross", "Okonjo", "Pellworth", "Quintero", "Rademaker", "Silvanus", "Tremblay", "Underhay", "Vasquell", "Wetherly", "Yarrow", "Zelinka"];
  let hits = 0;
  for (const a of FIRST) for (const b of LAST) { const r = m.best(`${a} ${b}`, 0.88); if (r) hits++; assert.equal(r, null, `${a} ${b}`); }
  const practice = ["Viktor Sorokov", "Amara Ceballoz", "Kestrel Dune Shipping", "Miroslav Zelenko", "Tobin Marsh", "Sela Corvane", "Sable Hartley Cash Services"];
  const practiceLeft = practice.map((n) => [n, m.best(n, 0.88)?.entry.name ?? null] as const);
  assert.equal(hits, 0);
  assert.deepEqual(practiceLeft, [["Viktor Sorokov", "Viktor Sorokin"], ["Amara Ceballoz", "Amara Ceballos"], ["Kestrel Dune Shipping", "Kestrel Dunes Shipping"], ["Miroslav Zelenko", null], ["Tobin Marsh", null], ["Sela Corvane", null], ["Sable Hartley Cash Services", null]]);
  assert.equal(m.best("Viktor Sorokov", 0.88)!.entry.name, "Viktor Sorokin");
  assert.equal(m.best("Amara Ceballoz", 0.88)!.entry.name, "Amara Ceballos");
  assert.equal(m.best("Kestrel Dune Shipping", 0.88)!.entry.name, "Kestrel Dunes Shipping");
  assert.equal(m.best("Miroslav Zelenko", 0.88), null);
});
