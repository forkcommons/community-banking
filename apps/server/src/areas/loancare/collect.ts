// I8: collections: the daily call list, contact notes, promises, late letters, right to cure,
// repossession steps, legal steps, and the early contact rules for home loans.
import { langOf, write } from "../letters/core.ts";
import { addDays, addMonths, daysLate, lineFeesNotDue, payoff, RuleError } from "@cb/engine";
import type { Cents, Day, LoanState, Rule } from "@cb/engine";
import { writeBankCheck } from "../cash/helpers.ts";
import { z } from "zod";
import { date, def, id, LENDERS, TELLERS, text } from "../../define.ts";
import { addTask, finishTask } from "../../shared.ts";
import { loadRules, many, one } from "../../db.ts";
import type { Q } from "../../db.ts";
import { post } from "../../ledger.ts";
import type { Ctx } from "../../ledger.ts";
import { guard } from "../../registry.ts";
import { creditName, credits, isLine, lateDays, needCredit, onHome, overdueOf, payoffOf } from "../../credits.ts";
import type { Credit } from "../../credits.ts";
import { KIND_WORD } from "../plans/lines.ts";
import { payClaims, REAL_PROPERTY, stopLines, thingFor, thingLeft } from "./claims.ts";
import { ADDRESS, GL, HUD_COUNSELOR, HUD_PHONE, PHONE, borrowerKind, consumerLoan, daysFromFirstUnpaid, homeLoan, lateCredit, ruleNum, usd } from "./common.ts";

const LINE_ES = { business: "Línea para negocios", home: "Línea sobre el valor de la casa", overdraft: "Línea de sobregiro" } as const;
const spanishName = (id: string): string => `${id.startsWith("R-") ? "línea de crédito" : "préstamo"} ${id}`;
const lineWord = (l: Credit, es = false): string => (es ? LINE_ES : KIND_WORD)[l.product as "home"];

export interface CallRow {
  loan: string; customer: string; borrower: string; purpose: string; daysLate: number; pastDue: Cents; payoff: Cents;
  owner: string | null; lawyer: string | null; legalStage: string | null; repoStep: string | null;
  lastNote: { day: Day; time: string | null; kind: string; note: string; warning: string | null } | null;
  promise: { id: number; due: Day; amount: Cents } | null; home: boolean;
}

/** Late loans by days late and amount, with the owner and the last contact. */
export async function callList(q: Q, _day: Day): Promise<CallRow[]> {
  const loans = await credits(q);
  const cases = new Map((await many<{ loan: string; owner: string | null; lawyer: string | null; legal_stage: string | null }>(q, "select loan, owner, lawyer, legal_stage from collect_case")).map((c) => [c.loan, c]));
  const notes = new Map((await many<{ loan: string; day: Day; time: string | null; kind: string; note: string; warning: string | null }>(q, "select distinct on (loan) loan, day, time, kind, note, warning from collect_note order by loan, day desc, id desc")).map((n) => [n.loan, n]));
  const promises = new Map((await many<{ id: number; loan: string; due: Day; amount: Cents }>(q, "select id, loan, due, amount from promise where status = 'open' order by due, id")).map((p) => [p.loan, p]));
  const repos = new Map((await many<{ loan: string; step: string }>(q, "select distinct on (loan) loan, step from repo_step order by loan, id desc")).map((r) => [r.loan, r.step]));
  const rows: CallRow[] = [];
  for (const l of loans) {
    const n = lateDays(l);
    if (n <= 0) continue;
    const c = cases.get(l.id), last = notes.get(l.id), p = promises.get(l.id);
    rows.push({
      loan: l.id, customer: l.customer, borrower: l.borrower, purpose: l.purpose, daysLate: n, pastDue: overdueOf(l), payoff: payoffOf(l),
      owner: c?.owner ?? null, lawyer: c?.lawyer ?? null, legalStage: c?.legal_stage ?? null, repoStep: repos.get(l.id) ?? null,
      lastNote: last ? { day: last.day, time: last.time, kind: last.kind, note: last.note, warning: last.warning } : null,
      promise: p ? { id: p.id, due: p.due, amount: p.amount } : null, home: onHome(l),
    });
  }
  return rows.sort((a, b) => b.daysLate - a.daysLate || b.pastDue - a.pastDue || a.loan.localeCompare(b.loan));
}

const callListRules = async (c: Ctx): Promise<Rule[]> => loadRules(c.q, c.bank.cfg.kind);

