// "This is wrong" cases for electronic payments: 12 CFR 1005.11 (clocks) and 1005.6 (what the customer can lose).
import { add, addBusinessDays, addDays, dec, GL, nightInterest, RuleError, toCents, usd } from "@cb/engine";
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
import { holdBack, noteHeld } from "./backup.ts";
import { by, langOf, next, num, writeBy } from "./core.ts";

export const caseId = z.string().regex(/^E-\d{4,10}$/, "A case number looks like E-0001.");
export interface Case { customer: string; deposit: string; entry?: number; amount: Cents; day: Day; why: string; kind?: "transfer" | "card" | "other"; what?: string; how?: "person" | "phone" | "writing"; unauthorized?: boolean; device?: boolean; learned?: Day; abroad?: boolean; earlier?: Day; case?: string }
export interface Dispute { id: string; kind: string; customer: string; deposit: string | null; entry: number | null; loan: string | null; amount: Cents; happened: Day; reported: Day; how: string; what: string; unauthorized: boolean; device: boolean; learned: Day | null; new_account: boolean; late_report: boolean; status: string; decide_by: Day | null; long_by: Day | null; max_loss: Cents; withheld: Cents; credited: Cents; credit_day: Day | null; credit_entry: number | null; decided: Day | null; why: string | null; settle_entry: number | null; take_on: Day | null; takeback_entry: number | null; outside: string | null; made_by: string | null }

const firstStatement = async (q: Q, deposit: string, day: Day): Promise<Day | null> => (await one<{ day: Day }>(q, "select x.day from statement_account a join statement_sent x on x.statement = a.statement where a.deposit = $1 and a.to_day >= $2 order by a.to_day, a.statement limit 1", [deposit, day]))?.day ?? null;
const businessDaysBetween = (a: Day, b: Day, stop: number): number => { let n = 0; for (let d = a; addBusinessDays(d, 1) <= b && n <= stop; n++) d = addBusinessDays(d, 1); return n; };

/**
 * Opens a case. `x.day` is the day of the payment. With `x.case`, the case is worked on in another part of the program
 * (the card pages), and this only lists it: no clocks and no money here, so nothing is given back twice.
 */
