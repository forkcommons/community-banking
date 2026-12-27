// The words of the letters and the cost papers. All of them are practice drafts, not the official forms.
import { schedule } from "@cb/engine";
import type { Cents } from "@cb/engine";
import type { Ctx } from "../../ledger.ts";
import type { LoanRow } from "../../loans.ts";
import type { Application } from "./core.ts";
import { addTask } from "../../shared.ts";
import { aprOf, usd } from "../../work.ts";
import { langOf, write } from "../letters/core.ts";
import type { Lang } from "../letters/core.ts";
import { AREA, consumer, homeSecured, paymentOf, productKey, rule, scoreBlock } from "./core.ts";
import type { AppFile, Borrower } from "./core.ts";
import { isHome, specificDays } from "./math.ts";

const DRAFT = "PRACTICE DRAFT. All names and numbers are made up. This is not the official form.";
const DRAFT_ES = "BORRADOR DE PRÁCTICA. Todos los nombres y números son ficticios. Este no es el formulario oficial.";
/** The English or Spanish words for one line. The numbers, dates and names are the same in both. */
const P = (lang: Lang, en: string, es: string): string => (lang === "es" ? es : en);
const AGENCY = (kind: string): string => (kind === "cu" ? "National Credit Union Administration, Office of Consumer Financial Protection, 1775 Duke Street, Alexandria, VA 22314" : "Federal Deposit Insurance Corporation, National Center for Consumer and Depositor Assistance, 1100 Walnut Street, Box #11, Kansas City, MO 64106");
const creditor = (c: Ctx, lang: Lang): string => `${c.bank.cfg.name}, 1 Main Street, Vista Verde ${lang === "es" ? "(ficticio)" : "(made up)"}`;
const equal = (c: Ctx, lang: Lang): string => P(lang,
  `The federal Equal Credit Opportunity Act bars lenders from treating an applicant worse because of race, color, religion, national origin, sex, marital status or age (if the applicant can sign a contract), because income comes from public assistance, or because the applicant used a right under the Consumer Credit Protection Act. The federal agency that watches this lender: ${AGENCY(c.bank.cfg.kind)}.`,
  `La ley federal de Igualdad de Oportunidades de Crédito (Equal Credit Opportunity Act) prohíbe que los prestamistas traten a un solicitante peor por su raza, color, religión, origen nacional, sexo, estado civil o edad (si el solicitante puede firmar un contrato), porque su ingreso viene de asistencia pública, o porque el solicitante usó un derecho de la Ley de Protección de Crédito al Consumidor. La agencia federal que vigila a este prestamista: ${AGENCY(c.bank.cfg.kind)}.`);
const terms = (l: Application, lang: Lang): string => P(lang, `${usd(l.terms.principal)} at ${Number(l.terms.rate).toFixed(2)}% for ${l.terms.count} months, for: ${l.purpose}`, `${usd(l.terms.principal)} con ${Number(l.terms.rate).toFixed(2)}% por ${l.terms.count} meses, para: ${l.purpose}`);

