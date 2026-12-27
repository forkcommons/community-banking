// What wires, instant payments and bill pay do. Each action that a customer can start later takes a customer id,
// so that a customer's own screen can call the same function that the staff screen calls today.
import { addBusinessDays, addMonths, dayOfMonth, daysBetween, GL, nextBusinessDay, RuleError, routingOk, ruleOn, usd } from "@cb/engine";
import type { Cents, Day } from "@cb/engine";
import { z } from "zod";
import { id, money, text } from "../../define.ts";
import { available, balance, getDeposit, mustHave, post } from "../../ledger.ts";
import type { Ctx, DepositRow } from "../../ledger.ts";
import { loadRules, many, one } from "../../db.ts";
import type { Q } from "../../db.ts";
import { addTask, finishTask } from "../../shared.ts";
import { blockOn } from "../../shared.ts";
import { guard } from "../../registry.ts";
import { lockMoneyChecks } from "../../limits.ts";
import { takeFee } from "../../fees.ts";
import { coverFromLine, payBackLine } from "../plans/lines.ts";
import { no } from "../../work.ts";
import { payBankCheck } from "../cash.ts";
import { writeBankCheck } from "../cash/helpers.ts";
import { fedNow, fedwire, INSTANT_DAY_MAX, INSTANT_MAX, NEW_PAYEE_MAX, PAY_DAY_MAX, PAY_MAX, pacs008, payeeNameCheck, pretendCheck, sanctionsMatch, sanctionsText, WIRE_FEE } from "./pretend.ts";

const routeNumber = z.string().refine(routingOk, "That is not a good routing number.");
const accountText = z.string().regex(/^[0-9A-Za-z-]{1,17}$/, "An account number has 1 to 17 letters or digits.");
export const nextId = async (c: Ctx, seq: string, prefix: string): Promise<string> => no((await one<{ n: number }>(c.q, "select nextval($1::regclass) n", [seq]))!.n, prefix, 4);
/** Hides an account number in the action log. The last four stay. */
export const maskAccount = <T extends { account: string }>(x: T): object => ({ ...x, account: x.account.length > 4 ? `(ends in ${x.account.slice(-4)})` : "(hidden)" });
/** The most that one person can pay a payee added today without a second person. */
export const newPayeeLimit = async (q: Q): Promise<Cents> => (await one<{ cents: Cents }>(q, "select cents from pay_setting where key = 'new_payee_limit'"))?.cents ?? NEW_PAYEE_MAX;

/** Owners who must sign together cannot set up a payment that goes on a later day without a signed slip. */
async function togetherStop(c: Ctx, deposit: string, what: string): Promise<void> {
  if (await one(c.q, "select 1 from cust_account where deposit = $1 and together", [deposit])) throw new RuleError(`The owners of this account must act together. ${what} cannot be set up from this account.`);
}

export interface WireRow {
  id: string; direction: "out" | "in"; deposit: string | null; customer: string | null;
  sender: string; sender_address: string | null; receiver: string; receiver_address: string | null;
  bank: string; routing: string; account: string; amount: Cents; fee: Cents; reason: string;
  status: "callback" | "ready" | "sent" | "received" | "unclear" | "sentback" | "stopped";
  after_cutoff: boolean; effective: Day | null; sent_day: Day | null; called_by: string | null; called_number: string | null; callback_day: Day | null; callback_staff: string | null;
  stopped_why: string | null; stopped_day: Day | null;
  sanctions: string; record: boolean; keep_until: Day | null; unclear_acct: string | null; entry: number | null; pacs: string | null;
  day: Day; made_by: string | null; returned_day: Day | null; returned_entry: number | null; returned_why: string | null;
}
export interface InstantRow {
  id: string; direction: "in" | "out"; deposit: string; customer: string; name: string; bank: string; routing: string | null; account: string | null;
  amount: Cents; status: "asked" | "received" | "refused" | "expired" | "sent" | "notsure" | "returned" | "settled" | "declined";
  asked_day: Day; answered_day: Day | null; answer: string | null; fraud_ok: boolean; entry: number | null; return_entry: number | null; unclear_acct: string | null; day: Day; made_by: string | null; from_line: Cents;
}
export interface PayeeRow { id: string; customer: string; name: string; address: string; routing: string; account: string; type: "checking" | "savings"; check_name: string; status: "active" | "stopped"; stopped_why: string | null; stopped_day: Day | null; day: Day; made_by: string | null }
export interface PlanRow { id: string; customer: string; deposit: string; payee: string; amount: Cents; way: "transfer" | "instant" | "check"; day_of_month: number; next_due: Day; status: "active" | "stopped"; day: Day; made_by: string | null }
export interface PaymentRow {
  id: string; customer: string; deposit: string; payee: string; amount: Cents; way: "transfer" | "instant" | "check";
  status: "scheduled" | "sent" | "stopped" | "failed" | "returned"; after_cutoff: boolean; go_day: Day; done_day: Day | null; why: string | null;
  transfer: number | null; instant: string | null; check_no: string | null; check_text: string | null; entry: number | null; clear_day: Day | null; clear_entry: number | null; plan: string | null; day: Day; made_by: string | null;
}

async function wireRules(c: Ctx): Promise<{ at: Cents; years: number }> {
  const rules = await loadRules(c.q, c.bank.cfg.kind);
  return { at: Number(ruleOn(rules, "wire-record", c.bank.cfg.kind, c.day)?.value ?? 300000), years: Number(ruleOn(rules, "wire-keep", c.bank.cfg.kind, c.day)?.value ?? 5) };
}

/* ---------- Wires ---------- */

export const wireNewInput = z.strictObject({
  deposit: id, sender: text, receiver: text, bank: text, routing: routeNumber, account: accountText,
  receiverAddress: text.optional(), amount: money, reason: text, abroad: z.boolean().default(false), afterCutoff: z.boolean().default(false),
});
export type WireNewInput = z.infer<typeof wireNewInput>;