export async function openCase(c: Ctx, x: Case): Promise<string> {
  const d = await one<DepositRow>(c.q, `${DEPOSIT} where d.id = $1`, [x.deposit]);
  if (!d) throw new RuleError(`There is no account ${x.deposit}.`);
  const cid = `E-${String(await next(c.q, "dispute_no")).padStart(4, "0")}`, kind = x.kind ?? "transfer", how = x.how ?? "person";
  const row = [cid, kind, d.customer, d.id, x.entry ?? null, x.amount, x.day, c.day, how, x.what ?? x.why, x.unauthorized ?? false, x.device ?? false, x.learned ?? null, by(c)];
  const insert = (status: string, more: (string | number | boolean | null)[]): Promise<unknown> => c.q.query(`insert into dispute (id, kind, customer, deposit, entry, amount, happened, reported, how, what, unauthorized, device, learned, made_by, status, new_account, late_report, decide_by, long_by, max_loss, outside)
    values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21)`, [...row, status, ...more]);
  if (x.case) { await insert("elsewhere", [false, false, null, null, 0, x.case]); return cid; }
  if (x.day > c.day) throw new RuleError("The payment day cannot be after today.");
  if (d.status !== "open") throw new RuleError(`Account ${d.id} is closed.`);
  if (d.owner_kind !== "person") throw new RuleError("This law covers only the accounts of people. For a business, follow the agreement with it.");
  // A case names the real ledger entry that took the money out, and no more than that entry.
  if (!x.entry) throw new RuleError("Give the ledger entry number of the payment.");
  const e = await one<{ day: Day; amount: Cents }>(c.q, "select e.day, l.amount from entry e join line l on l.entry = e.id where e.id = $1 and l.acct = $2 and not exists (select 1 from entry u where u.undoes = e.id)", [x.entry, d.id]);
  if (!e) throw new RuleError(`Entry ${x.entry} is not a payment from account ${d.id}.`);
  if (e.amount <= 0) throw new RuleError(`Entry ${x.entry} did not take money out of account ${d.id}.`);
  if (e.day !== x.day) throw new RuleError(`Entry ${x.entry} is from ${e.day}, not ${x.day}.`);
  if (x.amount > e.amount) throw new RuleError(`The amount is more than the payment on entry ${x.entry} (${usd(e.amount)}).`);
  const oldCase = await one<{ id: string }>(c.q, "select id from dispute where entry = $1 and status in ('open','credited','right')", [x.entry]);
  if (oldCase) throw new RuleError(`Entry ${x.entry} is already in case ${oldCase.id}.`);
  const young = x.day <= addDays(d.opened, 30), slow = young || kind === "card" || !!x.abroad;
  const decideBy = addBusinessDays(c.day, await num(c, young ? "error-days-new" : "error-days")), longBy = addDays(c.day, await num(c, slow ? "error-long-new" : "error-long"));
  const sent = await firstStatement(c.q, d.id, x.day), window = await num(c, "error-notice"), late = !!sent && c.day > addDays(sent, window);
  await insert("open", [young, late, decideBy, longBy, await maxLoss(c, d, x, window), null]);
  await addTask(c, { area: "letters", text: "“This is wrong” case: decide it, or give the money back for now", due: decideBy, who: "operations", page: "disputes", about: cid });
  const lang = await langOf(c.q, d.customer), es = lang === "es";
  await writeBy(c, { customer: d.customer, kind: "dispute-received", about: cid, title: es ? "Recibimos su aviso" : "We got your report", body: es ? [
    `Nos dijo el ${c.day} que un pago de ${usd(x.amount)} de la cuenta ${d.number}, del ${x.day}, está mal. Es el caso ${cid}.`,
    `Lo revisaremos y decidiremos a más tardar el ${decideBy}. Si necesitamos más tiempo, le devolveremos el dinero por ahora ese día y decidiremos a más tardar el ${longBy}.`,
    how === "phone" ? "Por favor también escríbanos sobre esto dentro de 10 días hábiles. Sin su carta no tenemos que devolverle dinero por ahora." : "Guarde esta carta.",
  ] : [
    `You told us on ${c.day} that a payment of ${usd(x.amount)} from account ${d.number}, on ${x.day}, is wrong. This is case ${cid}.`,
    `We will look into it and decide by ${decideBy}. If we need more time, we will give you the money back for now by that day, and decide by ${longBy}.`,
    how === "phone" ? "Please also write to us about it within 10 business days. Without your letter we do not have to give money back for now." : "Keep this letter.",
  ] }, addBusinessDays(c.day, 3), "Send the “we got your report” letter", lang);
  return cid;
}
/** The most that the customer can lose, by the day of the report. One lost card has one cap for all its payments. */
async function maxLoss(c: Ctx, d: DepositRow, x: Case, window: number): Promise<Cents> {
  if (!x.unauthorized) return 0;
  // Payments after the time to report an earlier one has run out are the customer's loss.
  if (x.earlier) { const sent = await firstStatement(c.q, d.id, x.earlier); if (sent && x.day > addDays(sent, window) && c.day > addDays(sent, window)) return x.amount; }
  if (!x.device) return 0;
  const learned = x.learned ?? c.day, soon = await num(c, "loss-soon"), late = await num(c, "loss-late"), days = await num(c, "loss-soon-days");
  const quickReport = businessDaysBetween(learned, c.day, days + 1) <= days;
  const cutoff = addBusinessDays(learned, days);
  const related = await many<{ amount: Cents; happened: Day; max_loss: Cents }>(c.q,
    "select amount, happened, max_loss from dispute where customer = $1 and deposit = $2 and unauthorized and device and coalesce(learned, reported) = $3 and status not in ('elsewhere','wrong') and id <> $4",
    [d.customer, d.id, learned, x.case ?? ""]);
  const all = [...related, { amount: x.amount, happened: x.day, max_loss: 0 }];
  const beforeNotice = add(all.map((r) => r.amount));
  const inside = add(all.filter((r) => r.happened <= cutoff).map((r) => r.amount));
  // 12 CFR 1005.6(b)(1) and (2): $50 within the two business days, the rest up to $500.
  const cap = quickReport ? Math.min(soon, beforeNotice) : Math.min(late, Math.min(soon, inside) + (beforeNotice - inside));
  const used = add(related.map((r) => r.max_loss));
  return Math.max(0, Math.min(x.amount, cap - used));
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
  if (d.kind === "home-loan" || !d.deposit) throw new RuleError("This is a home loan case. Answer it with the home loan answer.");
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
  const lang = await langOf(c.q, d.customer), es = lang === "es";
  await writeBy(c, { customer: d.customer, kind: "dispute-credit", about: d.id, title: es ? "Le devolvimos el dinero por ahora" : "We gave you the money back for now", body: es ? [
    `El ${c.day} pusimos ${usd(amount)} de nuevo en la cuenta ${a.number} para el caso ${d.id}. Puede usar este dinero mientras revisamos el caso.`,
    ...(x.withhold ? [`Retuvimos ${usd(x.withhold)}, lo máximo que la ley nos permite retener por un pago que no fue autorizado.`] : []),
    `Decidiremos a más tardar el ${d.long_by}. Si no encontramos un error, tomaremos el dinero de vuelta y se lo diremos primero.`,
  ] : [
    `On ${c.day} we put ${usd(amount)} back into account ${a.number} for case ${d.id}. You can use this money while we look into the case.`,
    ...(x.withhold ? [`We held back ${usd(x.withhold)}, the most that the law lets us hold back for a payment that was not allowed.`] : []),
    `We will decide by ${d.long_by}. If we find no error, we will take the money back and tell you first.`,
  ] }, due, "Tell the customer about the money given back for now", lang);
  return { case: d.id, credited: amount, entry };
}

