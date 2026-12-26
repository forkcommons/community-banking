import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import type { FastifyInstance } from "fastify";
import { addBusinessDays, addDays, addMonths, apr, replay, schedule } from "@cb/engine";
import { many, one } from "../src/db.ts";
import type { Bank } from "../src/db.ts";
import { sha256 } from "../src/secrets.ts";
import { buildServer } from "../src/server.ts";
import { firstDueFor } from "../src/loans.ts";
import { factorsFor, floodZone, militaryOf, scoreOf, specificDays } from "../src/areas/origination/math.ts";
import { fairGroups } from "../src/areas/origination/views.ts";
import { act, bank, bal, clean, customer, dayOf, loan, ok, open, refused, until } from "./helpers.ts";

let b: Bank, app: FastifyInstance, n = 0;
before(async () => { b = await bank("orig", "bank", "2026-10-05"); app = buildServer(new Map([["orig", b]]), { web: "/nowhere" }); });
after(async () => { await app.close(); await b.pool.end(); });

const taxFor = (want: (t: string) => boolean): string => { for (;;) { const t = `9${String(++n * 7919).padStart(8, "0")}`; if (want(t)) return t; } };
const person = async (name: string, want = (t: string): boolean => scoreOf(t) >= 700 && !militaryOf(t)): Promise<{ id: string; acct: string }> => {
  const id = await customer(b, name, "person", { taxId: taxFor(want), born: "1960-03-01" });
  return { id, acct: await open(b, id, "savings", 2_000_000) };
};
const ask = async (who: string, amount = 1_000_000, more: object = {}): Promise<string> => (await ok<{ loan: string }>(b, "lender", "loan.ask", { customer: who, purpose: "Car", amount, rate: "8", count: 36, dueDay: 1, ...more })).loan;
const numbers = (l: string, use = "personal", more: object = {}): Promise<{ score: number; missing: string[]; outside: string[]; dti: string | null; dscr: string | null; mapr: string }> =>
  ok(b, "lender", "app.numbers", { loan: l, use, income: 900_000, debts: 20_000, summary: "Fits.", papers: ["id", "income", "debts", ...(use.includes("home") ? ["appraisal"] : [])], ...more });
const yes = (l: string): Promise<unknown> => ok(b, "boss", "loan.decide", { loan: l, yes: true });
const letter = async (about: string, kind: string): Promise<{ id: number; body: string; sent: string | null }> => (await one<{ id: number; body: string; sent: string | null }>(b.pool, "select id, body, sent from letter where about = $1 and kind = $2 order by id desc limit 1", [about, kind]))!;
const give = async (about: string, kind: string): Promise<unknown> => ok(b, "lender", "papers.give", { letter: (await letter(about, kind)).id, way: "window" });
const task = async (about: string): Promise<{ due: string | null; done: string | null } | undefined> => one(b.pool, "select due, done from task where area = 'origination' and about = $1 order by id desc limit 1", [about]);
const later = async (days: number): Promise<void> => until(b, specificDays(await dayOf(b), days));
const setRule = (on: boolean): Promise<unknown> => ok(b, "admin", "app.require", { on });
const houseName = (flood: boolean): string => { let what = "Test House 1"; for (let i = 1; (floodZone(what) === "AE") !== flood; i++) what = `Test House ${i}`; return what; };
const letterCount = async (about: string, kind: string): Promise<number> => (await one<{ n: number }>(b.pool, "select count(*)::int n from letter where about = $1 and kind = $2", [about, kind]))!.n;
/** Pays out a home loan, giving a new Closing Disclosure and waiting when the terms changed. */
const fundHome = async (l: string, to: string): Promise<void> => {
  for (let i = 0; i < 6; i++) {
    const o = await act(b, "lender", "loan.fund", { loan: l, to });
    if (o.status === "done") return;
    if (o.status === "refused" && /Work out the cost papers again/.test(o.error ?? "")) {
      await ok(b, "lender", "papers.again", { loan: l });
      await give(l, "closing-disclosure");
      await until(b, specificDays(await dayOf(b), 3));
      continue;
    }
    if (o.status === "refused") {
      const m = /money can go out on (\d{4}-\d{2}-\d{2})/.exec(o.error ?? "");
      if (m) { await until(b, m[1]!); continue; }
    }
    assert.fail(`loan.fund: ${o.status} ${o.error}`);
  }
  assert.fail("loan.fund kept asking for new cost papers");
};
/** Pays out a loan, giving a new cost paper when the APR moved. */
const aprAt = (terms: { principal: number; rate: string; basis: "actual/365" | "actual/actual" | "actual/360" | "30/360"; count: number; dueDay: number; start: string; firstDue: string }, fee: number, day: string): number => {
  const t = { ...terms, start: day, firstDue: firstDueFor(day, terms.dueDay) };
  return Number(apr(t.principal - fee, day, schedule(t).rows.map((r) => ({ due: r.due, amount: r.principal + r.interest }))));
};
/** Moves the day in steps until the real APR has moved more than 1/8 point from the disclosed one. */
const moveUntilAprMoves = async (terms: Parameters<typeof aprAt>[0], fee: number, day0: string): Promise<void> => {
  const start = aprAt(terms, fee, day0);
  for (let i = 0; i < 20; i++) {
    await until(b, addDays(await dayOf(b), 5));
    if (Math.abs(aprAt(terms, fee, await dayOf(b)) - start) > 0.2) return;
  }
  assert.fail("the APR did not move enough");
};
const fundLoan = async (l: string, to: string): Promise<void> => {
  for (let i = 0; i < 3; i++) {
    const o = await act(b, "lender", "loan.fund", { loan: l, to });
    if (o.status === "done") return;
    if (o.status === "refused" && /Work out the cost papers again/.test(o.error ?? "")) { await ok(b, "lender", "papers.again", { loan: l }); await give(l, "truth-in-lending"); continue; }
    assert.fail(`loan.fund: ${o.status} ${o.error}`);
  }
  assert.fail("loan.fund asked for new cost papers too many times");
};

