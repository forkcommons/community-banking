// I7: bills, mortgage statements, yearly statements, payoff letters and letters for each change.
import { langOf, write } from "../letters/core.ts";
import type { Lang } from "../letters/core.ts";
import { addDays, advance, dayOfMonth, daysBetween, daysLate, interestDue, payoff, replay, RuleError, ruleOn, toCents, yearPart } from "@cb/engine";
import type { Cents, Day, LoanEvent, LoanState, LoanTerms } from "@cb/engine";
import { z } from "zod";
import { def, id, TELLERS, text, date } from "../../define.ts";
import { loadRules, many, one } from "../../db.ts";
import type { Q } from "../../db.ts";
import type { Ctx } from "../../ledger.ts";
import { usd } from "./common.ts";
import { ADDRESS, HUD_COUNSELOR, HUD_PHONE, PHONE, homeLoan, lateLoan, yearStart } from "./common.ts";

const BILL_KIND = "bill";

interface DueBill { id: string; customer: string; borrower: string; purpose: string; terms: LoanTerms; state: LoanState & { owed: LoanState["owed"] }; owed: LoanState["owed"]; due: Day; n: number; amount: Cents }

/** One SQL finds every loan that needs a bill today. A bill is made on the first night that the due day is within the loan's bill days. */
export async function billsNight(c: Ctx): Promise<number> {
  const rows = await many<DueBill>(c.q, `select l.id, l.customer, c.name borrower, l.purpose, l.terms, l.owed,
      l.state || jsonb_build_object('owed', l.owed) state, b->>'due' due, (b->>'n')::int n,
      (b->>'amount')::bigint - (b->>'paid')::bigint amount
    from loan l join customer c on c.id = l.customer
    left join loan_opt o on o.loan = l.id
    cross join lateral jsonb_array_elements(coalesce(l.owed, '[]'::jsonb)) b
    where l.status = 'active' and l.state is not null and coalesce(o.bill_on, true)
      and (b->>'due')::date >= $1::date
      and (b->>'due')::date - coalesce(o.bill_days, 15) <= $1::date
      and (b->>'paid')::bigint < (b->>'amount')::bigint
      and not exists (select 1 from loan_bill lb where lb.loan = l.id and lb.due = (b->>'due')::date)`, [c.day]);
  const rules = await loadRules(c.q, c.bank.cfg.kind);
  let made = 0;
  for (const r of rows) {
    const lang = await langOf(c.q, r.customer), body = await billBody(c, r, rules, lang);
    const letter = await write(c, { customer: r.customer, about: r.id, kind: BILL_KIND, title: lang === "es" ? `Cobro del préstamo ${r.id}, vence el ${r.due}` : `Bill for loan ${r.id}, due ${r.due}`, body }, lang);
    await c.q.query("insert into loan_bill (loan, due, day, amount, letter) values ($1,$2,$3,$4,$5) on conflict (loan, due) do nothing", [r.id, r.due, c.day, r.amount, letter]);
    made++;
  }
  return made;
}

/** The principal and interest in one bill. They always add up to the amount due, also after a rate change or a part payment. */
function billSplit(s: LoanState, t: LoanTerms, due: Day, amount: Cents): { principal: Cents; interest: Cents } {
  const i = s.owed.findIndex((o) => o.due === due), prevDue = i > 0 ? s.owed[i - 1]!.due : t.start;
  const from = prevDue < t.start ? t.start : prevDue;
  const interest = due > from
    ? Math.min(amount, Math.max(0, toCents(yearPart(t.basis, from, due, t.dueDay ?? dayOfMonth(t.firstDue)).times(s.rate).div(100).times(s.principal))))
    : 0;
  return { principal: amount - interest, interest };
}

/** The events of a loan, for playing its payments again. */
export async function loanEvents(q: Q, loan: string, to: Day, before = false): Promise<LoanEvent[]> {
  const rows = await many<{ day: Day; type: string; data: object }>(q, `select e.day, e.type, e.data from loan_event e
    where e.loan = $1 and e.day ${before ? "<" : "<="} $2 and e.type <> 'undo' and not exists (select 1 from loan_event u where u.loan = e.loan and u.undoes = e.n) order by e.n`, [loan, to]);
  return rows.map((r) => ({ ...r.data, type: r.type, day: r.day }) as LoanEvent);
}

