import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import type { FastifyInstance } from "fastify";
import { addMonths, schedule } from "@cb/engine";
import { many, one } from "../src/db.ts";
import type { Bank } from "../src/db.ts";
import { sha256 } from "../src/secrets.ts";
import { buildServer } from "../src/server.ts";
import { floodZone, militaryOf, scoreOf, specificDays } from "../src/areas/origination/math.ts";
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
const numbers = (l: string, use = "personal", more: object = {}): Promise<{ score: number; missing: string[]; outside: string[] }> =>
  ok(b, "lender", "app.numbers", { loan: l, use, income: 900_000, debts: 20_000, summary: "Fits.", papers: ["id", "income", "debts", ...(use.includes("home") ? ["appraisal"] : [])], ...more });
const yes = (l: string): Promise<unknown> => ok(b, "boss", "loan.decide", { loan: l, yes: true });
const letter = async (about: string, kind: string): Promise<{ id: number; body: string; sent: string | null }> => (await one<{ id: number; body: string; sent: string | null }>(b.pool, "select id, body, sent from letter where about = $1 and kind = $2 order by id desc limit 1", [about, kind]))!;
const give = async (about: string, kind: string): Promise<unknown> => ok(b, "lender", "papers.give", { letter: (await letter(about, kind)).id, way: "window" });
const task = async (about: string): Promise<{ due: string | null; done: string | null } | undefined> => one(b.pool, "select due, done from task where area = 'origination' and about = $1 order by id desc limit 1", [about]);
const later = async (days: number): Promise<void> => until(b, specificDays(await dayOf(b), days));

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
  const i = await ask(p.id);
  await ok(b, "lender", "app.incomplete", { loan: i, need: ["income"], days: 30 });
  assert.match((await letter(i, "incomplete")).body, /Proof of income/);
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
  await yes(l); await ok(b, "lender", "loan.fund", { loan: l, to: p.acct });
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
  let what = "House 1"; for (let i = 1; floodZone(what) !== "AE"; i++) what = `House ${i}`;
  const p = await person("In The Flood"), l = await ask(p.id, 5_000_000);
  const h = (await ok<{ collateral: number; floodZone: string }>(b, "lender", "col.add", { loan: l, kind: "house", what, value: 20_000_000, valuedBy: "Appraiser", building: 15_000_000 })).collateral;
  await yes(l);
  await refused(b, "lender", "loan.fund", { loan: l, to: p.acct }, /flood notice/);
  await give(`col-${h}`, "flood-notice");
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
  await ok(b, "lender", "loan.fund", { loan: l, to: p.acct });
  await clean(b);
});

test("military: the 36 percent cap stops a loan, and an older debt drops to 6 percent with the interest given back", async () => {
  const p = await person("In Service", (t) => militaryOf(t) && scoreOf(t) >= 700);
  await refused(b, "lender", "loan.ask", { customer: p.id, purpose: "Small", amount: 100_000, rate: "20", count: 6, dueDay: 1, fee: 20_000 }, /military/);
  const l = await ask(p.id, 3_000_000, { rate: "12" });
  await yes(l); await ok(b, "lender", "loan.fund", { loan: l, to: p.acct });
  const start = await dayOf(b);
  await later(20);
  await refused(b, "lender", "loan.service-rate", { loan: l, from: start }, /before military service/);
  const before_ = await bal(b, p.acct);
  const r = await ok<{ givenBack: number }>(b, "lender", "loan.service-rate", { loan: l, from: specificDays(start, 1) });
  assert.ok(r.givenBack > 0);
  assert.equal(await bal(b, p.acct), before_ - r.givenBack); // a deposit is a debt of the bank: more money is more negative
  assert.equal((await one<{ rate: string }>(b.pool, "select data->>'rate' rate from loan_event where loan = $1 and type = 'rate'", [l]))!.rate, "6");
  await clean(b);
});

test("fair-treatment answers are kept apart, hidden from the log and the manager, and shown to compliance", async () => {
  const p = await person("Home Buyer"), l = await ask(p.id, 5_000_000);
  await refused(b, "lender", "fair.answers", { loan: l, ethnicity: "not-given", race: "black", sex: "female", marital: "married" }, /only for a loan to buy/);
  await numbers(l, "buy-home");
  await ok(b, "lender", "fair.answers", { loan: l, ethnicity: "not-hispanic", race: "black", sex: "female", marital: "married" });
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