test("with the rule on, a person's loan needs the numbers, the papers and a reason for each exception", async () => {
  const p = await person("Numbers Person");
  const before_ = await ask(p.id); // the rule is off, so the old way still works
  await yes(before_);
  await ok(b, "admin", "app.require", { on: true });
  const l = await ask(p.id);
  await refused(b, "boss", "loan.decide", { loan: l, yes: true }, /Enter the numbers/);
  assert.deepEqual((await numbers(l, "personal", { papers: ["id"] })).missing, ["income", "debts"]);
  await refused(b, "boss", "loan.decide", { loan: l, yes: true }, /Papers are missing/);
  assert.equal((await numbers(l, "personal", { income: 60_000 })).outside.length, 1);
  await refused(b, "boss", "loan.decide", { loan: l, yes: true }, /outside our policy/);
  await numbers(l, "personal", { income: 60_000, exceptions: [{ what: "debt", why: "Savings cover two years of payments" }] });
  assert.equal((await task(l))!.due, "2026-11-04", "30 days from the full application");
  await yes(l);
  assert.ok((await task(l))!.done);
  // The cost paper has the exact numbers of the schedule.
  const t = (await one<{ terms: never }>(b.pool, "select terms from loan where id = $1", [l]))!.terms, total = schedule(t).rows.reduce((s, r) => s + r.principal + r.interest, 0);
  const paper = (await letter(l, "truth-in-lending")).body, usd = (c: number): string => `$${(c / 100).toLocaleString("en-US", { minimumFractionDigits: 2 })}`;
  for (const part of ["ANNUAL PERCENTAGE RATE", `FINANCE CHARGE (the dollar amount the credit will cost you): ${usd(total - 1_000_000)}`, `Total of Payments (the amount you will have paid when you have made all scheduled payments): ${usd(total)}`]) assert.ok(paper.includes(part), part);
  assert.ok((await letter(l, "note")).body.includes("PROMISSORY NOTE"));
  // A business is not held by this rule.
  const biz = await customer(b, "Numbers Shop", "business");
  await yes(await ask(biz));
  await clean(b);
});

test("co-borrowers and guarantors who benefit count in the one-borrower limit, and a spouse gets a warning", async () => {
  await ok(b, "admin", "app.require", { on: false });
  const rich = await person("Has Loans"), new_ = await person("New Asker"), big = await ask(rich.id, 100_000_000);
  await yes(big);
  const l = await ask(new_.id, 60_000_000);
  await ok(b, "lender", "app.party.add", { loan: l, customer: rich.id, role: "guarantor", share: 100 });
  const ch = async (): Promise<string[]> => { const o = await act(b, "boss", "loan.decide", { loan: l, yes: true }); return [o.status, o.error ?? ""]; };
  await ok(b, "lender", "app.party.remove", { loan: l, customer: rich.id });
  await ok(b, "lender", "app.party.add", { loan: l, customer: rich.id, role: "co", share: 50 });
  const [status, error] = await ch();
  assert.equal(status, "refused");
  assert.match(error!, /All debts of the people/);
  // A guarantor who gets nothing and pays from other money does not count.
  await ok(b, "lender", "app.party.remove", { loan: l, customer: rich.id });
  await ok(b, "lender", "app.party.add", { loan: l, customer: rich.id, role: "guarantor", share: 100 });
  await refused(b, "lender", "app.party.add", { loan: l, customer: new_.id, role: "co", share: 100 }, /borrower already/);
  const mate = await person("Mate");
  const w = await ok<{ warning: string }>(b, "lender", "app.party.add", { loan: l, customer: mate.id, role: "guarantor", share: 100, spouse: true });
  assert.match(w.warning, /1002\.7/);
  await yes(l);
  await clean(b);
});

test("the no letter has the reasons and the score, and a copy is kept 25 months", async () => {
  const p = await person("Told No"), l = await ask(p.id);
  await numbers(l, "personal", { papers: ["id"] });
  await refused(b, "boss", "loan.decide", { loan: l, yes: false, why: "x", reasons: ["nonsense"] }, /not one of the reasons/);
  await ok(b, "boss", "loan.decide", { loan: l, yes: false, why: "Two late payments", reasons: ["late-others", "other"] });
  const body = (await letter(l, "no-letter")).body;
  for (const part of ["Late on debts to others", "Other: Two late payments", "Your credit score", "Equal Credit Opportunity Act", "Federal Deposit Insurance Corporation"]) assert.ok(body.includes(part), part);
  const keep = await one<{ keep_until: string }>(b.pool, "select keep_until from document where about = $1", [l]);
  assert.equal(keep!.keep_until, addMonths(await dayOf(b), 25));
  const c = await ask(p.id);
  await refused(b, "boss", "app.counter", { loan: c, amount: 500_000, rate: "9", count: 24, reasons: ["other"] }, /other reason/);
  await ok(b, "boss", "app.counter", { loan: c, amount: 500_000, rate: "9", count: 24, reasons: ["income-low"] });
  assert.match((await letter(c, "counteroffer")).body, /\$5,000\.00/);
  assert.ok((await task(`counter-${c}`))!.due);
  assert.ok((await task(`send-${c}`))!.due);
  const i = await ask(p.id);
  await ok(b, "lender", "app.incomplete", { loan: i, need: ["income"], days: 30 });
  assert.match((await letter(i, "incomplete")).body, /Proof of income/);
  assert.ok((await task(`send-${i}`))!.due);
  await ok(b, "lender", "loan.cancel", { loan: c, why: "Test" });
});

