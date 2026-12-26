// Loans, from the application to the last payment, and parts of partners' loans.
import { actTogether } from "./customers/common.ts";
import { addDays, GL, maturity, openLoan, RuleError, ruleOn, schedule } from "@cb/engine";
import type { Basis, Cents, Finding, LoanTerms, Plan } from "@cb/engine";
import { z } from "zod";
import { BOSSES, def, from, id, LENDERS, money, rate, TELLERS, text } from "../define.ts";
import { aprOf, change, isMember, nextNo, no, payLoan } from "../work.ts";
import { cashOf, getDeposit, post } from "../ledger.ts";
import { activeLoan, firstDueFor, getLoan, isOutside, moveLoan, mustPass, owes, send, testLoan, testPart, undoEvent } from "../loans.ts";
import type { BoughtRow } from "../loans.ts";
import type { Ctx } from "../ledger.ts";
import { loadRules, many, one } from "../db.ts";
import { area, AREAS, guard } from "../registry.ts";
import { mustKeepCap } from "./origination/core.ts";
import { giveBackSecond } from "./products/money.ts";
import { boardAmount, boardSaidYes, boughtTotal, committee, isInsider, needsBoard, noteChange, otherOwner, overToday } from "../limits.ts";
import { usd } from "../work.ts";
import { windowReceipt } from "./cash/helpers.ts";
import { lead } from "./plans/rates.ts";

