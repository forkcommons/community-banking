// Wires, instant payments, and bill pay. F5, F6 and F7 of the gap report.
import { balance, getDeposit } from "../ledger.ts";
import { GL, ruleOn, usd } from "@cb/engine";
import type { Cents, Day } from "@cb/engine";
import { addBusinessDays } from "@cb/engine";
import { z } from "zod";
import { BOSSES, date, def, id, money, OFFICE, TELLERS } from "../define.ts";
import type { Role } from "../define.ts";
import { loadRules, many, one } from "../db.ts";
import { lockMoneyChecks, outOn } from "../limits.ts";
import type { Report } from "../reports.ts";
import { area } from "../registry.ts";
import {
  addPayeeFor, addPlanFor, answerInstant, callbackWire, clearBankChecks, expireInstant, instantAnswerInput, instantRecallInput, instantReceiveInput, instantSendInput, markReturned, maskAccount, newPayeeLimit,
  newWireFor, payBillFor, payeeOfOwner, payeeAddInput, payeeStopInput, paymentSendInput, paymentStopInput, planStopInput, proofPayments, receiveInstant, receiveWire, recallInstant, runDuePayments,
  sendBackWire, sendInstantFor, sendWire, stopPayee, stopPayment, stopPlan, stopWire, wireCallbackInput, wireNewInput, wireReceiveInput, wireSendBackInput, wireSendInput, wireStopInput,
} from "./payments/actions.ts";
import type { InstantRow, PaymentRow, PayeeRow, PlanRow, WireRow } from "./payments/actions.ts";
import { day as practiceDay, end as practiceEnd, start as practiceStart } from "./payments/practice.ts";
import { INSTANT_DAY_MAX, INSTANT_MAX, PAY_DAY_MAX, PAY_MAX, SANCTIONS_NAMES, WIRE_CUTOFF, WIRE_FEE } from "./payments/pretend.ts";

/** Who may see customers and their money. The board and the admin work without names. */
const SEE: Role[] = ["teller", "lender", "manager", "operations", "compliance", "auditor"];

const WIRE_STATE: Record<string, string> = { callback: "Waits for a call-back check", ready: "Call-back done, ready to send", sent: "Sent", received: "Put in the account", unclear: "Unclear: held, not in an account", sentback: "Sent back", stopped: "Stopped before it went" };
const INSTANT_STATE: Record<string, string> = { asked: "Needs a yes or no before the day closes", received: "Put in the account", refused: "We said no", expired: "Expired: no answer in time", sent: "Sent", notsure: "Not sure: no answer came", returned: "Came back", settled: "Settled: the receiver has it", declined: "The other bank said no" };
const PAY_STATE: Record<string, string> = { scheduled: "Scheduled after the cut-off", sent: "Sent", stopped: "Stopped before it went", failed: "Did not go", returned: "Came back" };

const wireProblem = (w: WireRow): string | null => (w.direction === "out" && w.status === "callback" ? "Waits for the call-back check." : w.direction === "out" && w.status === "ready" ? "The call-back check is done. Ready to send." : w.status === "unclear" ? "Money is held, not in an account. Send it back or find the owner." : null);
const instantProblem = (i: InstantRow): string | null => (i.unclear_acct ? "Came back to a blocked or closed account. The money is held as unclear. A person must look." : i.direction === "in" && i.status === "asked" ? "Needs a yes or no before the day closes." : i.direction === "out" && i.status === "notsure" ? "No answer came. Ask the other bank to give back the money." : null);
const payProblem = (p: PaymentRow): string | null => (p.status === "failed" ? `Did not go: ${p.why ?? "no reason given"}.` : p.status === "scheduled" ? `Goes on ${p.go_day}.` : null);

