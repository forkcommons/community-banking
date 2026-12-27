// A credit line gets the same care as a loan: people, protection, a yes within limits, insider rules, a "no" letter, the home line papers and flood.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { addMonths } from "@cb/engine";
import { NO_SLIP_KINDS, ONE_PERSON_KINDS, SLIP_KINDS } from "../src/areas/customers.ts";
import { many, one } from "../src/db.ts";
import type { Bank } from "../src/db.ts";
import { hmdaLine, hmdaRows, hmdaSetup } from "../src/areas/origination/hmda.ts";
import { floodZone } from "../src/areas/origination/math.ts";
import { PRIME_SOURCE_ES } from "../src/areas/plans/prime.ts";
import { act, answer, bank, clean, customer, dayOf, ok, open, refused, until, papersDone } from "./helpers.ts";
import { SAME, spanishLetters, wrong } from "./spanish.ts";

const FLOOD = ((): string => { for (let i = 1; ; i++) if (floodZone(`House at ${i} Willow Bank`) === "AE") return `House at ${i} Willow Bank`; })();
const index = async (b: Bank): Promise<string> => {
  const i = (await ok<{ index: string }>(b, "lender", "index.add", { name: "Home rate", source: "Made up" })).index;
  await ok(b, "office", "index.value", { index: i, day: await dayOf(b), value: "6" });
  return i;
};
const letter = async (b: Bank, about: string, kind: string): Promise<{ id: number; title: string; body: string; sent: string | null }> => (await one<{ id: number; title: string; body: string; sent: string | null }>(b.pool, "select id, title, body, sent from letter where about = $1 and kind = $2 order by id desc limit 1", [about, kind]))!;
/** Gives every paper of a kind that still waits, so both copies of each owner's notice. */
const give = async (b: Bank, about: string, kind: string): Promise<void> => { for (const l of await many<{ id: number }>(b.pool, "select id from letter where about = $1 and kind = $2 and sent is null order by id", [about, kind])) await ok(b, "lender", "papers.give", { letter: l.id, way: "window" }); };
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
    await refused(b, "lender", "papers.sign", { loan: R }, /application papers/);
    await give(b, R, "line-application");
    await refused(b, "lender", "papers.sign", { loan: R }, /costs of the line first/);
    await give(b, R, "line-opening");
    await ok(b, "lender", "papers.sign", { loan: R, signers: [who, mate] });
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
    await papersDone(b, R); await ok(b, "teller", "line.draw", { line: R, amount: 100_000, to: acct });
    // The house cannot be released while the line is open.
    await refused(b, "lender", "col.release", { collateral: col.collateral }, /not paid off/);
    // A higher limit needs more insurance, and a new time to cancel before the money above the old limit goes out.
    await refused(b, "lender", "line.limit", { line: R, limit: 6_000_000 }, /flood insurance/);
    await ok(b, "lender", "col.insure", { collateral: col.collateral, by: "Pretend Mutual", until: "2027-10-05", amount: 6_000_000 });
    await ok(b, "lender", "line.limit", { line: R, limit: 6_000_000 });
    await papersDone(b, R); await ok(b, "teller", "line.draw", { line: R, amount: 100_000, to: acct });
    await refused(b, "teller", "line.draw", { line: R, amount: 4_900_000, to: acct }, /notice of the right to cancel/);
    await give(b, R, "right-to-cancel");
    await refused(b, "teller", "line.draw", { line: R, amount: 4_900_000, to: acct }, /higher limit until the end of/);
    await until(b, "2026-10-19");
    await papersDone(b, R); await ok(b, "teller", "line.draw", { line: R, amount: 4_900_000, to: acct });
    await refused(b, "lender", "line.cancel", { line: R, why: "Changed my mind" }, /time to cancel has ended/);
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
    await ok(b, "boss", "line.decide", { line: L, yes: true }); await papersDone(b, L);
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
    await ok(b, "boss", "line.decide", { line: mid, yes: true }); await papersDone(b, mid);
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
    await give(b, R, "line-application");
    await give(b, R, "line-opening");
    await ok(b, "lender", "papers.sign", { loan: R });
    const all = await spanishLetters(b.pool);
    assert.deepEqual(all.map((p) => p.kind).sort(), ["line-agreement", "line-application", "line-opening", "right-to-cancel", "right-to-cancel"]);
    for (const p of all) assert.deepEqual(wrong(p, "--- In English ---", [...SAME, "Test lineopen_es", PRIME_SOURCE_ES, "Home rate", "Made up", "MPRIME"]), []);
    for (const l of await many<{ title: string; body: string }>(b.pool, "select title, body from letter")) assert.doesNotMatch(`${l.title}\n${l.body}`, BROKEN);
  } finally { await b.pool.end(); }
});

/** UTF-8 letters that were read as another character set: "lÃ­nea" for "línea". */
const BROKEN = /Ã[\u0080-\u00bf\u0192\u02c6\u02dc\u0152\u0153\u0160\u0161\u017d\u017e\u0178\u2013-\u203a\u20ac\u2122]|â€[^/]/;