test("a deposit that protects a loan is held, and the claim is released only after payoff", async () => {
  const p = await person("Holds Money"), l = await ask(p.id, 1_000_000);
  const dep = (await ok<{ collateral: number }>(b, "lender", "col.add", { loan: l, kind: "deposit", what: "Savings", value: 1_500_000, valuedBy: "Balance", deposit: p.acct })).collateral;
  await refused(b, "teller", "cash.out", { deposit: p.acct, amount: 600_000 }, /./);
  const tool = (await ok<{ collateral: number }>(b, "lender", "col.add", { loan: l, kind: "machine", what: "Lathe", value: 2_000_000, valuedBy: "Dealer", claimNo: "U-1", insuredBy: "Mutual", insuredUntil: "2026-12-20", insured: 2_000_000 })).collateral;
  const day = await dayOf(b);
  assert.equal((await one<{ claim_until: string }>(b.pool, "select claim_until from collateral where id = $1", [tool]))!.claim_until, addMonths(day, 60));
  await refused(b, "lender", "col.claim", { collateral: tool, claimNo: "U-2" }, /only from/);
  await yes(l); await give(l, "truth-in-lending"); await ok(b, "lender", "papers.sign", { loan: l }); await ok(b, "lender", "loan.fund", { loan: l, to: p.acct });
  await refused(b, "lender", "col.release", { collateral: dep }, /not paid off/);
  await until(b, "2026-11-19");
  assert.equal(await task(`ins-${tool}`), undefined, "more than 30 days left");
  await until(b, "2026-11-23");
  assert.equal((await task(`ins-${tool}`))!.due, "2026-12-20");
  const s = (await one<{ state: { principal: number; accrued: string; fees: number } }>(b.pool, "select state from loan where id = $1", [l]))!.state;
  await ok(b, "teller", "loan.pay", { loan: l, amount: s.principal + Math.round(Number(s.accrued)) + s.fees, from: p.acct });
  await later(1);
  assert.ok((await task(`rel-${dep}`))!.due);
  await ok(b, "lender", "col.release", { collateral: dep });
  await ok(b, "teller", "cash.out", { deposit: p.acct, amount: 1_000_000 });
  await clean(b);
});

test("a flood zone building needs the notice and insurance before the money, and gets forced insurance after 45 days", async () => {
  // A business-purpose loan keeps no consumer waiting days, so the flood rules show without them.
  const what = houseName(true);
  const p = await person("In The Flood"), l = await ask(p.id, 5_000_000);
  const h = (await ok<{ collateral: number; floodZone: string }>(b, "lender", "col.add", { loan: l, kind: "house", what, value: 20_000_000, valuedBy: "Appraiser", building: 15_000_000 })).collateral;
  await numbers(l, "business", { businessCash: 100_000_000 });
  await yes(l);
  await refused(b, "lender", "loan.fund", { loan: l, to: p.acct }, /not signed/);
  await ok(b, "lender", "papers.sign", { loan: l });
  await refused(b, "lender", "loan.fund", { loan: l, to: p.acct }, /flood notice/);
  await give(`col-${h}`, "flood-notice");
  await refused(b, "lender", "loan.fund", { loan: l, to: p.acct }, /flood notice/);
  await later(1);
  await refused(b, "lender", "loan.fund", { loan: l, to: p.acct }, /needs flood insurance of at least \$50,000/);
  const end = specificDays(await dayOf(b), 5);
  await ok(b, "lender", "col.insure", { collateral: h, by: "Flood Mutual", until: end, amount: 5_000_000 });
  await ok(b, "lender", "loan.fund", { loan: l, to: p.acct });
  await until(b, end);
  const x = async (): Promise<{ short_told: string | null; forced: string | null }> => (await one(b.pool, "select short_told, forced from collateral where id = $1", [h]))!;
  const told = (await x()).short_told!;
  assert.ok(told);
  assert.ok((await letter(`col-${h}`, "flood-short")).sent);
  const at45 = new Date(Date.parse(told) + 45 * 86_400_000).toISOString().slice(0, 10);
  await until(b, at45);
  assert.equal((await x()).forced, null, "not before 45 days");
  await later(2);
  assert.ok((await x()).forced);
  await clean(b);
});

test("a home loan waits for the estimate, the closing paper and the right to cancel", async () => {
  const p = await person("Home Equity"), l = await ask(p.id, 3_000_000);
  await numbers(l, "home-equity");
  await ok(b, "lender", "col.add", { loan: l, kind: "house", what: houseName(false), value: 20_000_000, valuedBy: "Appraiser", building: 16_000_000 });
  await give(l, "loan-estimate");
  await yes(l);
  await refused(b, "lender", "papers.sign", { loan: l }, /Loan Estimate is too new/);
  await later(7);
  await refused(b, "lender", "papers.sign", { loan: l }, /Closing Disclosure first/);
  await give(l, "closing-disclosure");
  await refused(b, "lender", "papers.sign", { loan: l }, /Closing Disclosure is too new/);
  await later(3);
  await refused(b, "lender", "loan.fund", { loan: l, to: p.acct }, /not signed/);
  await ok(b, "lender", "papers.sign", { loan: l });
  await refused(b, "lender", "loan.fund", { loan: l, to: p.acct }, /right to cancel/);
  await give(l, "right-to-cancel");
  const last = specificDays(await dayOf(b), 3);
  await until(b, last);
  await refused(b, "lender", "loan.fund", { loan: l, to: p.acct }, /may still cancel/);
  await later(1);
  await fundHome(l, p.acct);
  await clean(b);
});