const lineAsked = (l: Application, lang: Lang): string => P(lang, `We are not able to open the credit line that you asked for: a limit of ${usd(l.terms.principal)} at ${Number(l.terms.rate).toFixed(2)}% for ${l.terms.count} months, for: ${l.purpose}. Application ${l.id}.`, `No podemos abrir la línea de crédito que usted pidió: un límite de ${usd(l.terms.principal)} con ${Number(l.terms.rate).toFixed(2)}% por ${l.terms.count} meses, para: ${l.purpose}. Solicitud ${l.id}.`);
export const noLetter = (c: Ctx, l: Application, b: Borrower, f: AppFile, reasons: string[], lang: Lang = "en"): string[] => [
  P(lang, `To ${b.name}. From ${creditor(c, lang)}.`, `Para ${b.name}. De ${creditor(c, lang)}.`),
  l.id.startsWith("R-") ? lineAsked(l, lang) : P(lang, `We are not able to make the loan that you asked for: ${terms(l, lang)}. Application ${l.id}.`, `No podemos hacer el préstamo que usted pidió: ${terms(l, lang)}. Solicitud ${l.id}.`),
  P(lang, `The main reasons:\n${reasons.map((r, i) => `${i + 1}. ${r}`).join("\n")}`, `Las razones principales:\n${reasons.map((r, i) => `${i + 1}. ${r}`).join("\n")}`),
  ...scoreBlock(f, lang), equal(c, lang),
];
export const counterLetter = (c: Ctx, l: LoanRow, b: Borrower, f: AppFile, offer: { amount: Cents; rate: string; count: number }, reasons: string[], lang: Lang = "en"): string[] => [
  P(lang, `To ${b.name}. From ${creditor(c, lang)}.`, `Para ${b.name}. De ${creditor(c, lang)}.`),
  P(lang, `We cannot give the loan on the terms that you asked for: ${terms(l, lang)}.`, `No podemos dar el préstamo con las condiciones que usted pidió: ${terms(l, lang)}.`),
  P(lang, `We can offer: ${usd(offer.amount)} at ${Number(offer.rate).toFixed(2)}% for ${offer.count} months. Tell us if you accept.`, `Podemos ofrecerle: ${usd(offer.amount)} con ${Number(offer.rate).toFixed(2)}% por ${offer.count} meses. Díganos si acepta.`),
  P(lang, `The main reasons:\n${reasons.map((r, i) => `${i + 1}. ${r}`).join("\n")}`, `Las razones principales:\n${reasons.map((r, i) => `${i + 1}. ${r}`).join("\n")}`),
  ...scoreBlock(f, lang), equal(c, lang),
];

/** The numbers in the words of 12 CFR 1026.18. */
export function tila(l: LoanRow): { apr: string; financeCharge: Cents; amountFinanced: Cents; total: Cents; plan: string; planEs: string } {
  const rows = schedule(l.terms).rows, total = rows.reduce((t, r) => t + r.principal + r.interest, 0), financed = l.terms.principal - l.fee, last = rows.at(-1)!;
  const n = rows.length - 1, pay = usd(paymentOf(l)), lastPay = usd(last.principal + last.interest);
  return { apr: aprOf(l.terms, l.fee), financeCharge: total - financed, amountFinanced: financed, total,
    plan: `${n} payments of ${pay} each month from ${rows[0]!.due}, then one payment of ${lastPay} on ${last.due}.`,
    planEs: `${n} pagos de ${pay} cada mes desde el ${rows[0]!.due}, y después un pago de ${lastPay} el ${last.due}.` };
}
const boxes = (l: LoanRow, lang: Lang): string => {
  const t = tila(l);
  return P(lang, `ANNUAL PERCENTAGE RATE (the cost of your credit as a yearly rate): ${Number(t.apr).toFixed(3)}%\nFINANCE CHARGE (the dollar amount the credit will cost you): ${usd(t.financeCharge)}\nAmount Financed (the amount of credit provided to you or on your behalf): ${usd(t.amountFinanced)}\nTotal of Payments (the amount you will have paid when you have made all scheduled payments): ${usd(t.total)}`,
    `TASA DE PORCENTAJE ANUAL (el costo de su crédito como tasa anual): ${Number(t.apr).toFixed(3)}%\nCARGO FINANCIERO (la cantidad en dólares que le costará el crédito): ${usd(t.financeCharge)}\nMonto financiado (la cantidad de crédito que se le da o se da en su nombre): ${usd(t.amountFinanced)}\nTotal de pagos (la cantidad que habrá pagado al hacer todos los pagos programados): ${usd(t.total)}`);
};
const planOf = (l: LoanRow, lang: Lang): string => (lang === "es" ? tila(l).planEs : tila(l).plan);

