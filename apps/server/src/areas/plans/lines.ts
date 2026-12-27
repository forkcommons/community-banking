// Credit lines: borrow, pay back, borrow again, with a bill each month.
import { langOf, write, writeBy } from "../letters/core.ts";
import { add, addDays, addMonths, advanceLine, applyLine, apply, dayOfMonth, GL, lineDaysLate, lineFree, lineInterest, linePayoff, linePosting, movedRate, openLine, payoff, replayLine, RuleError, ruleOn, usd as money } from "@cb/engine";
import type { Cents, Day, LineEvent, LineState, LineTerms, LoanEvent, Posting } from "@cb/engine";
import { z } from "zod";
import { BOSSES, def, from, id, LENDERS, money as amountIn, rate, TELLERS, text } from "../../define.ts";
import type { Commands } from "../../define.ts";
import { loadRules, many, one } from "../../db.ts";
import type { Q } from "../../db.ts";
import { available, cashOf, getDeposit, post } from "../../ledger.ts";
import type { Ctx } from "../../ledger.ts";
import { activeLoan, addEvent, moveLoan, mustPass, testLoan } from "../../loans.ts";
import { addLetter, addTask, blockOn } from "../../shared.ts";
import { isMember, no, payLoan, source } from "../../work.ts";
import { latestValue } from "./rates.ts";
import { writeBankCheck } from "../cash/helpers.ts";
import { giveBackSecond } from "../products/money.ts";
import { rule } from "../origination/core.ts";
import { otherOwner } from "../../limits.ts";
import { militaryOf } from "../origination/math.ts";
import { show } from "../../secrets.ts";
import { creditLine } from "../products/moves.ts";
import { atNo, fileOf, floodReady, releaseDeposits } from "../origination/core.ts";
import { heldEnough, tooLittleCover } from "../origination/core.ts";
import { BREACH } from "../origination/math.ts";
import { thingGone } from "../loancare/claims.ts";
import { insidersOn, mayApprove, noPeer, overToday, reasonAndBoard } from "../../limits.ts";
import { applicationPaper, asApplication, consumerHome, consumerOverdraft, dropClaim, homeOwners, lastDayOf, limitPaper, mayDraw, notAfterDeath, openingPapers, rightsOf, startLineFile, startRight } from "./linepapers.ts";
import { finishTask } from "../../shared.ts";

export interface LineRow { id: string; customer: string; borrower: string; person: boolean; kind: "business" | "home" | "overdraft"; purpose: string; status: string; terms: LineTerms; state: LineState | null; idx: string | null; margin: string | null; max_rate: string | null; deposit: string | null; asked_by: string | null; asked: Day; checks: unknown; next_rate: { rate: string; letter: number } | null }
export const LINE = "select l.*, c.name borrower, c.kind = 'person' person from credit_line l join customer c on c.id = l.customer";
export const KIND_WORD = { business: "Business line", home: "Home equity line", overdraft: "Overdraft line" } as const;
export async function getLine(c: Ctx, line: string): Promise<LineRow> {
  const l = await one<LineRow>(c.q, `${LINE} where l.id = $1 for update of l`, [line]);
  if (!l) throw new RuleError(`There is no credit line ${line}.`);
  return l;
}
const save = (c: Ctx, l: LineRow, s: LineState): Promise<unknown> => { l.state = s; l.status = s.status; return c.q.query("update credit_line set state = $2, status = $3 where id = $1", [l.id, s, s.status]); };
/** The posting with the line's own ledger account in place of "line". */
function own(p: Posting, line: string): Posting { const v = p.get("line"); if (v !== undefined) { p.delete("line"); p.set(line, v); } return p; }
/** One thing happens to a line: work out the new state, write the books and keep the event. */
export async function move(c: Ctx, l: LineRow, e: LineEvent, cash: string, note: { kind: string; memo: string }): Promise<number | null> {
  if (!l.state) throw new RuleError(`Credit line ${l.id} is not open yet.`);
  const next = applyLine(l.state, l.terms, e), p = own(linePosting(l.state, next, cash), l.id);
  const entry = p.size ? await post(c, { ...note, customer: l.customer }, p) : null;
  await save(c, l, next);
  const { type, day, ...data } = e;
  await c.q.query("insert into line_event (line, n, day, type, data, cash, entry) select $1, coalesce(max(n), 0) + 1, $2, $3, $4, $5, $6 from line_event where line = $1", [l.id, day, type, data, cash, entry]);
  return entry;
}
export async function lineEvents(q: Q, line: string): Promise<LineEvent[]> {
  return (await many<{ day: Day; type: string; data: object }>(q, "select day, type, data from line_event where line = $1 order by n", [line])).map((r) => ({ type: r.type, day: r.day, ...r.data }) as LineEvent);
}

/** What the overdraft line would have to give so that a payment of `amount` does not bounce, or null when it cannot. */
async function lineGap(c: Ctx, acct: string, amount: Cents): Promise<{ line: LineRow; gap: Cents } | null> {
  const l = await one<LineRow>(c.q, `${LINE} where l.deposit = $1 and l.kind = 'overdraft' and l.status = 'open' for update of l`, [acct]);
  if (!l?.state) return null;
  const d = await getDeposit(c, acct), short = amount - available(d);
  if (short <= 0) return null;
  if (await blockOn(c, acct, "in") || await blockOn(c, acct, "out")) return null;
  // Money that the account is below zero, or must keep, counts in the gap too.
  const gap = short + Math.max(0, d.held + d.min_balance - d.balance);
  if (gap > lineFree(l.terms, l.state)) return null;
  // The same test as at the window: a line that may not pay out does not cover a payment either.
  try { await mayDraw(c, l, gap); } catch (e) { if (e instanceof RuleError) return null; throw e; }
  return { line: l, gap };
}
/** True when the line has room for this payment. Nothing is drawn. */
export const lineRoom = async (c: Ctx, acct: string, amount: Cents): Promise<boolean> => (await lineGap(c, acct, amount)) !== null;

/**
 * Fills a checking account from its overdraft line when a payment of `amount` would bounce.
 * Call it only in the same command that pays. Gives the money that was moved, or 0 when there is no line or it cannot cover all of the gap.
 */