test("military: the 36 percent cap stops a loan, and an older debt drops to 6 percent with the interest given back", async () => {
  const p = await person("In Service", (t) => militaryOf(t) && scoreOf(t) >= 700);
  await refused(b, "lender", "loan.ask", { customer: p.id, purpose: "Small", amount: 100_000, rate: "20", count: 6, dueDay: 1, fee: 20_000 }, /military/);
  const l = await ask(p.id, 3_000_000, { rate: "12" });
  await yes(l); await give(l, "truth-in-lending"); await ok(b, "lender", "papers.sign", { loan: l }); await ok(b, "lender", "loan.fund", { loan: l, to: p.acct });
  const start = await dayOf(b);
  await later(20);
  await refused(b, "lender", "loan.service-rate", { loan: l, from: start }, /before military service/);
  const before_ = await bal(b, p.acct), today = await dayOf(b), from = specificDays(start, 1);
  const terms = (await one<{ terms: never }>(b.pool, "select terms from loan where id = $1", [l]))!.terms, paid = (s: { interestPaid: number; accrued: string }): number => s.interestPaid + Math.round(Number(s.accrued));
  const expected = Math.max(0, paid(replay(terms, [], today)) - paid(replay(terms, [{ type: "rate", day: from, rate: "6" }], today)));
  const r = await ok<{ givenBack: number }>(b, "lender", "loan.service-rate", { loan: l, from });
  assert.equal(r.givenBack, expected);
  assert.ok(r.givenBack > 0);
  assert.equal(await bal(b, p.acct), before_ - r.givenBack); // a deposit is a debt of the bank: more money is more negative
  assert.equal((await one<{ rate: string }>(b.pool, "select data->>'rate' rate from loan_event where loan = $1 and type = 'rate'", [l]))!.rate, "6");
  // The same refund cannot be paid again. Only what is new since the last one is paid.
  const r2 = await ok<{ givenBack: number }>(b, "lender", "loan.service-rate", { loan: l, from });
  assert.equal(r2.givenBack, 0);
  assert.equal(await bal(b, p.acct), before_ - expected);
  assert.equal((await one<{ n: number }>(b.pool, "select count(*)::int n from loan_event where loan = $1 and type = 'rate'", [l]))!.n, 1);
  await clean(b);
});

test("fair-treatment answers are kept apart, hidden from the log and the manager, and shown to compliance", async () => {
  const p = await person("Home Buyer"), l = await ask(p.id, 5_000_000);
  await refused(b, "lender", "fair.answers", { loan: l, ethnicity: "not-given", race: "black", sex: "female", marital: "married" }, /only for a loan to buy/);
  await numbers(l, "buy-home");
  await ok(b, "lender", "fair.answers", { loan: l, ethnicity: "not-hispanic", race: "black", sex: "female", marital: "married" });
  await assert.rejects(act(b, "boss", "fair.answers", { loan: l, ethnicity: "not-given", race: "white", sex: "male", marital: "unmarried" }), /job does not include/);
  const logged = await many<{ input: object }>(b.pool, "select input from command where type = 'fair.answers' and status = 'done'");
  assert.ok(!JSON.stringify(logged).includes("black"));
  await yes(l);
  const g = (await fairGroups(b.pool)).find((x) => x.by === "Race" && x.group === "black")!;
  assert.deepEqual([g.applications, g.yes, g.no, g.small], [1, 1, 0, true]);
  const get = async (as: string, url: string): Promise<{ status: number; text: string }> => {
    const t = randomUUID(); await b.pool.query("insert into session (token_hash, staff, expires) values ($1, $2, now() + interval '5 minutes')", [sha256(t), as]);
    const r = await app.inject({ url: `/api/orig/${url}`, headers: { cookie: `cb_orig=${t}`, host: "bank.test" } });
    return { status: r.statusCode, text: r.body };
  };
  assert.equal((await get("boss", "fair")).status, 403);
  assert.equal((await get("boss", "reports/hmda")).status, 403);
  assert.equal((await get("watch", "fair")).status, 200);
  const file = await get("boss", `loan-file/${l}`);
  assert.equal(file.status, 200);
  assert.ok(!file.text.includes("black"));
  for (const url of ["applications", "collateral"]) assert.equal((await get("boss", url)).status, 200);
  const hmda = await get("watch", "reports/hmda?from=2026-01-01&to=2027-12-31");
  assert.equal(hmda.status, 200);
  assert.ok(hmda.text.includes("black"));
  await clean(b);
});

test("a deposit hold never goes below what is owed, and a value change needs a second person", async () => {
  await setRule(false);
  const p = await person("Holds Value"), l = await ask(p.id, 1_000_000);
  const dep = (await ok<{ collateral: number }>(b, "lender", "col.add", { loan: l, kind: "deposit", what: "Savings", value: 1_000_000, valuedBy: "Balance", deposit: p.acct })).collateral;
  const o = await act(b, "lender", "col.value", { collateral: dep, value: 2_000_000, valuedBy: "New" });
  assert.equal(o.status, "waiting");
  await refused(b, "lender", "col.value", { collateral: dep, value: 500_000, valuedBy: "New" }, /at least what is owed/);
  assert.equal((await one<{ amount: number }>(b.pool, "select h.amount from collateral c join hold h on h.id = c.hold where c.id = $1", [dep]))!.amount, 1_000_000);
  await clean(b);
});