export async function newWireFor(c: Ctx, customer: string, x: WireNewInput): Promise<{ wire: string; fee: Cents; record: boolean; keepUntil: Day | null; effectiveHint: Day }> {
  if (x.abroad) throw new RuleError("We do not send money to other countries. This bank does not offer remittance transfers, which federal rules (12 CFR 1005 subpart B) cover.");
  const d = await getDeposit(c, x.deposit);
  if (d.customer !== customer) throw new RuleError("That account is not this customer's.");
  if (d.type === "certificate") throw new RuleError("Money in a certificate must stay until it ends.");
  mustHave(d, x.amount + WIRE_FEE);
  // The sender must be an owner or signer of the account: the main owner or a joint owner, never a beneficiary.
  const owners = await many<{ name: string; address: string | null }>(c.q, `select c.name, c.address from customer c where c.id = $1
    union all select c.name, c.address from deposit_owner o join customer c on c.id = o.customer where o.deposit = $2 and o.role = 'joint'`, [d.customer, d.id]);
  const owner = owners.find((o) => o.name.trim().toLowerCase() === x.sender.trim().toLowerCase());
  if (!owner) throw new RuleError(`The sender must be an owner or signer of account ${d.id}. Choose one of: ${owners.map((o) => o.name).join(", ")}.`);
  const hit = sanctionsMatch(owner.name, x.receiver, x.bank);
  if (hit) throw new RuleError(`That name is on the pretend blocked list (${hit}). Do not send this wire. Tell the compliance officer.`);
  await guard(c, { what: "payee", name: x.receiver, amount: x.amount, kind: "wire-out", customer: d.customer });
  const { at, years } = await wireRules(c);
  const record = x.amount >= at, keep = record ? addMonths(c.day, years * 12) : null;
  const wire = await nextId(c, "pay_wire_no", "W");
  await c.q.query("insert into pay_wire (id, direction, deposit, customer, sender, sender_address, receiver, receiver_address, bank, routing, account, amount, fee, reason, status, after_cutoff, sanctions, record, keep_until, day, made_by) values ($1,'out',$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'callback',$14,$15,$16,$17,$18,$19)",
    [wire, d.id, d.customer, owner.name, owner.address, x.receiver, x.receiverAddress ?? null, x.bank, x.routing, x.account, x.amount, WIRE_FEE, x.reason, x.afterCutoff, sanctionsText(owner.name, x.receiver, x.bank), record, keep, c.day, c.staff]);
  await addTask(c, { area: "payments", text: `Call back ${owner.name} about wire ${wire} to ${x.receiver} for ${usd(x.amount)}.`, due: c.day, who: "teller", page: "wires", about: wire });
  return { wire, fee: WIRE_FEE, record, keepUntil: keep, effectiveHint: x.afterCutoff ? addBusinessDays(c.day, 1) : nextBusinessDay(c.day) };
}

export const wireCallbackInput = z.strictObject({ wire: id, calledBy: text, number: text });

/** The day a phone number went on file for a customer, or null when it is not that customer's current number. */
async function phoneOnFile(c: Ctx, customer: string, since: Day, digits: string, phone: string, hasChange: boolean): Promise<Day | null> {
  if (phone.replace(/\D/g, "") !== digits) return null;
  if (!hasChange) return since;
  const rows = await many<{ day: Day; new: string | null }>(c.q, "select day, new from change where what = 'customer' and id = $1 and field = 'phone' order by n desc", [customer]);
  if (!rows.length) return since;
  const set = rows.find((r) => r.new && r.new.replace(/\D/g, "") === digits);
  return set?.day ?? null;
}

export async function callbackWire(c: Ctx, x: z.infer<typeof wireCallbackInput>): Promise<{ wire: string; status: string }> {
  const w = await one<WireRow>(c.q, "select * from pay_wire where id = $1 for update", [x.wire]);
  if (!w) throw new RuleError(`There is no wire ${x.wire}.`);
  if (w.direction !== "out") throw new RuleError("A call-back check is for a wire that we send.");
  if (w.status === "ready") throw new RuleError("The call-back check was done already.");
  if (w.status === "stopped") throw new RuleError("This wire was stopped before it was sent.");
  if (w.status !== "callback") throw new RuleError("This wire is not waiting for a call-back check.");
  if (!w.customer || !w.deposit) throw new RuleError("This wire has no customer to call back.");
  if (w.made_by === c.staff) throw new RuleError("Another person must do the call-back check. You typed this wire.");
  // The number belongs to the main owner or a joint owner, never a beneficiary.
  const phones = await many<{ customer: string; phone: string; since: Day }>(c.q, `select c.id customer, c.phone, c.since from customer c where c.id = $1 and c.phone is not null
    union all select c.id, c.phone, c.since from deposit_owner o join customer c on c.id = o.customer where o.deposit = $2 and o.role = 'joint' and c.phone is not null`, [w.customer, w.deposit]);
  const digits = x.number.replace(/\D/g, "");
  if (digits.length < 7) throw new RuleError("That number is not on file for this customer. Call back on a number we know.");
  const hasChange = !!(await one(c.q, "select 1 from information_schema.tables where table_schema = 'public' and table_name = 'change'"));
  let match: { phone: string; since: Day } | null = null;
  for (const p of phones) {
    const on = await phoneOnFile(c, p.customer, p.since, digits, p.phone, hasChange);
    if (on) { match = { phone: p.phone, since: on }; break; }
  }
  if (!match) throw new RuleError("That number is not on file for this customer. Call back on a number we know.");
  if (daysBetween(match.since, w.day) < 30) throw new RuleError("That number has not been on file for 30 days. Call back on a number that we have had for 30 days or more.");
  await c.q.query("update pay_wire set status = 'ready', called_by = $2, called_number = $3, callback_day = $4, callback_staff = $5 where id = $1", [w.id, x.calledBy, match.phone, c.day, c.staff]);
  await finishTask(c, "payments", w.id);
  await addTask(c, { area: "payments", text: `Send wire ${w.id} to ${w.receiver} for ${usd(w.amount)}. The call-back check is done.`, due: c.day, who: "teller", page: "wires", about: w.id });
  return { wire: w.id, status: "ready" };
}

export const wireSendInput = z.strictObject({ wire: id });