export const truthPaper = (c: Ctx, l: LoanRow, b: Borrower, lang: Lang = "en"): string[] => [P(lang, DRAFT, DRAFT_ES), P(lang, `To ${b.name}. From ${creditor(c, lang)}.`, `Para ${b.name}. De ${creditor(c, lang)}.`), boxes(l, lang), P(lang, `Payment schedule: ${planOf(l, lang)}`, `Calendario de pagos: ${planOf(l, lang)}`),
  P(lang, `Late charge: ${usd(l.terms.lateFee)} if a payment is ${l.terms.graceDays} days late. Paying early: there is no penalty. Fee taken from the loan: ${usd(l.fee)}.`, `Cargo por pago tardío: ${usd(l.terms.lateFee)} si un pago tiene ${l.terms.graceDays} días de atraso. Pago anticipado: no hay penalidad. Cargo descontado del préstamo: ${usd(l.fee)}.`),
  P(lang, "Look at the note for what happens if you do not pay.", "Vea el pagaré para saber qué pasa si no paga.")];

export const estimate = (c: Ctx, l: LoanRow, b: Borrower, f: AppFile, lang: Lang = "en"): string[] => [P(lang, DRAFT, DRAFT_ES), P(lang, `LOAN ESTIMATE (main sections of 12 CFR 1026.37). ${creditor(c, lang)} to ${b.name}. Date ${c.day}.`, `ESTIMACIÓN DEL PRÉSTAMO (secciones principales de 12 CFR 1026.37). ${creditor(c, lang)} para ${b.name}. Fecha ${c.day}.`),
  P(lang, `Loan Terms: amount ${usd(l.terms.principal)}; interest rate ${Number(l.terms.rate).toFixed(3)}%; monthly principal and interest ${usd(paymentOf(l))}; prepayment penalty: no; balloon payment: no.`, `Condiciones del préstamo: cantidad ${usd(l.terms.principal)}; tasa de interés ${Number(l.terms.rate).toFixed(3)}%; capital e interés mensuales ${usd(paymentOf(l))}; penalidad por pago anticipado: no; pago global: no.`),
  P(lang, `Projected Payments: ${usd(paymentOf(l))} a month in all years. Taxes and insurance are not in this draft.`, `Pagos proyectados: ${usd(paymentOf(l))} al mes en todos los años. Los impuestos y el seguro no están en este borrador.`),
  P(lang, `Costs at Closing: loan costs ${usd(l.fee)}; other costs ${usd(f.add_ons)}. Estimated cash to close: ${usd(l.fee + f.add_ons)}.`, `Costos al cierre: costos del préstamo ${usd(l.fee)}; otros costos ${usd(f.add_ons)}. Efectivo estimado para cerrar: ${usd(l.fee + f.add_ons)}.`),
  P(lang, `Comparisons: in 5 years you will have paid ${usd(paymentOf(l) * Math.min(60, l.terms.count) + l.fee)}. Annual Percentage Rate ${Number(aprOf(l.terms, l.fee)).toFixed(3)}%. Total Interest Percentage ${((100 * (tila(l).total - l.terms.principal)) / l.terms.principal).toFixed(2)}%.`, `Comparaciones: en 5 años habrá pagado ${usd(paymentOf(l) * Math.min(60, l.terms.count) + l.fee)}. Tasa de porcentaje anual ${Number(aprOf(l.terms, l.fee)).toFixed(3)}%. Porcentaje total de interés ${((100 * (tila(l).total - l.terms.principal)) / l.terms.principal).toFixed(2)}%.`),
  P(lang, "Other Considerations: we may order an appraisal. A late payment has a fee. You do not have to accept this loan because you received this estimate.", "Otras consideraciones: podemos pedir una tasación. Un pago atrasado tiene un cargo. Usted no tiene que aceptar este préstamo por haber recibido esta estimación.")];