test("the policy limits are tested again before the money goes out", async () => {
  await setRule(true);
  const p = await person("Value Cut");
  const l = await ask(p.id, 8_000_000);
  await numbers(l, "car", { income: 100_000_000, debts: 0 });
  const car = (await ok<{ collateral: number }>(b, "lender", "col.add", { loan: l, kind: "car", what: "Work truck", value: 8_000_000, valuedBy: "Book" })).collateral;
  await yes(l); await give(l, "truth-in-lending"); await ok(b, "lender", "papers.sign", { loan: l });
  await ok(b, "lender", "col.value", { collateral: car, value: 5_000_000, valuedBy: "Book" });
  await refused(b, "lender", "loan.fund", { loan: l, to: p.acct }, /outside our policy/);
  await setRule(false);
  await clean(b);
});

test("a house or land must say whether there is a building", async () => {
  await setRule(false);
  const p = await person("Needs Building"), l = await ask(p.id, 1_000_000);
  await refused(b, "lender", "col.add", { loan: l, kind: "house", what: houseName(false), value: 20_000_000, valuedBy: "Appraiser" }, /whether there is a building/);
  await refused(b, "lender", "col.add", { loan: l, kind: "land", what: "Back field", value: 20_000_000, valuedBy: "Appraiser" }, /whether there is a building/);
  const land = await ok<{ floodZone: string | null }>(b, "lender", "col.add", { loan: l, kind: "land", what: "Back field", value: 20_000_000, valuedBy: "Appraiser", building: 0 });
  assert.equal(land.floodZone, null);
  const h = await ok<{ floodZone: string }>(b, "lender", "col.add", { loan: l, kind: "house", what: houseName(true), value: 20_000_000, valuedBy: "Appraiser", building: 10_000_000 });
  assert.equal(h.floodZone, "AE");
  await clean(b);
});

test("the cost paper is worked out again at payout with the real dates and a moved APR needs a new paper", async () => {
  await setRule(false);
  const p = await person("Late Payout"), l = await ask(p.id, 1_000_000, { rate: "15", count: 3 });
  await yes(l);
  const first = (await letter(l, "truth-in-lending")).body;
  await give(l, "truth-in-lending"); await ok(b, "lender", "papers.sign", { loan: l });
  const terms = (await one<{ terms: Parameters<typeof aprAt>[0] }>(b.pool, "select terms from loan where id = $1", [l]))!.terms;
  await moveUntilAprMoves(terms, 0, terms.start);
  const today = await dayOf(b), projected = firstDueFor(today, terms.dueDay);
  const o = await act(b, "lender", "loan.fund", { loan: l, to: p.acct });
  assert.equal(o.status, "refused"); assert.match(o.error ?? "", /Work out the cost papers again/);
  await ok(b, "lender", "papers.again", { loan: l });
  const next = (await letter(l, "truth-in-lending")).body;
  assert.notEqual(next, first);
  assert.ok(next.includes(projected), `new paper shows first payment ${projected}`);
  assert.equal(await letterCount(l, "truth-in-lending"), 2);
  await give(l, "truth-in-lending");
  await ok(b, "lender", "loan.fund", { loan: l, to: p.acct });
  await clean(b);
});

test("a changed home loan paper needs a new Closing Disclosure and a new 3 day wait", async () => {
  await setRule(false);
  const p = await person("Moved Home");
  const l = await ask(p.id, 3_000_000, { rate: "15", count: 3 });
  await numbers(l, "home-equity");
  await ok(b, "lender", "col.add", { loan: l, kind: "house", what: houseName(false), value: 20_000_000, valuedBy: "Appraiser", building: 16_000_000 });
  await give(l, "loan-estimate"); await yes(l);
  await give(l, "closing-disclosure"); await give(l, "right-to-cancel");
  await until(b, specificDays(await dayOf(b), 7));
  await ok(b, "lender", "papers.sign", { loan: l });
  await until(b, specificDays(await dayOf(b), 4));
  const terms = (await one<{ terms: Parameters<typeof aprAt>[0] }>(b.pool, "select terms from loan where id = $1", [l]))!.terms;
  await moveUntilAprMoves(terms, 0, terms.start);
  const before = await letterCount(l, "closing-disclosure");
  const o = await act(b, "lender", "loan.fund", { loan: l, to: p.acct });
  assert.equal(o.status, "refused"); assert.match(o.error ?? "", /Work out the cost papers again/);
  await ok(b, "lender", "papers.again", { loan: l });
  assert.equal(await letterCount(l, "closing-disclosure"), before + 1);
  const fresh = (await letter(l, "closing-disclosure")).body;
  assert.ok(fresh.includes(firstDueFor(await dayOf(b), 1)), "the new paper has the real first payment date");
  await refused(b, "lender", "loan.fund", { loan: l, to: p.acct }, /Closing Disclosure first/);
  await give(l, "closing-disclosure");
  await refused(b, "lender", "loan.fund", { loan: l, to: p.acct }, /Closing Disclosure is too new/);
  await fundHome(l, p.acct);
  await clean(b);
});