export async function sendWire(c: Ctx, x: z.infer<typeof wireSendInput>): Promise<{ wire: string; entry: number; fee: Cents; effective: Day }> {
  const w = await one<WireRow>(c.q, "select * from pay_wire where id = $1 for update", [x.wire]);
  if (!w) throw new RuleError(`There is no wire ${x.wire}.`);
  if (w.direction !== "out") throw new RuleError("Only a wire that we send can be sent here.");
  if (w.status === "callback") throw new RuleError("This wire needs its call-back check first.");
  if (w.status === "stopped") throw new RuleError("This wire was stopped before it was sent.");
  if (w.status !== "ready") throw new RuleError("This wire went already. Sent money cannot be taken back.");
  // The second person is neither the person who typed the wire nor the person who did the call-back check.
  if (c.command) {
    const by = await one<{ decided_by: string | null }>(c.q, "select decided_by from command where key = $1", [c.command]);
    if (by?.decided_by && (by.decided_by === w.made_by || by.decided_by === w.callback_staff)) throw new RuleError("Another person must say yes. The person who typed the wire or did its call-back check cannot approve it.");
  }
  const d = await getDeposit(c, w.deposit!);
  await lockMoneyChecks(c, d.customer);
  mustHave(d, w.amount + w.fee);
  const hit = sanctionsMatch(w.sender, w.receiver, w.bank);
  if (hit) throw new RuleError(`That name is on the pretend blocked list (${hit}). Do not send this wire. Tell the compliance officer.`);
  await guard(c, { what: "payee", name: w.receiver, amount: w.amount, kind: "wire-out", customer: d.customer });
  // Work out the day when the wire is sent. The cut-off tick only pushes a wire sent on the same bank day it was typed.
  const late = w.after_cutoff && w.day === c.day, effective = late ? addBusinessDays(c.day, 1) : nextBusinessDay(c.day);
  const entry = await post(c, { kind: "wire-out", memo: `Wire to ${w.receiver} at ${w.bank}`, customer: d.customer }, [[d.id, w.amount], [GL.fed, -w.amount]]);
  const fee = await takeFee(c, d.id, "wire", `Wire fee for ${w.id}`, w.fee);
  const pacs = fedwire.pacs008({ msgId: `${w.id}-${c.day.replaceAll("-", "")}`, created: c.day, settleDay: effective, amount: w.amount, debtorName: w.sender, debtorAddress: w.sender_address, debtorAccount: d.number, debtorRouting: c.bank.cfg.routing, creditorName: w.receiver, creditorAddress: w.receiver_address, creditorAccount: w.account, creditorBank: w.bank, creditorRouting: w.routing, reason: w.reason });
  await c.q.query("update pay_wire set status = 'sent', effective = $2, sent_day = $3, entry = $4, pacs = $5, fee = $6 where id = $1", [w.id, effective, c.day, entry, pacs, fee]);
  await finishTask(c, "payments", w.id);
  return { wire: w.id, entry, fee, effective };
}

export const wireStopInput = z.strictObject({ wire: id, why: text });

export async function stopWire(c: Ctx, x: z.infer<typeof wireStopInput>): Promise<{ wire: string; status: string }> {
  const w = await one<WireRow>(c.q, "select * from pay_wire where id = $1 for update", [x.wire]);
  if (!w) throw new RuleError(`There is no wire ${x.wire}.`);
  if (w.direction !== "out") throw new RuleError("Only a wire that we send can be stopped here.");
  if (w.status === "stopped") throw new RuleError("This wire was stopped already.");
  if (w.status !== "callback" && w.status !== "ready") throw new RuleError("This wire went already. A wire can be stopped only before it is sent.");
  await c.q.query("update pay_wire set status = 'stopped', stopped_why = $2, stopped_day = $3 where id = $1", [w.id, x.why, c.day]);
  await finishTask(c, "payments", w.id);
  return { wire: w.id, status: "stopped" };
}

export const wireReceiveInput = z.strictObject({ account: text, receiver: text, sender: text, bank: text, routing: routeNumber, amount: money, reason: text });

export async function receiveWire(c: Ctx, x: z.infer<typeof wireReceiveInput>): Promise<{ wire: string; to: string; entry: number; record: boolean; keepUntil: Day | null; unclear: string | null }> {
  const hit = sanctionsMatch(x.sender, x.receiver, x.bank);
  if (hit) throw new RuleError(`That name is on the pretend blocked list (${hit}). Do not accept this wire. Tell the compliance officer.`);
  const found = await one<{ id: string; status: string; type: string; customer: string }>(c.q, "select d.id, d.status, p.type, d.customer from deposit d join product p on p.id = d.product where d.number = $1 or d.id = $1", [x.account]);
  const openOk = found && found.status === "open" && found.type !== "certificate";
  // Money that arrives for a blocked account is held as unclear, not refused.
  const held = openOk && (await blockOn(c, found!.id, "in")) !== null;
  const d = openOk && !held ? await getDeposit(c, found!.id) : null;
  await guard(c, { what: "payee", name: x.sender, amount: x.amount, kind: "wire-in", customer: d?.customer ?? null });
  const { at, years } = await wireRules(c);
  const record = x.amount >= at, keep = record ? addMonths(c.day, years * 12) : null;
  const wire = await nextId(c, "pay_wire_no", "W");
  let entry: number, status: "received" | "unclear", unclear: string | null = null, to: string;
  if (d) {
    entry = await post(c, { kind: "wire-in", memo: `Wire from ${x.sender} at ${x.bank}`, customer: d.customer }, [[GL.fed, x.amount], [d.id, -x.amount]]);
    status = "received"; to = d.id;
  } else {
    const n = (await one<{ n: number }>(c.q, "select nextval('pay_unclear_no') n"))!.n;
    unclear = `UW-${String(n).padStart(4, "0")}`;
    await c.q.query("insert into acct (id, gl) values ($1, $2)", [unclear, GL.unclearIn]);
    entry = await post(c, { kind: "wire-in-unclear", memo: `Unclear incoming wire from ${x.sender} at ${x.bank}${held ? " (blocked account)" : ""}`, customer: null }, [[GL.fed, x.amount], [unclear, -x.amount]]);
    status = "unclear"; to = "unclear";
  }
  await c.q.query("insert into pay_wire (id, direction, deposit, customer, sender, sender_address, receiver, receiver_address, bank, routing, account, amount, fee, reason, status, effective, sanctions, record, keep_until, unclear_acct, entry, day, made_by) values ($1,'in',$2,$3,$4,null,$5,null,$6,$7,$8,$9,0,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)",
    [wire, d?.id ?? null, d?.customer ?? null, x.sender, x.receiver, x.bank, x.routing, x.account, x.amount, x.reason, status, c.day, sanctionsText(x.sender, x.receiver, x.bank), record, keep, unclear, entry, c.day, c.staff]);
  if (status === "unclear") await addTask(c, { area: "payments", text: `Unclear incoming wire ${wire} from ${x.sender} for ${usd(x.amount)}. Send it back or find the owner.`, due: addBusinessDays(c.day, 1), who: "operations", page: "wires", about: wire });
  return { wire, to, entry, record, keepUntil: keep, unclear };
}