test("no source file holds broken letters", () => {
  const bad: string[] = [], walk = (dir: string): void => {
    for (const f of readdirSync(dir, { withFileTypes: true })) {
      if (f.isDirectory()) walk(join(dir, f.name));
      else if (/\.(ts|tsx|sql|css|html|json)$/.test(f.name) && BROKEN.test(readFileSync(join(dir, f.name), "utf8"))) bad.push(f.name);
    }
  };
  for (const dir of ["../src", "../../web/src", "../../../packages/engine/src"]) walk(join(import.meta.dirname, dir));
  assert.deepEqual(bad, []);
});

const house = (what: string): object => ({ kind: "house", what, value: 30_000_000, valuedBy: "Pretend Appraisers", claimNo: "DT-5", insuredBy: "Pretend Mutual", insuredUntil: "2027-10-05", insured: 20_000_000, building: 20_000_000 });
const DRY = ((): string => { for (let i = 1; ; i++) if (floodZone(`House at ${i} Dry Hill`) !== "AE") return `House at ${i} Dry Hill`; })();
const status = async (b: Bank, line: string): Promise<{ status: string; limit: number }> => (await one<{ status: string; limit: number }>(b.pool, "select status, (state->>'limit')::bigint \"limit\" from credit_line where id = $1", [line]))!;
const signed = async (b: Bank, line: string): Promise<void> => {
  await give(b, line, "line-application"); await give(b, line, "line-opening");
  const signers = (await many<{ customer: string }>(b.pool, "select customer from credit_line where id = $1 union select customer from app_party where loan = $1", [line])).map((x) => x.customer);
  await ok(b, "lender", "papers.sign", { loan: line, signers });
};

test("a higher limit waits for the signature, has its own time and can be canceled alone; a house added later has its own time", async () => {
  const b = await bank("lineopen_right", "bank", "2026-10-05");
  try {
    const who = await customer(b, "Rita Raise", "person", { taxId: "900121212" }), acct = await open(b, who, "checking", 100_000);
    const R = await ask(b, who, { kind: "home", limit: 1_000_000, index: await index(b), maxRate: "12" });
    const paper = (await letter(b, R, "line-application")).body;
    for (const part of [/index "Home rate"/, /Source of information about the index: Made up/, /2012: index 3\.25%/, /2026: index 6\.75%/, /At the highest rate, the smallest monthly payment/, /earliest the highest rate can apply is 2026-11-01/, /applications made by 2026-12-04/, /no limit on how much the rate can change in a year/]) assert.match(paper, part);
    await ok(b, "boss", "line.decide", { line: R, yes: true });
    await refused(b, "lender", "line.limit", { line: R, limit: 2_000_000 }, /signed agreement/);
    // Signed with no house on file: the house that comes later is a new claim with its own notice and three days.
    await signed(b, R);
    await give(b, R, "right-to-cancel");
    await until(b, "2026-10-09");
    const col = (await ok<{ collateral: number }>(b, "lender", "col.add", { loan: R, ...house(DRY) })).collateral;
    await refused(b, "teller", "line.draw", { line: R, amount: 100_000, to: acct }, /notice of the right to cancel/);
    await give(b, R, "right-to-cancel");
    await refused(b, "teller", "line.draw", { line: R, amount: 100_000, to: acct }, /new claim on the home until the end of 2026-10-14/);
    await until(b, "2026-10-15");
    await papersDone(b, R); await ok(b, "teller", "line.draw", { line: R, amount: 100_000, to: acct });
    // The borrower cancels only the higher limit: it goes back, with no reason of ours.
    await ok(b, "lender", "line.limit", { line: R, limit: 2_000_000 });
    await refused(b, "teller", "line.draw", { line: R, amount: 1_500_000, to: acct }, /notice of the right to cancel/);
    await ok(b, "lender", "line.cancel", { line: R, why: "Not the higher one" });
    assert.deepEqual(await status(b, R), { status: "open", limit: 1_000_000 });
    await papersDone(b, R); await ok(b, "teller", "line.draw", { line: R, amount: 100_000, to: acct });
    await refused(b, "lender", "line.cancel", { line: R, why: "Late" }, /time to cancel has ended/);
    assert.ok(col > 0);
    await clean(b);
  } finally { await b.pool.end(); }
});