/** The split of payments in a time range. `before` counts payments on the start day as inside the range. */
async function paidSplit(q: Q, loan: string, t: LoanTerms, from: Day, to: Day, before = false): Promise<{ principal: Cents; interest: Cents; fees: Cents; escrow: Cents }> {
  const base = from < t.start ? t.start : from, at = replay(t, await loanEvents(q, loan, base, before), base);
  const now = (await one<{ state: LoanState & { owed: LoanState["owed"] } }>(q, "select state || jsonb_build_object('owed', owed) state from loan where id = $1", [loan]))!.state;
  const escrow = (await one<{ n: Cents }>(q, `select coalesce(sum(m.amount), 0)::bigint n from escrow_month m join escrow e on e.id = m.escrow
    where e.loan = $1 and m.day ${before ? ">=" : ">"} $2 and m.day <= $3`, [loan, base, to]))!.n;
  return { principal: now.principalPaid - at.principalPaid, interest: now.interestPaid - at.interestPaid, fees: now.feesPaid - at.feesPaid, escrow };
}

async function billBody(c: Ctx, r: DueBill, rules: Awaited<ReturnType<typeof loadRules>>, lang: Lang): Promise<string[]> {
  const t = r.terms, s = r.state;
  const T = (en: string, es: string): string => (lang === "es" ? es : en);
  const { principal, interest } = billSplit(s, t, r.due, r.amount);
  const lateDays = daysLate(s, c.day), past = s.owed.filter((o) => o.due < c.day).reduce((sum, o) => sum + (o.amount - o.paid), 0);
  const esc = await one<{ id: string; monthly: Cents }>(c.q, "select id, monthly from escrow where loan = $1 and status = 'open'", [r.id]);
  const lateFee = t.lateFee, lateDate = addDays(r.due, t.graceDays + 1);
  const out: string[] = [];
  if (!homeLoan(r.purpose)) {
    out.push(`${c.bank.cfg.name}`);
    out.push(T(`Loan ${r.id} for ${r.borrower}`, `Préstamo ${r.id} de ${r.borrower}`));
    out.push(T(`Payment due: ${r.due}`, `Fecha de pago: ${r.due}`));
    out.push(T(`Amount due: ${usd(r.amount)}`, `Cantidad que debe pagar: ${usd(r.amount)}`));
    out.push(T(`Of this, principal is ${usd(principal)} and interest is ${usd(interest)}${esc ? `. The escrow part of ${usd(esc.monthly)} is collected separately from your account each month.` : "."}`, `De esta cantidad, el capital es ${usd(principal)} y el interés es ${usd(interest)}${esc ? `. La parte de depósito en garantía (escrow) de ${usd(esc.monthly)} se cobra por separado de su cuenta cada mes.` : "."}`));
    if (past > 0) out.push(T(`Past due now: ${usd(past)}`, `Atrasado ahora: ${usd(past)}`));
    out.push(lateFee > 0 ? T(`If we do not receive this payment by ${lateDate}, we add a late fee of ${usd(lateFee)}.`, `Si no recibimos este pago antes del ${lateDate}, añadimos un cargo por pago tardío de ${usd(lateFee)}.`) : T("There is no late fee on this loan.", "Este préstamo no tiene cargo por pago tardío."));
    out.push(T(`Questions? Call ${PHONE} or write to ${ADDRESS}.`, `¿Preguntas? Llame al ${PHONE} o escriba a ${ADDRESS}.`));
    return out;
  }
  // Home loan: the parts of the periodic statement in 12 CFR 1026.41(d).
  const small = ruleOn(rules, "small-servicer-loans", c.bank.cfg.kind, c.day)?.value ?? "5000";
  const delinquent = Number(ruleOn(rules, "mortgage-delinquent-days", c.bank.cfg.kind, c.day)?.value ?? "45");
  const prev = await one<{ last_day: Day | null }>(c.q, "select max(day) as last_day from loan_bill where loan = $1 and due < $2", [r.id, r.due]);
  const since = prev?.last_day ?? t.start;
  const pays = await many<{ day: Day; amount: Cents; memo: string }>(c.q, `select e.day, (e.data->>'amount')::bigint amount, '' memo from loan_event e
    where e.loan = $1 and e.type = 'pay' and e.day > $2 and e.day <= $3 and not exists (select 1 from loan_event u where u.loan = e.loan and u.undoes = e.n) order by e.n`, [r.id, since, c.day]);
  const lastPay = await one<{ last_pay: Day | null }>(c.q, `select max(e.day) as last_pay from loan_event e where e.loan = $1 and e.type = 'pay' and e.day <= $2 and not exists (select 1 from loan_event u where u.loan = e.loan and u.undoes = e.n)`, [r.id, c.day]);
  const splitSince = await paidSplit(c.q, r.id, t, since, c.day);
  const splitYear = await paidSplit(c.q, r.id, t, yearStart(c.day), c.day, true);
  const totalSplit = (x: { principal: Cents; interest: Cents; fees: Cents }): Cents => x.principal + x.interest + x.fees;
  const dueNow = r.amount + past + s.fees;
  out.push(T(`${c.bank.cfg.name} — periodic statement for a mortgage loan`, `${c.bank.cfg.name} — estado periódico de un préstamo hipotecario`));
  out.push(T(`Loan ${r.id} for ${r.borrower}. ${ADDRESS}. Phone ${PHONE}.`, `Préstamo ${r.id} de ${r.borrower}. ${ADDRESS}. Teléfono ${PHONE}.`));
  out.push(T(`AMOUNT DUE on ${r.due}: ${usd(dueNow)}. That is this payment ${usd(r.amount)}${past > 0 ? `, past due ${usd(past)}` : ""}${s.fees > 0 ? `, fees ${usd(s.fees)}` : ""}.`, `CANTIDAD A PAGAR el ${r.due}: ${usd(dueNow)}. Es este pago de ${usd(r.amount)}${past > 0 ? `, atrasado ${usd(past)}` : ""}${s.fees > 0 ? `, cargos ${usd(s.fees)}` : ""}.`));
  out.push(lateFee > 0 ? T(`Late payment fee: ${usd(lateFee)} if we do not receive payment by ${lateDate}.`, `Cargo por pago tardío: ${usd(lateFee)} si no recibimos el pago antes del ${lateDate}.`) : T("No late payment fee.", "No hay cargo por pago tardío."));
  out.push(T(`Explanation of amount due: monthly payment ${usd(r.amount)} = principal ${usd(principal)} + interest ${usd(interest)}${esc ? `; escrow ${usd(esc.monthly)} is collected separately from your account` : ""}. Past due now: ${usd(past)}. Fees charged since the last statement: ${usd(s.fees)}.`, `Explicación de la cantidad a pagar: pago mensual ${usd(r.amount)} = capital ${usd(principal)} + interés ${usd(interest)}${esc ? `; el depósito en garantía (escrow) de ${usd(esc.monthly)} se cobra por separado de su cuenta` : ""}. Atrasado ahora: ${usd(past)}. Cargos cobrados desde el último estado: ${usd(s.fees)}.`));
  out.push(T(`Past payment breakdown: since the last statement, payments received ${usd(totalSplit(splitSince))}: principal ${usd(splitSince.principal)}, interest ${usd(splitSince.interest)}, fees ${usd(splitSince.fees)}; escrow received ${usd(splitSince.escrow)}. This calendar year, payments received ${usd(totalSplit(splitYear))}: principal ${usd(splitYear.principal)}, interest ${usd(splitYear.interest)}, fees ${usd(splitYear.fees)}; escrow received ${usd(splitYear.escrow)}.`, `Detalle de pagos anteriores: desde el último estado, pagos recibidos ${usd(totalSplit(splitSince))}: capital ${usd(splitSince.principal)}, interés ${usd(splitSince.interest)}, cargos ${usd(splitSince.fees)}; depósito en garantía recibido ${usd(splitSince.escrow)}. En este año calendario, pagos recibidos ${usd(totalSplit(splitYear))}: capital ${usd(splitYear.principal)}, interés ${usd(splitYear.interest)}, cargos ${usd(splitYear.fees)}; depósito en garantía recibido ${usd(splitYear.escrow)}.`));
  out.push(pays.length ? `${T("Transaction activity since the last statement:", "Movimientos desde el último estado:")}\n${pays.map((p) => `${p.day}  ${T("Payment", "Pago")}  ${usd(p.amount)}`).join("\n")}` : T("Transaction activity since the last statement: none.", "Movimientos desde el último estado: ninguno."));
  out.push(T(`Account information: outstanding principal ${usd(s.principal)}. Interest rate ${Number(s.rate).toFixed(2)}% for one year. The rate will not change before the next statement. No prepayment penalty. For free help from a housing counselor, see ${HUD_COUNSELOR} or call the HUD housing counselor line at ${HUD_PHONE}.`, `Datos de la cuenta: capital pendiente ${usd(s.principal)}. Tasa de interés ${Number(s.rate).toFixed(2)}% por un año. La tasa no cambiará antes del próximo estado. No hay penalidad por pago anticipado. Para recibir ayuda gratuita de un consejero de vivienda, vea ${HUD_COUNSELOR} o llame a la línea de consejeros de vivienda de HUD al ${HUD_PHONE}.`));
  if (lateDays > Number(delinquent)) {
    const pastBills = s.owed.filter((o) => o.due <= c.day);
    let paidThrough = -1;
    pastBills.forEach((o, i) => { if (o.paid >= o.amount) paidThrough = i; });
    const history = pastBills.slice(Math.max(paidThrough + 1, pastBills.length - 6)).map((o) => o.paid >= o.amount
      ? `${o.due}: ${T("paid in full", "pagado por completo")}${lastPay?.last_pay ? `${T(" on ", " el ")}${lastPay.last_pay}` : ""}`
      : `${o.due}: ${usd(o.amount - o.paid)} ${T("unpaid", "sin pagar")}`);
    const need = s.owed.filter((o) => o.due <= c.day).reduce((a, o) => a + (o.amount - o.paid), 0) + s.fees;
    out.push(T(`Delinquency: you are ${lateDays} days late. If this is not cured, we may start foreclosure, and you may have to pay extra costs. History: ${history.join("; ") || "none"}. To bring the account current, pay ${usd(need)}. See ${HUD_COUNSELOR} or call ${HUD_PHONE}.`, `Morosidad: usted tiene ${lateDays} días de atraso. Si no se corrige, podemos iniciar una ejecución hipotecaria (foreclosure) y usted podría tener que pagar costos adicionales. Historial: ${history.join("; ") || "ninguno"}. Para poner la cuenta al día, pague ${usd(need)}. Vea ${HUD_COUNSELOR} o llame al ${HUD_PHONE}.`));
  }
  out.push(T(`Small servicer note: 12 CFR 1026.41(e)(4) excuses a small servicer from the periodic statement rule. A small servicer with ${Number(small).toLocaleString()} or fewer mortgage loans, all owned by it, qualifies. This prototype is a small servicer. We send this statement as good practice.`, `Nota sobre administradores pequeños: 12 CFR 1026.41(e)(4) exime a un administrador pequeño de la regla del estado periódico. Califica un administrador pequeño con ${Number(small).toLocaleString()} préstamos hipotecarios o menos, todos propios. Este prototipo es un administrador pequeño. Enviamos este estado como buena práctica.`));
  return out;
}