export const wireSendBackInput = z.strictObject({ wire: id, why: text });

export async function sendBackWire(c: Ctx, x: z.infer<typeof wireSendBackInput>): Promise<{ wire: string; entry: number }> {
  const w = await one<WireRow>(c.q, "select * from pay_wire where id = $1 for update", [x.wire]);
  if (!w) throw new RuleError(`There is no wire ${x.wire}.`);
  if (w.direction !== "in" || w.status !== "unclear" || !w.unclear_acct) throw new RuleError("Only an unclear incoming wire can be sent back.");
  const entry = await post(c, { kind: "wire-back", memo: `Wire ${w.id} sent back: ${x.why}` }, [[w.unclear_acct, w.amount], [GL.fed, -w.amount]]);
  await c.q.query("update pay_wire set status = 'sentback', returned_day = $2, returned_entry = $3, returned_why = $4 where id = $1", [w.id, c.day, entry, x.why]);
  await finishTask(c, "payments", w.id);
  return { wire: w.id, entry };
}

/* ---------- Instant payments ---------- */

export const instantReceiveInput = z.strictObject({ account: text, name: text, bank: text, routing: routeNumber, amount: money });

export async function receiveInstant(c: Ctx, x: z.infer<typeof instantReceiveInput>): Promise<{ instant: string; due: Day }> {
  const hit = sanctionsMatch(x.name, x.bank);
  if (hit) throw new RuleError(`That name is on the pretend blocked list (${hit}). Do not accept this instant payment. Tell the compliance officer.`);
  const found = await one<{ id: string }>(c.q, "select d.id from deposit d join product p on p.id = d.product where (d.number = $1 or d.id = $1) and d.status = 'open' and p.type <> 'certificate'", [x.account]);
  if (!found) throw new RuleError("There is no open checking or savings account with that number. Say no to this instant payment.");
  const d = await getDeposit(c, found.id);
  await guard(c, { what: "payee", name: x.name, amount: x.amount, kind: "instant-in", customer: d.customer });
  const instant = await nextId(c, "pay_instant_no", "I");
  await c.q.query("insert into pay_instant (id, direction, deposit, customer, name, bank, routing, account, amount, status, asked_day, day, made_by) values ($1,'in',$2,$3,$4,$5,$6,$7,$8,'asked',$9,$9,$10)",
    [instant, d.id, d.customer, x.name, x.bank, x.routing, x.account, x.amount, c.day, c.staff]);
  await addTask(c, { area: "payments", text: `Answer instant payment request ${instant} from ${x.name} for ${usd(x.amount)}: yes or no before the day closes.`, due: c.day, who: "operations", page: "instant", about: instant });
  return { instant, due: c.day };
}

export const instantAnswerInput = z.strictObject({ instant: id, yes: z.boolean() });

export async function answerInstant(c: Ctx, x: z.infer<typeof instantAnswerInput>): Promise<{ instant: string; status: string; entry?: number }> {
  const r = await one<InstantRow>(c.q, "select * from pay_instant where id = $1 for update", [x.instant]);
  if (!r) throw new RuleError(`There is no instant payment ${x.instant}.`);
  if (r.direction !== "in") throw new RuleError("Only an incoming instant payment request is answered here.");
  if (r.status === "expired") throw new RuleError("The time limit passed. This request expired.");
  if (r.status !== "asked") throw new RuleError("This instant payment request was answered already.");
  if (r.asked_day !== c.day) throw new RuleError("The time limit passed. Answer in the same bank day.");
  if (!x.yes) {
    await c.q.query("update pay_instant set status = 'refused', answered_day = $2, answer = 'no' where id = $1", [r.id, c.day]);
    await finishTask(c, "payments", r.id);
    return { instant: r.id, status: "refused" };
  }
  const open = await one<{ status: string }>(c.q, "select status from deposit where id = $1", [r.deposit]);
  if (open?.status !== "open") throw new RuleError("The account is closed now. Answer no.");
  const d = await getDeposit(c, r.deposit);
  const entry = await post(c, { kind: "instant-in", memo: `Instant payment from ${r.name} at ${r.bank}`, customer: d.customer }, [[GL.fed, r.amount], [d.id, -r.amount]]);
  await c.q.query("update pay_instant set status = 'received', answered_day = $2, answer = 'yes', entry = $3 where id = $1", [r.id, c.day, entry]);
  await finishTask(c, "payments", r.id);
  return { instant: r.id, status: "received", entry };
}

export const instantSendInput = z.strictObject({ deposit: id, name: text, bank: text, routing: routeNumber, account: accountText, amount: money, fraudOk: z.boolean().default(false), reply: z.enum(["yes", "no", "none"]).default("yes") });
export type InstantSendInput = z.infer<typeof instantSendInput>;