test("every loan to a person needs its paper and note, and a car or business loan its collateral", async () => {
  await setRule(false);
  const p = await person("No Paper"), l = await ask(p.id, 1_000_000);
  await yes(l);
  await refused(b, "lender", "loan.fund", { loan: l, to: p.acct }, /not signed/);
  await give(l, "truth-in-lending"); await ok(b, "lender", "papers.sign", { loan: l });
  await ok(b, "lender", "loan.fund", { loan: l, to: p.acct });
  const q = await person("No Car"), car = await ask(q.id, 300_000);
  await numbers(car, "car"); await yes(car); await give(car, "truth-in-lending"); await ok(b, "lender", "papers.sign", { loan: car });
  await refused(b, "lender", "loan.fund", { loan: car, to: q.acct }, /car on file/);
  await ok(b, "lender", "col.add", { loan: car, kind: "car", what: "Blue car", value: 1_000_000, valuedBy: "Book" });
  await ok(b, "lender", "loan.fund", { loan: car, to: q.acct });
  const r = await person("No Machine"), biz = await ask(r.id, 500_000);
  await numbers(biz, "business", { businessCash: 10_000_000 });
  await yes(biz); await ok(b, "lender", "papers.sign", { loan: biz });
  await refused(b, "lender", "loan.fund", { loan: biz, to: r.acct }, /thing on file/);
  await ok(b, "lender", "col.add", { loan: biz, kind: "machine", what: "Press", value: 1_000_000, valuedBy: "Dealer" });
  await ok(b, "lender", "loan.fund", { loan: biz, to: r.acct });
  await clean(b);
});

test("after a counteroffer only the new terms can get a yes", async () => {
  await setRule(false);
  const p = await person("Counter Terms"), l = await ask(p.id, 1_000_000, { rate: "8", count: 36 });
  await ok(b, "boss", "app.counter", { loan: l, amount: 500_000, rate: "9", count: 24, reasons: ["income-low"] });
  const t = (await one<{ terms: { principal: number; rate: string; count: number } }>(b.pool, "select terms from loan where id = $1", [l]))!.terms;
  assert.deepEqual([t.principal, t.rate, t.count], [500_000, "9", 24]);
  await refused(b, "boss", "loan.decide", { loan: l, yes: true }, /counteroffer letter first/);
  await give(l, "counteroffer");
  await yes(l);
  const approved = (await one<{ terms: { principal: number; rate: string; count: number }; status: string }>(b.pool, "select terms, status from loan where id = $1", [l]))!;
  assert.equal(approved.status, "approved");
  assert.deepEqual([approved.terms.principal, approved.terms.rate, approved.terms.count], [500_000, "9", 24]);
  await clean(b);
});

test("the answer clock ends only when the letter is given, and a cancel writes a letter or records a withdrawal", async () => {
  await setRule(false);
  const p = await person("Told Later"), l = await ask(p.id, 500_000);
  await numbers(l, "personal");
  await ok(b, "boss", "loan.decide", { loan: l, yes: false, why: "Income too low", reasons: ["income-low"] });
  assert.ok((await task(`send-${l}`)) && (await task(`send-${l}`))!.done === null && (await task(`send-${l}`))!.due);
  assert.ok((await task(l))!.done === null);
  await later(3);
  assert.equal((await task(`send-${l}`))!.done, null, "the letter clock stays open at night");
  assert.equal((await task(l))!.done, null);
  await give(l, "no-letter");
  assert.ok((await task(`send-${l}`))!.done);
  assert.ok((await task(l))!.done);
  const a = await ask(p.id, 500_000);
  await ok(b, "lender", "loan.cancel", { loan: a, why: "We cannot lend now" });
  assert.equal(await letterCount(a, "no-letter"), 1);
  assert.equal((await task(`send-${a}`))!.done, null);
  const c = await ask(p.id, 500_000);
  await ok(b, "lender", "loan.cancel", { loan: c, why: "Customer called", by: "customer", signed: true });
  assert.equal(await letterCount(c, "no-letter"), 0);
  const cf = (await one<{ cancel_by: string; cancel_signed: boolean; cancel_note: string }>(b.pool, "select cancel_by, cancel_signed, cancel_note from app_file where loan = $1", [c]))!;
  assert.deepEqual([cf.cancel_by, cf.cancel_signed, cf.cancel_note], ["customer", true, "Customer called"]);
  await clean(b);
});

test("a deposit is free again after the application is declined or canceled", async () => {
  await setRule(false);
  const p = await person("Free Deposit"), l = await ask(p.id, 1_000_000);
  const dep = (await ok<{ collateral: number }>(b, "lender", "col.add", { loan: l, kind: "deposit", what: "Savings", value: 1_000_000, valuedBy: "Balance", deposit: p.acct })).collateral;
  const day = await dayOf(b);
  await ok(b, "boss", "loan.decide", { loan: l, yes: false, why: "No", reasons: ["income-low"] });
  const row = (await one<{ released: string | null; deposit: string }>(b.pool, "select c.released, c.deposit from collateral c where c.id = $1", [dep]))!;
  assert.equal(row.released, day);
  assert.equal((await one<{ n: number }>(b.pool, "select count(*)::int n from hold where deposit = $1 and until > $2", [row.deposit, day]))!.n, 0);
  const l2 = await ask(p.id, 1_000_000);
  const dep2 = (await ok<{ collateral: number }>(b, "lender", "col.add", { loan: l2, kind: "deposit", what: "Savings", value: 1_000_000, valuedBy: "Balance", deposit: p.acct })).collateral;
  await ok(b, "lender", "loan.cancel", { loan: l2, why: "Bank canceled" });
  assert.ok((await one<{ released: string | null }>(b.pool, "select released from collateral where id = $1", [dep2]))!.released);
  await clean(b);
});

