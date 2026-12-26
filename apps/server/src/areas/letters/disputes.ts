// "This is wrong" cases for electronic payments: 12 CFR 1005.11 (clocks) and 1005.6 (what the customer can lose).
import { addBusinessDays, addDays, dec, GL, nightInterest, RuleError, toCents, usd } from "@cb/engine";
import type { Cents, Day } from "@cb/engine";
import { z } from "zod";
import { date, def, id, LENDERS, money, OFFICE, TELLERS, text, longText } from "../../define.ts";
import type { Role } from "../../define.ts";
import { many, one } from "../../db.ts";
import type { Q } from "../../db.ts";
import { notePaid } from "../../close.ts";
import { DEPOSIT, post } from "../../ledger.ts";
import type { Ctx, DepositRow } from "../../ledger.ts";
import { addTask, finishTask } from "../../shared.ts";
import { by, next, num, writeBy } from "./core.ts";

export const caseId = z.string().regex(/^E-\d{4,10}$/, "A case number looks like E-0001.");
export interface Case { customer: string; deposit: string; amount: Cents; day: Day; why: string; kind?: "transfer" | "card" | "other"; what?: string; how?: "person" | "phone" | "writing"; unauthorized?: boolean; device?: boolean; learned?: Day; abroad?: boolean; earlier?: Day; case?: string }
export interface Dispute { id: string; kind: string; customer: string; deposit: string | null; loan: string | null; amount: Cents; happened: Day; reported: Day; how: string; what: string; unauthorized: boolean; device: boolean; learned: Day | null; new_account: boolean; late_report: boolean; status: string; decide_by: Day | null; long_by: Day | null; max_loss: Cents; withheld: Cents; credited: Cents; credit_day: Day | null; credit_entry: number | null; decided: Day | null; why: string | null; settle_entry: number | null; take_on: Day | null; takeback_entry: number | null; outside: string | null }

const firstStatement = async (q: Q, deposit: string, day: Day): Promise<Day | null> => (await one<{ to_day: Day }>(q, "select to_day from statement_account where deposit = $1 and to_day >= $2 order by to_day limit 1", [deposit, day]))?.to_day ?? null;
const businessDaysBetween = (a: Day, b: Day, stop: number): number => { let n = 0; for (let d = a; addBusinessDays(d, 1) <= b && n <= stop; n++) d = addBusinessDays(d, 1); return n; };

/**
 * Opens a case. `x.day` is the day of the payment. With `x.case`, the case is worked on in another part of the program
 * (the card pages), and this only lists it: no clocks and no money here, so nothing is given back twice.
 */
export async function openCase(c: Ctx, x: Case): Promise<string> {
  const d = await one<DepositRow>(c.q, `${DEPOSIT} where d.id = $1`, [x.deposit]);
  if (!d) throw new RuleError(`There is no account ${x.deposit}.`);
  const cid = `E-${String(await next(c.q, "dispute_no")).padStart(4, "0")}`, kind = x.kind ?? "transfer", how = x.how ?? "person";
  const row = [cid, kind, d.customer, d.id, x.amount, x.day, c.day, how, x.what ?? x.why, x.unauthorized ?? false, x.device ?? false, x.learned ?? null, by(c)];
  const insert = (status: string, more: (string | number | boolean | null)[]): Promise<unknown> => c.q.query(`insert into dispute (id, kind, customer, deposit, amount, happened, reported, how, what, unauthorized, device, learned, made_by, status, new_account, late_report, decide_by, long_by, max_loss, outside)
    values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)`, [...row, status, ...more]);
  if (x.case) { await insert("elsewhere", [false, false, null, null, 0, x.case]); return cid; }
  if (x.day > c.day) throw new RuleError("The payment day cannot be after today.");
  if (d.status !== "open") throw new RuleError(`Account ${d.id} is closed.`);
  if (d.owner_kind !== "person") throw new RuleError("This law covers only the accounts of people. For a business, follow the agreement with it.");
  const young = x.day <= addDays(d.opened, 30), slow = young || kind === "card" || !!x.abroad;
  const decideBy = addBusinessDays(c.day, await num(c, young ? "error-days-new" : "error-days")), longBy = addDays(c.day, await num(c, slow ? "error-long-new" : "error-long"));
  const sent = await firstStatement(c.q, d.id, x.day), window = await num(c, "error-notice"), late = !!sent && c.day > addDays(sent, window);
  await insert("open", [young, late, decideBy, longBy, await maxLoss(c, d.id, x, window), null]);
  await addTask(c, { area: "letters", text: "“This is wrong” case: decide it, or give the money back for now", due: decideBy, who: "operations", page: "disputes", about: cid });
  await writeBy(c, { customer: d.customer, kind: "dispute-received", about: cid, title: "We got your report", body: [
    `You told us on ${c.day} that a payment of ${usd(x.amount)} from account ${d.number}, on ${x.day}, is wrong. This is case ${cid}.`,
    `We will look into it and decide by ${decideBy}. If we need more time, we will give you the money back for now by that day, and decide by ${longBy}.`,
    how === "phone" ? "Please also write to us about it within 10 business days. Without your letter we do not have to give money back for now." : "Keep this letter.",
  ] }, addBusinessDays(c.day, 3), "Send the “we got your report” letter");
  return cid;
}
/** The most that the customer can lose, by the day of the report. */
async function maxLoss(c: Ctx, deposit: string, x: Case, window: number): Promise<Cents> {
  if (!x.unauthorized) return 0;
  // Payments after the time to report an earlier one has run out are the customer's loss.
  if (x.earlier) { const sent = await firstStatement(c.q, deposit, x.earlier); if (sent && x.day > addDays(sent, window) && c.day > addDays(sent, window)) return x.amount; }
  if (!x.device) return 0;
  const quick = businessDaysBetween(x.learned ?? c.day, c.day, 3) <= await num(c, "loss-soon-days");
  return Math.min(x.amount, await num(c, quick ? "loss-soon" : "loss-late"));
}