export const disclosure = (c: Ctx, l: LoanRow, b: Borrower, f: AppFile, lang: Lang = "en"): string[] => [P(lang, DRAFT, DRAFT_ES), P(lang, `CLOSING DISCLOSURE (main sections of 12 CFR 1026.38). ${creditor(c, lang)} to ${b.name}. Date ${c.day}.`, `DECLARACIÓN DE CIERRE (secciones principales de 12 CFR 1026.38). ${creditor(c, lang)} para ${b.name}. Fecha ${c.day}.`),
  P(lang, `Loan Terms: amount ${usd(l.terms.principal)}; interest rate ${Number(l.terms.rate).toFixed(3)}%; monthly principal and interest ${usd(paymentOf(l))}; prepayment penalty: no; balloon payment: no.`, `Condiciones del préstamo: cantidad ${usd(l.terms.principal)}; tasa de interés ${Number(l.terms.rate).toFixed(3)}%; capital e interés mensuales ${usd(paymentOf(l))}; penalidad por pago anticipado: no; pago global: no.`),
  P(lang, `Closing Cost Details: origination charge ${usd(l.fee)}; other costs ${usd(f.add_ons)}; total ${usd(l.fee + f.add_ons)}.`, `Detalle de los costos de cierre: cargo de originación ${usd(l.fee)}; otros costos ${usd(f.add_ons)}; total ${usd(l.fee + f.add_ons)}.`),
  P(lang, `Summaries of Transactions: loan ${usd(l.terms.principal)}; less costs ${usd(l.fee + f.add_ons)}.`, `Resumen de la transacción: préstamo ${usd(l.terms.principal)}; menos costos ${usd(l.fee + f.add_ons)}.`),
  P(lang, `Loan Calculations:\n${boxes(l, lang)}`, `Cálculos del préstamo:\n${boxes(l, lang)}`), P(lang, `Payment schedule: ${planOf(l, lang)}`, `Calendario de pagos: ${planOf(l, lang)}`)];

export const cancelNotice = (c: Ctx, l: LoanRow, b: Borrower, days: number, lang: Lang = "en"): string[] => [P(lang, DRAFT, DRAFT_ES), P(lang, `NOTICE OF YOUR RIGHT TO CANCEL. ${creditor(c, lang)} to ${b.name}. Loan ${l.id}.`, `AVISO DE SU DERECHO A CANCELAR. ${creditor(c, lang)} para ${b.name}. Préstamo ${l.id}.`),
  P(lang, "This loan puts a claim on your home. You have a legal right to cancel it, at no cost to you.", "Este préstamo pone un gravamen sobre su casa. Usted tiene el derecho legal de cancelarlo, sin costo para usted."),
  P(lang, `You may cancel until midnight of business day ${days} after the latest of: the day you sign, the day you get this notice, and the day you get your cost papers. A business day here is any day but Sundays and federal holidays.`, `Puede cancelar hasta la medianoche del día hábil número ${days} después del último de estos días: el día en que firma, el día en que recibe este aviso y el día en que recibe sus papeles de costos. Aquí un día hábil es cualquier día menos los domingos y los días festivos federales.`),
  P(lang, `To cancel, tell us in writing at ${creditor(c, lang)}. If you cancel, the claim on your home ends and you owe no charge.`, `Para cancelar, avísenos por escrito en ${creditor(c, lang)}. Si cancela, el gravamen sobre su casa termina y usted no debe ningún cargo.`),
  P(lang, "I CANCEL.  Signature: ______________  Date: ________", "CANCELO.  Firma: ______________  Fecha: ________")];