export async function sendInstantFor(c: Ctx, customer: string, x: InstantSendInput): Promise<{ instant: string; status: string; entry: number | null }> {
  const d = await getDeposit(c, x.deposit);
  if (d.customer !== customer) throw new RuleError("That account is not this customer's.");
  if (d.type === "certificate") throw new RuleError("Money in a certificate must stay until it ends.");
  await lockMoneyChecks(c, d.customer);
  if (!x.fraudOk) throw new RuleError("Read the fraud warning to the customer first. Only send to people they know. Money sent cannot be taken back.");
  const hit = sanctionsMatch(x.name, x.bank);
  if (hit) throw new RuleError(`That name is on the pretend blocked list (${hit}). Do not send this instant payment. Tell the compliance officer.`);
  if (x.amount > INSTANT_MAX) throw new RuleError(`One instant payment can be at most ${usd(INSTANT_MAX)}.`);
  const used = (await one<{ n: Cents }>(c.q, "select coalesce(sum(amount), 0)::bigint n from pay_instant where direction = 'out' and day = $1 and customer = $2 and status in ('sent','notsure','settled')", [c.day, d.customer]))!.n;
  if (used + x.amount > INSTANT_DAY_MAX) throw new RuleError(`Instant payments from this customer today would pass the daily limit of ${usd(INSTANT_DAY_MAX)}.`);
  const fed = await balance(c.q, GL.fed);
  if (fed < x.amount) throw new RuleError("Not enough money in our Fed account for this instant payment right now.");
  mustHave(d, x.amount);
  await guard(c, { what: "payee", name: x.name, amount: x.amount, kind: "instant-out", customer: d.customer });
  const answer = fedNow.reply(x.reply);
  const instant = await nextId(c, "pay_instant_no", "I");
  let status: InstantRow["status"], entry: number | null = null;
  if (answer === "no") status = "declined";
  else {
    entry = await post(c, { kind: "instant-out", memo: `Instant payment to ${x.name} at ${x.bank}`, customer: d.customer }, [[d.id, x.amount], [GL.fed, -x.amount]]);
    status = answer === "none" ? "notsure" : "sent";
  }
  await c.q.query("insert into pay_instant (id, direction, deposit, customer, name, bank, routing, account, amount, status, asked_day, answered_day, answer, fraud_ok, entry, day, made_by) values ($1,'out',$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)",
    [instant, d.id, d.customer, x.name, x.bank, x.routing, x.account, x.amount, status, c.day, answer === "none" ? null : c.day, answer, x.fraudOk, entry, c.day, c.staff]);
  if (status === "notsure") await addTask(c, { area: "payments", text: `No answer came for instant payment ${instant} to ${x.name} for ${usd(x.amount)}. Ask the other bank to give it back.`, due: c.day, who: "operations", page: "instant", about: instant });
  return { instant, status, entry };
}

export const instantRecallInput = z.strictObject({ instant: id, returned: z.boolean() });

export async function recallInstant(c: Ctx, x: z.infer<typeof instantRecallInput>): Promise<{ instant: string; status: string; entry?: number; unclear?: string }> {
  const r = await one<InstantRow>(c.q, "select * from pay_instant where id = $1 for update", [x.instant]);
  if (!r) throw new RuleError(`There is no instant payment ${x.instant}.`);
  if (r.direction !== "out" || !["notsure", "sent"].includes(r.status)) throw new RuleError("Only an instant payment that was sent, or with no answer, can be asked back.");
  if (!x.returned) {
    await c.q.query("update pay_instant set status = 'settled', answered_day = $2 where id = $1", [r.id, c.day]);
    await finishTask(c, "payments", r.id);
    return { instant: r.id, status: "settled" };
  }
  const dep = await one<{ id: string; status: string; customer: string }>(c.q, "select id, status, customer from deposit where id = $1", [r.deposit]);
  const blocked = dep?.status === "open" ? await blockOn(c, dep.id, "in") : null;
  if (dep && dep.status === "open" && !blocked) {
    const d = await getDeposit(c, r.deposit);
    const entry = await post(c, { kind: "instant-back", memo: `Instant payment ${r.id} came back`, customer: d.customer }, [[GL.fed, r.amount], [d.id, -r.amount]]);
    if (r.from_line) await payBackLine(c, dep.id, r.from_line);
    await c.q.query("update pay_instant set status = 'returned', answered_day = $2, return_entry = $3 where id = $1", [r.id, c.day, entry]);
    await finishTask(c, "payments", r.id);
    return { instant: r.id, status: "returned", entry };
  }
  // A blocked or closed account holds the money on the unclear line, with a task for a person.
  const n = (await one<{ n: number }>(c.q, "select nextval('pay_unclear_no') n"))!.n;
  const unclear = `UW-${String(n).padStart(4, "0")}`;
  await c.q.query("insert into acct (id, gl) values ($1, $2)", [unclear, GL.unclearIn]);
  const entry = await post(c, { kind: "instant-back-unclear", memo: `Instant payment ${r.id} came back to a blocked or closed account` }, [[GL.fed, r.amount], [unclear, -r.amount]]);
  await c.q.query("update pay_instant set status = 'returned', answered_day = $2, return_entry = $3, unclear_acct = $4 where id = $1", [r.id, c.day, entry, unclear]);
  await finishTask(c, "payments", r.id);
  await addTask(c, { area: "payments", text: `Instant payment ${r.id} came back to a blocked or closed account. ${usd(r.amount)} is held as ${unclear}. A person must look.`, due: addBusinessDays(c.day, 1), who: "operations", page: "instant", about: r.id });
  return { instant: r.id, status: "returned", entry, unclear };
}

/* ---------- Bill pay and repeat payments ---------- */

export const payeeAddInput = z.strictObject({ customer: id, name: text, address: text, routing: routeNumber, account: accountText, type: z.enum(["checking", "savings"]).default("checking") });

export async function addPayeeFor(c: Ctx, customer: string, x: { name: string; address: string; routing: string; account: string; type?: "checking" | "savings" }): Promise<{ payee: string; check: string }> {
  if (!(await one(c.q, "select 1 from customer where id = $1", [customer]))) throw new RuleError(`There is no customer ${customer}.`);
  const check = payeeNameCheck(x.name, x.routing, x.account);
  if (!check.ok) throw new RuleError(check.text);
  await guard(c, { what: "payee", name: x.name, amount: 0, kind: "payee-add", customer });
  const payee = await nextId(c, "pay_payee_no", "P");
  await c.q.query("insert into pay_payee (id, customer, name, address, routing, account, type, check_name, day, made_by) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)", [payee, customer, x.name, x.address, x.routing, x.account, x.type ?? "checking", check.text, c.day, c.staff]);
  return { payee, check: check.text };
}

export const payeeStopInput = z.strictObject({ payee: id, why: text });

export async function stopPayee(c: Ctx, x: z.infer<typeof payeeStopInput>): Promise<{ payee: string; status: string }> {
  const p = await one<PayeeRow>(c.q, "select * from pay_payee where id = $1 for update", [x.payee]);
  if (!p) throw new RuleError(`There is no payee ${x.payee}.`);
  if (p.status === "stopped") throw new RuleError("That payee is stopped already.");
  await c.q.query("update pay_payee set status = 'stopped', stopped_why = $2, stopped_day = $3 where id = $1", [p.id, x.why, c.day]);
  return { payee: p.id, status: "stopped" };
}