export async function getCase(c: Ctx, cid: string): Promise<Dispute> {
  const d = await one<Dispute>(c.q, "select * from dispute where id = $1 for update", [cid]);
  if (!d) throw new RuleError(`There is no case ${cid}.`);
  if (d.status === "elsewhere") throw new RuleError(`Case ${cid} is worked on at the card pages (${d.outside}).`);
  return d;
}
const account = async (c: Ctx, deposit: string): Promise<DepositRow> => (await one<DepositRow>(c.q, `${DEPOSIT} where d.id = $1`, [deposit]))!;
const needOpen = (d: DepositRow): void => { if (d.status !== "open") throw new RuleError(`Account ${d.id} is closed. Pay the customer another way, and write it in the books by hand.`); };

async function credit(c: Ctx, x: { case: string; withhold: number }): Promise<object> {
  const d = await getCase(c, x.case);
  if (d.status !== "open") throw new RuleError("Money can be given back for now only once, while the case is open.");
  const most = await num(c, "loss-soon");
  if (x.withhold > (d.unauthorized ? most : 0)) throw new RuleError(d.unauthorized ? `We may hold back at most ${usd(most)}.` : "We may hold money back only for a payment that the customer did not allow.");
  const a = await account(c, d.deposit!); needOpen(a);
  const amount = d.amount - x.withhold;
  if (amount <= 0) throw new RuleError("There is nothing to give back after the money held back.");
  const entry = await post(c, { kind: "error-credit", memo: `Money given back for now, case ${d.id}`, customer: d.customer, forced: true }, [[GL.owedToUs, amount], [a.id, -amount]]);
  await c.q.query("update dispute set status = 'credited', credited = $2, withheld = $3, credit_day = $4, credit_entry = $5 where id = $1", [d.id, amount, x.withhold, c.day, entry]);
  await finishTask(c, "letters", d.id);
  await addTask(c, { area: "letters", text: "“This is wrong” case: decide it", due: d.long_by, who: "operations", page: "disputes", about: d.id });
  const due = addBusinessDays(c.day, await num(c, "error-tell"));
  await writeBy(c, { customer: d.customer, kind: "dispute-credit", about: d.id, title: "We gave you the money back for now", body: [
    `On ${c.day} we put ${usd(amount)} back into account ${a.number} for case ${d.id}. You can use this money while we look into the case.`,
    ...(x.withhold ? [`We held back ${usd(x.withhold)}, the most that the law lets us hold back for a payment that was not allowed.`] : []),
    `We will decide by ${d.long_by}. If we find no error, we will take the money back and tell you first.`,
  ] }, due, "Tell the customer about the money given back for now");
  return { case: d.id, credited: amount, entry };
}