/** One signature line for each person who borrows and for each who promises to pay. */
export const signLines = (lang: Lang, borrowers: string[], guarantors: string[]): string[] => [
  ...guarantors.map((g) => P(lang, `Guarantee: ${g} promises to pay if the borrower does not. Signature: ______________  Date: ________`, `Garantía: ${g} promete pagar si el deudor no paga. Firma: ______________  Fecha: ________`)),
  ...borrowers.map((n) => P(lang, `Borrower: ${n}. Signature: ______________  Date: ________`, `Deudor: ${n}. Firma: ______________  Fecha: ________`)),
];
const DAYS: Record<string, [string, string]> = {
  "actual/365": ["Interest is counted for each day that passes: one day is 1/365 of a year's interest.", "El interés se cuenta por cada día que pasa: un día es 1/365 del interés de un año."],
  "actual/360": ["Interest is counted for each day that passes: one day is 1/360 of a year's interest, so 365 days cost 365/360 of the yearly rate, more than the rate says.", "El interés se cuenta por cada día que pasa: un día es 1/360 del interés de un año, así que 365 días cuestan 365/360 de la tasa anual, más de lo que dice la tasa."],
  "actual/actual": ["Interest is counted for each day that passes: one day is 1/365 of a year's interest, or 1/366 in a leap year.", "El interés se cuenta por cada día que pasa: un día es 1/365 del interés de un año, o 1/366 en año bisiesto."],
  "30/360": ["Interest is counted with months of 30 days and years of 360 days, so each full month has the same interest.", "El interés se cuenta con meses de 30 días y años de 360 días, así que cada mes completo tiene el mismo interés."],
};
export interface NoteFloat { name: string; margin: string; cap_each: string | null; cap_life: string | null; floor: string; round: string; start_rate: string; next_change: string; every: number }
function rateWords(l: LoanRow, f: NoteFloat | undefined, lang: Lang): string {
  const rate = Number(l.terms.rate).toFixed(3);
  if (!f) return P(lang, `This is a fixed rate: it is ${rate}% for the whole loan, unless a change is agreed or a law makes it lower.`, `Esta es una tasa fija: es ${rate}% durante todo el préstamo, salvo que se acuerde un cambio o una ley la baje.`);
  const more = [
    Number(f.round) > 0 ? P(lang, `It is rounded to the nearest ${f.round} of a point.`, `Se redondea al ${f.round} de punto más cercano.`) : "",
    f.cap_each !== null ? P(lang, `It moves at most ${Number(f.cap_each)} points in one change.`, `Se mueve como máximo ${Number(f.cap_each)} puntos en un cambio.`) : "",
    f.cap_life !== null ? P(lang, `It is never more than ${Number(f.cap_life)} points above the first rate of ${Number(f.start_rate).toFixed(3)}%.`, `Nunca pasa de ${Number(f.cap_life)} puntos sobre la primera tasa de ${Number(f.start_rate).toFixed(3)}%.`) : P(lang, "There is no highest rate other than what the law sets.", "No hay una tasa máxima aparte de la que pone la ley."),
    P(lang, `It is never below ${Number(f.floor)}%.`, `Nunca baja de ${Number(f.floor)}%.`),
  ].filter(Boolean).join(" ");
  return P(lang, `This rate moves. It follows the public rate "${f.name}" plus a margin of ${Number(f.margin)} points. The first change can be on ${f.next_change}, then every ${f.every} months. ${more} The payment changes with the rate.`, `Esta tasa cambia. Sigue el índice "${f.name}" más un margen de ${Number(f.margin)} puntos. El primer cambio puede ser el ${f.next_change}, y después cada ${f.every} meses. ${more} El pago cambia con la tasa.`);
}
const feeWords = (l: LoanRow, extras: Cents, lang: Lang): string[] => [
  ...(l.fee > 0 ? [P(lang, `A fee of ${usd(l.fee)} is taken from the loan on the day it is paid out.`, `Un cargo de ${usd(l.fee)} se descuenta del préstamo el día en que se entrega.`)] : []),
  ...(extras > 0 ? [P(lang, `Other charges of ${usd(extras)} are also taken from the loan on that day.`, `Ese día también se descuentan del préstamo otros cargos de ${usd(extras)}.`)] : []),
];
/** Writes the note from the loan as it is now: its people, its rate, how days count, and what is taken at the payout. */
export async function writeNote(c: Ctx, l: LoanRow, b: Borrower, extras: Cents = 0): Promise<void> {
  const others = (await c.q.query<{ name: string; role: string }>("select c.name, p.role from app_party p join customer c on c.id = p.customer where p.loan = $1 order by c.name", [l.id])).rows;
  const float = (await c.q.query<NoteFloat>("select i.name, f.margin, f.cap_each, f.cap_life, f.floor, f.round, f.start_rate, f.next_change, f.every from loan_float f join rate_index i on i.id = f.idx where f.loan = $1", [l.id])).rows[0];
  const lang = await langOf(c.q, l.customer);
  await write(c, ({ lang }) => ({ customer: l.customer, about: l.id, kind: "note", title: P(lang, "Note to sign", "Pagaré para firmar"), body: note(c, l, b, others, lang, { float, extras }) }), lang);
}