/** Checks the call hours and the number of calls in seven days. It only warns: these rules are written for debt collectors. */
export async function callWarning(c: Ctx, loan: string, time: string, rules?: readonly Rule[]): Promise<string | null> {
  const list = rules ?? await callListRules(c);
  const minutes = Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));
  const from = ruleNum(list, "call-from", c.bank.cfg.kind, c.day, 8), to = ruleNum(list, "call-to", c.bank.cfg.kind, c.day, 21), week = ruleNum(list, "call-week", c.bank.cfg.kind, c.day, 7);
  const parts: string[] = [];
  if (minutes < from * 60) parts.push(`Before ${from}:00 is outside the call hours of 12 CFR 1006.6.`);
  if (minutes > to * 60) parts.push(`After ${to}:00 is outside the call hours of 12 CFR 1006.6.`);
  const n = (await one<{ n: number }>(c.q, "select count(*)::int n from collect_note where loan = $1 and kind = 'call' and day between $2 and $3", [loan, addDays(c.day, -6), c.day]))!.n;
  if (n >= week) parts.push(`This is call ${n + 1} in seven days. The warning line is ${week} calls in seven days (12 CFR 1006.14).`);
  return parts.length ? parts.join(" ") : null;
}

/** A notice of right to cure counts for this time late only, and the waiting time must have passed. */
export async function cureNoticeOk(c: Ctx, loan: string, state: Pick<LoanState, "owed">, rules: readonly Rule[]): Promise<{ day: Day; deadline: Day }> {
  const cureDays = ruleNum(rules, "cure-days", c.bank.cfg.kind, c.day, 20), repeatMonths = ruleNum(rules, "cure-repeat-months", c.bank.cfg.kind, c.day, 12);
  const cure = await one<{ day: Day; deadline: Day }>(c.q, "select day, deadline from cure_notice where loan = $1 order by id desc limit 1", [loan]);
  if (!cure) throw new RuleError("Send the notice of right to cure first (C.R.S. 5-5-110).");
  const firstDue = state.owed.find((o) => o.paid < o.amount)?.due;
  // A notice from an earlier time late does not count. C.R.S. 5-5-111(2) covers only a new default within the repeat months.
  if (firstDue && firstDue > cure.day && firstDue > addMonths(cure.day, repeatMonths))
    throw new RuleError(`The last notice of right to cure was on ${cure.day}, for an earlier time late. Send a new notice first (C.R.S. 5-5-111(2)).`);
  const until = addDays(cure.day, cureDays);
  if (c.day < until) throw new RuleError(`The right-to-cure notice gives the borrower until ${until} (C.R.S. 5-5-111).`);
  return cure;
}

/** All money paid in on a loan or a line. A number is only one of the two. */
const PAID = (id: string): string => `coalesce((select sum((e.data->>'amount')::bigint) from loan_event e where e.loan = ${id} and e.type = 'pay' and not exists (select 1 from loan_event u where u.loan = e.loan and u.undoes = e.n)), 0)
  + coalesce((select sum((e.data->>'amount')::bigint) from line_event e left join entry n on n.id = e.entry where e.line = ${id} and e.type = 'pay' and n.kind is distinct from 'line-back'), 0)`;

/** Promises due today or before are checked: kept if enough money came in since the promise. */
export async function promiseNight(c: Ctx): Promise<number> {
  const rows = await many<{ id: number; loan: string; amount: Cents; paid_start: Cents; paid_now: Cents; borrower: string }>(c.q, `select p.id, p.loan, p.amount, p.paid_start, c.name borrower,
      (${PAID("p.loan")})::bigint paid_now
    from promise p join credits l on l.id = p.loan join customer c on c.id = l.customer where p.status = 'open' and p.due <= $1`, [c.day]);
  let broken = 0;
  for (const p of rows) {
    const kept = p.paid_now - p.paid_start >= p.amount;
    await c.q.query("update promise set status = $2, checked = $3 where id = $1", [p.id, kept ? "kept" : "broken", c.day]);
    if (!kept) {
      broken++;
      await addTask(c, { area: "collect", text: `Call ${p.borrower}: promise of ${usd(p.amount)} for ${p.loan.startsWith("R-") ? "credit line" : "loan"} ${p.loan} was broken`, due: addDays(c.day, 1), who: "lender", page: "collect", about: `promise:${p.id}` });
    }
  }
  return broken;
}

const THRESHOLDS = [10, 30, 60] as const;