const WIRE_OPEN = "((w.direction = 'out' and w.status in ('callback','ready')) or w.status = 'unclear')";
const INSTANT_OPEN = "((i.direction = 'in' and i.status = 'asked') or (i.direction = 'out' and i.status = 'notsure') or i.unclear_acct is not null)";
const PAY_OPEN = "p.status in ('failed','scheduled')";
const WIRE_COLS = "w.id, w.direction, w.deposit, w.customer, w.sender, w.sender_address, w.receiver, w.receiver_address, w.bank, w.routing, right(w.account, 4) account_last4, w.amount, w.fee, w.reason, w.status, w.after_cutoff, w.effective, w.sent_day, w.called_by, w.called_number, w.callback_day, w.callback_staff, w.stopped_why, w.sanctions, w.record, w.keep_until, w.unclear_acct, w.entry, w.pacs, w.day, w.made_by, w.returned_day, w.returned_why";
const INSTANT_COLS = "i.id, i.direction, i.deposit, i.customer, i.name, i.bank, i.routing, right(i.account, 4) account_last4, i.amount, i.status, i.asked_day, i.answered_day, i.answer, i.fraud_ok, i.entry, i.return_entry, i.unclear_acct, i.day, i.made_by";

/** Why the daily total of money out for one customer needs a second person, or null. */
const dailyWhy = (used: Cents, amount: Cents, limit: Cents): string | null => (used + amount > limit ? `The money that leaves for this customer on this bank day would pass ${usd(limit)}. A second person must say yes.` : null);