export async function coverFromLine(c: Ctx, deposit: string | { id: string }, amount: Cents): Promise<Cents> {
  const acct = typeof deposit === "string" ? deposit : deposit.id;
  const g = await lineGap(c, acct, amount);
  if (!g) return 0;
  await move(c, g.line, { type: "draw", day: g.line.state!.day, amount: g.gap }, acct, { kind: "line-out", memo: `Overdraft line ${g.line.id} filled the account` });
  return g.gap;
}
/** A payment that the line covered came back: the money goes to the line again. */
export async function payBackLine(c: Ctx, acct: string, amount: Cents): Promise<void> {
  const l = await one<LineRow>(c.q, `${LINE} where l.deposit = $1 and l.kind = 'overdraft' and l.status = 'open' for update of l`, [acct]);
  if (!l?.state || await blockOn(c, acct, "out")) return;
  const pay = Math.min(amount, linePayoff(l.state));
  if (pay > 0) await move(c, l, { type: "pay", day: l.state.day, amount: pay }, acct, { kind: "line-back", memo: `The payment came back, so overdraft line ${l.id} got its money back` });
}

/** Extra money above the sweep target pays down the business credit line or loan that the sweep names. */
creditLine.pay = async (c: Ctx, deposit, amount: Cents): Promise<Cents> => {
  const s = await one<{ other: string }>(c.q, "select other from sweep where deposit = $1", [deposit.id]);
  if (!s) return 0;
  const l = await one<LineRow>(c.q, `${LINE} where l.id = $1 for update of l`, [s.other]);
  if (l) {
    if (l.kind !== "business" || l.customer !== deposit.customer || l.status !== "open" || !l.state) return 0;
    if (await blockOn(c, deposit.id, "out")) return 0;
    const pay = Math.min(amount, linePayoff(l.state));
    if (pay <= 0) return 0;
    await move(c, l, { type: "pay", day: l.state.day, amount: pay }, deposit.id, { kind: "sweep", memo: `Extra money of ${deposit.id} paid credit line ${l.id}` });
    return pay;
  }
  const loan = await one<{ id: string; customer: string; status: string }>(c.q, "select id, customer, status from loan where id = $1", [s.other]);
  if (loan) {
    if (loan.customer !== deposit.customer || loan.status !== "active") return 0;
    if (await blockOn(c, deposit.id, "out")) return 0;
    const st = await activeLoan(c, loan.id);
    const pay = Math.min(amount, payoff(st.state));
    if (pay <= 0) return 0;
    // Night work on loans has already moved the loan to the next day, so the pay event is on that day.
    const e: LoanEvent = { type: "pay", day: st.state.day, amount: pay };
    const entry = await moveLoan(c, st, apply(st.state, st.terms, e), deposit.id, { kind: "loan-pay", memo: `Extra money of ${deposit.id} paid loan ${loan.id}, loan ${loan.id}` });
    await addEvent(c, st.id, e, deposit.id, entry);
    return pay;
  }
  return 0;
};

/** The highest rate of a line of a person in military service (50 USC 3937), or null. A line asked for before the service is protected when the line, or a loan of the same person, was marked. */
export async function lineCap(c: Ctx, line: string): Promise<string | null> {
  const hit = await one(c.q, `select 1 from credit_line l where l.id = $1 and (exists (select 1 from line_service s where s.line = l.id)
      or exists (select 1 from loan o join app_file f on f.loan = o.id where o.customer = l.customer and f.service_from > l.asked))`, [line]);
  return hit ? String(await rule(c, "service-rate")) : null;
}
/** Marks a line as a debt from before military service, lowers its rate and gives back the interest above the cap. */
export async function protectLine(c: Ctx, line: string, from: Day): Promise<{ loan: string; rate: string; givenBack: Cents }> {
  const l = await getLine(c, line), cap = String(await rule(c, "service-rate"));
  if (!l.state || l.state.status !== "open") throw new RuleError("This credit line is not open.");
  if (!l.person) throw new RuleError("This protection is for people.");
  if (from > c.day) throw new RuleError("Service has not started yet.");
  if (l.asked >= from) throw new RuleError("This protection is for debts from before military service.");
  const old = await one<{ from_day: Day; given_back: Cents }>(c.q, "select from_day, given_back from line_service where line = $1", [line]);
  const since = old && old.from_day < from ? old.from_day : from, start = since > l.terms.start ? since : l.terms.start;
  const all = await lineEvents(c.q, line), at = all.findIndex((e) => e.day >= start), capped: LineEvent[] = all.map((e) => (e.type === "rate" && e.day >= start && Number(e.rate) > Number(cap) ? { ...e, rate: cap } : e));
  if (Number(l.terms.rate) > Number(cap)) capped.splice(at < 0 ? capped.length : at, 0, { type: "rate", day: start, rate: cap });
  const paid = (s: LineState): Cents => s.interestPaid + Math.round(Number(s.accrued));
  const back = Math.max(0, paid(replayLine(l.terms, all, c.day)) - paid(replayLine(l.terms, capped, c.day)) - (old?.given_back ?? 0));
  if (Number(l.state.rate) > Number(cap)) await move(c, l, { type: "rate", day: l.state.day, rate: cap }, GL.fed, { kind: "loan-change", memo: `Rate lowered to ${cap}% for military service, line ${l.id}` });
  await c.q.query("insert into line_service (line, from_day, given_back) values ($1,$2,$3) on conflict (line) do update set from_day = excluded.from_day, given_back = line_service.given_back + excluded.given_back", [line, since, back]);
  if (back > 0) {
    const d = await one<{ id: string }>(c.q, "select d.id from deposit d join product p on p.id = d.product where d.customer = $1 and d.status = 'open' and p.type <> 'certificate' order by d.id limit 1", [l.customer]);
    const entry = await post(c, { kind: "refund", memo: `Interest above ${cap}% given back, line ${l.id}`, customer: l.customer, forced: true }, [[GL.inLoans, back], [d?.id ?? GL.bankChecks, -back]]);
    if (!d) await writeBankCheck(c, { amount: back, payee: l.borrower, entry, about: `service-${l.id}`, customer: l.customer });
  }
  return { loan: line, rate: cap, givenBack: back };
}