export const paymentSendInput = z.strictObject({ deposit: id, payee: id, amount: money, way: z.enum(["transfer", "instant", "check"]), afterCutoff: z.boolean().default(false), fraudOk: z.boolean().default(false) });

async function usedOn(c: Ctx, customer: string, day: Day, except: string | null = null): Promise<Cents> {
  return (await one<{ n: Cents }>(c.q, "select coalesce(sum(amount), 0)::bigint n from pay_payment where customer = $1 and go_day = $2 and status in ('sent','scheduled') and id <> $3", [customer, day, except ?? ""]))!.n;
}

interface BillResult { entry: number | null; transfer: number | null; instant: string | null; check_no: string | null; check_text: string | null }

async function sendBillNow(c: Ctx, customer: string, d: DepositRow, p: PayeeRow, amount: Cents, way: "transfer" | "instant" | "check", fraudOk: boolean): Promise<BillResult> {
  if (way === "instant") {
    const r = await sendInstantFor(c, customer, { deposit: d.id, name: p.name, bank: "Payee's bank (pretend)", routing: p.routing, account: p.account, amount, fraudOk, reply: "yes" });
    return { entry: r.entry, transfer: null, instant: r.instant, check_no: null, check_text: null };
  }
  const hit = sanctionsMatch(p.name);
  if (hit) throw new RuleError(`That name is on the pretend blocked list (${hit}). Do not send this payment. Tell the compliance officer.`);
  await guard(c, { what: "payee", name: p.name, amount, kind: "bill-pay", customer: d.customer });
  mustHave(d, amount);
  if (way === "transfer") {
    const entry = await post(c, { kind: "bill-transfer", memo: `Bill payment to ${p.name}`, customer: d.customer }, [[d.id, amount], [GL.transfersOut, -amount]]);
    const t = await one<{ id: number }>(c.q, "insert into transfer (deposit, name, routing, account, code, amount) values ($1,$2,$3,$4,$5,$6) returning id", [d.id, p.name, p.routing, p.account, p.type === "checking" ? 22 : 32, amount]);
    return { entry, transfer: t!.id, instant: null, check_no: null, check_text: null };
  }
  const entry = await post(c, { kind: "bill-check", memo: `Bank check to ${p.name}`, customer: d.customer }, [[d.id, amount], [GL.bankChecks, -amount]]);
  const checkNo = await writeBankCheck(c, { amount, payee: p.name, entry, about: "bill payment", customer: d.customer, from: d.id });
  return { entry, transfer: null, instant: null, check_no: checkNo, check_text: pretendCheck(c.bank.cfg.name, checkNo, p.name, p.address, amount) };
}

export interface BillPayInput { deposit: string; payee: string; amount: Cents; way: "transfer" | "instant" | "check"; afterCutoff?: boolean; fraudOk?: boolean }

/** A payee of any full owner of the account can be paid from it. */
export const payeeOfOwner = async (q: Q, deposit: { id: string; customer: string }, payeeCustomer: string): Promise<boolean> =>
  payeeCustomer === deposit.customer || !!(await one(q, "select 1 from deposit_owner where deposit = $1 and customer = $2 and role = 'joint'", [deposit.id, payeeCustomer]));
export async function payBillFor(c: Ctx, customer: string, x: BillPayInput): Promise<Record<string, unknown>> {
  const afterCutoff = x.afterCutoff ?? false, fraudOk = x.fraudOk ?? false;
  const d = await getDeposit(c, x.deposit);
  if (d.customer !== customer) throw new RuleError("That account is not this customer's.");
  if (d.type === "certificate") throw new RuleError("Money in a certificate must stay until it ends.");
  const p = await one<PayeeRow>(c.q, "select * from pay_payee where id = $1", [x.payee]);
  if (!p) throw new RuleError(`There is no payee ${x.payee}.`);
  if (!(await payeeOfOwner(c.q, d, p.customer))) throw new RuleError("That payee is not this customer's.");
  if (p.status !== "active") throw new RuleError("That payee is stopped.");
  if (x.amount > PAY_MAX) throw new RuleError(`One bill payment can be at most ${usd(PAY_MAX)}.`);
  if (x.way === "instant" && !fraudOk) throw new RuleError("Read the fraud warning to the customer first. Only send to people they know. Money sent cannot be taken back.");
  await lockMoneyChecks(c, d.customer);
  const scheduled = x.way !== "instant" && afterCutoff;
  if (scheduled) await togetherStop(c, d.id, "A bill payment that waits for the next day");
  const goDay = scheduled ? addBusinessDays(c.day, 1) : c.day;
  if ((await usedOn(c, d.customer, goDay)) + x.amount > PAY_DAY_MAX) throw new RuleError(`Bill payments for that day would pass the daily limit of ${usd(PAY_DAY_MAX)}.`);
  const payment = await nextId(c, "pay_payment_no", "B");
  if (scheduled) {
    await c.q.query("insert into pay_payment (id, customer, deposit, payee, amount, way, status, after_cutoff, go_day, day, made_by) values ($1,$2,$3,$4,$5,$6,'scheduled',true,$7,$8,$9)", [payment, d.customer, d.id, p.id, x.amount, x.way, goDay, c.day, c.staff]);
    return { payment, status: "scheduled", goDay };
  }
  const r = await sendBillNow(c, d.customer, d, p, x.amount, x.way, fraudOk);
  await c.q.query("insert into pay_payment (id, customer, deposit, payee, amount, way, status, after_cutoff, go_day, done_day, transfer, instant, check_no, check_text, entry, day, made_by) values ($1,$2,$3,$4,$5,$6,'sent',$7,$8,$8,$9,$10,$11,$12,$13,$14,$15)",
    [payment, d.customer, d.id, p.id, x.amount, x.way, afterCutoff, c.day, r.transfer, r.instant, r.check_no, r.check_text, r.entry, c.day, c.staff]);
  return { payment, status: "sent", goDay, entry: r.entry, transfer: r.transfer, instant: r.instant, checkNo: r.check_no };
}

export const paymentStopInput = z.strictObject({ payment: id, why: text });