/** Records the start of each year for every loan, so the yearly statement knows what was paid in that year.
 *  On December 31 it records the next year's start from the end of this year, before any January 1 payment. */
export async function yearRowsNight(c: Ctx): Promise<void> {
  const year = Number(c.day.slice(0, 4)) + (c.day.endsWith("-12-31") ? 1 : 0);
  await c.q.query(`insert into loan_year (loan, year, paid_start, principal_start)
    select l.id, $1::int,
      case when (l.terms->>'start')::date >= make_date($1::int, 1, 1) then 0 else coalesce((l.state->>'interestPaid')::bigint, 0) end,
      case when (l.terms->>'start')::date >= make_date($1::int, 1, 1) then 0 else coalesce((l.state->>'principalPaid')::bigint, 0) end
    from loan l where l.state is not null
    on conflict (loan, year) do nothing`, [year]);
}

/** On the last day of a year: a statement with the interest and principal paid in that year. */
export async function yearlyNight(c: Ctx): Promise<number> {
  const year = Number(c.day.slice(0, 4));
  const rows = await many<{ loan: string; customer: string; borrower: string; purpose: string; state: LoanState & { owed: LoanState["owed"] }; terms: LoanTerms; paid_start: Cents; principal_start: Cents }>(c.q, `select y.loan, l.customer, c.name borrower, l.purpose, l.terms, l.owed,
      l.state || jsonb_build_object('owed', l.owed) state, y.paid_start, y.principal_start
    from loan_year y join loan l on l.id = y.loan join customer c on c.id = l.customer
    where y.year = $1 and y.statement_letter is null`, [year]);
  let n = 0;
  for (const r of rows) {
    const s = r.state;
    // Interest capitalized by new terms is not interest the borrower paid in cash.
    const capitalized = (await one<{ n: Cents }>(c.q, `select coalesce(sum((e.data->>'capitalized')::bigint), 0)::bigint n from loan_event e
      where e.loan = $1 and e.type = 'new-terms' and extract(year from e.day) = $2 and not exists (select 1 from loan_event u where u.loan = e.loan and u.undoes = e.n)`, [r.loan, year]))!.n;
    const interest = Math.max(0, s.interestPaid - r.paid_start - capitalized), principal = Math.max(0, s.principalPaid - r.principal_start);
    const lang = await langOf(c.q, r.customer), T = (en: string, es: string): string => (lang === "es" ? es : en);
    const body = [
      `${c.bank.cfg.name}`,
      T(`Yearly statement for loan ${r.loan} for ${r.borrower}, year ${year}.`, `Estado anual del préstamo ${r.loan} de ${r.borrower}, año ${year}.`),
      T(`Interest paid in ${year}: ${usd(interest)}. Principal paid in ${year}: ${usd(principal)}.`, `Interés pagado en ${year}: ${usd(interest)}. Capital pagado en ${year}: ${usd(principal)}.`),
      T(`Still owed after this year: principal ${usd(s.principal)}, accrued interest ${usd(interestDue(s))}${s.fees ? `, late fees ${usd(s.fees)}` : ""}.`, `Todavía debe después de este año: capital ${usd(s.principal)}, interés acumulado ${usd(interestDue(s))}${s.fees ? `, cargos por pago tardío ${usd(s.fees)}` : ""}.`),
      T(`Rate: ${Number(s.rate).toFixed(2)}% for one year. Purpose: ${r.purpose}.`, `Tasa: ${Number(s.rate).toFixed(2)}% por un año. Destino: ${r.purpose}.`),
      T(`Questions? Call ${PHONE} or write to ${ADDRESS}.`, `¿Preguntas? Llame al ${PHONE} o escriba a ${ADDRESS}.`),
    ];
    const letter = await write(c, { customer: r.customer, about: r.loan, kind: "yearly", title: T(`Yearly statement ${year} for loan ${r.loan}`, `Estado anual ${year} del préstamo ${r.loan}`), body }, lang);
    await c.q.query("update loan_year set statement_letter = $3 where loan = $1 and year = $2", [r.loan, year, letter]);
    n++;
  }
  return n;
}