export interface Statement { line: string; from: Day; closed: Day; previous: Cents; items: { day: Day; what: string; amount: Cents }[]; interest: Cents; fees: Cents; balance: Cents; average: Cents; rates: string[]; due: Day | null; minimum: Cents; lateFee: Cents }
/** The statement of one month, worked out again from the events. 12 CFR 1026.7 lists what a person must see. */
export async function statementOf(q: Q, l: LineRow, month: string): Promise<Statement> {
  const first = `${month}-01`, next = addMonths(first, 1, 1), events = await lineEvents(q, l.id), end = l.state!.day < next ? l.state!.day : next;
  const begin = first > l.terms.start ? first : l.terms.start;
  if (begin > end) throw new RuleError("The line was not open in that month.");
  let s = replayLine(l.terms, events.filter((e) => e.day < begin), begin);
  const start = s, items: Statement["items"] = [], rates = new Set([s.rate]);
  let sum = 0, days = 0, waived = 0;
  for (let day = begin; ; day = addDays(day, 1)) {
    s = advanceLine(l.terms, s, day);
    if (day === next) break;
    for (const e of events.filter((x) => x.day === day)) {
      s = applyLine(s, l.terms, e);
      if (e.type === "draw") items.push({ day, what: "Money taken", amount: e.amount });
      if (e.type === "pay") items.push({ day, what: "Payment", amount: -e.amount });
      if (e.type === "waive") { waived += e.amount; items.push({ day, what: "Fee taken off", amount: -e.amount }); }
      if (e.type === "rate") rates.add(e.rate);
    }
    if (day === end) break;
    sum += s.principal; days++;
  }
  const bills = s.owed.filter((o) => o.amount > o.paid);
  return {
    line: l.id, from: begin, closed: end, previous: linePayoff(start), items,
    interest: lineInterest(s) + s.interestPaid - lineInterest(start) - start.interestPaid,
    fees: s.fees + s.feesPaid + waived - start.fees - start.feesPaid,
    balance: linePayoff(s), average: days ? Math.round(sum / days) : 0, rates: [...rates], due: bills.at(-1)?.due ?? null, minimum: add(bills.map((o) => o.amount - o.paid)), lateFee: l.terms.lateFee,
  };
}
async function statementLetter(c: Ctx, l: LineRow, month: string): Promise<void> {
  const x = await statementOf(c.q, l, month);
  if (x.balance === 0 && !x.items.length) return;
  const lang = await langOf(c.q, l.customer);
  const WHAT_ES: Record<string, string> = { "Money taken": "Dinero tomado", Payment: "Pago", "Fee taken off": "Cargo quitado" };
  await write(c, ({ es }) => ({ customer: l.customer, kind: "statement", about: l.id, title: es ? `Estado de la línea de crédito ${l.id} de ${month}` : `Statement of credit line ${l.id} for ${month}`, body: es ? [
    `Del ${x.from} a la fecha de cierre ${x.closed}. Saldo anterior: ${money(x.previous)}.`,
    x.items.length ? x.items.map((i) => `${i.day}: ${WHAT_ES[i.what] ?? i.what} ${money(Math.abs(i.amount))}`).join("\n") : "No se tomó ni se pagó dinero.",
    `Cargo por interés: ${money(x.interest)}. Cargos: ${money(x.fees)}. Saldo nuevo: ${money(x.balance)}.`,
    `Tasa de Porcentaje Anual (APR): ${x.rates.join("%, luego ")}%. La tasa de un día es la tasa anual dividida entre 365. ${l.idx ? "La tasa puede cambiar." : ""} Saldo sujeto a la tasa de interés: ${money(x.average)}, el promedio del dinero en uso al final de cada día. El interés se cuenta sobre el saldo de cada día.`,
    x.due ? `Pago mínimo: ${money(x.minimum)}. Vence el ${x.due}. Un pago con más de ${l.terms.graceDays} días de atraso cuesta ${money(x.lateFee)}. No hay un período sin interés: el interés corre desde el día en que se toma el dinero.` : "No debe nada.",
    "Si algo está mal en este estado, escríbanos al banco dentro de 60 días.",
  ] : [
    `From ${x.from} to the closing date ${x.closed}. Balance before: ${money(x.previous)}.`,
    x.items.length ? x.items.map((i) => `${i.day}: ${i.what} ${money(Math.abs(i.amount))}`).join("\n") : "No money was taken or paid.",
    `Interest charge: ${money(x.interest)}. Fees: ${money(x.fees)}. New balance: ${money(x.balance)}.`,
    `Annual Percentage Rate: ${x.rates.join("%, then ")}%. A day's rate is the yearly rate divided by 365. ${l.idx ? "The rate can change." : ""} Balance Subject to Interest Rate: ${money(x.average)}, the average of the money in use at the end of each day. Interest is counted on each day's balance.`,
    x.due ? `Smallest payment: ${money(x.minimum)}. Due ${x.due}. A payment that is more than ${l.terms.graceDays} days late costs ${money(x.lateFee)}. There is no time without interest: interest runs from the day that money is taken.` : "Nothing is due.",
    "If something is wrong on this statement, write to us at the bank within 60 days.",
  ] }), lang);
}