export async function stopPaymentFor(c: Ctx, customer: string, x: z.infer<typeof paymentStopInput>): Promise<{ payment: string; status: string }> {
  const p = await one<PaymentRow>(c.q, "select * from pay_payment where id = $1 for update", [x.payment]);
  if (!p) throw new RuleError(`There is no bill payment ${x.payment}.`);
  if (p.customer !== customer) throw new RuleError("That payment is not this customer's.");
  if (p.status === "stopped") throw new RuleError("This payment was stopped already.");
  if (p.status !== "scheduled" && p.status !== "failed") throw new RuleError("This payment went already. A payment can be stopped only before it goes.");
  await c.q.query("update pay_payment set status = 'stopped', why = $2 where id = $1", [p.id, x.why]);
  await finishTask(c, "payments", p.id);
  return { payment: p.id, status: "stopped" };
}

/** Staff may stop a customer's payment. A customer's own screen calls stopPaymentFor with the customer's id. */
export async function stopPayment(c: Ctx, x: z.infer<typeof paymentStopInput>): Promise<{ payment: string; status: string }> {
  const p = await one<{ customer: string }>(c.q, "select customer from pay_payment where id = $1", [x.payment]);
  if (!p) throw new RuleError(`There is no bill payment ${x.payment}.`);
  return stopPaymentFor(c, p.customer, x);
}

/** What a repeat payment needs. The command parses its date with define.ts, and a customer screen calls this function. */
export interface PlanAdd { deposit: string; payee: string; amount: Cents; way: "transfer" | "instant" | "check"; first: Day; fraudOk?: boolean }

export async function addPlanFor(c: Ctx, customer: string, x: PlanAdd): Promise<{ plan: string; nextDue: Day }> {
  const d = await getDeposit(c, x.deposit);
  if (d.customer !== customer) throw new RuleError("That account is not this customer's.");
  if (d.type === "certificate") throw new RuleError("Money in a certificate must stay until it ends.");
  const p = await one<PayeeRow>(c.q, "select * from pay_payee where id = $1", [x.payee]);
  if (!p) throw new RuleError(`There is no payee ${x.payee}.`);
  if (!(await payeeOfOwner(c.q, d, p.customer))) throw new RuleError("That payee is not this customer's.");
  if (p.status !== "active") throw new RuleError("That payee is stopped.");
  if (x.amount > PAY_MAX) throw new RuleError(`One bill payment can be at most ${usd(PAY_MAX)}.`);
  if (x.way === "instant" && !x.fraudOk) throw new RuleError("Read the fraud warning to the customer first. Only send to people they know. Money sent cannot be taken back.");
  if (x.first < c.day) throw new RuleError("A repeat payment must start today or later.");
  await togetherStop(c, d.id, "A monthly repeat payment");
  await guard(c, { what: "payee", name: p.name, amount: x.amount, kind: "bill-plan", customer: d.customer });
  const dom = dayOfMonth(x.first);
  if (dom > 28) throw new RuleError("Choose a first date from the 1st to the 28th.");
  const plan = await nextId(c, "pay_plan_no", "R");
  await c.q.query("insert into pay_plan (id, customer, deposit, payee, amount, way, day_of_month, next_due, status, day, made_by) values ($1,$2,$3,$4,$5,$6,$7,$8,'active',$9,$10)", [plan, customer, d.id, p.id, x.amount, x.way, dom, x.first, c.day, c.staff]);
  return { plan, nextDue: x.first };
}

export const planStopInput = z.strictObject({ plan: id });

export async function stopPlanFor(c: Ctx, customer: string, x: z.infer<typeof planStopInput>): Promise<{ plan: string; status: string }> {
  const p = await one<PlanRow>(c.q, "select * from pay_plan where id = $1 for update", [x.plan]);
  if (!p) throw new RuleError(`There is no repeat payment ${x.plan}.`);
  if (p.customer !== customer) throw new RuleError("That repeat payment is not this customer's.");
  if (p.status !== "active") throw new RuleError("This repeat payment is stopped already.");
  await c.q.query("update pay_plan set status = 'stopped' where id = $1", [p.id]);
  await finishTask(c, "payments", p.id);
  const pays = await many<{ id: string }>(c.q, "select id from pay_payment where plan = $1", [p.id]);
  for (const x of pays) await finishTask(c, "payments", x.id);
  return { plan: p.id, status: "stopped" };
}

export async function stopPlan(c: Ctx, x: z.infer<typeof planStopInput>): Promise<{ plan: string; status: string }> {
  const p = await one<{ customer: string }>(c.q, "select customer from pay_plan where id = $1", [x.plan]);
  if (!p) throw new RuleError(`There is no repeat payment ${x.plan}.`);
  return stopPlanFor(c, p.customer, x);
}

/* ---------- Work at the start of the day: scheduled payments and monthly repeats ---------- */

async function payeeName(c: Ctx, id: string): Promise<string> {
  return (await one<{ name: string }>(c.q, "select name from pay_payee where id = $1", [id]))?.name ?? id;
}

async function runScheduled(c: Ctx, pay: PaymentRow): Promise<void> {
  // A payment that fails leaves nothing behind, also not money that the overdraft line gave for it.
  await c.q.query("savepoint bill_payment");
  try {
    let d = await getDeposit(c, pay.deposit);
    const blocked = await blockOn(c, d.id, "out");
    if (blocked) throw new RuleError(`Account ${d.id} is blocked. ${blocked}`);
    if ((await usedOn(c, pay.customer, c.day, pay.id)) + pay.amount > PAY_DAY_MAX) throw new RuleError(`The daily bill pay limit of ${usd(PAY_DAY_MAX)} was reached.`);
    const p = await one<PayeeRow>(c.q, "select * from pay_payee where id = $1", [pay.payee]);
    if (!p) throw new RuleError("The payee is gone.");
    if (p.status !== "active") throw new RuleError("The payee is stopped.");
    const fromLine = available(d) < pay.amount ? await coverFromLine(c, d.id, pay.amount) : 0;
    if (fromLine) d = await getDeposit(c, d.id);
    const r = await sendBillNow(c, pay.customer, d, p, pay.amount, pay.way, true);
    if (fromLine && r.transfer !== null) await c.q.query("update transfer set from_line = $2 where id = $1", [r.transfer, fromLine]);
    if (fromLine && r.instant !== null) {
      await c.q.query("update pay_instant set from_line = $2 where id = $1", [r.instant, fromLine]);
      // A payment that the other bank refused at once never needed the line.
      if (r.entry === null) await payBackLine(c, d.id, fromLine);
    }
    await c.q.query("update pay_payment set status = 'sent', done_day = $2, transfer = $3, instant = $4, check_no = $5, check_text = $6, entry = $7 where id = $1", [pay.id, c.day, r.transfer, r.instant, r.check_no, r.check_text, r.entry]);
    await c.q.query("release savepoint bill_payment");
  } catch (e) {
    if (!(e instanceof RuleError)) throw e;
    await c.q.query("rollback to savepoint bill_payment");
    await c.q.query("update pay_payment set status = 'failed', why = $2 where id = $1", [pay.id, e.message]);
    await addTask(c, { area: "payments", text: `Bill payment ${pay.id} to ${await payeeName(c, pay.payee)} did not go: ${e.message}`, due: c.day, who: "operations", page: "bill-pay", about: pay.id });
    // A repeat plan on an account that is closed stops, instead of failing every month.
    if (pay.plan && (await one(c.q, "select 1 from deposit where id = $1 and status <> 'open'", [pay.deposit]))) await c.q.query("update pay_plan set status = 'stopped' where id = $1 and status = 'active'", [pay.plan]);
  }
}