const count = z.number().int(), plan = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("interest-only"), months: count.min(1).max(479) }), z.strictObject({ kind: z.literal("balloon"), over: count.min(2).max(600) }),
  z.strictObject({ kind: z.literal("seasons"), months: z.array(count.min(1).max(12)).min(1).max(11) }), z.strictObject({ kind: z.literal("every"), months: z.union([z.literal(3), z.literal(12)]) }),
  z.strictObject({ kind: z.literal("build"), months: count.min(1).max(60) }),
]);
/** A large loan needs a committee of managers, and a very large one or an insider's loan needs the board. */
async function mayApprove(c: Ctx, l: { id: string; customer: string; own_part: Cents; asked_by: string | null }): Promise<void> {
  await committee(c, l.id, (await owes(c, l.customer, l.id)) + l.own_part, l.asked_by);
  const why = await needsBoard(c, l);
  if (why && !(await boardSaidYes(c, l.id))) throw new RuleError(`${why} The board did not say yes yet.`);
}
/** True when an insider asks and no loan to another person can show what the usual rate is. */
const noPeer = (checks: Finding[]): boolean => checks.some((f) => f.id === "insider-terms" && f.status === "watch");
async function reasonAndBoard(c: Ctx, loan: string, about: string, why: string | undefined): Promise<void> {
  const need = "There is no loan to compare with, so write the reason for this rate, and the board must say yes.";
  if (!why) throw new RuleError(need);
  if (!(await boardSaidYes(c, about))) throw new RuleError(`${need} The board did not say yes yet (${about}).`);
  await noteChange(c, "insider loan", loan, "reason for the rate", null, why);
}
export default area({ id: "lending", commands: {
  "loan.ask": def({
    title: "Loan application", who: LENDERS,
    input: z.strictObject({ customer: id, purpose: text, amount: money, rate, count: z.number().int().min(1).max(480), dueDay: z.number().int().min(1).max(28), plan: plan.optional(), basis: z.enum(["actual/365", "actual/actual", "actual/360", "30/360"]).default("actual/365"), lateFee: z.number().int().min(0).max(100_000).default(2500), graceDays: z.number().int().min(1).max(60).default(15), fee: z.number().int().min(0).default(0), parts: z.array(z.strictObject({ lender: text, amount: money })).max(8).default([]) }),
    run: async (c, x) => {
      const shared = x.parts.reduce((t, p) => t + p.amount, 0);
      if (shared >= x.amount) throw new RuleError("We must keep a part of our own loan.");
      if (new Set(x.parts.map((p) => p.lender)).size !== x.parts.length) throw new RuleError("A partner is there twice.");
      for (const p of x.parts) if (!c.bank.cfg.partners.some((k) => k.id === p.lender) && !(await isOutside(c, p.lender))) throw new RuleError("That lender is not a partner.");
      if (x.plan?.kind === "build" && x.parts.length) throw new RuleError("A building loan cannot be shared.");
      if (c.bank.cfg.kind === "cu" && !(await isMember(c, x.customer))) throw new RuleError("A credit union lends to its members. Open a share account first.");
      if (x.fee >= x.amount) throw new RuleError("The fee is larger than the loan.");
      await guard(c, { what: "open", customer: x.customer, product: "loan" });
      const own = x.amount - shared, checks = await testLoan(c, { customer: x.customer, ownPart: own, rate: x.rate, count: x.count });
      const terms: LoanTerms = { principal: x.amount, rate: x.rate, basis: x.basis as Basis, start: c.day, firstDue: firstDueFor(c.day, x.dueDay, x.plan as Plan | undefined), ...(x.plan ? { plan: x.plan as Plan } : {}), count: x.count, dueDay: x.dueDay, lateFee: x.lateFee, graceDays: x.graceDays, order: ["interest", "principal", "fees"] };
      try { schedule(terms); } catch (e) { throw e instanceof RangeError ? new RuleError(`The payment plan does not work: ${e.message}.`) : e; }
      const lid = no(await nextNo(c, "loan_no"), "L", 4);
      await c.q.query("insert into acct (id, gl) values ($1, $2)", [lid, GL.loans]);
      await c.q.query("insert into loan (id, customer, purpose, status, terms, apr, fee, asked_by, asked, own_part, weights, checks) values ($1,$2,$3,'asked',$4,$5,$6,$7,$8,$9,$10,$11)", [lid, x.customer, x.purpose, terms, aprOf(terms, x.fee), x.fee, c.staff, c.day, own, JSON.stringify([own, ...x.parts.map((p) => p.amount)]), JSON.stringify(checks)]);
      for (const [i, p] of x.parts.entries()) await c.q.query("insert into loan_part (loan, n, lender, amount) values ($1,$2,$3,$4)", [lid, i + 1, p.lender, p.amount]);
      for (const a of AREAS) await a.loanAsked?.(c, lid);
      return { loan: lid, checks };
    },
  }),
  "loan.decide": def({
    title: "Say yes or no to a loan", who: BOSSES, input: z.strictObject({ loan: id, yes: z.boolean(), why: text.optional(), reasons: z.array(z.string().max(40)).min(1).max(4).optional() }),
    run: async (c, x) => {
      const l = await getLoan(c, x.loan);
      if (l.status !== "asked") throw new RuleError("This loan was decided before.");
      if (l.asked_by === c.staff) throw new RuleError("A second person must decide. You wrote this application.");
      if (!x.yes) { if (!x.why) throw new RuleError("Write down why. The borrower has a right to know."); await c.q.query("update loan set status = 'declined' where id = $1", [l.id]); for (const a of AREAS) await a.loanDecided?.(c, l.id, { yes: false, why: x.why, reasons: x.reasons }); return { loan: l.id, status: "declined" }; }
      const checks = await testLoan(c, { customer: l.customer, ownPart: l.own_part, rate: l.terms.rate, id: l.id });
      mustPass(checks);
      await mayApprove(c, l);
      if (noPeer(checks)) await reasonAndBoard(c, l.id, l.id, x.why);
      for (const a of AREAS) await a.loanDecided?.(c, l.id, { yes: true });
      await c.q.query("update loan set status = 'approved', checks = $2 where id = $1", [l.id, JSON.stringify(checks)]);
      for (const p of await many<{ lender: string; amount: Cents }>(c.q, "select lender, amount from loan_part where loan = $1", [l.id])) await send(c, p.lender, { type: "offer", loan: l.id, borrower: l.borrower, purpose: l.purpose, rate: l.terms.rate, matures: maturity(l.terms), whole: l.terms.principal, amount: p.amount });
      return { loan: l.id, status: "approved" };
    },
  }),
  "loan.cancel": def({
    title: "Cancel a loan before it is paid out", who: LENDERS, input: z.strictObject({ loan: id, why: text, by: z.enum(["bank", "customer"]).default("bank"), signed: z.boolean().default(false) }),
    run: async (c, x) => {
      const l = await getLoan(c, x.loan);
      if (!["asked", "approved"].includes(l.status)) throw new RuleError("Only a loan that is not paid out yet can be canceled.");
      await c.q.query("update loan set status = 'declined' where id = $1", [l.id]);
      for (const a of AREAS) await a.loanDecided?.(c, l.id, { yes: false, why: x.why, cancel: { by: x.by, signed: x.signed } });
      if (l.status === "approved") for (const p of await many<{ lender: string }>(c.q, "select lender from loan_part where loan = $1", [l.id])) await send(c, p.lender, { type: "cancel", loan: l.id });
      return { loan: l.id };
    },
  }),
  "loan.fund": def({
    title: "Pay out a loan", who: LENDERS, input: z.strictObject({ loan: id, to: from }),
    second: async (c, x) => (x.to === "cash" ? overToday(c, "cash", (await one<{ n: Cents }>(c.q, "select (terms->>'principal')::bigint n from loan where id = $1", [x.loan]))?.n ?? 0, "in cash") : null),
    run: async (c, x) => {
      const l = await getLoan(c, x.loan);
      if (l.status !== "approved") throw new RuleError("This loan is not approved.");
      if (await one(c.q, "select 1 from loan_part where loan = $1 and status <> 'accepted'", [l.id])) throw new RuleError("Not every partner lender said yes yet.");
      mustPass(await testLoan(c, { customer: l.customer, ownPart: l.own_part, rate: l.terms.rate, id: l.id }));
      let extras: Cents = 0;
      for (const a of AREAS) { const r = await a.loanFunding?.(c, l.id); if (typeof r === "number") extras += r; }
      const terms: LoanTerms = { ...l.terms, start: c.day, firstDue: firstDueFor(c.day, l.terms.dueDay!, l.terms.plan) };
      await c.q.query("update loan set terms = $2, apr = $3 where id = $1", [l.id, terms, aprOf(terms, l.fee)]);
      l.terms = terms;
      // The first change must still leave time for the letters after the money goes out (12 CFR 1026.20(c), (d)).
      const float = await one<{ every: number; home: boolean; next_change: string }>(c.q, "select every, home, next_change from loan_float where loan = $1 for update", [l.id]);
      if (float) {
        const kind = c.bank.cfg.kind, rules = await loadRules(c.q, kind);
        const arm = float.home ? Number(ruleOn(rules, "arm-first-days", kind, c.day)?.value ?? 0) + 15 : 0;
        const min = addDays(c.day, Math.max(lead(float.every) + 40, arm));
        if (float.next_change < min) await c.q.query("update loan_float set next_change = $2, pending = null, told_first = false where loan = $1", [l.id, min]);
      }
      if (x.to !== "cash") { const d = await getDeposit(c, x.to); if (d.customer !== l.customer) throw new RuleError("The money must go to the borrower's own account."); if (d.type === "certificate") throw new RuleError("Choose a checking or savings account."); }
      const build = terms.plan?.kind === "build";
      if (build && !(await one(c.q, "select 1 from build_item where loan = $1", [l.id]))) throw new RuleError("Write the building budget first.");
      const entry = await moveLoan(c, l, openLoan(terms), GL.fed, { kind: "loan-out", memo: `Loan ${l.id} paid out` }), dest = x.to === "cash" ? await cashOf(c) : x.to;
      // The money goes through our Fed account, because partner lenders pay for their parts there.
      // A building loan pays nothing out yet. Each step is paid after an inspection.
      if (!build) await post(c, { kind: x.to === "cash" ? "loan-out-cash" : "loan-out", memo: `Money from loan ${l.id}`, customer: l.customer }, [[GL.fed, terms.principal], [dest, -terms.principal]]);
      if (l.fee > 0) await post(c, { kind: "fee", memo: `Fee for loan ${l.id}`, customer: l.customer }, [[dest, l.fee], [GL.inFees, -l.fee]]);
      if (extras > 0) await post(c, { kind: "fee", memo: `Extra charges for loan ${l.id}`, customer: l.customer }, [[dest, extras], [GL.inOther, -extras]]);
      return { loan: l.id, entry };
    },
  }),
  "loan.pay": def({
    title: "Loan payment", who: TELLERS, input: z.strictObject({ loan: id, amount: money, from, principalOnly: z.boolean().default(false) }),
    second: async (c, x) => otherOwner(c, x.from, (await one<{ customer: string }>(c.q, "select customer from loan where id = $1", [x.loan]))?.customer, x.amount),
    run: async (c, x) => { const entry = await payLoan(c, x.loan, x.amount, x.from, x.principalOnly); const receipt = await windowReceipt(c, { what: "Loan payment", amount: x.amount, loan: x.loan, from: x.from }); return { loan: x.loan, entry, receipt }; },
  }),
  "loan.undo": def({
    title: "Undo a loan payment", who: LENDERS, input: z.strictObject({ loan: id, n: z.number().int().positive(), why: text }), second: () => "Undoing a payment needs a second person.",
    run: async (c, x) => ({ loan: x.loan, entry: await undoEvent(c, x.loan, x.n) }),
  }),
  "loan.rate": def({
    title: "Change a loan's rate", who: LENDERS, input: z.strictObject({ loan: id, rate, why: text.optional() }), second: () => "A new rate needs a second person.",
    run: async (c, x) => {
      if ((await getLoan(c, x.loan)).weights.length > 1) throw new RuleError("Partner lenders own parts of this loan at the old rate. Ask them for a new rate on the loan's page.");
      if (await one(c.q, "select 1 from loan_part where loan = $1 and status <> 'declined'", [x.loan])) throw new RuleError("A part of this loan is offered for sale. Finish the sale or take the offer back first.");
      if (await one(c.q, "select 1 from loan_float where loan = $1", [x.loan])) throw new RuleError("This loan follows a public rate. Its rate changes on its change days.");
      const rules = await loadRules(c.q, c.bank.cfg.kind), top = ruleOn(rules, "top-rate", c.bank.cfg.kind, c.day);
      if (top && Number(x.rate) > Number(top.value)) throw new RuleError(`The law does not allow this. The highest rate is ${top.value}%.`);
      const l = await getLoan(c, x.loan);
      await mustKeepCap(c, l.id, x.rate);
      if (await isInsider(c, l.customer)) {
        // The new rate must pass the same test as the first one.
        const terms = (await testLoan(c, { customer: l.customer, ownPart: 0, rate: x.rate, id: l.id })).filter((f) => f.id === "insider-terms");
        mustPass(terms);
        if (noPeer(terms)) await reasonAndBoard(c, l.id, `${l.id} rate ${Number(x.rate)}`, x.why);
      }
      await noteChange(c, "loan rate", x.loan, "rate", (await getLoan(c, x.loan)).state?.rate, x.rate);
      return change(c, x.loan, { type: "rate", day: c.day, rate: x.rate }, `New rate ${x.rate}%`);
    },
  }),
  "loan.waive": def({ title: "Take off a late fee", who: LENDERS, input: z.strictObject({ loan: id, amount: money }), second: async (c, x) => (await giveBackSecond(c, x.amount)) ?? overToday(c, "waive", x.amount, "in late fees taken off"), run: (c, x) => change(c, x.loan, { type: "waive", day: c.day, amount: x.amount }, "Late fee taken off") }),
  "loan.resume": def({ title: "Count interest again", who: LENDERS, input: z.strictObject({ loan: id }), second: () => "This needs a second person.", run: (c, x) => change(c, x.loan, { type: "resume", day: c.day }, "Interest counts as income again") }),
  "loan.lose": def({ title: "Write off a loan", who: LENDERS, input: z.strictObject({ loan: id, why: text }), second: () => "A write-off needs a second person.", run: (c, x) => change(c, x.loan, { type: "lose", day: c.day }, "Loan written off") }),
  "loan.autopay": def({
    title: "Pay a loan from an account each month", who: TELLERS, input: z.strictObject({ loan: id, deposit: id.nullable() }),
    run: async (c, x) => { const l = await activeLoan(c, x.loan); if (x.deposit) { const d = await getDeposit(c, x.deposit); if (d.customer !== l.customer || d.type === "certificate") throw new RuleError("Choose a checking or savings account of the borrower."); if (await actTogether(c.q, x.deposit)) throw new RuleError("The owners of this account must act together. An automatic payment cannot be set up from it."); } await c.q.query("update loan set autopay = $2 where id = $1", [l.id, x.deposit]); return { loan: l.id }; },
  }),
  "part.answer": def({
    title: "Answer a partner's offer", who: BOSSES, input: z.strictObject({ part: id, yes: z.boolean() }), second: (_c, x) => (x.yes ? "Buying a part of a loan needs a second person." : null),
    run: async (c, x) => {
      const b = await one<BoughtRow>(c.q, "select * from bought where id = $1 for update", [x.part]);
      if (b?.status !== "offered") throw new RuleError("There is no open offer with that number.");
      const checks = await testPart(c, b, b.id);
      if (x.yes) {
        mustPass(checks);
        // A part that we buy is a loan of ours too.
        const total = await boughtTotal(c.q, b), top = await boardAmount(c);
        await committee(c, b.id, total, null);
        if (total > top && !(await boardSaidYes(c, b.id))) throw new RuleError(`With this part the borrower is above ${usd(top)}, so the board must say yes. It did not yet.`);
      }
      await c.q.query("update bought set status = $2, checks = $3 where id = $1", [b.id, x.yes ? "accepted" : "declined", JSON.stringify(checks)]);
      await send(c, b.lender, { type: "answer", loan: b.loan, yes: x.yes });
      return { part: b.id };
    },
  }),
} });