/** Runs each night: interest, late fees, the monthly bill, the statement and a new rate. */
export async function nightOnLines(c: Ctx, next: Day): Promise<number> {
  const lines = await many<LineRow>(c.q, `${LINE} where l.status in ('open', 'lost') order by l.id for update of l`), all = new Map<string, Cents>();
  for (const l of lines) {
    const s = advanceLine(l.terms, l.state!, next);
    for (const [a, v] of own(linePosting(l.state, s, GL.fed), l.id)) all.set(a, (all.get(a) ?? 0) + v);
    await save(c, l, s);
  }
  for (const l of lines) if (l.status === "open" && l.next_rate) await noticedRate(c, l);
  const p = [...all].filter(([, v]) => v !== 0);
  if (p.length) await post(c, { kind: "loan-interest", memo: "One night of credit line interest and late fees" }, p);
  if (dayOfMonth(next) === 1) for (const l of lines) if (l.status === "open") {
    await statementLetter(c, l, addDays(next, -1).slice(0, 7));
    if (l.idx) await followIndex(c, l);
  }
  return lines.filter((l) => l.status === "open" && lineDaysLate(l.state!) > 0).length;
}
/** How long before a higher rate the written notice goes out (12 CFR 1026.9(c)(2)(i)(A)). */
const NOTICE_DAYS = 45;
/** The written notice of a higher rate, with what 12 CFR 1026.9(c)(2)(iv)(A) asks for. */
async function rateNotice(c: Ctx, l: LineRow, rate: string): Promise<number> {
  const was = `${Number(state(l).rate).toFixed(2)}%`, next = `${Number(rate).toFixed(2)}%`, lang = await langOf(c.q, l.customer);
  return writeBy(c, ({ es }) => ({ customer: l.customer, about: l.id, kind: "line-rate-notice", title: es ? "Aviso de cambio de su línea de sobregiro" : "Notice of a change to your overdraft line", body: es ? [
    `Estamos haciendo un cambio en su cuenta: la línea de sobregiro ${l.id}.`,
    `RESUMEN DEL CAMBIO\nTasa de Porcentaje Anual (APR) para Adelantos | hoy: ${was} | nueva: ${next}`,
    `Fecha en que empieza: ${NOTICE_DAYS} días después del día en que este aviso se le entrega o se envía por correo. Hasta entonces vale la tasa de hoy.`,
    "La tasa nueva vale desde ese día para todo el dinero en uso: el que ya tomó y el que tome después. Ningún saldo mantiene la tasa de hoy después de ese día. Los días de antes se cuentan con la tasa de hoy.",
    "Las demás condiciones no cambian. Vea su contrato de línea de crédito y el papel con los costos de la línea. Si no quiere la tasa nueva, puede pagar lo que debe y pedir que se cierre la línea.",
  ] : [
    `We are making a change to your account: overdraft line ${l.id}.`,
    `SUMMARY OF THE CHANGE\nAnnual Percentage Rate (APR) for Advances | today: ${was} | new: ${next}`,
    `Day it starts: ${NOTICE_DAYS} days after the day this notice is handed to you or mailed. Until then today's rate holds.`,
    "The new rate applies from that day to all money in use: what you took already and what you take later. No balance keeps today's rate after that day. The days before are counted at today's rate.",
    "No other term changes. See your credit line agreement and the paper with the costs of the line. If you do not want the new rate, you may pay what you owe and ask us to close the line.",
  ] }), c.day, "Send the notice of the higher rate of an overdraft line", lang);
}
/** Starts a higher rate that was noticed, 45 days or more after the notice went out. */
async function noticedRate(c: Ctx, l: LineRow): Promise<void> {
  const sent = (await one<{ sent: Day | null }>(c.q, "select sent from letter where id = $1", [l.next_rate!.letter]))?.sent;
  if (!sent || l.state!.day < addDays(sent, NOTICE_DAYS)) return;
  const military = await lineCap(c, l.id), rate = military !== null && Number(l.next_rate!.rate) > Number(military) ? String(military) : l.next_rate!.rate;
  await c.q.query("update credit_line set next_rate = null where id = $1", [l.id]);
  if (Number(rate) > Number(l.state!.rate)) await move(c, l, { type: "rate", day: l.state!.day, rate }, GL.fed, { kind: "loan-change", memo: `New rate, line ${l.id}` });
}

/** A line that follows a public rate gets the new rate on the first of each month. */
async function followIndex(c: Ctx, l: LineRow): Promise<void> {
  const value = await latestValue(c.q, l.idx!, l.state!.day);
  if (value === null) return;
  const moved = movedRate(value, { margin: l.margin!, floor: "0", round: "0", start: l.terms.rate, ...(l.max_rate ? { capLife: String(Math.max(0, Number(l.max_rate) - Number(l.terms.rate))) } : {}) }, l.state!.rate);
  const top = ruleOn(await loadRules(c.q, c.bank.cfg.kind), "top-rate", c.bank.cfg.kind, l.state!.day);
  const military = await lineCap(c, l.id), total = await militaryTop(c, l.customer, l.kind, l.deposit, l.id), most = [top?.value, military, total].filter((x) => x !== undefined && x !== null).map(Number), rate = most.some((x) => Number(moved) > x) ? String(Math.min(...most)) : moved;
  if (rate !== l.state!.rate) await move(c, l, { type: "rate", day: l.state!.day, rate }, GL.fed, { kind: "loan-change", memo: `New rate, line ${l.id}` });
}

/** Stops or allows new borrowing and tells the borrower. A home line needs this notice (12 CFR 1026.9(c)(1)(iii)). */
export async function freezeLine(c: Ctx, l: LineRow, on: boolean, reason: string): Promise<void> {
  await move(c, l, { type: "freeze", day: state(l).day, on }, GL.fed, { kind: "loan-change", memo: `Line ${l.id}` });
  const lang = await langOf(c.q, l.customer);
  await write(c, ({ es }) => {
    const title = on ? (es ? `No se puede tomar más dinero de la línea ${l.id}` : `No new borrowing on line ${l.id}`) : es ? `Puede volver a tomar dinero de la línea ${l.id}` : `You can borrow again on line ${l.id}`;
    const said = on ? (es ? `Desde el ${c.day} usted no puede tomar más dinero de la línea. La razón: ${reason} Usted sigue pagando lo que debe.` : `From ${c.day} you cannot take more money from the line. The reason: ${reason} You still pay back what you owe.`) : es ? `Desde el ${c.day} usted puede volver a tomar dinero de la línea, hasta su límite.` : `From ${c.day} you can take money from the line again, up to its limit.`;
    return { customer: l.customer, kind: "line", about: l.id, title, body: [said] };
  }, lang);
}