async function decideCase(c: Ctx, x: { case: string; result: "right" | "wrong"; why: string }): Promise<object> {
  const d = await getCase(c, x.case);
  if (d.status !== "open" && d.status !== "credited") throw new RuleError("This case is decided already.");
  if (d.kind === "home-loan") throw new RuleError("Answer a home loan case with the loan answer.");
  const a = await account(c, d.deposit!), answerBy = addBusinessDays(c.day, await num(c, "error-answer"));
  await finishTask(c, "letters", d.id);
  let entry: number | null = null, takeOn: Day | null = null, interest = 0;
  const owed = d.amount - d.max_loss;
  if (x.result === "right") {
    needOpen(a);
    // Interest that the money would have earned, for an account that pays interest.
    const rate = a.rate ?? (await one<{ rate: string }>(c.q, "select rate from product_rate where product = $1 and from_day <= $2 order by from_day desc limit 1", [a.product, c.day]))?.rate ?? "0";
    const days = Math.round((Date.parse(c.day) - Date.parse(d.happened)) / 86_400_000);
    interest = toCents(dec(nightInterest(owed, rate)).times(days));
    const rest = owed - d.credited;
    if (owed || d.credited || interest) entry = await post(c, { kind: "error-fix", memo: `Error corrected, case ${d.id}`, customer: d.customer, forced: true }, [[GL.coFraud, owed], [GL.owedToUs, -d.credited], [GL.coDeposits, interest], [a.id, -rest - interest]]);
    if (interest) await notePaid(c, [a.id], [interest]);
  } else if (d.credited) takeOn = addBusinessDays(c.day, await num(c, "error-honor"));
  await c.q.query("update dispute set status = $2, decided = $3, why = $4, settle_entry = $5, take_on = $6 where id = $1", [d.id, x.result, c.day, x.why, entry, takeOn]);
  const body = x.result === "right" ? [
    `We looked into case ${d.id}, about ${usd(d.amount)} on ${d.happened}. You are right.`,
    `We corrected it: you get ${usd(owed)}${interest ? ` and ${usd(interest)} of interest` : ""}.${d.credited ? " The money that we gave back for now is yours to keep." : ""}`,
    ...(d.max_loss ? [`The law lets the bank leave ${usd(d.max_loss)} of this loss with you, because of when the loss was reported.`] : []),
    ...(owed < d.credited ? [`We gave back ${usd(d.credited - owed)} more than that for now, and took it off the account today.`] : []),
  ] : [
    `We looked into case ${d.id}, about ${usd(d.amount)} on ${d.happened}. We did not find an error.`,
    `What we found: ${x.why}`,
    "You can ask us for copies of the papers that we used. We send them at no cost.",
    ...(takeOn ? [`We will take ${usd(d.credited)} back from account ${a.number} on ${takeOn}. Until then, your checks and automatic payments are paid as before, with no overdraft fee.`] : []),
  ];
  await writeBy(c, { customer: d.customer, kind: "dispute-result", about: d.id, title: "What we found", body }, answerBy, "Send the result of a “this is wrong” case");
  return { case: d.id, result: x.result, takeOn, interest, entry };
}
/** Takes back money given for now, five business days after the notice. */
export async function nightTakeBack(c: Ctx): Promise<void> {
  for (const d of await many<Dispute>(c.q, "select * from dispute where status = 'wrong' and credited > 0 and takeback_entry is null and take_on <= $1 order by id for update", [c.day])) {
    const a = await account(c, d.deposit!), open = a.status === "open";
    const entry = await post(c, { kind: "error-takeback", memo: `Money taken back, case ${d.id}`, customer: d.customer, forced: true }, [[open ? a.id : GL.coFraud, d.credited], [GL.owedToUs, -d.credited]]);
    await c.q.query("update dispute set takeback_entry = $2 where id = $1", [d.id, entry]);
  }
}
export async function disputeProof(q: Q): Promise<string[]> {
  const r = (await one<{ books: Cents; cases: Cents }>(q, `select coalesce((select sum(l.amount) from line l where l.acct = '1330' and l.entry in (select credit_entry from dispute union select settle_entry from dispute union select takeback_entry from dispute)), 0)::bigint books,
    coalesce((select sum(credited) from dispute where status = 'credited' or (status = 'wrong' and takeback_entry is null)), 0)::bigint cases`))!;
  return r.books === r.cases ? [] : [`Money given back for now: the books say ${r.books}, but the cases say ${r.cases}.`];
}

