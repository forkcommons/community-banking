// A credit line gets the same care as a loan: people, protection, a yes within limits, insider rules, a "no" letter, the home line papers and flood.
import assert from "node:assert/strict";
import { test } from "node:test";
import { addMonths } from "@cb/engine";
import { many, one } from "../src/db.ts";
import type { Bank } from "../src/db.ts";
import { floodZone } from "../src/areas/origination/math.ts";
import { act, answer, bank, clean, customer, dayOf, ok, open, refused, until } from "./helpers.ts";
import { SAME, spanishLetters, wrong } from "./spanish.ts";

const FLOOD = ((): string => { for (let i = 1; ; i++) if (floodZone(`House at ${i} Willow Bank`) === "AE") return `House at ${i} Willow Bank`; })();
const index = async (b: Bank): Promise<string> => {
  const i = (await ok<{ index: string }>(b, "lender", "index.add", { name: "Home rate", source: "Made up" })).index;
  await ok(b, "office", "index.value", { index: i, day: await dayOf(b), value: "6" });
  return i;
};
const letter = async (b: Bank, about: string, kind: string): Promise<{ id: number; title: string; body: string; sent: string | null }> => (await one<{ id: number; title: string; body: string; sent: string | null }>(b.pool, "select id, title, body, sent from letter where about = $1 and kind = $2 order by id desc limit 1", [about, kind]))!;
const give = async (b: Bank, about: string, kind: string): Promise<unknown> => ok(b, "lender", "papers.give", { letter: (await letter(b, about, kind)).id, way: "window" });
const ask = async (b: Bank, who: string, more: object): Promise<string> => (await ok<{ line: string }>(b, "lender", "line.ask", { customer: who, purpose: "Repairs", months: 120, ...more })).line;

test("a home equity line: ask, people, house, flood, numbers, yes, sign, wait, draw", async () => {
  const b = await bank("lineopen_home", "bank", "2026-10-05");
  try {
    const who = await customer(b, "Hana Holm", "person", { taxId: "900111222", born: "1980-01-02" }), mate = await customer(b, "Ola Holm", "person", { taxId: "900333444" });
    const acct = await open(b, who, "checking", 100_000), idx = await index(b);
    const R = await ask(b, who, { kind: "home", limit: 5_000_000, index: idx, margin: "0.5", maxRate: "12" });
    assert.match((await letter(b, R, "line-application")).body, /lose your home/);
    assert.ok((await one<{ score: number }>(b.pool, "select score from app_file where loan = $1", [R]))!.score >= 540, "the pretend report of the borrower");
    await ok(b, "lender", "app.party.add", { loan: R, customer: mate, role: "co", share: 50 });
    assert.ok((await one<{ score: number }>(b.pool, "select score from app_party where loan = $1", [R]))!.score >= 540, "and of the co-borrower");
    await refused(b, "lender", "app.party.add", { loan: R, customer: mate, role: "co", share: 50 }, /already/);
    const col = (await ok<{ collateral: number; floodZone: string }>(b, "lender", "col.add", { loan: R, kind: "house", what: FLOOD, value: 30_000_000, valuedBy: "Pretend Appraisers", claimNo: "DT-1", insuredBy: "Pretend Mutual", insuredUntil: addMonths("2026-10-05", 12), insured: 1_000_000, building: 20_000_000 }));
    assert.equal(col.floodZone, "AE");
    await ok(b, "lender", "line.numbers", { line: R, income: 900_000, debts: 40_000, propertyValue: 30_000_000 });
    await refused(b, "teller", "line.draw", { line: R, amount: 100, to: acct }, /not open/);
    await ok(b, "boss", "line.decide", { line: R, yes: true });
    assert.match((await letter(b, R, "line-opening")).body, /periodic rate/);
    assert.match((await letter(b, R, "line-agreement")).body, /Ola Holm/);
    // Nothing goes out before the agreement is signed, the right to cancel is over and the flood rules are met.
    await refused(b, "teller", "line.draw", { line: R, amount: 100_000, to: acct }, /not signed/);
    await refused(b, "lender", "papers.sign", { loan: R }, /costs of the line first/);
    await give(b, R, "line-application");
    await give(b, R, "line-opening");
    await ok(b, "lender", "papers.sign", { loan: R });
    await refused(b, "teller", "line.draw", { line: R, amount: 100_000, to: acct }, /notice of the right to cancel/);
    await give(b, R, "right-to-cancel");
    await refused(b, "teller", "line.draw", { line: R, amount: 100_000, to: acct }, /still cancel until the end of 2026-10-08/);
    await until(b, "2026-10-09");
    await refused(b, "teller", "line.draw", { line: R, amount: 100_000, to: acct }, /flood notice/);
    await give(b, `col-${col.collateral}`, "flood-notice");
    await refused(b, "teller", "line.draw", { line: R, amount: 100_000, to: acct }, /flood notice/);
    await until(b, "2026-10-13");
    await refused(b, "teller", "line.draw", { line: R, amount: 100_000, to: acct }, /flood insurance of at least \$50,000/);
    await ok(b, "lender", "col.insure", { collateral: col.collateral, by: "Pretend Mutual", until: "2027-10-05", amount: 5_000_000 });
    await ok(b, "teller", "line.draw", { line: R, amount: 100_000, to: acct });
    // The house cannot be released while the line is open.
    await refused(b, "lender", "col.release", { collateral: col.collateral }, /not paid off/);
    // A higher limit needs more insurance, and a new time to cancel before the money above the old limit goes out.
    await refused(b, "lender", "line.limit", { line: R, limit: 6_000_000 }, /flood insurance/);
    await ok(b, "lender", "col.insure", { collateral: col.collateral, by: "Pretend Mutual", until: "2027-10-05", amount: 6_000_000 });
    await ok(b, "lender", "line.limit", { line: R, limit: 6_000_000 });
    await ok(b, "teller", "line.draw", { line: R, amount: 100_000, to: acct });
    await refused(b, "teller", "line.draw", { line: R, amount: 4_900_000, to: acct }, /notice of the right to cancel/);
    await give(b, R, "right-to-cancel");
    await refused(b, "teller", "line.draw", { line: R, amount: 4_900_000, to: acct }, /higher limit until the end of/);
    await until(b, "2026-10-19");
    await ok(b, "teller", "line.draw", { line: R, amount: 4_900_000, to: acct });
    await refused(b, "lender", "line.cancel", { line: R, why: "Changed my mind" }, /Money was taken/);
    await clean(b);
  } finally { await b.pool.end(); }
});