export const note = (c: Ctx, l: LoanRow, b: Borrower, others: { name: string; role: string }[], lang: Lang = "en", more: { float?: NoteFloat | undefined; extras?: Cents } = {}): string[] => [P(lang, DRAFT, DRAFT_ES), P(lang, `PROMISSORY NOTE (promise to pay). Loan ${l.id}.`, `PAGARÉ (promesa de pago). Préstamo ${l.id}.`),
  P(lang, `For value received, ${[b.name, ...others.filter((o) => o.role === "co").map((o) => o.name)].join(" and ")} ${others.some((o) => o.role === "co") ? "promise" : "promises"} to pay ${creditor(c, lang)} ${usd(l.terms.principal)} with interest, ${more.float ? "today " : ""}at ${Number(l.terms.rate).toFixed(3)}% a year.`, `Por el valor recibido, ${[b.name, ...others.filter((o) => o.role === "co").map((o) => o.name)].join(" y ")} ${others.some((o) => o.role === "co") ? "prometen" : "promete"} pagar a ${creditor(c, lang)} ${usd(l.terms.principal)} con interés, ${more.float ? "hoy " : ""}de ${Number(l.terms.rate).toFixed(3)}% al año.`),
  rateWords(l, more.float, lang), P(lang, ...DAYS[l.terms.basis]!), ...feeWords(l, more.extras ?? 0, lang),
  P(lang, `Payments: ${planOf(l, lang)} A payment more than ${l.terms.graceDays} days late has a fee of ${usd(l.terms.lateFee)}. You may pay early at no cost.`, `Pagos: ${planOf(l, lang)} Un pago con más de ${l.terms.graceDays} días de atraso tiene un cargo de ${usd(l.terms.lateFee)}. Puede pagar antes sin costo.`),
  P(lang, "If payments are not made, the lender may ask for all that is owed and use what protects the loan, as the law allows.", "Si no se hacen los pagos, el prestamista puede pedir todo lo que se debe y usar lo que protege el préstamo, como lo permite la ley."),
  ...signLines(lang, [b.name, ...others.filter((o) => o.role === "co").map((o) => o.name)], others.filter((o) => o.role === "guarantor").map((o) => o.name))];

/** The papers that go out at the yes. A loan to a person always needs its papers and its note. */
export async function costPapers(c: Ctx, l: LoanRow, f: AppFile, b: Borrower): Promise<void> {
  const lang = await langOf(c.q, l.customer);
  const add = (kind: string, words: (lang: Lang) => { title: string; body: string[] }): Promise<number> => write(c, ({ lang }) => ({ customer: l.customer, about: l.id, kind, ...words(lang) }), lang);
  const cancelDays = await rule(c, "cancel-days");
  const person = b.kind === "person";
  if (consumer(person, f.use)) {
    if (isHome(f.use) || await homeSecured(c.q, l.id)) {
      await add("closing-disclosure", (lang) => ({ title: P(lang, "Closing Disclosure", "Declaración de cierre (Closing Disclosure)"), body: disclosure(c, l, b, f, lang) }));
      await addTask(c, { area: AREA, text: "Give the Closing Disclosure before signing", who: "lender", page: "loans", about: `cd-${l.id}` });
      if (f.use !== "buy-home") await add("right-to-cancel", (lang) => ({ title: P(lang, "Your right to cancel", "Su derecho a cancelar"), body: cancelNotice(c, l, b, cancelDays, lang) }));
    } else await add("truth-in-lending", (lang) => ({ title: P(lang, "What this loan costs", "Lo que cuesta este préstamo"), body: truthPaper(c, l, b, lang) }));
    await c.q.query("update app_file set disclosed_apr = $2, disclosed_product = $3, disclosed_first_due = $4, disclosed_day = $5 where loan = $1", [l.id, aprOf(l.terms, l.fee), productKey(l, f), l.terms.firstDue, c.day]);
  }
  await writeNote(c, l, b, f.add_ons);
}
export { specificDays };