async function decideCase(c: Ctx, x: { case: string; result: "right" | "wrong"; why: string }): Promise<object> {
  const d = await getCase(c, x.case);
  if (d.status !== "open" && d.status !== "credited") throw new RuleError("This case is decided already.");
  if (d.kind === "home-loan") throw new RuleError("Answer a home loan case with the loan answer.");
  if (x.result === "right" && d.made_by === c.staff) throw new RuleError("The person who opened this case cannot decide that the customer is right. Ask another person.");
  const a = await account(c, d.deposit!), answerBy = addBusinessDays(c.day, await num(c, "error-answer"));
  await finishTask(c, "letters", d.id);
  let entry: number | null = null, interest = 0, tax = 0;
  const owed = d.amount - d.max_loss, excess = x.result === "right" ? Math.max(0, d.credited - owed) : d.credited;
  if (x.result === "right") {
    needOpen(a);
    // Interest that the money would have earned while it was out. If it was put back for now, it earns normal interest from that day.
    const end = d.credit_day ?? c.day;
    const rate = a.rate ?? (await one<{ rate: string }>(c.q, "select rate from product_rate where product = $1 and from_day <= $2 order by from_day desc limit 1", [a.product, c.day]))?.rate ?? "0";
    const days = Math.max(0, Math.round((Date.parse(end) - Date.parse(d.happened)) / 86_400_000));
    interest = toCents(dec(nightInterest(owed, rate)).times(days));
    const kept = Math.min(d.credited, owed), rest = owed - d.credited;
    const lines: [string, Cents][] = [];
    if (owed) lines.push([GL.coFraud, owed]);
    if (kept) lines.push([GL.owedToUs, -kept]);
    if (rest > 0) lines.push([a.id, -rest]);
    if (lines.length) entry = await post(c, { kind: "error-fix", memo: `Error corrected, case ${d.id}`, customer: d.customer, forced: true }, lines);
    if (interest) {
      await post(c, { kind: "error-interest", memo: `Interest on error correction, case ${d.id}`, customer: d.customer, forced: true }, [[GL.coDeposits, interest], [a.id, -interest]]);
      await notePaid(c, [a.id], [interest]);
      tax = await holdBack(c, a, interest);
      if (tax) {
        await post(c, { kind: "tax-held", memo: `Tax held back from correction interest, case ${d.id}`, customer: d.customer, forced: true }, [[a.id, tax], [GL.taxHeld, -tax]]);
        await noteHeld(c, a, interest, tax);
      }
    }
  }
  // Tell the customer first: the five business days start on the day that the result letter goes out.
  // No letter sent means no take-back. Keeping the money until then is kinder than the rule, so we keep it that way.
  await c.q.query("update dispute set status = $2, decided = $3, why = $4, settle_entry = $5, take_on = null where id = $1", [d.id, x.result, c.day, x.why, entry]);
  const lang = await langOf(c.q, d.customer), es = lang === "es";
  const takeText = es ? "cinco días hábiles después de que enviemos esta carta" : "five business days after we send this letter";
  const right = x.result === "right";
  const bodyEs = right ? [
    `Revisamos el caso ${d.id}, sobre ${usd(d.amount)} del ${d.happened}. Usted tiene razón.`,
    `Lo corregimos: recibe ${usd(owed)}${interest ? ` y ${usd(interest)} de intereses` : ""}.${d.credited && excess === 0 ? " El dinero que le devolvimos por ahora es suyo." : ""}${tax ? ` Retuvimos ${usd(tax)} de impuesto de los intereses.` : ""}`,
    ...(d.max_loss ? [`La ley permite al banco dejar con usted ${usd(d.max_loss)} de esta pérdida, según cuándo se avisó la pérdida.`] : []),
    ...(excess > 0 ? [`Le devolvimos ${usd(excess)} más que eso por ahora. Lo tomaremos de la cuenta ${a.number} ${takeText}.`] : []),
  ] : [
    `Revisamos el caso ${d.id}, sobre ${usd(d.amount)} del ${d.happened}. No encontramos un error.`,
    `Lo que encontramos: ${x.why}`,
    "Puede pedirnos copias de los documentos que usamos. Se las enviamos sin costo.",
    ...(d.credited > 0 ? [`Tomaremos ${usd(d.credited)} de la cuenta ${a.number} ${takeText}. Hasta entonces, sus cheques y pagos automáticos se pagan como antes, sin cargo por sobregiro.`] : []),
  ];
  const bodyEn = right ? [
    `We looked into case ${d.id}, about ${usd(d.amount)} on ${d.happened}. You are right.`,
    `We corrected it: you get ${usd(owed)}${interest ? ` and ${usd(interest)} of interest` : ""}.${d.credited && excess === 0 ? " The money that we gave back for now is yours to keep." : ""}${tax ? ` We held back ${usd(tax)} of tax from the interest.` : ""}`,
    ...(d.max_loss ? [`The law lets the bank leave ${usd(d.max_loss)} of this loss with you, because of when the loss was reported.`] : []),
    ...(excess > 0 ? [`We gave back ${usd(excess)} more than that for now. We will take it back from account ${a.number} ${takeText}.`] : []),
  ] : [
    `We looked into case ${d.id}, about ${usd(d.amount)} on ${d.happened}. We did not find an error.`,
    `What we found: ${x.why}`,
    "You can ask us for copies of the papers that we used. We send them at no cost.",
    ...(d.credited > 0 ? [`We will take ${usd(d.credited)} back from account ${a.number} ${takeText}. Until then, your checks and automatic payments are paid as before, with no overdraft fee.`] : []),
  ];
  const body = es ? bodyEs : bodyEn;
  await writeBy(c, { customer: d.customer, kind: "dispute-result", about: d.id, title: es ? "Lo que encontramos" : "What we found", body }, answerBy, "Send the result of a “this is wrong” case", lang);
  return { case: d.id, result: x.result, takeOn: null, interest, tax, entry };
}
/** Takes back money given for now, five business days after the notice went out. If the money is gone, the rest is a loss. */
export async function nightTakeBack(c: Ctx): Promise<void> {
  const rows = await many<Dispute & { back: Cents }>(c.q, `select d.*, case when d.status = 'wrong' then d.credited else greatest(d.credited - (d.amount - d.max_loss), 0) end back
    from dispute d where d.status in ('wrong','right') and d.credited > 0 and d.takeback_entry is null and d.take_on is not null and d.take_on <= $1
      and (d.status = 'wrong' or d.credited > d.amount - d.max_loss) order by d.id for update of d`, [c.day]);
  if (!rows.length) return;
  const ids = [...new Set(rows.map((r) => r.deposit).filter((x): x is string => !!x))];
  const accts = new Map((await many<{ id: string; status: string; balance: Cents }>(c.q, "select d.id, d.status, -a.balance balance from deposit d join acct a on a.id = d.id where d.id = any($1)", [ids])).map((r) => [r.id, r]));
  for (const d of rows) {
    const a = d.deposit ? accts.get(d.deposit) : undefined, back = d.back;
    if (back <= 0) continue;
    const take = a?.status === "open" ? Math.min(back, Math.max(0, a.balance)) : 0, loss = back - take;
    const lines: [string, Cents][] = [[GL.owedToUs, -back]];
    if (take > 0) lines.push([a!.id, take]);
    if (loss > 0) lines.push([GL.coFraud, loss]);
    const entry = await post(c, { kind: "error-takeback", memo: `Money taken back, case ${d.id}`, customer: d.customer, forced: true }, lines);
    await c.q.query("update dispute set takeback_entry = $2 where id = $1", [d.id, entry]);
  }
}
export async function disputeProof(q: Q): Promise<string[]> {
  const r = (await one<{ books: Cents; cases: Cents }>(q, `select coalesce((select sum(l.amount) from line l where l.acct = $1 and l.entry in (select credit_entry from dispute union select settle_entry from dispute union select takeback_entry from dispute)), 0)::bigint books,
    coalesce((select sum(case when status = 'credited' then credited when status = 'wrong' and takeback_entry is null then credited when status = 'right' and takeback_entry is null then greatest(credited - (amount - max_loss), 0) else 0 end) from dispute), 0)::bigint cases`, [GL.owedToUs]))!;
  return r.books === r.cases ? [] : [`Money given back for now: the books say ${r.books}, but the cases say ${r.cases}.`];
}