/** Reasons that the law allows for stopping or cutting a home equity line. 12 CFR 1026.40(f)(3)(vi). */
export const HOME_REASONS: Record<string, string> = {
  value: "The value of the home fell far below the value used for the line.",
  finances: "A large change in your money makes it likely that you cannot pay it back.",
  default: "An important duty under the agreement was not kept.",
  government: "A government action stops us from charging the agreed rate, or harms our claim on the home.",
  regulator: "Our regulator told us that more lending would be unsafe.",
  "max-rate": "The rate reached the highest rate in the agreement.",
};
export const HOME_REASONS_ES: Record<string, string> = {
  value: "El valor de la casa bajó mucho por debajo del valor usado para la línea.",
  finances: "Un gran cambio en su dinero hace probable que no pueda pagar.",
  default: "No se cumplió un deber importante del contrato.",
  government: "Una acción del gobierno nos impide cobrar la tasa acordada o daña nuestro gravamen sobre la casa.",
  regulator: "Nuestro regulador nos dijo que prestar más no sería seguro.",
  "max-rate": "La tasa llegó a la tasa más alta del contrato.",
};
const why = (l: LineRow, reason: string | undefined): string => {
  if (l.kind !== "home") return reason ?? "Our review of the line.";
  const say = reason === undefined ? undefined : HOME_REASONS[reason];
  if (!say) throw new RuleError(`A home equity line can be stopped or cut only for a reason that the law allows. Choose one of: ${Object.keys(HOME_REASONS).join(", ")}.`);
  return say;
};
const state = (l: LineRow): LineState => { if (!l.state || l.state.status !== "open" && l.state.status !== "lost") throw new RuleError(`Credit line ${l.id} is not open.`); return l.state; };

/** A personal overdraft line is consumer credit: a borrower in the military pays at most the total cost rate of 32 CFR 232.4(b).
 * A home equity line is secured by a dwelling and a business line is not for a household, so the rule leaves them out (32 CFR 232.3(f)). */
async function militaryLine(c: Ctx, customer: string, kind: string, deposit: string | null | undefined, rate: string, line?: string): Promise<void> {
  const cap = await militaryTop(c, customer, kind, deposit, line);
  if (cap !== null && Number(rate) > cap) throw new RuleError(`The law does not allow this. The borrower is in the military. The rate can be at most ${cap}% (32 CFR 232.4(b)).`);
}
/** The 36% cap of this line, or null. The borrower, each co-borrower, and each joint owner of the account that the line fills, is looked up. */
async function militaryTop(c: Ctx, customer: string, kind: string, deposit: string | null | undefined, line?: string): Promise<number | null> {
  if (kind !== "overdraft") return null;
  const people = await many<{ tax_secret: string | null }>(c.q, "select tax_secret from customer where kind = 'person' and (id = $1 or id in (select customer from deposit_owner where deposit = $2 and role = 'joint') or id in (select customer from app_party where loan = $3 and role = 'co'))", [customer, deposit ?? null, line ?? null]);
  return people.some((p) => p.tax_secret && militaryOf(show(p.tax_secret))) ? rule(c, "military-cap") : null;
}
/** The highest rate that a line can reach: its own top when it follows a public rate. */
const mostRate = (rate: string, max: string | null | undefined): string => (Number(max ?? 0) > Number(rate) ? max! : rate);
/** What protects a line must be worth enough for all that it secures; less needs a written exception, as for a loan. A deposit must hold all of it. */
async function coveredEnough(c: Ctx, line: string, limit: Cents, exception: string | undefined): Promise<void> {
  await heldEnough(c.q, line, limit);
  if (!(await tooLittleCover(c.q, line, limit))) return;
  if (!exception) throw new RuleError(`This is outside our policy. ${BREACH.value}. Write an exception with a reason, or say no.`);
  await c.q.query("update app_file set exceptions = exceptions || $2::jsonb where loan = $1", [line, JSON.stringify([{ what: "value", why: exception }])]);
}

