import assert from "node:assert/strict";
import { test } from "node:test";
import { add, addDays, addMonths, advance, apply, daysLate, interestDue, loanPosting, nextDue, openLoan, outlook, parts, partPosting, pastDue, pay, payoff, replay, schedule, split, advanceLine, applyLine, lineFree, lineInterest, linePayoff, loanApr, movedRate, openLine, planDates } from "../src/index.ts";
import type { LineTerms, LoanTerms, Part, Posting } from "../src/index.ts";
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

test("payment plans: dates, interest only, balloon, and old loans stay the same", () => {
  const base: LoanTerms = { principal: 1_200_000, rate: "6", basis: "30/360", start: "2027-01-05", firstDue: "2027-02-05", dueDay: 5, count: 12, lateFee: 0, graceDays: 10, order: ["interest", "principal", "fees"] };
  const io = schedule({ ...base, plan: { kind: "interest-only", months: 3 } });
  assert.deepEqual(io.rows.slice(0, 3).map((r) => [r.principal, r.interest]), [[0, 6000], [0, 6000], [0, 6000]]);
  assert.equal(io.rows.reduce((t, r) => t + r.principal, 0), 1_200_000);
  const big = schedule({ ...base, plan: { kind: "balloon", over: 60 } });
  assert.equal(big.payment, schedule({ ...base, count: 60 }).payment);
  assert.equal(big.rows.reduce((t, r) => t + r.principal, 0), 1_200_000);
  assert.deepEqual(planDates({ ...base, count: 3, plan: { kind: "every", months: 12 } }), ["2027-02-05", "2028-02-05", "2029-02-05"]);
  assert.throws(() => schedule({ ...base, plan: { kind: "seasons", months: [3] } }), /chosen months/);
  assert.equal(loanApr(base, 0), "6.00");
  assert.equal(loanApr({ ...base, firstDue: "2027-04-05", count: 4, plan: { kind: "every", months: 3 } }, 0), "6.00");
});

test("a moved rate: round first, then the caps and the floor", () => {
  const f = { margin: "1", capEach: "2", capLife: "5", floor: "3", round: "0.125", start: "6" };
  assert.equal(movedRate("5.3", f, "6"), "6.25");
  assert.equal(movedRate("9", f, "6"), "8");
  assert.equal(movedRate("20", f, "10"), "11");
  assert.equal(movedRate("0", f, "4"), "3");
});

test("a credit line: borrow, bill, pay and borrow again", () => {
  const t: LineTerms = { limit: 1_000_000, rate: "7.3", start: "2027-03-22", drawUntil: "2028-03-22", ends: "2028-03-22", dueDay: 25, minPercent: "2", minAmount: 2500, lateFee: 2500, graceDays: 10 };
  let s = applyLine(openLine(t), t, { type: "draw", day: t.start, amount: 500_000 });
  s = advanceLine(t, s, "2027-04-01");
  assert.equal(lineInterest(s), 1000); // 100 cents each night for 10 nights
  assert.deepEqual(s.owed, [{ n: 1, due: "2027-04-25", amount: 11_000, paid: 0 }]);
  assert.throws(() => applyLine(s, t, { type: "draw", day: s.day, amount: 500_001 }), /limit/);
  s = applyLine(s, t, { type: "pay", day: s.day, amount: 501_000 });
  assert.equal(linePayoff(s), 0);
  assert.equal(applyLine(s, t, { type: "draw", day: s.day, amount: 1_000_000 }).principal, 1_000_000);
  assert.throws(() => applyLine(advanceLine(t, s, "2028-03-22"), t, { type: "draw", day: "2028-03-22", amount: 1 }), /ended/);
});

test("a stopped line cannot lend, and resume waits for catch-up", () => {
  const t: LineTerms = { limit: 1_000_000, rate: "7.3", start: "2027-03-22", drawUntil: "2028-03-22", ends: "2028-03-22", dueDay: 25, minPercent: "2", minAmount: 2500, lateFee: 2500, graceDays: 10 };
  let s = applyLine(openLine(t), t, { type: "draw", day: t.start, amount: 500_000 });
  s = advanceLine(t, s, "2027-08-01");
  assert.equal(s.stopped, true);
  assert.equal(lineFree(t, s), 0);
  assert.throws(() => applyLine(s, t, { type: "draw", day: s.day, amount: 1 }), /stopped/);
  assert.throws(() => applyLine(s, t, { type: "resume", day: s.day }), /catch up/);
  const late = add(s.owed.filter((o) => o.due < s.day).map((o) => o.amount - o.paid));
  const caught = applyLine(s, t, { type: "pay", day: s.day, amount: late });
  assert.ok(caught.principal > 0); assert.equal(caught.stopped, true);
  const resumed = applyLine(caught, t, { type: "resume", day: caught.day });
  assert.equal(resumed.stopped, false); assert.ok(lineFree(t, resumed) > 0);
});

test("a building loan with no draws becomes paid when the building time ends", () => {
  const t: LoanTerms = { ...T, principal: 1_000_000, rate: "6", basis: "actual/365", start: "2026-10-01", firstDue: "2026-11-01", dueDay: 1, count: 24, plan: { kind: "build", months: 2 }, lateFee: 0, graceDays: 10 };
  const s = advance(t, openLoan(t), "2026-12-02");
  assert.equal(s.status, "paid"); assert.equal(s.principal, 0);
});

test("a sale closes for all that is left when the balance has fallen", () => {
  const t: LoanTerms = { ...T, principal: 1_000_000, rate: "6", basis: "actual/365", start: "2026-10-01", firstDue: "2026-11-01", dueDay: 1, count: 12, lateFee: 0, graceDays: 10 };
  const s = openLoan(t), x = apply(s, t, { type: "sell", day: s.day, amount: 1_000_000 });
  assert.deepEqual(x.sold!.w, [0, 1_000_000]);
  assert.equal(parts(x, [0, 1_000_000])[1]!.principal, 1_000_000);
  assert.throws(() => apply(s, t, { type: "sell", day: s.day, amount: 1_000_001 }), /more than/);
});