const HOMES: Role[] = [...LENDERS, "operations", "teller"];
export const disputeCommands = {
  "dispute.open": def({
    title: "Open a “this is wrong” case", who: [...TELLERS, "operations"],
    input: z.strictObject({ deposit: id, entry: z.number().int().positive(), amount: money, happened: date, kind: z.enum(["transfer", "card", "other"]).default("transfer"), how: z.enum(["person", "phone", "writing"]).default("person"), what: longText, unauthorized: z.boolean().default(false), device: z.boolean().default(false), learned: date.optional(), abroad: z.boolean().default(false), earlier: date.optional() }),
    run: async (c, x) => {
      const d = await one<{ customer: string }>(c.q, "select customer from deposit where id = $1", [x.deposit]);
      if (!d) throw new RuleError(`There is no account ${x.deposit}.`);
      const { happened, ...rest } = x;
      return { case: await openCase(c, { ...rest, customer: d.customer, day: happened, why: x.what } as Case) };
    },
  }),
  "dispute.credit": def({ title: "Give the money back for now", who: OFFICE, input: z.strictObject({ case: caseId, withhold: z.number().int().min(0).default(0) }),
    second: async (c, x) => {
      const d = await one<{ amount: Cents; kind: string }>(c.q, "select amount, kind from dispute where id = $1", [x.case]);
      if (!d || d.kind === "home-loan") return null;
      const give = d.amount - x.withhold;
      return give > c.bank.cfg.tellerLimit ? `Giving back ${usd(give)} is more than the teller limit of ${usd(c.bank.cfg.tellerLimit)}. It needs a second person.` : null;
    }, run: credit }),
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
      const lang = await langOf(c.q, l.customer), es = lang === "es";
      await writeBy(c, { customer: l.customer, kind: "loan-error-received", about: cid, title: es ? "Recibimos su aviso sobre su préstamo hipotecario" : "We got your notice about your home loan", body: es ? [`Recibimos su aviso el ${c.day} sobre el préstamo ${x.loan}. Es el caso ${cid}.`, `Responderemos a más tardar el ${answer}.`] : [`We got your notice on ${c.day} about loan ${x.loan}. This is case ${cid}.`, `We will answer by ${answer}.`] }, ack, "Say that we got a home loan error notice", lang);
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
      const lang = await langOf(c.q, d.customer), es = lang === "es";
      await writeBy(c, { customer: d.customer, kind: "loan-error-answer", about: d.id, title: es ? "Nuestra respuesta sobre su préstamo hipotecario" : "Our answer about your home loan", body: es ? [`Sobre el caso ${d.id}, préstamo ${d.loan}: ${x.fixed ? "encontramos un error y lo corregimos." : "no encontramos un error."}`, x.answer, "Puede pedirnos copias de los documentos que usamos. Se las enviamos sin costo dentro de 15 días hábiles."] : [`About case ${d.id}, loan ${d.loan}: ${x.fixed ? "we found an error and corrected it." : "we did not find an error."}`, x.answer, "You can ask us for copies of the papers that we used. We send them at no cost within 15 business days."] }, d.decide_by ?? c.day, "Send the answer to a home loan error notice", lang);
      return { case: d.id };
    },
  }),
};