export const lineCommands: Commands = {
  "line.ask": def({
    title: "Application for a credit line", who: LENDERS,
    input: z.strictObject({ customer: id, kind: z.enum(["business", "home", "overdraft"]), purpose: text, limit: amountIn, rate: rate.optional(), months: z.number().int().min(3).max(360), drawMonths: z.number().int().min(1).max(360).optional(), dueDay: z.number().int().min(15).max(28).default(25),
      minPercent: rate.default("2"), minAmount: z.number().int().min(0).max(10_000_000).default(2500), lateFee: z.number().int().min(0).max(100_000).default(2500), graceDays: z.number().int().min(1).max(60).default(15), deposit: id.optional(), index: id.optional(), margin: rate.optional(), maxRate: rate.optional() }),
    run: async (c, x) => {
      if (c.bank.cfg.kind === "cu" && !(await isMember(c, x.customer))) throw new RuleError("A credit union lends to its members. Open a share account first.");
      if (x.kind === "home" && (!x.index || x.maxRate === undefined)) throw new RuleError("A home equity line must follow a public rate and name the highest rate (12 CFR 1026.30 and 1026.40).");
      if (x.kind === "overdraft") {
        if (!x.deposit) throw new RuleError("Name the account that this overdraft line fills.");
        const d = await getDeposit(c, x.deposit);
        if (d.customer !== x.customer || d.type !== "checking") throw new RuleError("Choose a checking account of the borrower.");
      }
      let start = x.rate;
      if (x.index) {
        const value = await latestValue(c.q, x.index, c.day);
        if (value === null) throw new RuleError("That public rate has no value yet.");
        start = movedRate(value, { margin: x.margin ?? "0", floor: "0", round: "0", start: "0" }, "0");
        const top = ruleOn(await loadRules(c.q, c.bank.cfg.kind), "top-rate", c.bank.cfg.kind, c.day);
        if (top && Number(start) > Number(top.value)) start = top.value;
        if (x.maxRate !== undefined && Number(start) > Number(x.maxRate)) throw new RuleError("The rate today is above the highest rate.");
      }
      if (start === undefined) throw new RuleError("Give a rate, or a public rate to follow.");
      if ((x.drawMonths ?? x.months) > x.months) throw new RuleError("The time for taking money cannot be longer than the line.");
      await militaryLine(c, x.customer, x.kind, x.deposit, mostRate(start, x.maxRate));
      const terms: LineTerms = { limit: x.limit, rate: start, start: c.day, drawUntil: addMonths(c.day, x.drawMonths ?? x.months), ends: addMonths(c.day, x.months), dueDay: x.dueDay, minPercent: x.minPercent, minAmount: x.minAmount, lateFee: x.lateFee, graceDays: x.graceDays };
      const lid = no((await one<{ n: number }>(c.q, "select nextval('line_no') n"))!.n, "R", 5);
      const checks = await testLoan(c, { customer: x.customer, ownPart: x.limit, rate: start, line: { kind: x.kind, months: x.months, lateFee: x.lateFee } });
      await c.q.query("insert into acct (id, gl) values ($1, $2)", [lid, GL.lines]);
      await c.q.query("insert into credit_line (id, customer, kind, purpose, status, terms, idx, margin, max_rate, deposit, asked_by, asked, checks) values ($1,$2,$3,$4,'asked',$5,$6,$7,$8,$9,$10,$11,$12)",
        [lid, x.customer, x.kind, x.purpose, terms, x.index ?? null, x.index ? x.margin ?? "0" : null, x.maxRate ?? null, x.deposit ?? null, c.staff, c.day, JSON.stringify(checks)]);
      await startLineFile(c, lid, x.customer, x.kind);
      await applicationPaper(c, await getLine(c, lid));
      return { line: lid, checks };
    },
  }),
  "line.decide": def({
    title: "Say yes or no to a credit line", who: BOSSES, input: z.strictObject({ line: id, yes: z.boolean(), why: text.optional(), exception: text.optional(), reasons: z.array(z.string().max(40)).min(1).max(4).optional() }),
    run: async (c, x) => {
      const l = await getLine(c, x.line);
      if (l.status !== "asked") throw new RuleError("This line was decided before.");
      if (l.asked_by === c.staff) throw new RuleError("A second person must decide. You wrote this application.");
      if (!x.yes) {
        if (!x.why) throw new RuleError("Write down why. The borrower has a right to know.");
        // A no is an adverse action: reasons, a letter and a kept copy (12 CFR 1002.9).
        await atNo(c, asApplication(l), x.why, x.reasons);
        await c.q.query("update credit_line set status = 'declined', decided = $2 where id = $1", [l.id, c.day]);
        await finishTask(c, "origination", `file-${l.id}`);
        return { line: l.id, status: "declined" };
      }
      const terms: LineTerms = { ...l.terms, start: c.day };
      const checks = await testLoan(c, { customer: l.customer, ownPart: terms.limit, rate: terms.rate, id: l.id });
      mustPass(checks);
      await militaryLine(c, l.customer, l.kind, l.deposit, mostRate(terms.rate, l.max_rate), l.id);
      await mayApprove(c, { id: l.id, customer: l.customer, own_part: terms.limit, asked_by: l.asked_by });
      if (noPeer(checks)) await reasonAndBoard(c, l.id, l.id, x.why);
      await coveredEnough(c, l.id, terms.limit, x.exception);
      if (l.kind === "overdraft" && (await one(c.q, "select 1 from credit_line where deposit = $1 and status = 'open' and kind = 'overdraft'", [l.deposit]))) throw new RuleError("That account has an overdraft line already.");
      await c.q.query("update credit_line set terms = $2, checks = $3 where id = $1", [l.id, terms, JSON.stringify(checks)]);
      await save(c, l, openLine(terms));
      await c.q.query("update app_file set outcome = 'yes', decided = $2 where loan = $1", [l.id, c.day]);
      await finishTask(c, "origination", `file-${l.id}`);
      l.terms = terms;
      await openingPapers(c, l);
      return { line: l.id, status: "open" };
    },
  }),
  "line.draw": def({
    title: "Take money from a credit line", who: TELLERS, input: z.strictObject({ line: id, amount: amountIn, to: from }),
    // Cash from a line is cash at the window like any other: the same daily sum and the same second person.
    second: async (c, x) => (x.to === "cash" ? overToday(c, "cash", x.amount, "in cash") : null),
    run: async (c, x) => {
      const l = await getLine(c, x.line), s = state(l);
      await mayDraw(c, l, x.amount);
      let dest: string;
      if (x.to === "cash") dest = await cashOf(c);
      else { const d = await getDeposit(c, x.to); if (d.customer !== l.customer || d.type === "certificate") throw new RuleError("Choose a checking or savings account of the borrower."); dest = x.to; }
      return { line: l.id, entry: await move(c, l, { type: "draw", day: s.day, amount: x.amount }, dest, { kind: x.to === "cash" ? "loan-out-cash" : "line-out", memo: `Money from credit line ${l.id}` }) };
    },
  }),
  "line.pay": def({
    title: "Payment on a credit line", who: TELLERS, input: z.strictObject({ line: id, amount: amountIn, from }),
    second: (c, x) => otherOwner(c, "line.pay", x),
    run: async (c, x) => {
      const l = await getLine(c, x.line), s = state(l);
      // A part that was forgiven is not owed any more, so it cannot be paid.
      if (s.status === "lost" && x.amount > s.lost - s.recovered - (await one<{ n: Cents }>(c.q, "select coalesce(sum(amount), 0)::bigint n from forgiven_debt where loan = $1", [l.id]))!.n) throw new RuleError("That is more than is still owed on this written-off line.");
      const cash = await source(c, x.from, x.amount);
      return { line: l.id, entry: await move(c, l, { type: "pay", day: s.day, amount: x.amount }, cash, { kind: x.from === "cash" ? "loan-cash" : "line-pay", memo: `Payment, credit line ${l.id}` }) };
    },
  }),
  "line.freeze": def({
    title: "Stop or allow new borrowing on a line", who: LENDERS, input: z.strictObject({ line: id, on: z.boolean(), reason: text.optional() }),
    second: (_c, x) => (x.on ? null : "Allowing new borrowing again needs a second person."),
    run: async (c, x) => {
      const l = await getLine(c, x.line), s = state(l), reason = x.on ? why(l, x.reason) : "";
      // A line whose security was taken or sold stays frozen for good.
      if (!x.on && await thingGone(c.q, l.id)) throw new RuleError("What protected this line was taken or sold. It stays frozen.");
      if (!x.on) mustPass(await testLoan(c, { customer: l.customer, ownPart: s.limit, rate: s.rate, id: l.id }));
      await freezeLine(c, l, x.on, reason);
      return { line: l.id };
    },
  }),
  "line.limit": def({
    title: "Change the limit of a line", who: LENDERS, input: z.strictObject({ line: id, limit: amountIn, reason: text.optional(), exception: text.optional() }), second: () => "A new limit needs a second person.",
    run: async (c, x) => {
      const l = await getLine(c, x.line), s = state(l);
      if (x.limit > s.limit) {
        await notAfterDeath(c, l);
        // More room is a new extension of credit: the same tests, the same yes, and flood insurance for the larger amount (12 CFR 339.3).
        const checks = await testLoan(c, { customer: l.customer, ownPart: x.limit, rate: s.rate, id: l.id });
        mustPass(checks);
        // The one who says yes is the second person, so that person's limit counts. The command waits until then, so nothing is asked of the maker.
        const by = (await one<{ decided_by: string | null }>(c.q, "select decided_by from command where key = $1", [c.command]))?.decided_by;
        if (by) await mayApprove({ ...c, staff: by }, { id: l.id, customer: l.customer, own_part: x.limit, asked_by: c.staff }, `${l.id} limit ${x.limit}`);
        // A higher limit of a home line waits for the signature, so that its own time to cancel cannot stand in for the line's.
        if (!(await fileOf(c.q, l.id))?.signed) throw new RuleError(`Record the signed agreement of this ${l.kind === "home" ? "home line" : "line"} before its limit goes up.`);
        await militaryLine(c, l.customer, l.kind, l.deposit, mostRate(s.rate, l.max_rate), l.id);
        await floodReady(c, l.id, x.limit - s.limit);
        await coveredEnough(c, l.id, x.limit, x.exception);
      }
      const signedTo = (await fileOf(c.q, l.id))?.signed_limit ?? null;
      const was = s.limit, reason = x.limit < was ? why(l, x.reason) : "";
      await move(c, l, { type: "limit", day: s.day, limit: x.limit }, GL.fed, { kind: "loan-change", memo: `Line ${l.id}` });
      if (x.limit > was) await startRight(c, l, "raise", { limit: x.limit, limitFrom: was });
      // More than was signed for needs a signed paper first. A limit inside what was signed leaves nothing to sign.
      if (signedTo !== null && x.limit > signedTo) {
        await limitPaper(c, l, signedTo, x.limit);
        await addTask(c, { area: "origination", text: "Get the change of the credit line agreement signed", who: "lender", page: "lines", about: `line-agreement-${l.id}` });
      } else if (signedTo !== null) await finishTask(c, "origination", `line-agreement-${l.id}`);
      const lang = await langOf(c.q, l.customer);
      await write(c, ({ es }) => ({ customer: l.customer, kind: "line", about: l.id, title: es ? `Nuevo límite de la línea ${l.id}` : `New limit for line ${l.id}`, body: [es ? `Desde el ${c.day} el límite es ${money(x.limit)}. ${reason}` : `From ${c.day} the limit is ${money(x.limit)}. ${reason}`] }), lang);
      return { line: l.id };
    },
  }),
  "line.rate": def({
    title: "Change a line's rate", who: LENDERS, input: z.strictObject({ line: id, rate }), second: () => "A new rate needs a second person.",
    run: async (c, x) => {
      const l = await getLine(c, x.line), s = state(l);
      if (l.idx) throw new RuleError("This line follows a public rate. It changes by itself each month.");
      const top = ruleOn(await loadRules(c.q, c.bank.cfg.kind), "top-rate", c.bank.cfg.kind, c.day);
      if (top && Number(x.rate) > Number(top.value)) throw new RuleError(`The law does not allow this. The highest rate is ${top.value}%.`);
      // A new rate for an insider must pass the same test as the first one.
      if ((await insidersOn(c, l.customer, l.id)).length) mustPass((await testLoan(c, { customer: l.customer, ownPart: 0, rate: x.rate, id: l.id, rateOnly: true })).filter((f) => f.id === "insider-terms"));
      const military = await lineCap(c, l.id);
      if (military !== null && Number(x.rate) > Number(military)) throw new RuleError(`The law does not allow this. This borrower is protected for military service, so the rate can be at most ${military}% (50 USC 3937).`);
      await militaryLine(c, l.customer, l.kind, l.deposit, x.rate, l.id);
      // A person's overdraft line: a higher rate waits until 45 days after the written notice went out (12 CFR 1026.9(c)(2)). A lower rate starts at once.
      if (l.next_rate) await finishTask(c, "letters", `letter:${l.next_rate.letter}`);
      if (consumerOverdraft(l) && Number(x.rate) > Number(s.rate)) {
        const letter = await rateNotice(c, l, x.rate);
        await c.q.query("update credit_line set next_rate = $2 where id = $1", [l.id, JSON.stringify({ rate: x.rate, letter })]);
        return { line: l.id, letter };
      }
      await c.q.query("update credit_line set next_rate = null where id = $1", [l.id]);
      await move(c, l, { type: "rate", day: s.day, rate: x.rate }, GL.fed, { kind: "loan-change", memo: `New rate, line ${l.id}` });
      return { line: l.id };
    },
  }),
  "line.papers": def({
    title: "Make the papers of a line that has none to sign", who: LENDERS, input: z.strictObject({ line: id }),
    run: async (c, x) => {
      const l = await getLine(c, x.line), s = state(l);
      if (l.status !== "open") throw new RuleError("Only an open credit line has papers to sign.");
      if ((await fileOf(c.q, l.id))?.signed) throw new RuleError("It was signed before.");
      if (await one(c.q, "select 1 from letter where about = $1 and kind = 'line-agreement' limit 1", [l.id])) throw new RuleError("The papers of this line were made already.");
      await c.q.query("insert into app_file (loan, asked, use) values ($1, $2, $3) on conflict (loan) do nothing", [l.id, l.asked, l.kind === "home" ? "home-equity" : l.kind === "business" ? "business" : "personal"]);
      // The papers say what the line is today.
      const now: LineRow = { ...l, terms: { ...l.terms, limit: s.limit, rate: s.rate } };
      if (consumerHome(now) && !(await one(c.q, "select 1 from letter where about = $1 and kind = 'line-application' limit 1", [l.id]))) await applicationPaper(c, now);
      await openingPapers(c, now);
      return { line: l.id };
    },
  }),
  "line.cancel": def({
    title: "A borrower or owner cancels in the time to cancel", who: LENDERS, input: z.strictObject({ line: id, why: text, by: id.optional() }),
    run: async (c, x) => {
      const l = await getLine(c, x.line), s = state(l);
      if (!consumerHome(l)) throw new RuleError("Only a home equity line of a person has a right to cancel.");
      // One owner who cancels stops it for all (12 CFR 1026.15(a)(4)).
      if (x.by && !(await homeOwners(c, l)).includes(x.by)) throw new RuleError("Only the borrower or an owner of the home can cancel.");
      const signed = !!(await fileOf(c.q, l.id))?.signed, open: Awaited<ReturnType<typeof rightsOf>> = [];
      // The time has not started while a paper is missing, so the right is still open then.
      for (const r of await rightsOf(c, l.id)) {
        const last = await lastDayOf(c, l, r).catch((e: unknown) => { if (e instanceof RuleError) return null; throw e; });
        if (last === null || c.day <= last) open.push(r);
      }
      const done = (n: number | null): Promise<unknown> => c.q.query("update line_right set canceled = $3, canceled_by = $4 where line = $1 and ($2::int is null or n = $2) and canceled is null", [l.id, n, c.day, x.by ?? l.customer]);
      const tasks = (kinds: string[]): Promise<unknown> => Promise.all(kinds.map((kind) => finishTask(c, "origination", `${kind}-${l.id}`)));
      if (!signed || open.some((r) => r.what === "open")) {
        if (s.principal > 0 || (await one(c.q, "select 1 from line_event where line = $1 and type = 'draw'", [l.id]))) throw new RuleError("Money was taken from this line, so it cannot be canceled here. Close it instead.");
        await move(c, l, { type: "close", day: s.day }, GL.fed, { kind: "loan-change", memo: `Line ${l.id} canceled by the borrower` });
        await done(null);
        await c.q.query("update app_file set cancel_by = 'customer', cancel_note = $2, canceled = $3 where loan = $1", [l.id, x.why, c.day]);
        await releaseDeposits(c, l.id);
        for (const t of await many<{ id: number }>(c.q, "select co.id from pledge p join collateral co on co.id = p.collateral where p.loan = $1 and co.kind in ('house','land') and co.released is null", [l.id])) await dropClaim(c, t.id, l.id);
        await tasks(["line-application", "line-opening", "line-agreement", "right-to-cancel"]);
        return { line: l.id, status: "closed" };
      }
      const r = open.at(-1);
      if (!r) throw new RuleError("The time to cancel has ended. Close the line or change its limit instead.");
      // Only what is new is canceled: the higher limit goes back, or the new claim on a home ends. No reason of ours is written.
      if (r.what === "raise" && s.limit > r.limit_from!) await move(c, l, { type: "limit", day: s.day, limit: r.limit_from! }, GL.fed, { kind: "loan-change", memo: `Higher limit of line ${l.id} canceled by the borrower` });
      // A signature for the canceled higher limit does not count for a later raise.
      if (r.what === "raise") { await c.q.query("update app_file set signed_limit = least(signed_limit, $2) where loan = $1", [l.id, r.limit_from]); await finishTask(c, "origination", `line-agreement-${l.id}`); }
      if (r.what === "house") await dropClaim(c, r.collateral!, l.id);
      await done(r.n);
      if (open.length === 1) await tasks(["right-to-cancel"]);
      return { line: l.id, status: "open", canceled: r.what };
    },
  }),
  "line.waive": def({
    title: "Take off a late fee on a line", who: LENDERS, input: z.strictObject({ line: id, amount: amountIn }), second: async (c, x) => (await giveBackSecond(c, x.amount)) ?? overToday(c, "waive", x.amount, "in late fees taken off"),
    run: async (c, x) => { const l = await getLine(c, x.line); return { line: l.id, entry: await move(c, l, { type: "waive", day: state(l).day, amount: x.amount }, GL.fed, { kind: "loan-change", memo: `Late fee taken off, line ${l.id}` }) }; },
  }),
  "line.close": def({
    title: "Close a credit line", who: LENDERS, input: z.strictObject({ line: id }),
    run: async (c, x) => {
      const l = await getLine(c, x.line);
      await move(c, l, { type: "close", day: state(l).day }, GL.fed, { kind: "loan-change", memo: `Line ${l.id}` });
      for (const about of [`line-opening-${l.id}`, `line-agreement-${l.id}`]) await finishTask(c, "origination", about);
      return { line: l.id };
    },
  }),
  "line.lose": def({
    title: "Write off a credit line", who: LENDERS, input: z.strictObject({ line: id, why: text }), second: () => "A write-off needs a second person.",
    run: async (c, x) => { const l = await getLine(c, x.line); return { line: l.id, entry: await move(c, l, { type: "lose", day: state(l).day }, GL.fed, { kind: "loan-change", memo: `Line ${l.id} written off` }) }; },
  }),
  "line.resume": def({
    title: "Count interest again on a stopped line", who: LENDERS, input: z.strictObject({ line: id }), second: () => "This needs a second person.",
    run: async (c, x) => { const l = await getLine(c, x.line); return { line: l.id, entry: await move(c, l, { type: "resume", day: state(l).day }, GL.fed, { kind: "loan-change", memo: `Interest counts as income again, line ${l.id}` }) }; },
  }),
};

/** The line's own list and the books must agree. */
export async function proveLines(q: Q): Promise<string[]> {
  const bad: string[] = [];
  const rows = await many<{ id: string; status: string; state: LineState | null; booked: Cents }>(q, "select l.id, l.status, l.state, a.balance booked from credit_line l join acct a on a.id = l.id");
  let interest = 0;
  for (const l of rows) {
    if (l.booked !== (l.state?.principal ?? 0)) bad.push(`Credit line ${l.id}: the books say ${l.booked}, but the line says ${l.state?.principal ?? 0}.`);
    if (l.state && !l.state.stopped && l.state.status === "open") interest += lineInterest(l.state);
  }
  const at = (await one<{ n: Cents }>(q, "select coalesce(sum(balance), 0)::bigint n from acct where gl = $1", [GL.lineInterest]))!.n;
  if (at !== interest) bad.push(`Credit line interest: the books say ${at}, but the lines say ${interest}.`);
  return bad;
}