const HOMES: Role[] = [...LENDERS, "operations", "teller"];
export const disputeCommands = {
  "dispute.open": def({
    title: "Open a “this is wrong” case", who: [...TELLERS, "operations"],
    input: z.strictObject({ deposit: id, amount: money, happened: date, kind: z.enum(["transfer", "card", "other"]).default("transfer"), how: z.enum(["person", "phone", "writing"]).default("person"), what: longText, unauthorized: z.boolean().default(false), device: z.boolean().default(false), learned: date.optional(), abroad: z.boolean().default(false), earlier: date.optional() }),
    run: async (c, x) => {
      const d = await one<{ customer: string }>(c.q, "select customer from deposit where id = $1", [x.deposit]);
      if (!d) throw new RuleError(`There is no account ${x.deposit}.`);
      const { happened, ...rest } = x;
      return { case: await openCase(c, { ...rest, customer: d.customer, day: happened, why: x.what } as Case) };
    },
  }),
  "dispute.credit": def({ title: "Give the money back for now", who: OFFICE, input: z.strictObject({ case: caseId, withhold: z.number().int().min(0).default(0) }), run: credit }),
  "dispute.decide": def({
    title: "Decide a “this is wrong” case", who: OFFICE, input: z.strictObject({ case: caseId, result: z.enum(["right", "wrong"]), why: text }),
    second: async (c, x) => ((await one<{ amount: Cents }>(c.q, "select amount from dispute where id = $1", [x.case]))?.amount ?? 0) > c.bank.cfg.tellerLimit ? `A case above ${usd(c.bank.cfg.tellerLimit)} needs a second person.` : null,
    run: decideCase,
  }),
  "dispute.loan": def({
    title: "A home loan borrower says something is wrong", who: HOMES, input: z.strictObject({ loan: id, what: longText }),
    run: async (c, x) => {
      const l = await one<{ customer: string; purpose: string; kind: string }>(c.q, "select l.customer, l.purpose, c.kind from loan l join customer c on c.id = l.customer where l.id = $1", [x.loan]);
      if (!l) throw new RuleError(`There is no loan ${x.loan}.`);
      if (l.purpose !== "Home" || l.kind !== "person") throw new RuleError("This rule is only for the home loan of a person.");
      const cid = `E-${String(await next(c.q, "dispute_no")).padStart(4, "0")}`, ack = addBusinessDays(c.day, await num(c, "loan-error-ack")), answer = addBusinessDays(c.day, await num(c, "loan-error-answer"));
      await c.q.query("insert into dispute (id, kind, customer, loan, happened, reported, how, what, status, decide_by, made_by) values ($1,'home-loan',$2,$3,$4,$4,'writing',$5,'open',$6,$7)", [cid, l.customer, x.loan, c.day, x.what, answer, by(c)]);
      await addTask(c, { area: "letters", text: "Home loan error notice: answer it", due: answer, who: "operations", page: "disputes", about: cid });
      await writeBy(c, { customer: l.customer, kind: "loan-error-received", about: cid, title: "We got your notice about your home loan", body: [`We got your notice on ${c.day} about loan ${x.loan}. This is case ${cid}.`, `We will answer by ${answer}.`] }, ack, "Say that we got a home loan error notice");
      return { case: cid, answerBy: answer };
    },
  }),
  "dispute.loan-answer": def({
    title: "Answer a home loan error notice", who: OFFICE, input: z.strictObject({ case: caseId, fixed: z.boolean(), answer: longText }),
    run: async (c, x) => {
      const d = await getCase(c, x.case);
      if (d.kind !== "home-loan" || d.status !== "open") throw new RuleError("This is not an open home loan case.");
      await c.q.query("update dispute set status = 'answered', decided = $2, why = $3 where id = $1", [d.id, c.day, x.answer]);
      await finishTask(c, "letters", d.id);
      await writeBy(c, { customer: d.customer, kind: "loan-error-answer", about: d.id, title: "Our answer about your home loan", body: [`About case ${d.id}, loan ${d.loan}: ${x.fixed ? "we found an error and corrected it." : "we did not find an error."}`, x.answer, "You can ask us for copies of the papers that we used. We send them at no cost within 15 business days."] }, d.decide_by ?? c.day, "Send the answer to a home loan error notice");
      return { case: d.id };
    },
  }),
};