/** A letter for each change of a loan (new rate, fee taken off, write-off, interest resumed). */
export async function changesNight(c: Ctx): Promise<number> {
  const rows = await many<{ loan: string; n: number; day: Day; type: string; data: Record<string, unknown>; customer: string }>(c.q, `select e.loan, e.n, e.day, e.type, e.data, l.customer
    from loan_event e join loan l on l.id = e.loan
    where e.type in ('rate','waive','lose','resume') and e.day <= $1 and not exists (select 1 from loan_change_letter x where x.loan = e.loan and x.n = e.n)
      and not exists (select 1 from loan_event u where u.loan = e.loan and u.undoes = e.n) order by e.loan, e.n`, [c.day]);
  let made = 0;
  for (const r of rows) {
    const lang = await langOf(c.q, r.customer), T = (en: string, es: string): string => (lang === "es" ? es : en);
    const what = r.type === "rate" ? T(`The interest rate changed to ${String(r.data["rate"])}% .`, `La tasa de interés cambió a ${String(r.data["rate"])}%.`)
      : r.type === "waive" ? T(`We took ${usd(Number(r.data["amount"] ?? 0))} off your late fees.`, `Quitamos ${usd(Number(r.data["amount"] ?? 0))} de sus cargos por pago tardío.`)
        : r.type === "lose" ? T("We wrote off this loan. You still owe the unpaid balance, and we may still collect it.", "Dimos de baja este préstamo como pérdida. Usted todavía debe el saldo sin pagar, y podemos seguir cobrándolo.")
          : T("We started counting interest on this loan as income again.", "Volvimos a contar el interés de este préstamo como ingreso.");
    const letter = await write(c, { customer: r.customer, about: r.loan, kind: "change", title: T(`Change to loan ${r.loan} on ${r.day}`, `Cambio en el préstamo ${r.loan} el ${r.day}`), body: [`${c.bank.cfg.name}`, T(`Loan ${r.loan}. On ${r.day}: ${what}`, `Préstamo ${r.loan}. El ${r.day}: ${what}`), T(`Questions? Call ${PHONE} or write to ${ADDRESS}.`, `¿Preguntas? Llame al ${PHONE} o escriba a ${ADDRESS}.`)] }, lang);
    await c.q.query("insert into loan_change_letter (loan, n, letter) values ($1,$2,$3) on conflict do nothing", [r.loan, r.n, letter]);
    made++;
  }
  return made;
}

