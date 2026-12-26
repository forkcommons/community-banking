// Wires, instant payments, and bill pay. F5, F6 and F7 of the gap report.
import { balance, getDeposit } from "../ledger.ts";
import { GL, ruleOn, usd } from "@cb/engine";
import type { Cents, Day } from "@cb/engine";
import { z } from "zod";
import { date, def, id, money, OFFICE, TELLERS } from "../define.ts";
import type { Role } from "../define.ts";
import { loadRules, many, one } from "../db.ts";
import type { Report } from "../reports.ts";
import { area } from "../registry.ts";
import {
  addPayeeFor, addPlanFor, answerInstant, callbackWire, expireInstant, instantAnswerInput, instantRecallInput, instantReceiveInput, instantSendInput, newWireFor,
  payBillFor, payeeAddInput, paymentSendInput, paymentStopInput, planStopInput, proofPayments, receiveInstant, receiveWire, recallInstant, runDuePayments,
  sendBackWire, sendInstantFor, sendWire, stopPayment, stopPlan, wireCallbackInput, wireNewInput, wireReceiveInput, wireSendBackInput, wireSendInput,
} from "./payments/actions.ts";
import type { InstantRow, PaymentRow, PayeeRow, PlanRow, WireRow } from "./payments/actions.ts";
import { day as practiceDay, end as practiceEnd, start as practiceStart } from "./payments/practice.ts";
import { INSTANT_DAY_MAX, INSTANT_MAX, PAY_DAY_MAX, PAY_MAX, SANCTIONS_NAMES, WIRE_CUTOFF, WIRE_FEE } from "./payments/pretend.ts";

/** Who may see customers and their money. The board and the admin work without names. */
const SEE: Role[] = ["teller", "lender", "manager", "operations", "compliance", "auditor"];

const WIRE_STATE: Record<string, string> = { callback: "Waits for a call-back check", ready: "Call-back done, ready to send", sent: "Sent", received: "Put in the account", unclear: "Unclear: held, not in an account", sentback: "Sent back" };
const INSTANT_STATE: Record<string, string> = { asked: "Needs a yes or no before the day closes", received: "Put in the account", refused: "We said no", expired: "Expired: no answer in time", sent: "Sent", notsure: "Not sure: no answer came", returned: "Came back", settled: "Settled: the receiver has it", declined: "The other bank said no" };
const PAY_STATE: Record<string, string> = { scheduled: "Scheduled after the cut-off", sent: "Sent", stopped: "Stopped before it went", failed: "Did not go" };

const wireProblem = (w: WireRow): string | null => (w.direction === "out" && w.status === "callback" ? "Waits for the call-back check." : w.direction === "out" && w.status === "ready" ? "The call-back check is done. Ready to send." : w.status === "unclear" ? "Money is held, not in an account. Send it back or find the owner." : null);
const instantProblem = (i: InstantRow): string | null => (i.direction === "in" && i.status === "asked" ? "Needs a yes or no before the day closes." : i.direction === "out" && i.status === "notsure" ? "No answer came. Ask the other bank to give back the money." : i.status === "expired" ? "Expired: no answer came in time." : null);
const payProblem = (p: PaymentRow): string | null => (p.status === "failed" ? `Did not go: ${p.why ?? "no reason given"}.` : p.status === "scheduled" ? `Goes on ${p.go_day}.` : null);