export default area({
  id: "payments",
  tables: [["pay_payee", "id"], ["pay_plan", "id"], ["pay_wire", "id"], ["pay_instant", "id"], ["pay_payment", "id"], ["pay_setting", "key"]],
  sequences: ["pay_payee_no", "pay_wire_no", "pay_instant_no", "pay_payment_no", "pay_plan_no", "pay_unclear_no"],
  approval: async (q, type, input) => {
    if (type !== "wire.send" || typeof input["wire"] !== "string") return null;
    const w = await one<WireRow & { made_name: string | null; callback_name: string | null }>(q, `select w.*, m.name made_name, cb.name callback_name from pay_wire w left join staff m on m.id = w.made_by left join staff cb on cb.id = w.callback_staff where w.id = $1`, [input["wire"]]);
    if (!w) return null;
    return `Wire ${w.id}: ${usd(w.amount)} from ${w.sender} to ${w.receiver} at ${w.bank}, account ends in ${w.account.slice(-4)}. Typed by ${w.made_name ?? w.made_by ?? "a person"}. Call-back check by ${w.callback_name ?? w.called_by ?? "a person"} (${w.called_by ?? "a person"} at ${w.called_number ?? "a number on file"}).`;
  },
  commands: {
    "wire.new": def({ title: "Make a wire", who: TELLERS, input: wireNewInput, hide: (x) => maskAccount(x), run: async (c, x) => { const d = await getDeposit(c, x.deposit); return newWireFor(c, d.customer, x); } }),
    "wire.callback": def({ title: "Record a wire call-back check", who: TELLERS, input: wireCallbackInput, run: (c, x) => callbackWire(c, x) }),
    "wire.stop": def({ title: "Stop a wire before it is sent", who: TELLERS, input: wireStopInput, run: (c, x) => stopWire(c, x) }),
    "wire.send": def({
      title: "Send a wire", who: TELLERS, input: wireSendInput,
      second: async (c, x) => {
        const w = await one<{ amount: Cents; customer: string | null; status: string; direction: string }>(c.q, "select amount, customer, status, direction from pay_wire where id = $1", [x.wire]);
        if (!w || w.direction !== "out" || w.status !== "ready" || !w.customer) return null;
        await lockMoneyChecks(c, w.customer);
        return dailyWhy(await outOn(c, w.customer, c.day), w.amount, c.bank.cfg.tellerLimit);
      },
      run: (c, x) => sendWire(c, x),
    }),
    "wire.receive": def({ title: "Receive a wire", who: OFFICE, input: wireReceiveInput, hide: (x) => maskAccount(x), run: (c, x) => receiveWire(c, x) }),
    "wire.sendBack": def({ title: "Send back an unclear wire", who: OFFICE, input: wireSendBackInput, run: (c, x) => sendBackWire(c, x) }),
    "instant.receive": def({ title: "Log an instant payment request", who: OFFICE, input: instantReceiveInput, hide: (x) => maskAccount(x), run: (c, x) => receiveInstant(c, x) }),
    "instant.answer": def({ title: "Answer an instant payment request", who: OFFICE, input: instantAnswerInput, run: (c, x) => answerInstant(c, x) }),
    "instant.send": def({
      title: "Send an instant payment", who: TELLERS, input: instantSendInput, hide: (x) => maskAccount(x),
      second: async (c, x) => {
        const d = await one<{ customer: string }>(c.q, "select customer from deposit where id = $1", [x.deposit]);
        if (!d) return null;
        await lockMoneyChecks(c, d.customer);
        return dailyWhy(await outOn(c, d.customer, c.day), x.amount, c.bank.cfg.tellerLimit);
      },
      run: async (c, x) => { const d = await getDeposit(c, x.deposit); return sendInstantFor(c, d.customer, x); },
    }),
    "instant.recall": def({
      title: "Ask for an instant payment back", who: OFFICE, input: instantRecallInput,
      second: async (c, x) => {
        if (!x.returned) return null;
        const r = await one<{ status: string; direction: string }>(c.q, "select status, direction from pay_instant where id = $1", [x.instant]);
        return r?.direction === "out" && ["notsure", "sent"].includes(r.status) ? "Recording that the money came back needs a second person." : null;
      },
      run: (c, x) => recallInstant(c, x),
    }),
    "payee.add": def({ title: "Add a payee", who: TELLERS, input: payeeAddInput, hide: (x) => maskAccount(x), run: (c, x) => addPayeeFor(c, x.customer, x) }),
    "payee.stop": def({ title: "Stop a payee", who: TELLERS, input: payeeStopInput, run: (c, x) => stopPayee(c, x) }),
    "payment.send": def({
      title: "Pay a bill or a friend", who: TELLERS, input: paymentSendInput,
      second: async (c, x) => {
        const d = await one<{ customer: string }>(c.q, "select customer from deposit where id = $1", [x.deposit]);
        const p = await one<{ customer: string; day: Day }>(c.q, "select customer, day from pay_payee where id = $1", [x.payee]);
        if (!d || !p || !(await payeeOfOwner(c.q, { id: x.deposit, customer: d.customer }, p.customer))) return null;
        await lockMoneyChecks(c, d.customer);
        const goDay = x.way !== "instant" && x.afterCutoff ? addBusinessDays(c.day, 1) : c.day, top = c.bank.cfg.tellerLimit;
        const over = dailyWhy(await outOn(c, d.customer, goDay), x.amount, top);
        if (over) return over;
        const newLimit = await newPayeeLimit(c.q);
        return p.day === c.day && x.amount > newLimit ? `A payment to a brand new payee above ${usd(newLimit)} on the same day needs a second person.` : null;
      },
      run: async (c, x) => { const d = await getDeposit(c, x.deposit); return payBillFor(c, d.customer, x); },
    }),
    "payment.stop": def({ title: "Stop a bill payment (before it goes, or clear one that did not go)", who: TELLERS, input: paymentStopInput, run: (c, x) => stopPayment(c, x) }),
    "plan.add": def({
      title: "Add a monthly repeat payment", who: TELLERS,
      input: z.strictObject({ deposit: id, payee: id, amount: money, way: z.enum(["transfer", "instant", "check"]), first: date, fraudOk: z.boolean().default(false) }),
      second: async (c, x) => {
        const d = await one<{ customer: string }>(c.q, "select customer from deposit where id = $1", [x.deposit]);
        const p = await one<{ customer: string; day: Day }>(c.q, "select customer, day from pay_payee where id = $1", [x.payee]);
        if (!d || !p || p.customer !== d.customer || x.first < c.day) return null;
        await lockMoneyChecks(c, d.customer);
        const top = c.bank.cfg.tellerLimit;
        if (x.amount > top) return `A repeat payment above ${usd(top)} needs a second person.`;
        if (x.first === c.day) {
          const over = dailyWhy(await outOn(c, d.customer, c.day), x.amount, top);
          if (over) return over;
          const newLimit = await newPayeeLimit(c.q);
          if (p.day === c.day && x.amount > newLimit) return `A payment to a brand new payee above ${usd(newLimit)} on the same day needs a second person.`;
        }
        return null;
      },
      run: async (c, x) => { const d = await getDeposit(c, x.deposit); return addPlanFor(c, d.customer, x); },
    }),
    "plan.stop": def({ title: "Stop a monthly repeat payment", who: TELLERS, input: planStopInput, run: (c, x) => stopPlan(c, x) }),
    "pay.setting": def({
      title: "Change a payment limit", who: BOSSES, input: z.strictObject({ key: z.literal("new_payee_limit"), cents: z.number().int().min(0).max(100_000_000_000) }),
      second: () => "A payment limit needs a second person.",
      run: async (c, x) => { await c.q.query("insert into pay_setting (key, cents) values ($1,$2) on conflict (key) do update set cents = excluded.cents", [x.key, x.cents]); return { key: x.key, cents: x.cents }; },
    }),
  },
  reads: (t) => {
    t.read("wires", SEE, async (b, w) => {
      const today = await t.today(b), rules = await loadRules(b.pool, b.cfg.kind);
      const out = {
        cutoff: WIRE_CUTOFF, fee: WIRE_FEE, limit: b.cfg.tellerLimit, sanctions: SANCTIONS_NAMES,
        recordAt: Number(ruleOn(rules, "wire-record", b.cfg.kind, today)?.value ?? 300000),
        keepYears: Number(ruleOn(rules, "wire-keep", b.cfg.kind, today)?.value ?? 5),
        wires: await many<WireRow & { customer_name: string | null }>(b.pool, `select ${WIRE_COLS}, c.name customer_name from pay_wire w left join customer c on c.id = w.customer order by w.day desc, w.id desc limit 80`),
        open: await many<WireRow & { customer_name: string | null }>(b.pool, `select ${WIRE_COLS}, c.name customer_name from pay_wire w left join customer c on c.id = w.customer where ${WIRE_OPEN} order by w.day, w.id`),
      };
      await t.hide(b, w, [out.wires, (x) => [x.customer, x.deposit], "sender sender_address receiver receiver_address customer_name account_last4 amount fee reason called_number stopped_why"], [out.open, (x) => [x.customer, x.deposit], "sender sender_address receiver receiver_address customer_name account_last4 amount fee reason called_number stopped_why"]);
      return out;
    });
    t.read("instant", SEE, async (b, w) => {
      const out = {
      limits: { each: INSTANT_MAX, day: INSTANT_DAY_MAX }, fed: await balance(b.pool, GL.fed),
      instant: await many<InstantRow & { customer_name: string }>(b.pool, `select ${INSTANT_COLS}, c.name customer_name from pay_instant i join customer c on c.id = i.customer order by i.day desc, i.id desc limit 100`),
      open: await many<InstantRow & { customer_name: string }>(b.pool, `select ${INSTANT_COLS}, c.name customer_name from pay_instant i join customer c on c.id = i.customer where ${INSTANT_OPEN} order by i.day, i.id`),
    };
      await t.hide(b, w, [out.instant, (x) => [x.customer, x.deposit], "name customer_name account_last4 amount answer"], [out.open, (x) => [x.customer, x.deposit], "name customer_name account_last4 amount answer"]);
      return out;
    });
    t.read("bill-pay", SEE, async (b, w) => {
      const out = {
      cutoff: WIRE_CUTOFF, limits: { each: PAY_MAX, day: PAY_DAY_MAX }, tellerLimit: b.cfg.tellerLimit, newPayee: await newPayeeLimit(b.pool),
      payees: await many<PayeeRow & { customer_name: string }>(b.pool, "select p.id, p.customer, p.name, p.address, p.routing, right(p.account, 4) account_last4, p.type, p.check_name, p.status, p.stopped_why, p.day, p.made_by, c.name customer_name from pay_payee p join customer c on c.id = p.customer order by p.id"),
      plans: await many<PlanRow & { customer_name: string; payee_name: string }>(b.pool, "select r.*, c.name customer_name, y.name payee_name from pay_plan r join customer c on c.id = r.customer join pay_payee y on y.id = r.payee order by r.id"),
      payments: await many<PaymentRow & { customer_name: string; payee_name: string }>(b.pool, "select p.*, c.name customer_name, y.name payee_name from pay_payment p join customer c on c.id = p.customer join pay_payee y on y.id = p.payee order by p.day desc, p.id desc limit 100"),
      open: await many<PaymentRow & { customer_name: string; payee_name: string }>(b.pool, `select p.*, c.name customer_name, y.name payee_name from pay_payment p join customer c on c.id = p.customer join pay_payee y on y.id = p.payee where ${PAY_OPEN} order by p.day, p.id`),
    };
      await t.hide(b, w, [out.payees, (x) => [x.customer, x.id], "name address account_last4 customer_name check_name stopped_why"], [out.plans, (x) => [x.customer, x.deposit], "amount customer_name payee_name"], [out.payments, (x) => [x.customer, x.deposit], "customer_name payee_name amount why check_text"], [out.open, (x) => [x.customer, x.deposit], "customer_name payee_name amount why check_text"]);
      return out;
    });
    t.read("payments", SEE, async (b, w) => {
      const wires = await many<WireRow & { customer_name: string | null }>(b.pool, `select ${WIRE_COLS}, c.name customer_name from pay_wire w left join customer c on c.id = w.customer order by w.day desc, w.id desc limit 100`);
      const openWires = await many<WireRow & { customer_name: string | null }>(b.pool, `select ${WIRE_COLS}, c.name customer_name from pay_wire w left join customer c on c.id = w.customer where ${WIRE_OPEN} order by w.day, w.id`);
      const inst = await many<InstantRow & { customer_name: string }>(b.pool, `select ${INSTANT_COLS}, c.name customer_name from pay_instant i join customer c on c.id = i.customer order by i.day desc, i.id desc limit 100`);
      const openInst = await many<InstantRow & { customer_name: string }>(b.pool, `select ${INSTANT_COLS}, c.name customer_name from pay_instant i join customer c on c.id = i.customer where ${INSTANT_OPEN} order by i.day, i.id`);
      const pays = await many<PaymentRow & { customer_name: string; payee_name: string }>(b.pool, "select p.*, c.name customer_name, y.name payee_name from pay_payment p join customer c on c.id = p.customer join pay_payee y on y.id = p.payee order by p.day desc, p.id desc limit 100");
      const openPays = await many<PaymentRow & { customer_name: string; payee_name: string }>(b.pool, `select p.*, c.name customer_name, y.name payee_name from pay_payment p join customer c on c.id = p.customer join pay_payee y on y.id = p.payee where ${PAY_OPEN} order by p.day, p.id`);
      const wireRow = (w: WireRow & { customer_name: string | null }) => ({ id: w.id, kind: "Wire", day: w.day, customer: w.customer, customerName: w.customer_name, name: w.direction === "out" ? `${w.sender} to ${w.receiver} at ${w.bank}` : `${w.sender} at ${w.bank} to ${w.receiver}`, amount: w.amount, state: WIRE_STATE[w.status] ?? w.status, problem: wireProblem(w), page: "wires" });
      const instRow = (i: InstantRow & { customer_name: string }) => ({ id: i.id, kind: "Instant", day: i.day, customer: i.customer, customerName: i.customer_name, name: i.direction === "in" ? `From ${i.name} at ${i.bank}` : `To ${i.name} at ${i.bank}`, amount: i.amount, state: INSTANT_STATE[i.status] ?? i.status, problem: instantProblem(i), page: "instant" });
      const payRow = (p: PaymentRow & { customer_name: string; payee_name: string }) => ({ id: p.id, kind: "Bill pay", day: p.day, customer: p.customer, customerName: p.customer_name, name: `${p.payee_name} (${p.way})`, amount: p.amount, state: PAY_STATE[p.status] ?? p.status, problem: payProblem(p), page: "bill-pay" });
      const rows = [...new Map([...wires.map(wireRow), ...openWires.map(wireRow), ...inst.map(instRow), ...openInst.map(instRow), ...pays.map(payRow), ...openPays.map(payRow)].map((r) => [`${r.kind}:${r.id}`, r])).values()]
        .sort((a, b) => (a.day < b.day ? 1 : a.day > b.day ? -1 : a.id < b.id ? 1 : -1));
      const tasks = await many<{ text: string; due: Day | null; who: Role; page: string; about: string | null; whose?: string[] }>(b.pool, "select text, due, who, page, about, whose from task where area = 'payments' and done is null order by due nulls last, id");
      const out = { rows, tasks, problems: openWires.length + openInst.length + openPays.length };
      await t.hide(b, w, [out.rows, (x) => [x.customer], "customerName name amount problem"], [out.tasks, (x) => [x.about, x.whose], "text"]); for (const x of out.tasks) delete x["whose"];
      return out;
    });
  },
  reports: {
    "wire-records": {
      title: "Wire records, $3,000 or more", who: ["manager", "operations", "compliance", "auditor"],
      run: async (q, _bank, from, to): Promise<Report> => {
        const rows = await many<{ id: string; day: Day; direction: string; status: string; sender: string; sender_address: string | null; receiver: string; receiver_address: string | null; bank: string; account: string; amount: Cents; reason: string; called_by: string | null; called_number: string | null; effective: Day | null; keep_until: Day | null; entry: number | null }>(q,
          "select id, day, direction, status, sender, sender_address, receiver, receiver_address, bank, account, amount, reason, called_by, called_number, effective, keep_until, entry from pay_wire where record and status not in ('callback','ready','stopped') and day between $1 and $2 order by day, id", [from, to]);
        return {
          title: "Wire records, $3,000 or more",
          note: "31 CFR 1020.410(a) asks for the sender, receiver, bank, amount, date and instructions of each wire of $3,000 or more. 31 CFR 1010.430(d) says to keep each record for 5 years. The keep-until day is in the last column. A wire that was never sent is not a record.",
          heads: ["Day", "Wire", "Way", "State", "Sender", "Sender address", "Receiver", "Receiver address", "Bank", "Receiver account", "$Amount", "Instructions", "Call-back", "Effective", "Keep until", "Entry"],
          rows: rows.map((r) => [r.day, r.id, r.direction === "out" ? "Out" : "In", WIRE_STATE[r.status] ?? r.status, r.sender, r.sender_address ?? "", r.receiver, r.receiver_address ?? "", r.bank, r.account, r.amount, r.reason, r.called_by ? `${r.called_by}, ${r.called_number ?? ""}` : "", r.effective, r.keep_until, r.entry]),
        };
      },
    },
  },
  early: (c) => runDuePayments(c),
  night: async (c): Promise<Record<string, number>> => {
    const expired = await expireInstant(c), returned = await markReturned(c), cleared = await clearBankChecks(c), n: Record<string, number> = {};
    if (expired) n["instantExpired"] = expired; if (returned) n["paymentsReturned"] = returned; if (cleared) n["checksCleared"] = cleared;
    return n;
  },
  proof: (q) => proofPayments(q),
  practice: { start: practiceStart, day: practiceDay, end: practiceEnd },
});
