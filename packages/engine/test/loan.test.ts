import assert from "node:assert/strict";
import { test } from "node:test";
import { add, addDays, addMonths, advance, apply, daysLate, interestDue, loanPosting, nextDue, openLoan, outlook, parts, partPosting, pastDue, pay, payoff, replay, schedule, split } from "../src/index.ts";
import type { LoanTerms, Part, Posting } from "../src/index.ts";
import { rng, story } from "./helpers.ts";

const T: LoanTerms = { principal: 1_000_000, rate: "12", basis: "actual/actual", start: "2023-12-12", firstDue: "2024-01-12", count: 6, lateFee: 2500, graceDays: 10, order: ["interest", "principal", "fees"] };

test("a borrower who pays on each due date follows the schedule exactly", () => {
  const plan = schedule(T);
  let s = openLoan(T);
  for (const r of plan.rows) {
    s = advance(T, s, r.due);
    assert.equal(interestDue(s), r.interest);
    s = pay(s, T, r.principal + r.interest);
    assert.equal(s.principal, r.left);
  }
  assert.equal(s.status, "paid");
  assert.equal(s.interestPaid, 35339);
});

test("late: fee after the grace days, once; 90 days late stops interest income", () => {
  let s = advance(T, openLoan(T), "2024-01-22");
  assert.equal(s.fees, 0);
  assert.equal(daysLate(s), 10);
  s = advance(T, s, "2024-01-24");
  assert.equal(s.fees, 2500);
  s = advance(T, s, "2024-02-10");
  assert.equal(s.fees, 2500);
  assert.equal(advance(T, s, "2024-04-11").stopped, false);
  s = advance(T, s, "2024-04-12");
  assert.equal(daysLate(s), 91);
  assert.equal(s.stopped, true);
  assert.throws(() => apply(s, T, { type: "resume", day: s.day }), /catch up/);
  s = pay(s, T, pastDue(s) + s.fees);
  assert.equal(apply(s, T, { type: "resume", day: s.day }).stopped, false);
});

test("a payment a few days early covers the next bill, and more goes to the principal", () => {
  let s = advance(T, openLoan(T), "2024-01-05");
  s = pay(s, T, 172_556);
  assert.equal(nextDue(s)?.n, 2);
  const before = s.principal;
  s = pay(s, T, 50_000);
  assert.equal(before - s.principal, 50_000);
  assert.equal(nextDue(s)?.n, 2);
});

test("more than the payoff is refused, and the exact payoff closes the loan", () => {
  const s = advance(T, openLoan(T), "2024-03-01");
  assert.throws(() => pay(s, T, payoff(s) + 1), /more than the borrower owes/);
  assert.equal(pay(s, T, payoff(s)).status, "paid");
});

test("undo a payment: the loan is the same as if the payment never came", () => {
  const all = [{ type: "pay", day: "2024-01-12", amount: 172_556 }, { type: "pay", day: "2024-02-12", amount: 172_556 }] as const;
  const s = replay(T, [all[1]], "2024-03-01"), alone = pay(advance(T, openLoan(T), "2024-02-12"), T, 172_556);
  assert.deepEqual(s, advance(T, alone, "2024-03-01"));
  assert.equal(s.fees, 5000); // January's bill was paid late, and February's is late now
});

test("a write-off and money that comes back later", () => {
  let s = advance(T, openLoan(T), "2024-06-20");
  s = apply(s, T, { type: "lose", day: s.day });
  assert.equal(s.lost, 1_000_000);
  s = pay(s, T, 400_000);
  assert.equal(s.recovered, 400_000);
  assert.throws(() => pay(s, T, 600_001), /more than the bank lost/);
});

test("2,000 made-up borrowers: money is never lost or made, and the books always balance", () => {
  for (let seed = 1; seed <= 2000; seed++) {
    const { terms, states, events } = story(seed), r = rng(seed * 7);
    const weights = r() < 0.5 ? [1] : [1 + Math.floor(r() * 90), 1 + Math.floor(r() * 90), Math.floor(r() * 40)];
    const total: Posting = new Map(), partner: Posting = new Map();
    let last = null, lastPart: Part | null = null;
    for (const s of states) {
      assert.equal(s.principal + s.principalPaid + s.lost, terms.principal, `seed ${seed}`);
      assert.ok(s.principal >= 0 && s.fees >= 0 && interestDue(s) >= 0);
      assert.ok(s.owed.every((o) => o.paid >= 0 && o.paid <= o.amount), `seed ${seed}: a bill is overpaid`);
      if (s.status === "active" && s.principal > 0) assert.ok(s.day < s.owed.at(-1)!.due || s.owed.some((o) => o.paid < o.amount), `seed ${seed}: money is owed but there is no bill`);
      for (const [k, v] of loanPosting(last, s, weights, "1000")) total.set(k, (total.get(k) ?? 0) + v);
      if (weights.length > 1) {
        const mine = parts(s, weights)[1]!, bought = split(s.lent, weights)[1]!;
        for (const [k, v] of partPosting(lastPart, mine, bought)) partner.set(k, (partner.get(k) ?? 0) + v);
        lastPart = mine;
      }
      last = s;
    }
    const end = states.at(-1)!;
    assert.equal(total.get("loan") ?? 0, end.principal);
    assert.equal(add([...total.values()]), 0);
    if (weights.length > 1) assert.equal(partner.get("1210") ?? 0, split(end.principal, weights)[1]);
    assert.deepEqual(replay(terms, events, end.day), end, `seed ${seed}: replay differs`);
  }
});

test("the outlook pays the loan to zero", () => {
  for (let seed = 1; seed <= 150; seed++) {
    const { terms, states } = story(seed), s = states.at(-1)!;
    if (s.status !== "active" || !s.owed.some((o) => o.due >= s.day)) continue;
    assert.equal(outlook(terms, s).at(-1)!.left, 0, `seed ${seed}`);
  }
  assert.equal(addMonths("2026-01-31", 1), "2026-02-28");
  assert.equal(addDays("2026-12-31", 1), "2027-01-01");
});
