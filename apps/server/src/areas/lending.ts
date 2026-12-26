// Loans, from the application to the last payment, and parts of partners' loans.
import { GL, maturity, openLoan, RuleError, ruleOn } from "@cb/engine";
import type { Basis, Cents, LoanTerms } from "@cb/engine";
import { z } from "zod";
import { BOSSES, def, from, id, LENDERS, money, rate, TELLERS, text } from "../define.ts";
import { aprOf, change, isMember, nextNo, no, payLoan } from "../work.ts";
import { cashOf, getDeposit, post } from "../ledger.ts";
import { activeLoan, firstDueFor, getLoan, moveLoan, mustPass, send, testLoan, testPart, undoEvent } from "../loans.ts";
import type { BoughtRow } from "../loans.ts";
import type { Ctx } from "../ledger.ts";
import { loadRules, many, one } from "../db.ts";
import { area } from "../registry.ts";
import { boardSaidYes, limitOf, needsBoard, noteChange, otherOwner } from "../limits.ts";
import { usd } from "../work.ts";

/** A large loan needs a committee of managers, and a very large one or an insider's loan needs the board. */
async function mayApprove(c: Ctx, l: { id: string; customer: string; own_part: Cents; asked_by: string | null }): Promise<void> {
  const top = await limitOf(c, "loan");
  if (l.own_part > top) {
    const votes = (await one<{ n: number }>(c.q, "select count(*) n from loan_vote v join staff s on s.id = v.\"by\" where v.loan = $1 and s.active and s.role = 'manager' and s.id <> $2 and s.id is distinct from $3", [l.id, c.staff, l.asked_by]))!.n;
    if (votes < 2) throw new RuleError(`This is above your limit of ${usd(top)}. A loan committee must say yes first: two other managers. ${votes} did so far.`);
  }
  const why = await needsBoard(c, l);
  if (why && !(await boardSaidYes(c, l.id))) throw new RuleError(`${why} The board did not say yes yet.`);
}
export default area({ id: "lending", commands: {
  "loan.ask": def({
    title: "Loan application", who: LENDERS,
    input: z.strictObject({ customer: id, purpose: text, amount: money, rate, count: z.number().int().min(1).max(480), dueDay: z.number().int().min(1).max(28), basis: z.enum(["actual/365", "actual/actual", "actual/360", "30/360"]).default("actual/365"), lateFee: z.number().int().min(0).max(100_000).default(2500), graceDays: z.number().int().min(1).max(60).default(15), fee: z.number().int().min(0).default(0), parts: z.array(z.strictObject({ lender: text, amount: money })).max(8).default([]) }),
    run: async (c, x) => {
      const shared = x.parts.reduce((t, p) => t + p.amount, 0);
      if (shared >= x.amount) throw new RuleError("We must keep a part of our own loan.");
      if (new Set(x.parts.map((p) => p.lender)).size !== x.parts.length) throw new RuleError("A partner is there twice.");
      if (x.parts.some((p) => !c.bank.cfg.partners.some((k) => k.id === p.lender))) throw new RuleError("That lender is not a partner.");
      if (c.bank.cfg.kind === "cu" && !(await isMember(c, x.customer))) throw new RuleError("A credit union lends to its members. Open a share account first.");
      if (x.fee >= x.amount) throw new RuleError("The fee is larger than the loan.");
      const own = x.amount - shared, checks = await testLoan(c, { customer: x.customer, ownPart: own, rate: x.rate });
      const terms: LoanTerms = { principal: x.amount, rate: x.rate, basis: x.basis as Basis, start: c.day, firstDue: firstDueFor(c.day, x.dueDay), count: x.count, dueDay: x.dueDay, lateFee: x.lateFee, graceDays: x.graceDays, order: ["interest", "principal", "fees"] };
      const lid = no(await nextNo(c, "loan_no"), "L", 4);
      await c.q.query("insert into acct (id, gl) values ($1, $2)", [lid, GL.loans]);
      await c.q.query("insert into loan (id, customer, purpose, status, terms, apr, fee, asked_by, asked, own_part, weights, checks) values ($1,$2,$3,'asked',$4,$5,$6,$7,$8,$9,$10,$11)", [lid, x.customer, x.purpose, terms, aprOf(terms, x.fee), x.fee, c.staff, c.day, own, JSON.stringify([own, ...x.parts.map((p) => p.amount)]), JSON.stringify(checks)]);
      for (const [i, p] of x.parts.entries()) await c.q.query("insert into loan_part (loan, n, lender, amount) values ($1,$2,$3,$4)", [lid, i + 1, p.lender, p.amount]);
      return { loan: lid, checks };
    },
  }),
  "loan.decide": def({
    title: "Say yes or no to a loan", who: BOSSES, input: z.strictObject({ loan: id, yes: z.boolean(), why: text.optional() }),
    run: async (c, x) => {
      const l = await getLoan(c, x.loan);
      if (l.status !== "asked") throw new RuleError("This loan was decided before.");
      if (l.asked_by === c.staff) throw new RuleError("A second person must decide. You wrote this application.");
      if (!x.yes) { if (!x.why) throw new RuleError("Write down why. The borrower has a right to know."); await c.q.query("update loan set status = 'declined' where id = $1", [l.id]); return { loan: l.id, status: "declined" }; }
      const checks = await testLoan(c, { customer: l.customer, ownPart: l.own_part, rate: l.terms.rate, id: l.id });
      mustPass(checks);
      await mayApprove(c, l);
      await c.q.query("update loan set status = 'approved', checks = $2 where id = $1", [l.id, JSON.stringify(checks)]);
      for (const p of await many<{ lender: string; amount: Cents }>(c.q, "select lender, amount from loan_part where loan = $1", [l.id])) await send(c, p.lender, { type: "offer", loan: l.id, borrower: l.borrower, purpose: l.purpose, rate: l.terms.rate, matures: maturity(l.terms), whole: l.terms.principal, amount: p.amount });
      return { loan: l.id, status: "approved" };
    },
  }),
  "loan.cancel": def({
    title: "Cancel a loan before it is paid out", who: LENDERS, input: z.strictObject({ loan: id, why: text }),
    run: async (c, x) => {
      const l = await getLoan(c, x.loan);
      if (!["asked", "approved"].includes(l.status)) throw new RuleError("Only a loan that is not paid out yet can be canceled.");
      await c.q.query("update loan set status = 'declined' where id = $1", [l.id]);
      if (l.status === "approved") for (const p of await many<{ lender: string }>(c.q, "select lender from loan_part where loan = $1", [l.id])) await send(c, p.lender, { type: "cancel", loan: l.id });
      return { loan: l.id };
    },
  }),
  "loan.fund": def({
    title: "Pay out a loan", who: LENDERS, input: z.strictObject({ loan: id, to: from }),
    run: async (c, x) => {
      const l = await getLoan(c, x.loan);
      if (l.status !== "approved") throw new RuleError("This loan is not approved.");
      if (await one(c.q, "select 1 from loan_part where loan = $1 and status <> 'accepted'", [l.id])) throw new RuleError("Not every partner lender said yes yet.");
      mustPass(await testLoan(c, { customer: l.customer, ownPart: l.own_part, rate: l.terms.rate, id: l.id }));
      const terms: LoanTerms = { ...l.terms, start: c.day, firstDue: firstDueFor(c.day, l.terms.dueDay!) };
      await c.q.query("update loan set terms = $2, apr = $3 where id = $1", [l.id, terms, aprOf(terms, l.fee)]);
      l.terms = terms;
      if (x.to !== "cash") { const d = await getDeposit(c, x.to); if (d.customer !== l.customer) throw new RuleError("The money must go to the borrower's own account."); if (d.type === "certificate") throw new RuleError("Choose a checking or savings account."); }
      const entry = await moveLoan(c, l, openLoan(terms), GL.fed, { kind: "loan-out", memo: `Loan ${l.id} paid out` }), dest = x.to === "cash" ? await cashOf(c) : x.to;
      // The money goes through our Fed account, because partner lenders pay for their parts there.
      await post(c, { kind: x.to === "cash" ? "loan-out-cash" : "loan-out", memo: `Money from loan ${l.id}`, customer: l.customer }, [[GL.fed, terms.principal], [dest, -terms.principal]]);
      if (l.fee > 0) await post(c, { kind: "fee", memo: `Fee for loan ${l.id}`, customer: l.customer }, [[dest, l.fee], [GL.inFees, -l.fee]]);
      return { loan: l.id, entry };
    },
  }),
  "loan.pay": def({
    title: "Loan payment", who: TELLERS, input: z.strictObject({ loan: id, amount: money, from, principalOnly: z.boolean().default(false) }),
    second: async (c, x) => otherOwner(c, x.from, (await one<{ customer: string }>(c.q, "select customer from loan where id = $1", [x.loan]))?.customer, x.amount),
    run: async (c, x) => ({ loan: x.loan, entry: await payLoan(c, x.loan, x.amount, x.from, x.principalOnly) }),
  }),
  "loan.undo": def({
    title: "Undo a loan payment", who: LENDERS, input: z.strictObject({ loan: id, n: z.number().int().positive(), why: text }), second: () => "Undoing a payment needs a second person.",
    run: async (c, x) => ({ loan: x.loan, entry: await undoEvent(c, x.loan, x.n) }),
  }),
  "loan.rate": def({
    title: "Change a loan's rate", who: LENDERS, input: z.strictObject({ loan: id, rate }), second: () => "A new rate needs a second person.",
    run: async (c, x) => {
      if ((await getLoan(c, x.loan)).weights.length > 1) throw new RuleError("Partner lenders own parts of this loan at the old rate. Its rate cannot change here.");
      const rules = await loadRules(c.q, c.bank.cfg.kind), top = ruleOn(rules, "top-rate", c.bank.cfg.kind, c.day);
      if (top && Number(x.rate) > Number(top.value)) throw new RuleError(`The law does not allow this. The highest rate is ${top.value}%.`);
      await noteChange(c, "loan rate", x.loan, "rate", (await getLoan(c, x.loan)).state?.rate, x.rate);
      return change(c, x.loan, { type: "rate", day: c.day, rate: x.rate }, `New rate ${x.rate}%`);
    },
  }),
  "loan.waive": def({ title: "Take off a late fee", who: LENDERS, input: z.strictObject({ loan: id, amount: money }), second: async (c, x) => { const top = await limitOf(c, "waive"); return x.amount > top ? `Taking off more than ${usd(top)} needs a second person.` : null; }, run: (c, x) => change(c, x.loan, { type: "waive", day: c.day, amount: x.amount }, "Late fee taken off") }),
  "loan.resume": def({ title: "Count interest again", who: LENDERS, input: z.strictObject({ loan: id }), second: () => "This needs a second person.", run: (c, x) => change(c, x.loan, { type: "resume", day: c.day }, "Interest counts as income again") }),
  "loan.lose": def({ title: "Write off a loan", who: LENDERS, input: z.strictObject({ loan: id, why: text }), second: () => "A write-off needs a second person.", run: (c, x) => change(c, x.loan, { type: "lose", day: c.day }, "Loan written off") }),
  "loan.autopay": def({
    title: "Pay a loan from an account each month", who: TELLERS, input: z.strictObject({ loan: id, deposit: id.nullable() }),
    run: async (c, x) => { const l = await activeLoan(c, x.loan); if (x.deposit) { const d = await getDeposit(c, x.deposit); if (d.customer !== l.customer || d.type === "certificate") throw new RuleError("Choose a checking or savings account of the borrower."); } await c.q.query("update loan set autopay = $2 where id = $1", [l.id, x.deposit]); return { loan: l.id }; },
  }),
  "part.answer": def({
    title: "Answer a partner's offer", who: BOSSES, input: z.strictObject({ part: id, yes: z.boolean() }), second: (_c, x) => (x.yes ? "Buying a part of a loan needs a second person." : null),
    run: async (c, x) => {
      const b = await one<BoughtRow>(c.q, "select * from bought where id = $1 for update", [x.part]);
      if (b?.status !== "offered") throw new RuleError("There is no open offer with that number.");
      const checks = await testPart(c, b, b.id);
      if (x.yes) mustPass(checks);
      await c.q.query("update bought set status = $2, checks = $3 where id = $1", [b.id, x.yes ? "accepted" : "declined", JSON.stringify(checks)]);
      await send(c, b.lender, { type: "answer", loan: b.loan, yes: x.yes });
      return { part: b.id };
    },
  }),
} });