export const billCommands = {
  "bill.set": def({
    title: "Set when a loan's bill is made", who: TELLERS, input: z.strictObject({ loan: id, days: z.number().int().min(1).max(60) }),
    run: async (c, x) => {
      const l = await lateLoan(c, x.loan);
      await c.q.query("insert into loan_opt (loan, bill_days) values ($1,$2) on conflict (loan) do update set bill_days = excluded.bill_days", [l.id, x.days]);
      return { loan: l.id, days: x.days };
    },
  }),
  "loan.payoffLetter": def({
    title: "Write a payoff letter for a later day", who: TELLERS, input: z.strictObject({ loan: id, on: date }),
    run: async (c, x) => {
      const l = await lateLoan(c, x.loan);
      if (x.on < c.day) throw new RuleError("Choose today or a later day.");
      if (daysBetween(c.day, x.on) > 366) throw new RuleError("Choose a day within one year.");
      const today = payoff(l.state), daily: { day: Day; total: Cents }[] = [{ day: c.day, total: today }];
      let prev = l.state;
      for (let d = addDays(c.day, 1); d <= x.on; d = addDays(d, 1)) {
        const s = advance(l.terms, prev, d);
        daily.push({ day: d, total: payoff(s) });
        prev = s;
      }
      const step = daily.length > 1 ? daily[1]!.total - daily[0]!.total : 0;
      const add = step !== 0 ? Math.round(step) : 0;
      const lang = await langOf(c.q, l.customer), T = (en: string, es: string): string => (lang === "es" ? es : en);
      const body = [
        `${c.bank.cfg.name}`,
        T(`Payoff letter for loan ${l.id} for ${l.borrower}.`, `Carta de pago total del préstamo ${l.id} de ${l.borrower}.`),
        T(`Amount to pay on ${c.day}: ${usd(today)}. That is principal ${usd(l.state.principal)}, accrued interest ${usd(interestDue(l.state))}${l.state.fees ? ` and late fees ${usd(l.state.fees)}` : ""}.`, `Cantidad a pagar el ${c.day}: ${usd(today)}. Es capital ${usd(l.state.principal)}, interés acumulado ${usd(interestDue(l.state))}${l.state.fees ? ` y cargos por pago tardío ${usd(l.state.fees)}` : ""}.`),
        T(`The interest grows by about ${usd(Math.max(0, add))} for each day after ${c.day} (rate ${Number(l.state.rate).toFixed(2)}% a year on the principal).`, `El interés crece unos ${usd(Math.max(0, add))} por cada día después del ${c.day} (tasa de ${Number(l.state.rate).toFixed(2)}% al año sobre el capital).`),
        `${T("Payoff on each day", "Pago total cada día")}:\n${daily.map((d) => `${d.day}: ${usd(d.total)}`).join("\n")}`,
        T(`This letter is good through ${x.on}. After that day, interest keeps growing and late fees may be added. Questions? Call ${PHONE}.`, `Esta carta sirve hasta el ${x.on}. Después de ese día, el interés sigue creciendo y pueden añadirse cargos por pago tardío. ¿Preguntas? Llame al ${PHONE}.`),
      ];
      const letter = await write(c, { customer: l.customer, about: l.id, kind: "payoff", title: T(`Payoff letter for loan ${l.id} on ${x.on}`, `Carta de pago total del préstamo ${l.id} al ${x.on}`), body }, lang);
      return { letter, today, chosen: daily[daily.length - 1]!.total, perDay: Math.max(0, add) };
    },
  }),
};