test("each owner of the home gets two copies of the notice, and one owner's cancel stops the line", async () => {
  const b = await bank("lineopen_owner", "bank", "2026-10-05");
  try {
    const who = await customer(b, "Bo Borrower", "person", { taxId: "900131313" }), own = await customer(b, "Olive Owner", "person", { taxId: "900141414" }), acct = await open(b, who, "checking", 100_000);
    const R = await ask(b, who, { kind: "home", limit: 1_000_000, index: await index(b), maxRate: "12" });
    await ok(b, "lender", "app.party.add", { loan: R, customer: own, role: "guarantor", share: 100 });
    await ok(b, "lender", "col.add", { loan: R, owner: own, ...house(DRY) });
    await ok(b, "boss", "line.decide", { line: R, yes: true });
    await signed(b, R);
    assert.deepEqual(await many(b.pool, "select customer, count(*)::int n from letter where about = $1 and kind = 'right-to-cancel' group by 1 order by 1", [R]), [who, own].sort().map((customer) => ({ customer, n: 2 })));
    for (const l of await many<{ id: number }>(b.pool, "select id from letter where about = $1 and kind = 'right-to-cancel' and customer = $2", [R, who])) await ok(b, "lender", "papers.give", { letter: l.id, way: "window" });
    await until(b, "2026-10-09");
    await refused(b, "teller", "line.draw", { line: R, amount: 100_000, to: acct }, /Olive Owner the notice/);
    await give(b, R, "right-to-cancel");
    await refused(b, "lender", "line.cancel", { line: R, why: "No", by: await customer(b, "Nobody Else") }, /borrower or an owner/);
    await ok(b, "lender", "line.cancel", { line: R, why: "The owner says no", by: own });
    assert.equal((await status(b, R)).status, "closed");
    assert.ok((await one<{ released: string | null }>(b.pool, "select released from collateral where owner = $1", [own]))!.released);
    await clean(b);
  } finally { await b.pool.end(); }
});

test("flood rules hold for every line with a building, a person's overdraft line takes no home, and co-borrowers of an open line are customers", async () => {
  const b = await bank("lineopen_flood", "bank", "2026-10-05");
  try {
    const shop = await customer(b, "Flood Works", "business"), acct = await open(b, shop, "checking", 100_000);
    const L = await ask(b, shop, { kind: "business", limit: 1_000_000, rate: "8", months: 12 });
    await ok(b, "lender", "col.add", { loan: L, ...house(FLOOD), insured: 100 });
    await ok(b, "boss", "line.decide", { line: L, yes: true }); await papersDone(b, L);
    await refused(b, "teller", "line.draw", { line: L, amount: 100_000, to: acct }, /flood/);
    await refused(b, "lender", "line.limit", { line: L, limit: 1_500_000 }, /flood/);
    const who = await customer(b, "Ora Draft", "person", { taxId: "900151515" }), chk = await open(b, who, "checking", 10_000);
    const O = await ask(b, who, { kind: "overdraft", limit: 100_000, rate: "14", months: 12, deposit: chk });
    await refused(b, "lender", "col.add", { loan: O, ...house(DRY) }, /overdraft line cannot be protected by a home/);
    const mate = await customer(b, "Mate Only");
    await ok(b, "lender", "app.party.add", { loan: O, customer: mate, role: "co", share: 50 });
    await ok(b, "boss", "line.decide", { line: O, yes: true });
    assert.equal((await one<{ is: boolean }>(b.pool, "select still_customer($1) \"is\"", [mate]))!.is, true);
    await clean(b);
  } finally { await b.pool.end(); }
});

test("what protects a line must be worth enough for everything it secures, and a held deposit must cover a higher limit", async () => {
  const b = await bank("lineopen_value", "bank", "2026-10-05");
  try {
    const who = await customer(b, "Val Value", "person", { taxId: "900161616" });
    const loanId = (await ok<{ loan: string }>(b, "lender", "loan.ask", { customer: who, purpose: "Car", amount: 900_000, rate: "8", count: 24, dueDay: 5 })).loan;
    const car = (await ok<{ collateral: number }>(b, "lender", "col.add", { loan: loanId, kind: "car", what: "A car", value: 1_000_000, valuedBy: "Pretend Appraisers", claimNo: "C-1" })).collateral;
    const L = await ask(b, who, { kind: "business", limit: 5_000_000, rate: "8", months: 24 });
    await ok(b, "lender", "col.pledge", { collateral: car, loan: L });
    await refused(b, "boss", "line.decide", { line: L, yes: true }, /too large for what protects it/);
    await ok(b, "boss", "line.decide", { line: L, yes: true, exception: "Long and good history" }); await papersDone(b, L);
    const acct = await open(b, who, "checking", 3_000_000), D = await ask(b, who, { kind: "business", limit: 1_000_000, rate: "8", months: 24 });
    await ok(b, "lender", "col.add", { loan: D, kind: "deposit", what: "Money held", value: 1_000_000, valuedBy: "Books", deposit: acct });
    await ok(b, "boss", "line.decide", { line: D, yes: true }); await papersDone(b, D);
    const waits = await act(b, "lender", "line.limit", { line: D, limit: 5_000_000 });
    assert.equal(waits.status, "refused");
    assert.match(waits.error ?? "", /hold on the deposit/);
    await clean(b);
  } finally { await b.pool.end(); }
});