export async function runDuePayments(c: Ctx): Promise<void> {
  const due = await many<PaymentRow>(c.q, "select * from pay_payment where status = 'scheduled' and go_day <= $1 order by id for update", [c.day]);
  for (const pay of due) await runScheduled(c, pay);
  const plans = await many<PlanRow>(c.q, "select * from pay_plan where status = 'active' and next_due <= $1 order by id for update", [c.day]);
  for (const plan of plans) {
    let dueDay = plan.next_due;
    while (dueDay <= c.day) {
      const id = await nextId(c, "pay_payment_no", "B");
      await c.q.query("insert into pay_payment (id, customer, deposit, payee, amount, way, status, after_cutoff, go_day, plan, day, made_by) values ($1,$2,$3,$4,$5,$6,'scheduled',false,$7,$8,$9,$10)", [id, plan.customer, plan.deposit, plan.payee, plan.amount, plan.way, dueDay, plan.id, c.day, c.staff]);
      const row = (await one<PaymentRow>(c.q, "select * from pay_payment where id = $1", [id]))!;
      await runScheduled(c, row);
      dueDay = addMonths(dueDay, 1);
    }
    await c.q.query("update pay_plan set next_due = $2 where id = $1", [plan.id, dueDay]);
  }
}

/** At night, an incoming instant payment request with no answer expires. Money does not move. */
export async function expireInstant(c: Ctx): Promise<number> {
  const rows = await many<{ id: string }>(c.q, "update pay_instant set status = 'expired', answered_day = $1, answer = 'expired' where direction = 'in' and status = 'asked' returning id", [c.day]);
  for (const r of rows) await finishTask(c, "payments", r.id);
  return rows.length;
}

/** A bill transfer that the other bank sent back becomes "Came back". */
export async function markReturned(c: Ctx): Promise<number> {
  const rows = await many<{ id: string }>(c.q, "update pay_payment p set status = 'returned', why = coalesce(t.why, p.why) from transfer t where p.transfer = t.id and p.status = 'sent' and t.status = 'returned' returning p.id");
  return rows.length;
}

/** Pretend clearing: a bank check in the mail clears after 3 business days. A check that was voided at the window came back. */
export async function clearBankChecks(c: Ctx): Promise<number> {
  const rows = await many<{ id: string; amount: Cents; check_no: string; done_day: Day; status: string; paid_day: Day | null; paid_entry: number | null; void_why: string | null }>(c.q, "select p.id, p.amount, p.check_no, p.done_day, b.status, b.paid_day, b.paid_entry, b.void_why from pay_payment p join bank_check b on b.number = p.check_no where p.way = 'check' and p.status = 'sent' and p.clear_entry is null order by p.id for update of p");
  let n = 0;
  for (const r of rows) {
    if (r.status === "void") { await c.q.query("update pay_payment set status = 'returned', why = $2 where id = $1", [r.id, `The bank check was voided: ${r.void_why ?? ""}`]); continue; }
    if (r.status === "paid") { await c.q.query("update pay_payment set clear_day = $2, clear_entry = $3 where id = $1", [r.id, r.paid_day, r.paid_entry]); n++; continue; }
    if (r.status !== "issued" || c.day < addBusinessDays(r.done_day, 3)) continue;
    await c.q.query("update pay_payment set clear_day = $2, clear_entry = $3 where id = $1", [r.id, c.day, await payBankCheck(c, r.check_no, r.amount)]);
    n++;
  }
  return n;
}

/** Our unclear accounts must agree with our payment lists. The cash area proves the bank checks. */
export async function proofPayments(q: Q): Promise<string[]> {
  const bad: string[] = [];
  const wires = await many<{ id: string; amount: Cents; status: string; unclear_acct: string }>(q, "select id, amount, status, unclear_acct from pay_wire where unclear_acct is not null");
  for (const w of wires) {
    const have = await balance(q, w.unclear_acct);
    const want = w.status === "unclear" ? -w.amount : 0;
    if (have !== want) bad.push(`Wire ${w.id}: the books say ${have} in ${w.unclear_acct}, but the wire says ${want}.`);
  }
  const instant = await many<{ id: string; amount: Cents; status: string; unclear_acct: string }>(q, "select id, amount, status, unclear_acct from pay_instant where unclear_acct is not null");
  for (const r of instant) {
    const have = await balance(q, r.unclear_acct);
    const want = r.status === "returned" ? -r.amount : 0;
    if (have !== want) bad.push(`Instant payment ${r.id}: the books say ${have} in ${r.unclear_acct}, but the payment says ${want}.`);
  }
  for (const a of await many<{ id: string }>(q, "select a.id from acct a where a.gl = $1 and a.id like 'UW-%' and not exists (select 1 from pay_wire w where w.unclear_acct = a.id) and not exists (select 1 from pay_instant i where i.unclear_acct = a.id)", [GL.unclearIn])) bad.push(`Account ${a.id} holds unclear money, but no payment points to it.`);
  return bad;
}

export { fedwire, pacs008 };