test("a home line can be canceled in time, needs its house, and a business line can be protected by business things", async () => {
  const b = await bank("lineopen_cancel", "bank", "2026-10-05");
  try {
    const who = await customer(b, "Cal Cancel", "person", { taxId: "900555666" }), idx = await index(b), acct = await open(b, who, "checking", 100_000);
    const R = await ask(b, who, { kind: "home", limit: 1_000_000, index: idx, maxRate: "12" });
    await ok(b, "boss", "line.decide", { line: R, yes: true });
    await refused(b, "teller", "line.draw", { line: R, amount: 100, to: acct }, /house on file/);
    await ok(b, "lender", "line.cancel", { line: R, why: "Wrote us a letter" });
    assert.equal((await one<{ status: string }>(b.pool, "select status from credit_line where id = $1", [R]))!.status, "closed");
    const shop = await customer(b, "Cal Works", "business"), L = await ask(b, shop, { kind: "business", limit: 1_000_000, rate: "8", months: 12 });
    await ok(b, "lender", "col.add", { loan: L, kind: "machine", what: "Press", value: 2_000_000, valuedBy: "Pretend Appraisers", claimNo: "UCC-9" });
    await ok(b, "boss", "line.decide", { line: L, yes: true });
    assert.ok((await one<{ claim_until: string }>(b.pool, "select claim_until from collateral where kind = 'machine'"))!.claim_until);
    await clean(b);
  } finally { await b.pool.end(); }
});