test("co-borrowers and guarantors count for insider and own-money rules; an insider's board yes lasts 14 months; a rate change tests the rate", async () => {
  const b = await bank("lineopen_insider", "bank", "2026-10-05", [], 10_000_000_000);
  try {
    const big = await customer(b, "Plain Works", "business"), boardMember = await customer(b, "Gus Director", "person", { insider: true });
    const G = await ask(b, big, { kind: "business", limit: 60_000_000, rate: "8", months: 24 });
    await ok(b, "lender", "app.party.add", { loan: G, customer: boardMember, role: "guarantor", share: 100 });
    await refused(b, "boss", "line.decide", { line: G, yes: true, why: "Usual rate" }, /guarantees this.*board/);

    const staffer = await customer(b, "Sam Staff"), S = await ask(b, big, { kind: "business", limit: 100_000, rate: "8", months: 24 });
    await ok(b, "lender", "app.party.add", { loan: S, customer: staffer, role: "co", share: 50 });
    await b.pool.query("update staff set customer = $1 where id = 'boss'", [staffer]);
    await refused(b, "boss", "line.decide", { line: S, yes: true }, /your own money/);
    await b.pool.query("update staff set customer = null where id = 'boss'");

    const insider = await customer(b, "Ida Insider", "business", { insider: true }), acct = await open(b, insider, "checking", 100_000);
    const I = await ask(b, insider, { kind: "business", limit: 80_000_000, rate: "9", months: 24, lateFee: 2500 });
    await ok(b, "board", "board.yes", { about: I });
    await ok(b, "boss", "line.decide", { line: I, yes: true, why: "The usual rate here" });
    await papersDone(b, I); await ok(b, "teller", "line.draw", { line: I, amount: 100_000, to: acct });
    await b.pool.query("update board_yes set day = $2 where about = $1", [I, "2025-07-01"]);
    await refused(b, "teller", "line.draw", { line: I, amount: 100_000, to: acct }, /older than 14 months/);
    await ok(b, "board", "board.yes", { about: I });
    await papersDone(b, I); await ok(b, "teller", "line.draw", { line: I, amount: 100_000, to: acct });
    // Another borrower now pays a higher late charge. A new rate for the insider is tested on the rate, not on the late charge.
    const other = await ask(b, big, { kind: "business", limit: 100_000, rate: "8", months: 24, lateFee: 5000 });
    await ok(b, "boss", "line.decide", { line: other, yes: true });
    await ok(b, "lender", "line.rate", { line: I, rate: "9.5" });
    await clean(b);
  } finally { await b.pool.end(); }
});

/** The money in use on a line. */
const used = async (b: Bank, line: string): Promise<number> => (await one<{ n: number }>(b.pool, "select (state->>'principal')::bigint n from credit_line where id = $1", [line]))!.n;
test("the home loan file takes a line's co-borrower, answers, reasons of a no, and a cancel in time", async () => {
  const b = await bank("lineopen_hmda", "bank", "2026-10-05");
  try {
    const who = await customer(b, "Rita Report", "person", { taxId: "900111333", born: "1980-01-02" }), mate = await customer(b, "Sam Report", "person", { taxId: "900333555", born: "1975-03-04" });
    const idx = await index(b), more = { kind: "home", limit: 2_000_000, index: idx, margin: "0.5", maxRate: "12" };
    const said = { ethnicity: "not-hispanic", race: "white", sex: "female" };
    const house = async (R: string, n: number): Promise<void> => { await ok(b, "lender", "col.add", { loan: R, kind: "house", what: `House at ${n} Report Lane`, value: 30_000_000, valuedBy: "Pretend Appraisers", claimNo: `DT-${n}`, insuredBy: "Pretend Mutual", insuredUntil: "2027-10-05", insured: 30_000_000, building: 20_000_000 }); };
    const no = await ask(b, who, more);
    await refused(b, "lender", "line.answers", { line: no, ...said, marital: "married", co: { ...said, sex: "male" } }, /no co-borrower/);
    await ok(b, "lender", "app.party.add", { loan: no, customer: mate, role: "co", share: 50 });
    await ok(b, "lender", "line.answers", { line: no, ...said, marital: "married", co: { ...said, sex: "male" } });
    await ok(b, "boss", "line.decide", { line: no, yes: false, why: "Too many debts", reasons: ["debts-high"] });
    const yes = await ask(b, who, more);
    await house(yes, 2);
    await ok(b, "boss", "line.decide", { line: yes, yes: true });
    await ok(b, "lender", "line.cancel", { line: yes, why: "Changed my mind" });
    const rows = await hmdaRows(b.pool, await dayOf(b), true), setup = await hmdaSetup(b.pool, b), of = (id: string) => hmdaLine(rows.find((r) => r.id === id)!, setup);
    const denied = of(no).fields;
    assert.equal(of(no).action, "3");
    assert.equal(denied[67], "1", "the chosen reason, debts");
    assert.notEqual(denied[55], "9999", "there is a co-applicant");
    assert.equal(denied[51], "1", "their sex, as they said it");
    assert.equal(of(yes).action, "2", "canceled in time: approved but not accepted");
    await clean(b);
  } finally { await b.pool.end(); }
});