test("too little flood insurance does not end the 45 day clock", async () => {
  await setRule(false);
  const what = houseName(true), p = await person("Short Flood"), l = await ask(p.id, 5_000_000);
  const h = (await ok<{ collateral: number }>(b, "lender", "col.add", { loan: l, kind: "house", what, value: 20_000_000, valuedBy: "A", building: 15_000_000 })).collateral;
  await numbers(l, "business", { businessCash: 100_000_000 });
  await yes(l); await ok(b, "lender", "papers.sign", { loan: l });
  await give(`col-${h}`, "flood-notice"); await later(1);
  const end = specificDays(await dayOf(b), 20);
  await ok(b, "lender", "col.insure", { collateral: h, by: "Flood Mutual", until: end, amount: 5_000_000 });
  await ok(b, "lender", "loan.fund", { loan: l, to: p.acct });
  await until(b, end);
  const told = (await one<{ short_told: string | null }>(b.pool, "select short_told from collateral where id = $1", [h]))!.short_told!;
  assert.ok(told);
  const before45 = new Date(Date.parse(told) + 30 * 86_400_000).toISOString().slice(0, 10);
  await until(b, before45);
  await ok(b, "lender", "col.insure", { collateral: h, by: "Flood Mutual", until: addMonths(await dayOf(b), 12), amount: 100 });
  assert.equal((await one<{ short_told: string | null }>(b.pool, "select short_told from collateral where id = $1", [h]))!.short_told, told);
  const at45 = new Date(Date.parse(told) + 45 * 86_400_000).toISOString().slice(0, 10);
  await until(b, at45);
  assert.equal((await one<{ forced: string | null }>(b.pool, "select forced from collateral where id = $1", [h]))!.forced, null, "not before 45 days");
  await later(2);
  assert.ok((await one<{ forced: string | null }>(b.pool, "select forced from collateral where id = $1", [h]))!.forced);
  await clean(b);
});

test("an application that is not paid out does not make flood insurance grow for another loan", async () => {
  await setRule(false);
  const what = houseName(true), p = await person("Owner Flood"), l = await ask(p.id, 5_000_000);
  const h = (await ok<{ collateral: number }>(b, "lender", "col.add", { loan: l, kind: "house", what, value: 20_000_000, valuedBy: "A", building: 15_000_000 })).collateral;
  await numbers(l, "business", { businessCash: 100_000_000 });
  await yes(l); await ok(b, "lender", "papers.sign", { loan: l });
  await give(`col-${h}`, "flood-notice"); await later(1);
  const until_ = addMonths(await dayOf(b), 24);
  await ok(b, "lender", "col.insure", { collateral: h, by: "Flood Mutual", until: until_, amount: 5_000_000 });
  await ok(b, "lender", "loan.fund", { loan: l, to: p.acct });
  const l2 = await ask(p.id, 10_000_000);
  await ok(b, "lender", "col.pledge", { collateral: h, loan: l2 });
  await later(2);
  assert.equal((await one<{ short_told: string | null }>(b.pool, "select short_told from collateral where id = $1", [h]))!.short_told, null);
  assert.equal(await letterCount(`col-${h}`, "flood-short"), 0);
  await clean(b);
});

test("every person who owes is checked for military cover, and benefit or common guarantors count in the limit", async () => {
  await setRule(false);
  const main = await person("Main Borrower"), soldier = await person("Soldier Co", (t) => militaryOf(t) && scoreOf(t) >= 700);
  const l = await ask(main.id, 1_000_000, { rate: "30", fee: 100_000 });
  await refused(b, "lender", "app.party.add", { loan: l, customer: soldier.id, role: "co", share: 50 }, /military/);
  await refused(b, "lender", "app.party.add", { loan: l, customer: soldier.id, role: "guarantor", share: 100 }, /military/);
  const l2 = await ask(main.id, 1_000_000, { rate: "12" });
  await ok(b, "lender", "app.party.add", { loan: l2, customer: soldier.id, role: "co", share: 50 });
  assert.equal((await one<{ military: boolean }>(b.pool, "select military from app_file where loan = $1", [l2]))!.military, true);
  const rich = await person("Rich Guarantor");
  await ok(b, "boss", "loan.decide", { loan: await ask(rich.id, 100_000_000), yes: true });
  const l3 = await ask(main.id, 60_000_000);
  await ok(b, "lender", "app.party.add", { loan: l3, customer: rich.id, role: "guarantor", share: 100, benefit: true });
  await refused(b, "boss", "loan.decide", { loan: l3, yes: true }, /All debts of the people/);
  await ok(b, "lender", "app.party.remove", { loan: l3, customer: rich.id });
  await ok(b, "lender", "app.party.add", { loan: l3, customer: rich.id, role: "guarantor", share: 100, common: true });
  await refused(b, "boss", "loan.decide", { loan: l3, yes: true }, /All debts of the people/);
  await clean(b);
});

test("the Loan Estimate clock starts when the six facts are there, not when the numbers are entered", async () => {
  await setRule(false);
  const p = await person("Six Facts"), l = await ask(p.id, 3_000_000);
  await numbers(l, "home-equity");
  assert.equal(await one(b.pool, "select 1 from letter where about = $1 and kind = 'loan-estimate'", [l]), undefined);
  assert.equal(await task(`le-${l}`), undefined);
  await later(10);
  const day = await dayOf(b);
  await ok(b, "lender", "col.add", { loan: l, kind: "house", what: houseName(false), value: 20_000_000, valuedBy: "A", building: 16_000_000 });
  const le = await task(`le-${l}`);
  assert.ok(le);
  assert.equal(le!.due, addBusinessDays(day, 3));
  assert.ok(le!.due! > day, "not overdue on the first day");
  assert.equal(await letterCount(l, "loan-estimate"), 1);
  await clean(b);
});