test("a yes to a line has the same limits as a yes to a loan, and an insider line needs the board and equal terms", async () => {
  const b = await bank("lineopen_limits", "bank", "2026-10-05", [], 10_000_000_000);
  try {
    const big = await customer(b, "Big Works", "business"), R = await ask(b, big, { kind: "business", limit: 350_000_000, rate: "8", months: 24 });
    await refused(b, "boss", "line.decide", { line: R, yes: true }, /above your limit/);
    const mid = await ask(b, await customer(b, "Mid Works", "business"), { kind: "business", limit: 250_000_000, rate: "8", months: 24 });
    await refused(b, "boss", "line.decide", { line: mid, yes: true }, /board/);
    await ok(b, "board", "board.yes", { about: mid });
    await ok(b, "boss", "line.decide", { line: mid, yes: true });
    // A higher limit is new lending: the same votes, for the new amount.
    const waits = await act(b, "lender", "line.limit", { line: mid, limit: 280_000_000 });
    assert.equal(waits.status, "waiting");
    const no = await answer(b, "boss2", waits.key);
    assert.match(no.error ?? "", /board did not say yes/);
    await ok(b, "board", "board.yes", { about: `${mid} limit 280000000` });
    await ok(b, "lender", "line.limit", { line: mid, limit: 280_000_000 });

    // Others pay a late charge of $25 at 8 percent. The insider's line may not be cheaper in any of them.
    const i = await customer(b, "Ines Insider", "person", { insider: true });
    const other = await ask(b, await customer(b, "Ordinary Olga"), { kind: "business", limit: 100_000, rate: "8", months: 24 });
    await ok(b, "boss", "line.decide", { line: other, yes: true });
    const cheap = await ask(b, i, { kind: "business", limit: 1_000_000, rate: "8", months: 24, lateFee: 500 });
    await refused(b, "boss", "line.decide", { line: cheap, yes: true }, /late charge/);
    const ok1 = await ask(b, i, { kind: "business", limit: 80_000_000, rate: "8", months: 24 });
    await refused(b, "boss", "line.decide", { line: ok1, yes: true }, /insider and owes more.*board/);
    await ok(b, "board", "board.yes", { about: ok1 });
    await ok(b, "boss", "line.decide", { line: ok1, yes: true });
    // The same test for a loan: no lower fee and no lower late charge than others pay.
    const peer = (await ok<{ loan: string }>(b, "lender", "loan.ask", { customer: await customer(b, "Fee Frida"), purpose: "Car", amount: 1_000_000, rate: "8", count: 24, dueDay: 5, fee: 10_000 })).loan;
    await ok(b, "boss", "loan.decide", { loan: peer, yes: true });
    const free = (await ok<{ loan: string }>(b, "lender", "loan.ask", { customer: i, purpose: "Car", amount: 500_000, rate: "8", count: 24, dueDay: 5 })).loan;
    await refused(b, "boss", "loan.decide", { loan: free, yes: true }, /fee/);
    await clean(b);
  } finally { await b.pool.end(); }
});

test("a no to a line: reasons, the letter in the customer's language, the kept copy and the clock", async () => {
  const b = await bank("lineopen_no", "bank", "2026-10-05");
  try {
    const who = await customer(b, "Noa Nunez", "person", { taxId: "900777888", address: "3 River Road, Vista Verde" });
    await b.pool.query("insert into letter_pref (customer, language) values ($1, 'es')", [who]);
    const R = await ask(b, who, { kind: "business", purpose: "Stock", limit: 2_000_000, rate: "8", months: 24 });
    assert.deepEqual(await many(b.pool, "select due from task where about = $1", [`file-${R}`]), [{ due: "2026-11-04" }]);
    await refused(b, "boss", "line.decide", { line: R, yes: false }, /why/);
    await ok(b, "boss", "line.decide", { line: R, yes: false, why: "Short history", reasons: ["history-short", "debts-high"] });
    const l = await letter(b, R, "no-letter");
    assert.match(l.body, /línea de crédito/);
    assert.match(l.body, /Equal Credit Opportunity Act/);
    assert.equal((await one<{ keep_until: string }>(b.pool, "select keep_until from document where about = $1", [R]))!.keep_until, addMonths("2026-10-05", 25));
    assert.deepEqual(await many(b.pool, "select about from task where done is null and about like '%' || $1 order by 1", [R]), [{ about: `send-${R}` }]);
    for (const p of (await spanishLetters(b.pool))) assert.deepEqual(wrong(p, "--- In English ---", SAME), []);
    await give(b, R, "no-letter");
    assert.deepEqual(await many(b.pool, "select about from task where done is null and about like '%' || $1", [R]), []);
    await clean(b);
  } finally { await b.pool.end(); }
});

test("the home line letters are in Spanish for a customer who chose Spanish", async () => {
  const b = await bank("lineopen_es", "bank", "2026-10-05");
  try {
    const who = await customer(b, "Eva Espinosa", "person", { taxId: "900999111", address: "3 River Road, Vista Verde" });
    await b.pool.query("insert into letter_pref (customer, language) values ($1, 'es')", [who]);
    const R = await ask(b, who, { kind: "home", limit: 1_000_000, index: await index(b), maxRate: "12", purpose: "Roof" });
    await ok(b, "boss", "line.decide", { line: R, yes: true });
    await give(b, R, "line-opening");
    await ok(b, "lender", "papers.sign", { loan: R });
    const all = await spanishLetters(b.pool);
    assert.deepEqual(all.map((p) => p.kind).sort(), ["line-agreement", "line-application", "line-opening", "right-to-cancel"]);
    for (const p of all) assert.deepEqual(wrong(p, "--- In English ---", [...SAME, "Test lineopen_es"]), []);
  } finally { await b.pool.end(); }
});