/** Letters at 10, 30 and 60 days late for each time late, and the early contact rules for home loans (large servicers only). */
export async function lettersNight(c: Ctx, _next: Day): Promise<number> {
  const rules = await callListRules(c);
  const loans = await credits(c.q, ["active", "lost"]);
  const existing = await many<{ loan: string; kind: string; day: Day; episode: Day }>(c.q, "select loan, kind, day, episode from collect_letter order by id");
  const small = ruleNum(rules, "small-servicer-loans", c.bank.cfg.kind, c.day, 5000);
  // Open-end lines are not "mortgage loans" for these mortgage servicing rules (12 CFR 1024.31).
  const homes = loans.filter((l) => !isLine(l) && homeLoan(l.purpose)).length;
  const earlyCall = ruleNum(rules, "early-contact-days", c.bank.cfg.kind, c.day, 36);
  const earlyNotice = ruleNum(rules, "early-notice-days", c.bank.cfg.kind, c.day, 45);
  const earlyRepeat = ruleNum(rules, "early-repeat-days", c.bank.cfg.kind, c.day, 180);
  let made = 0;
  for (const l of loans) {
    if (l.status !== "active") continue;
    const s = l.state!, late = lateDays(l);
    if (late <= 0) {
      // The loan caught up. An old call task for the last time late is done.
      await c.q.query("update task set done = $2, done_by = null where area = 'collect' and about = $1 and done is null and text like '%1024.39%'", [l.id, c.day]);
      continue;
    }
    const episode = s.owed.find((o) => o.paid < o.amount)?.due ?? c.day;
    const mine = existing.filter((x) => x.loan === l.id && x.episode === episode);
    const kinds = new Set(mine.map((x) => x.kind));
    const lastEarlyNotice = mine.filter((x) => x.kind === "early-notice").map((x) => x.day).sort().at(-1);
    const lang = await langOf(c.q, l.customer);
    const add = async (kind: string, words: ((es: boolean) => { body: string[]; title: string }) | null): Promise<void> => {
      const letter = words ? await write(c, ({ es }) => ({ customer: l.customer, about: l.id, kind: "collect", ...words(es) }), lang) : null;
      await c.q.query("insert into collect_letter (loan, kind, day, episode, letter) values ($1,$2,$3,$4,$5)", [l.id, kind, c.day, episode, letter]);
      existing.push({ loan: l.id, kind, day: c.day, episode });
      kinds.add(kind);
    };
    for (const k of THRESHOLDS) {
      if (late >= k && !kinds.has(String(k))) {
        made++;
        await add(String(k), (es) => (isLine(l) ? { body: es ? [
          c.bank.cfg.name,
          `${lineWord(l, true)} ${l.id} de ${l.borrower} tiene ${late} días de atraso.`,
          `Los pagos mínimos sin pagar suman ${usd(overdueOf(l))}. La cantidad para pagar toda la línea hoy es ${usd(payoffOf(l))}.`,
          `No puede tomar más dinero de la línea mientras un pago esté atrasado. Por favor pague ahora, o llame al ${PHONE}.`,
          `¿Preguntas? Llame al ${PHONE} o escriba a ${ADDRESS}.`,
        ] : [
          c.bank.cfg.name,
          `${lineWord(l)} ${l.id} for ${l.borrower} is ${late} days late.`,
          `The smallest payments that are not paid come to ${usd(overdueOf(l))}. The full payoff of the line today is ${usd(payoffOf(l))}.`,
          `You cannot take more money from the line while a payment is late. Please pay now, or call ${PHONE}.`,
          `Questions? Call ${PHONE} or write to ${ADDRESS}.`,
        ], title: es ? `Carta de pago atrasado (día ${k}) de la línea de crédito ${l.id}` : `Late payment letter (day ${k}) for credit line ${l.id}` } : { body: es ? [
          c.bank.cfg.name,
          `El préstamo ${l.id} de ${l.borrower} tiene ${late} días de atraso.`,
          `Los pagos sin pagar suman ahora ${usd(overdueOf(l))}. La cantidad para pagar todo hoy es ${usd(payoffOf(l))}.`,
          `Por favor pague ahora, o llame al ${PHONE} para hablar de un plan. Si no puede pagar, pregúntenos por nuevas condiciones.`,
          `¿Preguntas? Llame al ${PHONE} o escriba a ${ADDRESS}.`,
        ] : [
          c.bank.cfg.name,
          `Loan ${l.id} for ${l.borrower} is ${late} days late.`,
          `Unpaid payments now total ${usd(overdueOf(l))}. The full payoff today is ${usd(payoffOf(l))}.`,
          `Please pay now, or call ${PHONE} so we can talk about a plan. If you cannot pay, ask us about new terms.`,
          `Questions? Call ${PHONE} or write to ${ADDRESS}.`,
        ], title: es ? `Carta de pago atrasado (día ${k}) del préstamo ${l.id}` : `Late payment letter (day ${k}) for loan ${l.id}` }));
      }
    }
    if (!isLine(l) && homeLoan(l.purpose)) {
      const smallNote = `${c.bank.cfg.name} services ${homes} mortgage loans. A small servicer with ${small.toLocaleString()} or fewer is excused from 12 CFR 1024.39 (12 CFR 1024.30(b)(1)). This rule is for large servicers only.`;
      if (late >= earlyCall && !kinds.has("early-call")) {
        await add("early-call", null);
        await addTask(c, { area: "collect", text: `Call homeowner about loss mitigation: loan ${l.id} is ${late} days late (12 CFR 1024.39(a), large servicers only)`, due: addDays(c.day, 1), who: "lender", page: "collect", about: l.id });
        made++;
      }
      if (late >= earlyNotice && (!lastEarlyNotice || c.day >= addDays(lastEarlyNotice, earlyRepeat))) {
        made++;
        await add("early-notice", (es) => ({ body: es ? [
          c.bank.cfg.name,
          `El préstamo ${l.id} de ${l.borrower} tiene ${late} días de atraso. Por favor comuníquese con nosotros al ${PHONE} o en ${ADDRESS}.`,
          "Podemos hablar de formas de ayudar, como más tiempo para pagar, una tasa más baja, saltar pagos o perdonar una parte. Pregúntenos cómo solicitarlo.",
          `Para recibir ayuda gratuita de un consejero de vivienda, vea ${HUD_COUNSELOR} o llame a la línea de consejeros de vivienda de HUD al ${HUD_PHONE}.`,
          `${c.bank.cfg.name} administra ${homes} préstamos hipotecarios. Un administrador pequeño con ${small.toLocaleString()} o menos está exento de 12 CFR 1024.39 (12 CFR 1024.30(b)(1)). Esta regla es solo para administradores grandes.`,
        ] : [
          c.bank.cfg.name,
          `Loan ${l.id} for ${l.borrower} is ${late} days late. Please contact us at ${PHONE} or ${ADDRESS}.`,
          "We can talk about ways to help, such as a longer time to pay, a lower rate, skipped payments or part forgiven. Ask us how to apply.",
          `For free help from a housing counselor, see ${HUD_COUNSELOR} or call the HUD housing counselor line at ${HUD_PHONE}.`,
          smallNote,
        ], title: es ? `Aviso temprano sobre el préstamo ${l.id}` : `Early intervention notice for loan ${l.id}` }));
      }
    }
  }
  return made;
}