export default area({
  id: "payments",
  tables: [["pay_payee", "id"], ["pay_plan", "id"], ["pay_wire", "id"], ["pay_instant", "id"], ["pay_payment", "id"]],
  sequences: ["pay_payee_no", "pay_wire_no", "pay_instant_no", "pay_payment_no", "pay_plan_no", "pay_bank_check_no", "pay_unclear_no"],
  commands: {
    "wire.new": def({ title: "Make a wire", who: TELLERS, input: wireNewInput, run: async (c, x) => { const d = await getDeposit(c, x.deposit); return newWireFor(c, d.customer, x); } }),
    "wire.callback": def({ title: "Record a wire call-back check", who: TELLERS, input: wireCallbackInput, run: (c, x) => callbackWire(c, x) }),
    "wire.send": def({
      title: "Send a wire", who: TELLERS, input: wireSendInput,
      second: async (c, x) => { const w = await one<{ amount: Cents }>(c.q, "select amount from pay_wire where id = $1", [x.wire]); return w && w.amount > c.bank.cfg.tellerLimit ? `A wire above ${usd(c.bank.cfg.tellerLimit)} needs a second person.` : null; },
      run: (c, x) => sendWire(c, x),
    }),
    "wire.receive": def({ title: "Receive a wire", who: OFFICE, input: wireReceiveInput, run: (c, x) => receiveWire(c, x) }),
    "wire.sendBack": def({ title: "Send back an unclear wire", who: OFFICE, input: wireSendBackInput, run: (c, x) => sendBackWire(c, x) }),
    "instant.receive": def({ title: "Log an instant payment request", who: OFFICE, input: instantReceiveInput, run: (c, x) => receiveInstant(c, x) }),
    "instant.answer": def({ title: "Answer an instant payment request", who: OFFICE, input: instantAnswerInput, run: (c, x) => answerInstant(c, x) }),
    "instant.send": def({
      title: "Send an instant payment", who: TELLERS, input: instantSendInput,
      run: async (c, x) => { const d = await getDeposit(c, x.deposit); return sendInstantFor(c, d.customer, x); },
    }),
    "instant.recall": def({ title: "Ask for an instant payment back", who: OFFICE, input: instantRecallInput, run: (c, x) => recallInstant(c, x) }),
    "payee.add": def({ title: "Add a payee", who: TELLERS, input: payeeAddInput, run: (c, x) => addPayeeFor(c, x.customer, x) }),
    "payment.send": def({
      title: "Pay a bill or a friend", who: TELLERS, input: paymentSendInput,
      run: async (c, x) => { const d = await getDeposit(c, x.deposit); return payBillFor(c, d.customer, x); },
    }),
    "payment.stop": def({ title: "Stop a bill payment before it goes", who: TELLERS, input: paymentStopInput, run: (c, x) => stopPayment(c, x) }),
    "plan.add": def({
      title: "Add a monthly repeat payment", who: TELLERS,
      input: z.strictObject({ deposit: id, payee: id, amount: money, way: z.enum(["transfer", "instant", "check"]), first: date }),
      run: async (c, x) => { const d = await getDeposit(c, x.deposit); return addPlanFor(c, d.customer, x); },
    }),
    "plan.stop": def({ title: "Stop a monthly repeat payment", who: TELLERS, input: planStopInput, run: (c, x) => stopPlan(c, x) }),
  },
  reads: (t) => {
    t.read("wires", SEE, async (b) => {
      const today = await t.today(b), rules = await loadRules(b.pool, b.cfg.kind);
      return {
        cutoff: WIRE_CUTOFF, fee: WIRE_FEE, limit: b.cfg.tellerLimit, sanctions: SANCTIONS_NAMES,
        recordAt: Number(ruleOn(rules, "wire-record", b.cfg.kind, today)?.value ?? 300000),
        keepYears: Number(ruleOn(rules, "wire-keep", b.cfg.kind, today)?.value ?? 5),
        wires: await many<WireRow & { customer_name: string | null }>(b.pool, "select w.*, c.name customer_name from pay_wire w left join customer c on c.id = w.customer order by w.day desc, w.id desc limit 80"),
      };
    });
    t.read("instant", SEE, async (b) => ({
      limits: { each: INSTANT_MAX, day: INSTANT_DAY_MAX }, fed: await balance(b.pool, GL.fed),
      instant: await many<InstantRow & { customer_name: string }>(b.pool, "select i.*, c.name customer_name from pay_instant i join customer c on c.id = i.customer order by i.day desc, i.id desc limit 100"),
    }));
    t.read("bill-pay", SEE, async (b) => ({
      cutoff: WIRE_CUTOFF, limits: { each: PAY_MAX, day: PAY_DAY_MAX },
      payees: await many<PayeeRow & { customer_name: string }>(b.pool, "select p.*, c.name customer_name from pay_payee p join customer c on c.id = p.customer order by p.id"),
      plans: await many<PlanRow & { customer_name: string; payee_name: string }>(b.pool, "select r.*, c.name customer_name, y.name payee_name from pay_plan r join customer c on c.id = r.customer join pay_payee y on y.id = r.payee order by r.id"),
      payments: await many<PaymentRow & { customer_name: string; payee_name: string }>(b.pool, "select p.*, c.name customer_name, y.name payee_name from pay_payment p join customer c on c.id = p.customer join pay_payee y on y.id = p.payee order by p.day desc, p.id desc limit 100"),
    }));
    t.read("payments", SEE, async (b) => {
      const wires = await many<WireRow & { customer_name: string | null }>(b.pool, "select w.*, c.name customer_name from pay_wire w left join customer c on c.id = w.customer order by w.day desc, w.id desc limit 100");
      const inst = await many<InstantRow & { customer_name: string }>(b.pool, "select i.*, c.name customer_name from pay_instant i join customer c on c.id = i.customer order by i.day desc, i.id desc limit 100");
      const pays = await many<PaymentRow & { customer_name: string; payee_name: string }>(b.pool, "select p.*, c.name customer_name, y.name payee_name from pay_payment p join customer c on c.id = p.customer join pay_payee y on y.id = p.payee order by p.day desc, p.id desc limit 100");
      const rows = [
        ...wires.map((w) => ({ id: w.id, kind: "Wire", day: w.day, customer: w.customer, customerName: w.customer_name, name: w.direction === "out" ? `${w.sender} to ${w.receiver} at ${w.bank}` : `${w.sender} at ${w.bank} to ${w.receiver}`, amount: w.amount, state: WIRE_STATE[w.status] ?? w.status, problem: wireProblem(w), page: "wires" })),
        ...inst.map((i) => ({ id: i.id, kind: "Instant", day: i.day, customer: i.customer, customerName: i.customer_name, name: i.direction === "in" ? `From ${i.name} at ${i.bank}` : `To ${i.name} at ${i.bank}`, amount: i.amount, state: INSTANT_STATE[i.status] ?? i.status, problem: instantProblem(i), page: "instant" })),
        ...pays.map((p) => ({ id: p.id, kind: "Bill pay", day: p.day, customer: p.customer, customerName: p.customer_name, name: `${p.payee_name} (${p.way})`, amount: p.amount, state: PAY_STATE[p.status] ?? p.status, problem: payProblem(p), page: "bill-pay" })),
      ].sort((a, b) => (a.day < b.day ? 1 : a.day > b.day ? -1 : a.id < b.id ? 1 : -1));
      const tasks = await many<{ text: string; due: Day | null; who: Role; page: string; about: string | null }>(b.pool, "select text, due, who, page, about from task where area = 'payments' and done is null order by due nulls last, id");
      return { rows, tasks, problems: rows.filter((x) => x.problem).length };
    });
  },
  reports: {
    "wire-records": {
      title: "Wire records, $3,000 or more", who: ["manager", "operations", "compliance", "auditor"],
      run: async (q, _bank, from, to): Promise<Report> => {
        const rows = await many<{ id: string; day: Day; direction: string; sender: string; receiver: string; bank: string; amount: Cents; called_by: string | null; called_number: string | null; effective: Day | null; keep_until: Day | null; entry: number | null }>(q,
          "select id, day, direction, sender, receiver, bank, amount, called_by, called_number, effective, keep_until, entry from pay_wire where record and day between $1 and $2 order by day, id", [from, to]);
        return {
          title: "Wire records, $3,000 or more",
          note: "31 CFR 1020.410(a) asks for the sender, receiver, bank, amount, date and instructions of each wire of $3,000 or more. 31 CFR 1010.430(d) says to keep each record for 5 years. The keep-until day is in the last column.",
          heads: ["Day", "Wire", "Way", "Sender", "Receiver", "Bank", "$Amount", "Call-back", "Effective", "Keep until", "Entry"],
          rows: rows.map((r) => [r.day, r.id, r.direction === "out" ? "Out" : "In", r.sender, r.receiver, r.bank, r.amount, r.called_by ? `${r.called_by}, ${r.called_number ?? ""}` : "", r.effective, r.keep_until, r.entry]),
        };
      },
    },
  },
  early: (c) => runDuePayments(c),
  night: async (c): Promise<Record<string, number>> => { const n = await expireInstant(c); return n ? { instantExpired: n } : {}; },
  proof: (q) => proofPayments(q),
  practice: { start: practiceStart, day: practiceDay, end: practiceEnd },
});