test("business use needs the business numbers, approved loans count as debt, and a house keeps the home papers", async () => {
  await setRule(false);
  const p = await person("Business Use"), l = await ask(p.id, 1_000_000);
  await refused(b, "lender", "app.numbers", { loan: l, use: "business", income: 900_000, debts: 20_000, summary: "Fits", papers: ["id", "income", "debts"] }, /business cash flow/);
  const r = await numbers(l, "business", { businessCash: 100_000_000 });
  assert.equal(r.dti, null); assert.ok(r.dscr);
  await setRule(true);
  const z = await ask(p.id, 300_000), zr = await numbers(z, "personal", { income: 0, debts: 0 });
  assert.equal(zr.dti, null);
  assert.ok(zr.outside.some((x) => /43% of income/.test(x)));
  await refused(b, "boss", "loan.decide", { loan: z, yes: true }, /outside our policy/);
  await numbers(z, "personal", { income: 0, debts: 0, exceptions: [{ what: "debt", why: "Savings cover the payments" }] });
  await yes(z);
  await setRule(false);
  const q = await person("Two Loans"), a = await ask(q.id, 1_000_000, { rate: "8", count: 36 });
  await yes(a);
  const ta = (await one<{ terms: never }>(b.pool, "select terms from loan where id = $1", [a]))!.terms, b2 = await ask(q.id, 500_000, { rate: "8", count: 24 });
  const tb = (await one<{ terms: never }>(b.pool, "select terms from loan where id = $1", [b2]))!.terms;
  const pay = (t: never): number => { const row = schedule(t).rows[0]!; return row.principal + row.interest; };
  const res = await numbers(b2, "personal", { income: 100_000, debts: 0 });
  assert.equal(res.dti, Math.min(999, (100 * (pay(ta) + pay(tb))) / 100_000).toFixed(2));
  const h = await ask(p.id, 2_000_000);
  await numbers(h, "personal");
  await ok(b, "lender", "col.add", { loan: h, kind: "house", what: houseName(false), value: 20_000_000, valuedBy: "A", building: 16_000_000 });
  await yes(h);
  assert.equal(await letterCount(h, "closing-disclosure"), 1);
  assert.equal(await letterCount(h, "truth-in-lending"), 0);
  await clean(b);
});

test("extra charges disclosed are taken from the loan at payout into income", async () => {
  await setRule(false);
  const p = await person("Extra Charges"), l = await ask(p.id, 1_000_000, { fee: 10_000 });
  await numbers(l, "personal", { addOns: 50_000 });
  await yes(l); await give(l, "truth-in-lending"); await ok(b, "lender", "papers.sign", { loan: l });
  const before_ = await bal(b, p.acct), inOther = async (): Promise<number> => (await one<{ n: number }>(b.pool, "select coalesce(sum(balance), 0)::bigint n from acct where gl = '4210'"))!.n;
  const extraBefore = await inOther();
  await ok(b, "lender", "loan.fund", { loan: l, to: p.acct });
  assert.equal(await bal(b, p.acct), before_ - (1_000_000 - 10_000 - 50_000));
  assert.equal(await inOther(), extraBefore - 50_000);
  await clean(b);
});

test("letters with a score use factors that fit the score", () => {
  const sets = [820, 730, 660, 560].map((s) => factorsFor(s).join("; "));
  assert.equal(new Set(sets).size, 4);
  assert.notEqual(factorsFor(560).join("|"), factorsFor(820).join("|"));
});

test("a teller does not see income or score, and an admin has the form to switch the numbers rule", async () => {
  await setRule(false);
  const p = await person("Private Numbers"), l = await ask(p.id, 1_000_000);
  await numbers(l, "personal", { income: 123_456 });
  const get = async (as: string, url: string): Promise<{ status: number; text: string }> => {
    const t = randomUUID(); await b.pool.query("insert into session (token_hash, staff, expires) values ($1, $2, now() + interval '5 minutes')", [sha256(t), as]);
    const r = await app.inject({ url: `/api/orig/${url}`, headers: { cookie: `cb_orig=${t}`, host: "bank.test" } });
    return { status: r.statusCode, text: r.body };
  };
  const teller = await get("teller", `loan-file/${l}`);
  assert.equal(teller.status, 200);
  assert.ok(!teller.text.includes("123456"));
  assert.ok(!/"score":\d/.test(teller.text));
  const desk = await get("teller", "applications");
  assert.equal(desk.status, 200);
  assert.ok(!/"score":\d/.test(desk.text));
  const me = await get("admin", "me");
  assert.ok(me.text.includes("app.require"));
  await assert.rejects(act(b, "teller", "col.value", { collateral: 1, value: 100, valuedBy: "x" }), /job does not include/);
  await assert.rejects(act(b, "lender", "app.require", { on: false }), /job does not include/);
  await clean(b);
});

test("loan to value counts the other loans on the same thing", async () => {
  await setRule(false);
  const p = await person("Second Lien"), h1 = await ask(p.id, 8_000_000);
  const h = (await ok<{ collateral: number }>(b, "lender", "col.add", { loan: h1, kind: "house", what: houseName(false), value: 10_000_000, valuedBy: "Appraiser", building: 0 })).collateral;
  const first = await numbers(h1, "personal");
  assert.ok(!first.outside.some((x) => /too large for what protects/.test(x)));
  const h2 = await ask(p.id, 8_000_000);
  await ok(b, "lender", "col.pledge", { collateral: h, loan: h2 });
  const second = await numbers(h2, "personal");
  assert.ok(second.outside.some((x) => /too large for what protects/.test(x)));
  await clean(b);
});