/** The kinds of entry that the source writes: in a note with a memo, or given to `into` and the night's `night`. */
function entryKinds(): Set<string> {
  const found = new Set<string>(), walk = (dir: string): void => {
    for (const f of readdirSync(dir, { withFileTypes: true })) {
      if (f.isDirectory()) { walk(join(dir, f.name)); continue; }
      if (!f.name.endsWith(".ts")) continue;
      const s = readFileSync(join(dir, f.name), "utf8");
      for (const m of s.matchAll(/\bkind: ([^{}\n]*?), memo\b/g)) for (const q of m[1]!.replace(/[=!]== "[^"]*"/g, "").matchAll(/"([a-z][a-z0-9-]*)"/g)) found.add(q[1]!);
      for (const m of s.matchAll(/\b(?:into|night)\(c, [^\n]*?, "([a-z]+(?:-[a-z]+)*)",/g)) found.add(m[1]!);
    }
  };
  walk(join(import.meta.dirname, "../src"));
  return found;
}
test("every kind of entry is sorted: a slip, never from a together account, or no slip", () => {
  const all = [...SLIP_KINDS, ...ONE_PERSON_KINDS, ...NO_SLIP_KINDS], kinds = entryKinds();
  assert.ok(kinds.size > 110, `the search finds the kinds (${kinds.size})`);
  assert.deepEqual([...kinds].filter((k) => !all.includes(k)).sort(), [], "sort each new kind in areas/customers.ts");
  assert.deepEqual(all.filter((k, i) => all.indexOf(k) !== i), [], "a kind is in one list only");
});

test("an account whose owners act together does not pay a line without their slip", async () => {
  const b = await bank("lineopen_slip", "bank", "2026-10-05");
  try {
    const who = await customer(b, "Tom Together", "person", { taxId: "900171717" }), mate = await customer(b, "Tia Together"), acct = await open(b, who, "checking", 300_000);
    await ok(b, "teller", "deposit.owner", { deposit: acct, customer: mate, role: "joint" });
    await ok(b, "teller", "account.rights", { deposit: acct, rights: "together" });
    const R = await ask(b, who, { kind: "business", limit: 1_000_000, rate: "8", months: 12 });
    await ok(b, "boss", "line.decide", { line: R, yes: true });
    await papersDone(b, R); await ok(b, "teller", "line.draw", { line: R, amount: 100_000, to: acct });
    await refused(b, "teller", "line.pay", { line: R, amount: 50_000, from: acct }, /act together/);
    await ok(b, "teller", "account.signed", { deposit: acct, amount: 50_000 });
    await ok(b, "teller", "line.pay", { line: R, amount: 50_000, from: acct });
    await clean(b);
  } finally { await b.pool.end(); }
});

test("a reported death stops draws; cash from a line has the daily limit and a second person", async () => {
  const b = await bank("lineopen_death", "bank", "2026-10-05");
  try {
    const who = await customer(b, "Dee Parted", "person", { taxId: "900181818" }), mate = await customer(b, "Live Mate"), acct = await open(b, who, "checking", 100_000);
    const R = await ask(b, who, { kind: "business", limit: 2_000_000, rate: "8", months: 12 }), J = await ask(b, mate, { kind: "business", limit: 100_000, rate: "8", months: 12 });
    await ok(b, "lender", "app.party.add", { loan: J, customer: who, role: "co", share: 50 });
    await ok(b, "boss", "line.decide", { line: R, yes: true });
    await ok(b, "boss", "line.decide", { line: J, yes: true }); await papersDone(b, J);
    // The teller limit is $5,000 a day, for cash from accounts and lines together.
    await ok(b, "teller", "cash.out", { deposit: acct, amount: 50_000 });
    await papersDone(b, R);
    const big = await act(b, "teller", "line.draw", { line: R, amount: 480_000, to: "cash" });
    assert.equal(big.status, "waiting");
    await answer(b, "boss", big.key);
    assert.equal((await one<{ n: number }>(b.pool, "select (state->>'principal')::bigint n from credit_line where id = $1", [R]))!.n, 480_000);
    await papersDone(b, R); await ok(b, "teller", "line.draw", { line: R, amount: 100_000, to: acct });
    await ok(b, "teller", "death.report", { customer: who, died: "2026-10-01" });
    await refused(b, "teller", "line.draw", { line: R, amount: 100, to: "cash" }, /has died/);
    await refused(b, "teller", "line.draw", { line: J, amount: 100, to: "cash" }, /has died/);
    await clean(b);
  } finally { await b.pool.end(); }
});

test("a canceled home line is not reported to the bureau, shows in the change list, and line papers are loan files", async () => {
  const b = await bank("lineopen_after", "bank", "2026-10-05");
  try {
    const who = await customer(b, "Carl Cancel", "person", { taxId: "900191919", address: "4 River Road, Vista Verde" });
    await open(b, who, "checking", 100_000);
    const R = await ask(b, who, { kind: "home", limit: 1_000_000, index: await index(b), maxRate: "12" });
    await ok(b, "boss", "line.decide", { line: R, yes: true });
    await ok(b, "lender", "line.cancel", { line: R, why: "Changed my mind" });
    assert.ok(await one(b.pool, "select 1 from change where id = $1 and field = 'status' and new = 'closed'", [R]), "the cancel is on the daily change list");
    const file = (await ok<{ file: number }>(b, "office", "bureau.make", {})).file;
    assert.equal((await one<{ content: string }>(b.pool, "select content from bureau_file where id = $1", [file]))!.content.includes(R), false);
    // A line that was refused: the letter's copy is a loan file, not an identity paper, and it keeps its own date.
    const N = await ask(b, who, { kind: "business", limit: 1_000_000, rate: "8", months: 12 });
    await ok(b, "boss", "line.decide", { line: N, yes: false, why: "Too new" });
    assert.equal((await one<{ is: boolean }>(b.pool, "select identity_paper($1, $2) \"is\"", [N, who]))!.is, false);
    // Loan files: the time of that kind, counted from the day the line was refused.
    const lineDate = (await one<{ d: string }>(b.pool, "select keep_date($1, $2, null, '2026-10-05')::text d", [N, who]))!.d;
    assert.equal(lineDate, (await one<{ d: string }>(b.pool, "select ((select decided from credit_line where id = $1) + make_interval(years => coalesce(years, 0), months => coalesce(months, 0)))::date::text d from house_keep where kind = 'Loan files'", [N]))!.d);
    const truth = (await one<{ d: string }>(b.pool, "select keep_date(null, $1, 'truth-in-lending', '2026-10-05')::text d", [who]))!.d;
    assert.equal((await one<{ d: string }>(b.pool, "select keep_date($1, $2, 'line-opening', '2026-10-05')::text d", [N, who]))!.d, truth);
    await clean(b);
  } finally { await b.pool.end(); }
});

test("a person's overdraft line gives nothing before the cost paper and the signed agreement, at the window or for a check", async () => {
  const b = await bank("lineopen_od", "bank", "2026-10-05");
  try {
    const who = await customer(b, "Olga Draft", "person", { taxId: "900202020" }), acct = await open(b, who, "checking", 10_000);
    await b.pool.query("insert into letter_pref (customer, language) values ($1, 'es')", [who]);
    const R = await ask(b, who, { kind: "overdraft", limit: 100_000, rate: "14", months: 24, deposit: acct });
    await ok(b, "boss", "line.decide", { line: R, yes: true });
    const paper = await letter(b, R, "line-opening"), agreement = await letter(b, R, "line-agreement");
    // The table of 12 CFR 1026.6(b)(2) and the statements below it.
    for (const fact of [/Annual Percentage Rate \(APR\) for Advances: 14\.00%|Tasa de Porcentaje Anual \(APR\) para Adelantos: 14\.00%/, /Paying Interest|Cómo se paga el interés/, /\$25\.00/, /daily balance|saldo diario/, /BILLING RIGHTS|DERECHOS DE FACTURACIÓN/, /\$50/]) assert.match(paper.body, fact);
    assert.match(agreement.body, /____/);
    const number = (await one<{ number: string }>(b.pool, "select number from deposit where id = $1", [acct]))!.number;
    const check = (day: string, n: string): Promise<{ paid: number }> => ok<{ paid: number }>(b, "office", "check.file", { content: `CHECKFILE 1 ${day}\n${n}|${number}|25000|Alder Bakery|${day}\n` });
    await refused(b, "teller", "line.draw", { line: R, amount: 5_000, to: acct }, /not signed/);
    await check("2026-10-05", "1001");
    assert.equal(await used(b, R), 0, "no night money from an unsigned line");
    await refused(b, "lender", "papers.sign", { loan: R }, /paper with the costs/);
    await give(b, R, "line-opening");
    await refused(b, "teller", "line.draw", { line: R, amount: 5_000, to: acct }, /not signed/);
    await ok(b, "lender", "papers.sign", { loan: R });
    await papersDone(b, R); await ok(b, "teller", "line.draw", { line: R, amount: 5_000, to: acct });
    await check("2026-10-05", "1002");
    assert.equal(await used(b, R), 15_000, "after the signing the night can use the line");
    await clean(b);
  } finally { await b.pool.end(); }
});

test("a business loan and a business line pay out only on the signed note or agreement, with no cost paper", async () => {
  const b = await bank("lineopen_biz", "bank", "2026-10-05");
  try {
    const shop = await customer(b, "Signed Shop", "business"), acct = await open(b, shop, "checking", 10_000);
    const L = (await ok<{ loan: string }>(b, "lender", "loan.ask", { customer: shop, purpose: "Ovens", amount: 1_000_000, rate: "7", count: 24, dueDay: 5 })).loan;
    await ok(b, "boss", "loan.decide", { loan: L, yes: true });
    const R = await ask(b, shop, { kind: "business", limit: 500_000, rate: "8", months: 12 });
    await ok(b, "boss", "line.decide", { line: R, yes: true });
    await refused(b, "lender", "loan.fund", { loan: L, to: acct }, /not signed/);
    await refused(b, "teller", "line.draw", { line: R, amount: 5_000, to: acct }, /not signed/);
    await refused(b, "lender", "line.limit", { line: R, limit: 600_000 }, /signed agreement/);
    assert.match((await letter(b, L, "note")).body, /PROMISSORY NOTE/);
    assert.match((await letter(b, R, "line-agreement")).body, /1026\.3\(a\)/);
    assert.equal((await one<{ n: number }>(b.pool, "select count(*)::int n from letter where about in ($1,$2) and kind in ('line-opening','truth-in-lending')", [L, R]))!.n, 0);
    await ok(b, "lender", "papers.sign", { loan: L });
    await ok(b, "lender", "papers.sign", { loan: R });
    await papersDone(b, L); await ok(b, "lender", "loan.fund", { loan: L, to: acct });
    await papersDone(b, R); await ok(b, "teller", "line.draw", { line: R, amount: 5_000, to: acct });
    await clean(b);
  } finally { await b.pool.end(); }
});

const signedRow = async (b: Bank, id: string): Promise<{ signed: string | null; signed_limit: number | null; signed_by: string[] | null }> => (await one<{ signed: string | null; signed_limit: number | null; signed_by: string[] | null }>(b.pool, "select signed, signed_limit, signed_by from app_file where loan = $1", [id]))!;

test("a higher limit needs a signed change of the agreement, and every borrower must sign by name", async () => {
  const b = await bank("lineopen_raise", "bank", "2026-10-05");
  try {
    const who = await customer(b, "Raise Works", "business"), mate = await customer(b, "Mara Mate", "person", { taxId: "900444001" }), acct = await open(b, who, "checking", 100_000);
    const R = await ask(b, who, { kind: "business", limit: 100_000, rate: "9", months: 24 });
    await ok(b, "lender", "app.party.add", { loan: R, customer: mate, role: "co", share: 50 });
    await ok(b, "boss", "line.decide", { line: R, yes: true });
    const first = (await letter(b, R, "line-agreement")).body;
    assert.match(first, /Borrower: Raise Works\. Signature/);
    assert.match(first, /Borrower: Mara Mate\. Signature/);
    assert.match(first, /after our own review of the line/);
    await refused(b, "lender", "papers.sign", { loan: R }, /Not all signed means not signed/);
    await refused(b, "lender", "papers.sign", { loan: R, signers: [who] }, /Mara Mate has not signed/);
    assert.equal((await signedRow(b, R)).signed, null);
    await refused(b, "teller", "line.draw", { line: R, amount: 100, to: acct }, /not signed/);
    await ok(b, "lender", "papers.sign", { loan: R, signers: [who, mate] });
    assert.deepEqual((await signedRow(b, R)).signed_by, [who, mate]);
    await ok(b, "teller", "line.draw", { line: R, amount: 50_000, to: acct });
    await ok(b, "lender", "line.limit", { line: R, limit: 1_000_000 });
    assert.match((await letter(b, R, "line-agreement")).body, /limit goes up from \$1,000\.00 to \$10,000\.00/);
    await refused(b, "teller", "line.draw", { line: R, amount: 60_000, to: acct }, /change is not signed yet/);
    await ok(b, "teller", "line.draw", { line: R, amount: 50_000, to: acct });
    await refused(b, "lender", "papers.sign", { loan: R, signers: [mate] }, /has not signed/);
    await ok(b, "lender", "papers.sign", { loan: R, signers: [who, mate] });
    await ok(b, "teller", "line.draw", { line: R, amount: 800_000, to: acct });
    await refused(b, "lender", "papers.sign", { loan: R, signers: [who, mate] }, /signed before/);
    await clean(b);
  } finally { await b.pool.end(); }
});

test("new terms and a moving rate need a new signature, and the note says the rate, the days and the fee", async () => {
  const b = await bank("lineopen_note", "bank", "2026-10-05");
  try {
    const who = await customer(b, "Note Works", "business"), acct = await open(b, who, "checking", 100_000);
    const ask1 = async (more: object): Promise<string> => (await ok<{ loan: string }>(b, "lender", "loan.ask", { customer: who, purpose: "Shop", amount: 500_000, rate: "6", count: 24, dueDay: 1, ...more })).loan;
    const L = await ask1({ basis: "actual/360", fee: 12_500 });
    await ok(b, "boss", "loan.decide", { loan: L, yes: true });
    const note = (await letter(b, L, "note")).body;
    assert.match(note, /fixed rate/);
    assert.match(note, /1\/360 of a year's interest/);
    assert.match(note, /A fee of \$125\.00 is taken/);
    await ok(b, "lender", "papers.sign", { loan: L });
    const idx = await index(b);
    await ok(b, "lender", "loan.float", { loan: L, index: idx, margin: "1", firstChange: addMonths(await dayOf(b), 12), every: 12, capLife: "5" });
    const moved = (await letter(b, L, "note")).body;
    assert.match(moved, /This rate moves/);
    assert.match(moved, /"Home rate" plus a margin of 1 points/);
    assert.equal((await signedRow(b, L)).signed, null);
    await refused(b, "lender", "loan.fund", { loan: L, to: acct }, /signed/);
    await ok(b, "lender", "papers.sign", { loan: L });
    await ok(b, "lender", "loan.fund", { loan: L, to: acct });

    const N = (await ok<{ newLoan: string }>(b, "lender", "help.terms", { loan: L, extendMonths: 12 })).newLoan;
    assert.equal((await signedRow(b, N)).signed, null, "the old signature is not copied");
    assert.match((await letter(b, N, "note")).body, new RegExp(`Loan ${N}`));
    await ok(b, "lender", "papers.sign", { loan: N });
    assert.ok((await signedRow(b, N)).signed);
    await clean(b);
  } finally { await b.pool.end(); }
});

test("a line opened before gets its papers by a command; the papers follow the bill; mailed papers wait; the practice words are right", async () => {
  const b = await bank("lineopen_old", "bank", "2026-10-05");
  try {
    const who = await customer(b, "Olga Old", "person", { taxId: "900444002", born: "1970-01-01" }), acct = await open(b, who, "checking", 100_000);
    const O = await ask(b, who, { kind: "overdraft", limit: 100_000, rate: "14", months: 24, drawMonths: 12, deposit: acct });
    await ok(b, "boss", "line.decide", { line: O, yes: true });
    const paper = (await letter(b, O, "line-opening")).body;
    assert.match(paper, /From 2027-10-\d\d on, no more money can be taken/);
    const last = Number(/the last payment is \$([\d,.]+)\./.exec(paper)![1]!.replaceAll(",", ""));
    assert.ok(last < 1_500, `paid down over the months left, not one large payment: ${last}`);
    assert.match((await letter(b, O, "line-agreement")).body, /Olga Old may take up to \$1,000\.00 .* and promises to pay/);
    // A line from before this paper: no agreement letter at all.
    await b.pool.query("update letter set kind = 'old-paper' where about = $1", [O]);
    await refused(b, "lender", "papers.sign", { loan: O }, /Make the papers of this line first/);
    await ok(b, "lender", "line.papers", { line: O });
    await refused(b, "lender", "line.papers", { line: O }, /made already/);
    await give(b, O, "line-opening");
    await ok(b, "lender", "papers.sign", { loan: O });
    await ok(b, "teller", "line.draw", { line: O, amount: 50_000, to: acct });

    const col = await customer(b, "Mail Holm", "person", { taxId: "900444003", born: "1970-01-01" }), idx = await index(b);
    const H = await ask(b, col, { kind: "home", limit: 2_000_000, index: idx, margin: "0.5", maxRate: "12" });
    await ok(b, "lender", "col.add", { loan: H, ...house(DRY) });
    await ok(b, "lender", "line.numbers", { line: H, income: 900_000, debts: 40_000, propertyValue: 30_000_000 });
    await ok(b, "boss", "line.decide", { line: H, yes: true });
    assert.match((await letter(b, H, "line-agreement")).body, /only for these reasons/);
    const app = await letter(b, H, "line-application");
    await ok(b, "lender", "papers.give", { letter: app.id, way: "mail" });
    await give(b, H, "line-opening");
    await refused(b, "lender", "papers.sign", { loan: H }, /were mailed/);
    await until(b, "2026-10-09");
    await ok(b, "lender", "papers.sign", { loan: H });
    await clean(b);
  } finally { await b.pool.end(); }
});

test("a higher rate on a person's overdraft line starts 45 days after the notice went out; a lower one starts at once", async () => {
  const b = await bank("lineopen_rate", "bank", "2026-10-05");
  try {
    const who = await customer(b, "Rita Rate", "person", { taxId: "900444004", born: "1970-01-01" }), acct = await open(b, who, "checking", 100_000);
    const O = await ask(b, who, { kind: "overdraft", limit: 100_000, rate: "14", months: 24, deposit: acct });
    await ok(b, "boss", "line.decide", { line: O, yes: true });
    await papersDone(b, O);
    const rate = async (): Promise<number> => Number((await one<{ rate: string }>(b.pool, "select state->>'rate' rate from credit_line where id = $1", [O]))!.rate);
    await ok(b, "lender", "line.rate", { line: O, rate: "18" });
    assert.equal(await rate(), 14);
    const notice = await letter(b, O, "line-rate-notice");
    assert.match(notice.body, /today: 14\.00% \| new: 18\.00%/);
    assert.match(notice.body, /45 days after/);
    await until(b, "2026-10-08");
    await ok(b, "office", "letter.send", { letter: notice.id, way: "mail" });
    await until(b, "2026-11-21");
    assert.equal(await rate(), 14, "44 days after it went out");
    await until(b, "2026-11-22");
    assert.equal(await rate(), 18);
    await ok(b, "lender", "line.rate", { line: O, rate: "12" });
    assert.equal(await rate(), 12);
    await clean(b);
  } finally { await b.pool.end(); }
});