export async function collectNight(c: Ctx, next: Day): Promise<{ promisesBroken: number; collectLetters: number }> {
  const promisesBroken = await promiseNight(c);
  const collectLetters = await lettersNight(c, next);
  return { promisesBroken, collectLetters };
}

const timeRe = /^([01]\d|2[0-3]):[0-5]\d$/;

/** Finishes the open broken-promise tasks of a loan when the collector works it again. */
async function finishPromiseTasks(c: Ctx, loan: string): Promise<void> {
  await c.q.query(`update task t set done = $2, done_by = $3 where t.area = 'collect' and t.done is null and t.about like 'promise:%'
    and exists (select 1 from promise p where 'promise:' || p.id = t.about and p.loan = $1)`, [loan, c.day, c.staff]);
}

export const collectCommands = {
  "collect.owner": def({
    title: "Give a late loan to a collector", who: LENDERS, input: z.strictObject({ loan: id, owner: text }),
    run: async (c, x) => {
      const l = await lateCredit(c, x.loan);
      if (!(await one(c.q, "select 1 from staff where id = $1 and active and role in ('teller','lender','manager','operations')", [x.owner]))) throw new RuleError("There is no such staff member.");
      await c.q.query("insert into collect_case (loan, owner, opened) values ($1,$2,$3) on conflict (loan) do update set owner = excluded.owner, opened = coalesce(collect_case.opened, excluded.opened)", [l.id, x.owner, c.day]);
      return { loan: l.id, owner: x.owner };
    },
  }),
  "collect.lawyer": def({
    title: "Name the lawyer for a loan", who: LENDERS, input: z.strictObject({ loan: id, lawyer: text }),
    run: async (c, x) => {
      const l = await lateCredit(c, x.loan);
      await c.q.query("insert into collect_case (loan, lawyer, opened) values ($1,$2,$3) on conflict (loan) do update set lawyer = excluded.lawyer, opened = coalesce(collect_case.opened, excluded.opened)", [l.id, x.lawyer, c.day]);
      return { loan: l.id, lawyer: x.lawyer };
    },
  }),
  "collect.note": def({
    title: "Write a note about a contact", who: TELLERS,
    input: z.strictObject({ loan: id, kind: z.enum(["call", "visit", "letter", "email", "other"]), time: z.string().regex(timeRe, "Use a time like 09:30 or 14:05."), note: text }),
    run: async (c, x) => {
      const l = await lateCredit(c, x.loan);
      const warning = x.kind === "call" ? await callWarning(c, l.id, x.time) : null;
      const row = await one<{ id: number }>(c.q, "insert into collect_note (loan, day, time, kind, note, by, warning) values ($1,$2,$3,$4,$5,$6,$7) returning id", [l.id, c.day, x.time, x.kind, x.note, c.staff, warning]);
      await finishPromiseTasks(c, l.id);
      await c.q.query("update task set done = $2, done_by = $3 where area = 'collect' and about = $1 and done is null and text like '%1024.39%'", [l.id, c.day, c.staff]);
      return { note: row!.id, warning };
    },
  }),
  "promise.add": def({
    title: "Record a promise to pay", who: TELLERS,
    input: z.strictObject({ loan: id, due: date, amount: z.number().int().positive().max(100_000_000_000), note: text.optional() }),
    run: async (c, x) => {
      const l = await lateCredit(c, x.loan);
      if (x.due < c.day) throw new RuleError("Choose today or a later day for the promise.");
      if (x.amount > payoffOf(l)) throw new RuleError(`That is more than the borrower owes on this ${isLine(l) ? "credit line" : "loan"}.`);
      const paid = (await one<{ n: Cents }>(c.q, `select (${PAID("$1")})::bigint n`, [l.id]))!.n;
      const row = await one<{ id: number }>(c.q, "insert into promise (loan, made, due, amount, paid_start, note) values ($1,$2,$3,$4,$5,$6) returning id", [l.id, c.day, x.due, x.amount, paid, x.note ?? null]);
      await finishPromiseTasks(c, l.id);
      return { promise: row!.id, due: x.due };
    },
  }),
  "collect.cure": def({
    title: "Send a notice of right to cure", who: LENDERS, input: z.strictObject({ loan: id }),
    run: async (c, x) => {
      // A written-off account can still need the notice, before property is taken back for it.
      await c.q.query("select 1 from loan where id = $1 for update", [x.loan]);
      await c.q.query("select 1 from credit_line where id = $1 for update", [x.loan]);
      const l = await needCredit(c.q, x.loan) as Credit & { state: NonNullable<Credit["state"]> }, lost = l.status === "lost";
      if (!l.state || (l.status !== "active" && !lost)) throw new RuleError(`The ${creditName(l)} is not active.`);
      if ((await borrowerKind(c.q, l.customer)) !== "person" || l.product === "business") throw new RuleError("Colorado's right to cure (C.R.S. 5-5-110) is for consumers. This borrower is a business.");
      const rules = await callListRules(c);
      const minDays = ruleNum(rules, "cure-default-days", c.bank.cfg.kind, c.day, 10), cureDays = ruleNum(rules, "cure-days", c.bank.cfg.kind, c.day, 20), repeatMonths = ruleNum(rules, "cure-repeat-months", c.bank.cfg.kind, c.day, 12);
      const late = lost ? daysFromFirstUnpaid(l.state, c.day) : lateDays(l);
      if (late < minDays) throw new RuleError(`The borrower is not ${minDays} days late yet. C.R.S. 5-5-110 allows this notice after ${minDays} days late.`);
      // A line's bills hold its fees, so only the fees that are in no past due bill are added.
      // After a write-off the bills stay, and money paid since counts against them.
      const behind = (): Cents => Math.min(l.state.lost, l.state.owed.filter((o) => o.due < c.day).reduce((n, o) => n + o.amount - o.paid, 0)) - l.state.recovered;
      const amount = lost ? behind() : isLine(l) ? Math.min(payoffOf(l), overdueOf(l) + lineFeesNotDue(l.state)) : overdueOf(l) + l.state.fees;
      if (amount <= 0) throw new RuleError(`Nothing is unpaid on this ${isLine(l) ? "credit line" : "loan"}, so there is nothing to cure.`);
      const deadline = addDays(c.day, cureDays);
      const lang = await langOf(c.q, l.customer);
      const letter = await write(c, ({ T }) => ({ customer: l.customer, about: l.id, kind: "cure", title: isLine(l) ? T(`Notice of right to cure for credit line ${l.id}`, `Aviso del derecho a ponerse al día en la línea de crédito ${l.id}`) : T(`Notice of right to cure for loan ${l.id}`, `Aviso del derecho a ponerse al día en el préstamo ${l.id}`), body: [
        `${c.bank.cfg.name}, ${ADDRESS}. Phone ${PHONE}.`,
        isLine(l) ? T(`${T(lineWord(l), lineWord(l, true))} account ${l.id}, consumer credit for ${l.purpose}. Date: ${c.day}.`, `${T(lineWord(l), lineWord(l, true))}, cuenta ${l.id}, crédito al consumidor para ${l.purpose}. Fecha: ${c.day}.`) : T(`Loan account ${l.id}, a consumer credit loan for ${l.purpose}. Date: ${c.day}.`, `Cuenta de préstamo ${l.id}, un préstamo de crédito al consumidor para ${l.purpose}. Fecha: ${c.day}.`),
        T(`LAST DATE FOR PAYMENT: ${deadline}. AMOUNT NOW DUE: ${usd(amount)}.`, `ÚLTIMA FECHA PARA PAGAR: ${deadline}. CANTIDAD QUE VENCE AHORA: ${usd(amount)}.`),
        T("You are late in making your payments. If you pay the amount now due by the last date for payment, you may continue with the contract as though you were not late. If you do not pay by that date, we may exercise our rights under the law.", "Usted está atrasado en sus pagos. Si paga la cantidad que vence ahora a más tardar en la última fecha para pagar, puede seguir con el contrato como si no hubiera estado atrasado. Si no paga a más tardar en esa fecha, podemos ejercer nuestros derechos según la ley."),
        T(`If you are late again within ${repeatMonths} months of this notice, we may exercise our rights without sending another notice like this one (C.R.S. 5-5-111(2)).`, `Si vuelve a atrasarse dentro de ${repeatMonths} meses de este aviso, podemos ejercer nuestros derechos sin enviarle otro aviso como este (C.R.S. 5-5-111(2)).`),
        T("Your rights are in the Colorado Consumer Credit Code, C.R.S. 5-5-110 and 5-5-111. If you have questions, write or telephone us promptly.", "Sus derechos están en el Código de Crédito al Consumidor de Colorado, C.R.S. 5-5-110 y 5-5-111. Si tiene preguntas, escríbanos o llámenos pronto."),
      ] }), lang);
      await c.q.query("insert into cure_notice (loan, day, deadline, amount, letter, by) values ($1,$2,$3,$4,$5,$6)", [l.id, c.day, deadline, amount, letter, c.staff]);
      return { letter, deadline, amount };
    },
  }),
  "repo.step": def({
    title: "Record a repossession step", who: LENDERS,
    input: z.strictObject({ loan: id, step: z.enum(["order", "taken", "notice", "sale"]), payee: text.optional(), note: text.optional(), proceeds: z.number().int().min(0).max(100_000_000_000).optional(), thing: z.number().int().positive().optional() }),
    second: (_c, x) => (x.step === "sale" ? "Selling collateral needs a second person." : null),
    run: async (c, x) => {
      const l = await lateCredit(c, x.loan), line = isLine(l);
      const what = line ? "credit line" : "loan", el = line ? "la línea de crédito" : "el préstamo", de = line ? "de la línea de crédito" : "del préstamo";
      const s = l.state, late = (): number => (line ? lateDays(l) : daysLate(l.state, c.day)), rules = await callListRules(c), cureDays = ruleNum(rules, "cure-days", c.bank.cfg.kind, c.day, 20);
      const noticeDays = ruleNum(rules, "repo-notice-days", c.bank.cfg.kind, c.day, 10), thing0 = x.thing;
      const last = await one<{ step: string; earliest_sale: Day | null; note: string | null; thing: number | null }>(c.q, "select step, earliest_sale, note, thing::int thing from repo_step where loan = $1 order by id desc limit 1", [l.id]);
      if (late() <= 0 && x.step !== "sale") throw new RuleError(`This ${what} is not late.`);
      const requireCure = async (): Promise<void> => {
        // Colorado's right to cure is for consumers: a person, and not for a business.
        if ((await borrowerKind(c.q, l.customer)) !== "person" || l.product === "business") return;
        await cureNoticeOk(c, l.id, s, rules);
      };
      if (x.step === "order") {
        if (last && last.step !== "sale") throw new RuleError("There is a repossession step open already.");
        // A house or land is never taken by these steps.
        const thing = await thingFor(c.q, l.id, thing0, false);
        if (thing === null && (onHome(l) || await one(c.q, "select 1 from pledge p join collateral co on co.id = p.collateral where p.loan = $1 and co.kind in ('house','land') and co.released is null", [l.id]))) throw new RuleError(REAL_PROPERTY);
        await c.q.query("insert into repo_step (loan, day, step, note, by, thing) values ($1,$2,'order',$3,$4,$5)", [l.id, c.day, x.note ?? null, c.staff, thing]);
        return { step: "order" };
      }
      if (x.step === "taken") {
        if (last?.step !== "order") throw new RuleError("First record the order to repossess.");
        await requireCure();
        // With the collateral gone, nothing more goes out on any line that it protected.
        await stopLines(c, l.id, last.thing);
        await c.q.query("insert into repo_step (loan, day, step, note, by, thing) values ($1,$2,'taken',$3,$4,$5)", [l.id, c.day, x.note ?? null, c.staff, last.thing]);
        return { step: "taken" };
      }
      if (x.step === "notice") {
        if (last?.step !== "taken") throw new RuleError("Record that we took the collateral first.");
        const earliest = addDays(c.day, noticeDays);
        // Words that staff typed stay as typed.
        const lang = await langOf(c.q, l.customer);
        const letter = await write(c, ({ T }) => { const thing = last.note ?? T(`the collateral for ${T(what, de)} ${l.id}`, `la garantía ${T(what, de)} ${l.id}`); return { customer: l.customer, about: l.id, kind: "repo-notice", title: T(`Notice of our plan to sell collateral for ${T(what, de)} ${l.id}`, `Aviso de nuestro plan de vender la garantía ${T(what, de)} ${l.id}`), body: [
          `${c.bank.cfg.name}, ${ADDRESS}. Phone ${PHONE}.`,
          T(`To ${l.borrower}: we took ${thing} because ${T(what, el)} ${l.id} is in default. Amount owed: ${usd(payoffOf(l))}.`, `Para ${l.borrower}: tomamos ${thing} porque ${T(what, el)} ${l.id} está en incumplimiento. Cantidad que debe: ${usd(payoffOf(l))}.`),
          T(`We will sell ${thing} on or after ${earliest}. We will sell it in a commercially reasonable way (Colorado UCC 4-9-610).`, `Venderemos ${thing} en o después del ${earliest}. Lo venderemos de una manera comercialmente razonable (Colorado UCC 4-9-610).`),
          T(`This is the written notice that Colorado UCC 4-9-611 requires. You may pay the amount owed and keep the property before the sale.`, `Este es el aviso por escrito que exige Colorado UCC 4-9-611. Puede pagar la cantidad que debe y quedarse con la propiedad antes de la venta.`),
          T(`We will tell you how the money from the sale was used.`, `Le diremos cómo se usó el dinero de la venta.`),
        ] }; }, lang);
        await c.q.query("insert into repo_step (loan, day, step, earliest_sale, note, by, thing) values ($1,$2,'notice',$3,$4,$5,$6)", [l.id, c.day, earliest, x.note ?? null, c.staff, last.thing]);
        return { step: "notice", earliest_sale: earliest, letter };
      }
      if (last?.step !== "notice") throw new RuleError("Send the notice of a sale before selling (UCC 4-9-611).");
      if (!last.earliest_sale || c.day < last.earliest_sale) throw new RuleError(`The notice gives ${noticeDays} days before a sale. Wait until ${last.earliest_sale}.`);
      if (!x.proceeds || x.proceeds <= 0) throw new RuleError("Give the money that the sale brought.");
      if (!x.payee) throw new RuleError("Name the buyer who paid the sale money.");
      await guard(c, { what: "payee", name: x.payee, amount: x.proceeds, kind: "repo-sale", customer: l.customer });
      const proceeds = x.proceeds;
      // Every debt that the thing secures is paid, in the order of the written claims, before the owner gets anything.
      const { paid, left: surplus } = await payClaims(c, l.id, last.thing, proceeds, GL.fed, (isALine) => (isALine ? "line-pay" : "loan-pay"), (_id, name) => `Sale of repossessed collateral to ${x.payee}, ${name}`);
      const entry = paid.find((p) => p.id === l.id)?.entry ?? paid[0]?.entry ?? null;
      await stopLines(c, l.id, last.thing);
      await thingLeft(c, last.thing);
      if (surplus > 0) {
        await post(c, { kind: "repo-surplus", memo: `Surplus from sale of collateral for ${what} ${l.id} to ${x.payee}, owed to the borrower`, customer: l.customer }, [[GL.fed, surplus], [GL.owedToBorrower, -surplus]]);
        await addTask(c, { area: "collect", text: `Pay the ${usd(surplus)} surplus from the sale of collateral for ${what} ${l.id} to the borrower`, due: addDays(c.day, 10), who: "lender", page: "collect", about: `repo-surplus:${l.id}` });
        const lang = await langOf(c.q, l.customer);
        await write(c, ({ T, es }) => ({ customer: l.customer, about: l.id, kind: "repo-surplus", title: T(`Extra money from the sale of collateral for ${T(what, de)} ${l.id}`, `Dinero extra de la venta de la garantía ${T(what, de)} ${l.id}`), body: [
          `${c.bank.cfg.name}`,
          T(`The sale of the collateral for ${T(what, de)} ${l.id} brought ${usd(proceeds)}. It paid first what the thing secured: ${paid.map((p) => `${T(p.name, spanishName(p.id))} ${usd(p.amount)}`).join(", ")}.`, `La venta de la garantía ${T(what, de)} ${l.id} produjo ${usd(proceeds)}. Primero pagó lo que la cosa garantizaba: ${paid.map((p) => `${T(p.name, spanishName(p.id))} ${usd(p.amount)}`).join(", ")}.`),
          T(`The extra ${usd(surplus)} is yours. We will pay it to you.`, `El dinero extra, ${usd(surplus)}, es suyo. Se lo pagaremos.`),
          T("Questions? Call " + PHONE + ".", "¿Preguntas? Llame al " + PHONE + "."),
        ] }), lang);
      }
      await c.q.query("insert into repo_step (loan, day, step, proceeds, surplus, note, by, thing) values ($1,$2,'sale',$3,$4,$5,$6,$7)", [l.id, c.day, x.proceeds, surplus, x.note ?? null, c.staff, last.thing]);
      return { step: "sale", entry, surplus, paid: paid.map((p) => ({ id: p.id, amount: p.amount })) };
    },
  }),
  "repo.surplus": def({
    title: "Pay the borrower the extra money from a collateral sale", who: LENDERS,
    second: () => "Paying bank money needs a second person.",
    input: z.strictObject({ loan: id }),
    run: async (c, x) => {
      const r = await one<{ id: number; surplus: Cents; surplus_paid: Cents; proceeds: Cents }>(c.q, "select id, surplus, surplus_paid, proceeds from repo_step where loan = $1 and step = 'sale' and surplus > surplus_paid order by id desc limit 1 for update", [x.loan]);
      if (!r) throw new RuleError("There is no extra money from a collateral sale to pay on this loan.");
      const amount = r.surplus - r.surplus_paid;
      const who = await needCredit(c.q, x.loan), what = isLine(who) ? "credit line" : "loan", de = isLine(who) ? "de la línea de crédito" : "del préstamo";
      await guard(c, { what: "payee", name: who.borrower, amount, kind: "repo-surplus-paid", customer: who.customer });
      const entry = await post(c, { kind: "repo-surplus-paid", memo: `Paid the surplus of ${usd(amount)} from the collateral sale for ${what} ${x.loan} to ${who.borrower}`, customer: who.customer }, [[GL.owedToBorrower, amount], [GL.bankChecks, -amount]]);
      const check = await writeBankCheck(c, { amount, payee: who.borrower, entry, about: "money from a sale", customer: who.customer });
      await c.q.query("update repo_step set surplus_paid = surplus_paid + $2 where id = $1", [r.id, amount]);
      const lang = await langOf(c.q, who.customer);
      await write(c, ({ T }) => ({ customer: who.customer, about: x.loan, kind: "repo-surplus", title: T(`Extra money from the sale of collateral for ${T(what, de)} ${x.loan}`, `Dinero extra de la venta de la garantía ${T(what, de)} ${x.loan}`), body: [`${c.bank.cfg.name}`, T(`We paid you ${usd(amount)}, the extra money from the sale of the collateral for ${T(what, de)} ${x.loan}.`, `Le pagamos ${usd(amount)}, el dinero extra de la venta de la garantía ${T(what, de)} ${x.loan}.`), T("Questions? Call " + PHONE + ".", "¿Preguntas? Llame al " + PHONE + ".")] }), lang);
      await finishTask(c, "collect", `repo-surplus:${x.loan}`);
      return { loan: x.loan, paid: amount, entry, check };
    },
  }),
  "collect.legal": def({
    title: "Record a legal step", who: LENDERS,
    input: z.strictObject({ loan: id, stage: z.enum(["demand", "lawsuit", "judgment", "garnishment", "closed"]), note: text.optional() }),
    run: async (c, x) => {
      const l = await lateCredit(c, x.loan), rules = await callListRules(c), forecloseWait = ruleNum(rules, "foreclose-wait-days", c.bank.cfg.kind, c.day, 120);
      if (!isLine(l) && homeLoan(l.purpose) && ["lawsuit", "judgment", "garnishment"].includes(x.stage) && daysFromFirstUnpaid(l.state, c.day) <= forecloseWait)
        throw new RuleError(`A home loan must be more than ${forecloseWait} days late before a foreclosure filing (12 CFR 1024.41(f), (j)).`);
      if (x.stage === "lawsuit" && (await borrowerKind(c.q, l.customer)) === "person") await cureNoticeOk(c, l.id, l.state, rules);
      await c.q.query("insert into legal_step (loan, day, stage, note, by) values ($1,$2,$3,$4,$5)", [l.id, c.day, x.stage, x.note ?? null, c.staff]);
      await c.q.query("insert into collect_case (loan, legal_stage, opened) values ($1,$2,$3) on conflict (loan) do update set legal_stage = excluded.legal_stage, opened = coalesce(collect_case.opened, excluded.opened)", [l.id, x.stage, c.day]);
      return { loan: l.id, stage: x.stage };
    },
  }),
};
