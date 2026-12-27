// The papers and the waiting times of a credit line: the application, the opening of a home equity line, the right to cancel and the tests before money goes out.
import { add, addDays, addMonths, RuleError, usd as money } from "@cb/engine";
import type { Cents, Day } from "@cb/engine";
import { many, one } from "../../db.ts";
import type { Ctx } from "../../ledger.ts";
import { boardSaidYes, insiderBoardFrom, insiderOwes, insidersOn } from "../../limits.ts";
import { addTask, finishTask } from "../../shared.ts";
import { langOf, write } from "../letters/core.ts";
import type { Lang } from "../letters/core.ts";
import { borrower, fileOf, floodReady, rule } from "../origination/core.ts";
import { signLines } from "../origination/papers.ts";
import { isDead } from "../customers/common.ts";
import type { Application } from "../origination/core.ts";
import { scoreOf, specificDays } from "../origination/math.ts";
import { HOME_REASONS, HOME_REASONS_ES } from "./lines.ts";
import type { LineRow } from "./lines.ts";
import { PRIME, PRIME_SOURCE, PRIME_SOURCE_ES } from "./prime.ts";

/** A home equity line of a person is consumer credit on a home: 12 CFR 1026.6, 1026.15 and 1026.40 are about it. */
export const consumerHome = (l: LineRow): boolean => l.kind === "home" && l.person;
/** An overdraft line of a person is consumer credit that no home secures: 12 CFR 1026.6(b) is about it. Business credit is not covered (12 CFR 1026.3(a)). */
export const consumerOverdraft = (l: LineRow): boolean => l.kind === "overdraft" && l.person;
/** The number of months of a line, from its first day to the month in which all must be paid. */
export const lineMonths = (l: LineRow): number => (Number(l.terms.ends.slice(0, 4)) - Number(l.terms.start.slice(0, 4))) * 12 + Number(l.terms.ends.slice(5, 7)) - Number(l.terms.start.slice(5, 7));
/** A line in the words of a loan application: the amount is the limit. */
export const asApplication = (l: LineRow): Application => ({ id: l.id, customer: l.customer, purpose: l.purpose, asked: l.asked, terms: { principal: l.terms.limit, rate: l.terms.rate, count: lineMonths(l) } });

/** At the application: the file, the pretend credit report of the borrower and the clock for the answer (12 CFR 1002.9(a)). */
export async function startLineFile(c: Ctx, line: string, customer: string, kind: LineRow["kind"]): Promise<void> {
  const b = await borrower(c, customer);
  await c.q.query("insert into app_file (loan, asked, score, use) values ($1,$2,$3,$4)", [line, c.day, b.kind === "person" && b.tax ? scoreOf(b.tax) : null, kind === "home" ? "home-equity" : kind === "business" ? "business" : "personal"]);
  await addTask(c, { area: "origination", text: "Answer a credit line application", due: addDays(c.day, await rule(c, "answer-days")), who: "manager", page: "lines", about: `file-${line}` });
}

const P = (lang: Lang, en: string, es: string): string => (lang === "es" ? es : en);
const DRAFT = "PRACTICE DRAFT. All names and numbers are made up. This is not the official form.";
const DRAFT_ES = "BORRADOR DE PRÁCTICA. Todos los nombres y números son ficticios. Este no es el formulario oficial.";
const bank = (c: Ctx, lang: Lang): string => `${c.bank.cfg.name}, 1 Main Street, Vista Verde ${P(lang, "(made up)", "(ficticio)")}`;
const reasons = (lang: Lang): string => Object.values(lang === "es" ? HOME_REASONS_ES : HOME_REASONS).map((r) => `- ${r}`).join("\n");
const percent = (x: string | number): string => `${Number(x).toFixed(2)}%`;

const EXAMPLE: Cents = 1_000_000;
const monthNo = (d: Day): number => Number(d.slice(0, 4)) * 12 + Number(d.slice(5, 7));
/**
 * The smallest payment of month number `n` of the line on `owed` at `rate`, and what is owed after it.
 * The same rule as the monthly bill: a share of the money in use while money can be taken, then the money in use over the months left, and all of it in the last month.
 */
function monthOf(l: LineRow, owed: Cents, rate: number, n: number): { pay: Cents; left: Cents } {
  const interest = Math.round((owed * rate) / 1200), day = addMonths(`${l.terms.start.slice(0, 7)}-01`, n, 1), months = monthNo(l.terms.ends) - monthNo(day) + 1;
  const part = day >= l.terms.drawUntil ? Math.ceil(owed / months) : Math.ceil((owed * Number(l.terms.minPercent)) / 100);
  const pay = months > 1 ? Math.min(owed + interest, Math.max(l.terms.minAmount, interest + part)) : owed + interest;
  return { pay, left: add([owed, interest, -pay]) };
}
/** How the smallest payment is worked out, and how long $10,000 takes when only that is paid (12 CFR 1026.40(d)(5)(iii)). */
function example(l: LineRow): { first: Cents; months: number; last: Cents } {
  const end = lineMonths(l);
  let owed = EXAMPLE, first: Cents = 0, months = 0, last: Cents = 0;
  while (owed > 0 && months < end) {
    const m = monthOf(l, owed, Number(l.terms.rate), months + 1);
    if (!months) first = m.pay;
    owed = m.left; last = m.pay; months++;
  }
  return { first, months, last };
}
/** The rate of each of the last 15 years, had the line followed the bank prime rate, and the payments on $10,000 (12 CFR 1026.40(d)(12)(xi)). */
export function history(l: LineRow): { year: string; index: string; rate: number; first: Cents; left: Cents }[] {
  const max = Number(l.max_rate), last = lineMonths(l);
  let owed = EXAMPLE, months = 0;
  return PRIME.map(([year, index]) => {
    const rate = Math.min(Number(index) + Number(l.margin ?? 0), max);
    let first: Cents = 0;
    for (let m = 0; m < 12 && owed > 0 && months < last; m++, months++) { const x = monthOf(l, owed, rate, months + 1); if (m === 0) first = x.pay; owed = x.left; }
    return { year, index, rate, first, left: owed };
  });
}
function payments(l: LineRow, lang: Lang): string {
  const t = l.terms, x = example(l), shorter = t.drawUntil < t.ends;
  const after = !shorter ? "" : P(lang, ` From ${t.drawUntil} on, no more money can be taken, and the smallest payment is different: the interest and fees of the month plus the money in use divided by the months that are left until ${t.ends}, and at least ${money(t.minAmount)}. It can be much larger than before.`,
    ` Desde el ${t.drawUntil} no se puede tomar más dinero y el pago mínimo es otro: el interés y los cargos del mes más el dinero en uso dividido entre los meses que faltan hasta el ${t.ends}, y por lo menos ${money(t.minAmount)}. Puede ser mucho mayor que antes.`);
  return P(lang, `You can take money until ${t.drawUntil}. Everything must be paid by ${t.ends}. A bill is made on the first of each month and is due on day ${t.dueDay}. ${shorter ? "Until then the" : "The"} smallest payment is the interest and fees of the month plus ${t.minPercent}% of the money in use, and at least ${money(t.minAmount)}.${after} The last bill asks for everything that is still owed, in one balloon payment. Example: with ${money(EXAMPLE)} in use at ${percent(t.rate)} and no more money taken, the first smallest payment is ${money(x.first)}, paying only the smallest payment takes ${x.months} months, and the last payment is ${money(x.last)}.`,
    `Puede tomar dinero hasta el ${t.drawUntil}. Todo debe estar pagado el ${t.ends}. La factura se hace el primer día de cada mes y vence el día ${t.dueDay}. ${shorter ? "Hasta entonces el" : "El"} pago mínimo es el interés y los cargos del mes más ${t.minPercent}% del dinero en uso, y por lo menos ${money(t.minAmount)}.${after} La última factura pide todo lo que todavía se debe, en un solo pago global. Ejemplo: con ${money(EXAMPLE)} en uso al ${percent(t.rate)} y sin tomar más dinero, el primer pago mínimo es ${money(x.first)}, pagando solo el mínimo tarda ${x.months} meses, y el último pago es ${money(x.last)}.`);
}
/** Everything that 12 CFR 1026.40(d)(12) says about a rate that changes. */
async function variable(c: Ctx, l: LineRow, lang: Lang): Promise<string[]> {
  const i = (await one<{ name: string; source: string }>(c.q, "select name, source from rate_index where id = $1", [l.idx]))!;
  const max = Number(l.max_rate), at = monthOf(l, EXAMPLE, max, 1), earliest = addMonths(`${c.day.slice(0, 7)}-01`, 1, 1);
  const rows = history(l).map((r) => P(lang, `${r.year}: index ${percent(r.index)}, APR ${percent(r.rate)}, first smallest payment ${money(r.first)}, owed at the end of the year ${money(r.left)}`, `${r.year}: índice ${percent(r.index)}, APR ${percent(r.rate)}, primer pago mínimo ${money(r.first)}, se debe al final del año ${money(r.left)}`)).join("\n");
  const source = P(lang, PRIME_SOURCE, PRIME_SOURCE_ES);
  return [P(lang,
    `The Annual Percentage Rate, the payment and the time to pay may change because the rate is variable. The rate follows the index "${i.name}". Source of information about the index: ${i.source}. The rate is the index plus a margin of ${l.margin ?? "0"} points. It can change on the first of each month. Ask us about the current index value, margin and Annual Percentage Rate; today the rate is ${percent(l.terms.rate)}. The rate does not include costs other than interest.`,
    `La Tasa de Porcentaje Anual (APR), el pago y el plazo pueden cambiar porque la tasa es variable. La tasa sigue el índice "${i.name}". Fuente de información sobre el índice: ${i.source}. La tasa es el índice más un margen de ${l.margin ?? "0"} puntos. Puede cambiar el primer día de cada mes. Pregúntenos por el valor actual del índice, el margen y la APR; hoy la tasa es ${percent(l.terms.rate)}. La tasa no incluye costos distintos del interés.`),
  P(lang,
    `There is no limit on how much the rate can change in a year or in one change. The highest Annual Percentage Rate is ${l.max_rate}%. A higher rate makes the interest and the smallest payment larger; the payment has no limit of its own and no rate is carried over to a later time. At the highest rate, the smallest monthly payment on ${money(EXAMPLE)} is ${money(at.pay)}. The earliest the highest rate can apply is ${earliest}.`,
    `No hay límite de cuánto puede cambiar la tasa en un año ni en un solo cambio. La APR más alta es ${l.max_rate}%. Una tasa más alta hace mayores el interés y el pago mínimo; el pago no tiene un límite propio y ninguna tasa se guarda para después. Con la tasa más alta, el pago mínimo mensual sobre ${money(EXAMPLE)} es ${money(at.pay)}. Lo más pronto que puede aplicarse la tasa más alta es el ${earliest}.`),
  `${P(lang, `History of the last 15 years, with ${money(EXAMPLE)} taken at the start of 2012 and only the smallest payments made. It uses the bank prime rate (${source}) with our margin and highest rate. It shows the past, not what will happen. If your line follows another index, that index may move differently.`, `Historia de los últimos 15 años, con ${money(EXAMPLE)} tomados al inicio de 2012 y pagando solo los mínimos. Usa la tasa preferencial bancaria (${source}) con nuestro margen y nuestra tasa más alta. Muestra el pasado, no lo que va a pasar. Si su línea sigue otro índice, ese índice puede moverse de otra manera.`)}\n${rows}`,
  P(lang, "Each monthly statement tells you the rate.", "Cada estado mensual le dice la tasa."),
  ];
}
const fees = (l: LineRow, lang: Lang): string => P(lang,
  `Fees of the lender: ${money(l.terms.lateFee)} if a payment is more than ${l.terms.graceDays} days late. No fee to open, use or keep the line, and no fee if we end it. Fees of other people to open it: ${money(0)} in this practice; you may ask us for a list of them. There is no smallest amount that you must take or keep in use, and no limit on the number or size of the times that you take money within your limit. Your payments always cover the interest, so the debt cannot grow by itself (no negative amortization). Ask a tax adviser whether the interest and charges can be deducted from your taxes.`,
  `Cargos del prestamista: ${money(l.terms.lateFee)} si un pago tiene más de ${l.terms.graceDays} días de atraso. No cuesta nada abrir, usar ni mantener la línea, ni si nosotros la terminamos. Cargos de otras personas para abrirla: ${money(0)} en esta práctica; puede pedirnos una lista. No hay una cantidad mínima que deba tomar o tener en uso, ni un límite de veces o de cantidad al tomar dinero dentro de su límite. Sus pagos siempre cubren el interés, así que la deuda no puede crecer sola (no hay amortización negativa). Pregunte a un asesor de impuestos si el interés y los cargos se pueden deducir.`);
const risk = (lang: Lang): string => P(lang, "We will take a claim on your home. If you do not pay, you can lose your home.", "Tomaremos un gravamen sobre su casa. Si usted no paga, puede perder su casa.");
const actions = (lang: Lang): string => P(lang, "We may end the line and ask for all of the money at once, stop new borrowing, or lower the limit, only for these reasons:", "Podemos terminar la línea y pedir todo el dinero de una vez, no dar más dinero o bajar el límite, solo por estas razones:");

/** The papers that go with an application for a home equity line (12 CFR 1026.40(b) and (d)). */
export async function applicationPaper(c: Ctx, l: LineRow): Promise<void> {
  if (!consumerHome(l)) return;
  const b = await borrower(c, l.customer), lang = await langOf(c.q, l.customer), apply = addDays(c.day, 60);
  await write(c, async ({ lang }) => ({ customer: l.customer, about: l.id, kind: "line-application", title: P(lang, "Facts about our home equity line, to keep", "Datos de nuestra línea de crédito sobre la casa, para guardar"), body: [P(lang, DRAFT, DRAFT_ES),
    P(lang, `To ${b.name}. From ${bank(c, lang)}. Application ${l.id}. Keep a copy of this paper.`, `Para ${b.name}. De ${bank(c, lang)}. Solicitud ${l.id}. Guarde una copia de este papel.`),
    P(lang, `These terms are for applications made by ${apply}. They can change before the line opens. If a term other than the index changes and you therefore do not open the line, you get back any fee you paid.`, `Estas condiciones son para solicitudes hechas a más tardar el ${apply}. Pueden cambiar antes de abrir la línea. Si cambia una condición que no sea el índice y por eso usted no abre la línea, se le devuelve cualquier cargo que pagó.`),
    risk(lang), `${actions(lang)}\n${reasons(lang)}`, payments(l, lang), ...(await variable(c, l, lang)), fees(l, lang),
    P(lang, "The federal booklet about home equity lines comes with this paper. This practice does not copy it.", "El folleto federal sobre las líneas de crédito sobre la casa acompaña este papel. Esta práctica no lo copia."),
  ] }), lang);
  await addTask(c, { area: "origination", text: "Give the home line application papers", due: c.day, who: "lender", page: "lines", about: `line-application-${l.id}` });
}

/** What a person must get before the first draw of an overdraft line: the table of 12 CFR 1026.6(b)(2), then the rest of 1026.6(b)(3) to (5). */
async function overdraftPaper(c: Ctx, l: LineRow): Promise<void> {
  const b = await borrower(c, l.customer), lang = await langOf(c.q, l.customer), t = l.terms;
  const i = l.idx ? (await one<{ name: string; source: string }>(c.q, "select name, source from rate_index where id = $1", [l.idx]))! : null;
  const daily = (Number(t.rate) / 365).toFixed(5);
  const pledged = (await many<{ what: string }>(c.q, "select co.what from pledge p join collateral co on co.id = p.collateral where p.loan = $1 and co.released is null order by co.id", [l.id])).map((x) => x.what);
  await write(c, async ({ lang }) => ({ customer: l.customer, about: l.id, kind: "line-opening", title: P(lang, "What your overdraft line costs", "Lo que cuesta su línea de sobregiro"), body: [P(lang, DRAFT, DRAFT_ES),
    P(lang, `To ${b.name}. From ${bank(c, lang)}. Line ${l.id}, limit ${money(t.limit)}. Read this before you use the line.`, `Para ${b.name}. De ${bank(c, lang)}. Línea ${l.id}, límite ${money(t.limit)}. Lea esto antes de usar la línea.`),
    [P(lang, "INTEREST RATE AND INTEREST CHARGES", "TASA DE INTERÉS Y CARGOS POR INTERÉS"),
      i ? P(lang, `Annual Percentage Rate (APR) for Advances: ${percent(t.rate)}. This APR will vary with the market, based on the index "${i.name}".`, `Tasa de Porcentaje Anual (APR) para Adelantos: ${percent(t.rate)}. Esta APR cambia con el mercado, según el índice "${i.name}".`)
        : P(lang, `Annual Percentage Rate (APR) for Advances: ${percent(t.rate)}.`, `Tasa de Porcentaje Anual (APR) para Adelantos: ${percent(t.rate)}.`),
      P(lang, "Paying Interest: There is no time without interest. Interest starts on the day money is taken.", "Cómo se paga el interés: No hay un período sin interés. El interés empieza el día en que se toma el dinero."),
      P(lang, "FEES", "CARGOS"),
      P(lang, "Annual Fee and other fees to have the line: None. Fee to open the line: None.", "Cargo anual y otros cargos por tener la línea: Ninguno. Cargo por abrir la línea: Ninguno."),
      P(lang, "Minimum Interest Charge and fixed finance charge: None. Transaction Fees: None. Cash Advance Fee: None. Balance Transfer Fee: None.", "Cargo mínimo por interés y cargo financiero fijo: Ninguno. Cargos por transacción: Ninguno. Cargo por adelanto en efectivo: Ninguno. Cargo por traspasar un saldo: Ninguno."),
      P(lang, `Penalty Fees: Late Payment: ${money(t.lateFee)}. Over-the-Credit Limit: None. Returned Payment: None.`, `Cargos de penalidad: Pago atrasado: ${money(t.lateFee)}. Pasar el límite de crédito: Ninguno. Pago devuelto: Ninguno.`),
      P(lang, "Required insurance or debt protection: None.", "Seguro o protección de deuda obligatorios: Ninguno."),
    ].join("\n"),
    P(lang, "How we calculate your balance: we use the method called daily balance. It is explained below. Your right to dispute transactions is explained in this paper.", "Cómo calculamos su saldo: usamos el método llamado saldo diario. Se explica abajo. Su derecho a disputar transacciones se explica en este papel."),
    P(lang, `Daily balance: each day we take the money in use at the end of that day and count one day of interest on it, at a periodic rate of ${daily}% a day, which is ${percent(t.rate)} a year (Annual Percentage Rate) divided by 365. This rate applies to every amount and to every way of taking money. The late fee is charged when a payment is more than ${t.graceDays} days late.`, `Saldo diario: cada día tomamos el dinero en uso al final del día y contamos un día de interés, con una tasa periódica de ${daily}% por día, que es ${percent(t.rate)} al año (Tasa de Porcentaje Anual) dividido entre 365. Esta tasa vale para cualquier cantidad y para cualquier forma de tomar dinero. El cargo por atraso se cobra cuando un pago tiene más de ${t.graceDays} días de atraso.`),
    i ? P(lang, `The APR may go up. It is the index "${i.name}" (${i.source}) plus a margin of ${l.margin ?? "0"} points. It changes when the index changes, at most once a month, on the first of the month. ${l.max_rate ? `It is never above ${l.max_rate}%.` : "There is no limit on one change, only the limits that the law sets."} A higher rate means more interest and a larger smallest payment.`,
        `La APR puede subir. Es el índice "${i.name}" (${i.source}) más un margen de ${l.margin ?? "0"} puntos. Cambia cuando cambia el índice, como máximo una vez al mes, el primer día del mes. ${l.max_rate ? `Nunca pasa de ${l.max_rate}%.` : "No hay límite para un solo cambio, solo los límites que pone la ley."} Una tasa más alta significa más interés y un pago mínimo mayor.`)
      : P(lang, `This rate does not follow a public index. It stays until we change it; no special event is needed for a change. We may raise it only after a written notice at least 45 days before the new rate starts. A lower rate can start at once. A new rate applies to all money in use from the day it starts, and the old rate to the days before. A higher rate means more interest and a larger smallest payment.`,
        `Esta tasa no sigue un índice público. Sigue hasta que la cambiemos; no hace falta un suceso especial para cambiarla. Podemos subirla solo después de un aviso escrito por lo menos 45 días antes de que empiece la tasa nueva. Una tasa más baja puede empezar enseguida. La tasa nueva vale para todo el dinero en uso desde el día en que empieza, y la anterior para los días de antes. Una tasa más alta significa más interés y un pago mínimo mayor.`),
    payments(l, lang),
    pledged.length ? P(lang, `We have a claim (security interest) on: ${pledged.join("; ")}.`, `Tenemos un gravamen (derecho de garantía) sobre: ${pledged.join("; ")}.`) : P(lang, "Nothing is pledged to this line.", "Nada está dado en garantía para esta línea."),
    P(lang, `YOUR BILLING RIGHTS: KEEP THIS PAPER. If you think there is an error on your statement, write to us at ${bank(c, lang)}. Give your name and line number, the amount, and what you believe is wrong and why. Write within 60 days after the error appeared on your statement, and at least 3 business days before an automatic payment if you want to stop payment of that amount. A telephone call does not keep your rights.`,
      `SUS DERECHOS DE FACTURACIÓN: GUARDE ESTE PAPEL. Si cree que hay un error en su estado de cuenta, escríbanos a ${bank(c, lang)}. Dé su nombre y número de línea, la cantidad, y qué cree que está mal y por qué. Escriba dentro de 60 días después de que el error apareció en su estado, y por lo menos 3 días hábiles antes de un pago automático si quiere detener el pago de esa cantidad. Una llamada no conserva sus derechos.`),
    P(lang, "Within 30 days of getting your letter we tell you that we got it. Within 90 days we correct the error or explain why we believe the bill is right. While we look, we cannot try to collect the amount in question or report you as late on it, though interest may continue on it and it may count against your limit; you pay the rest of your balance. If we made a mistake, you pay neither that amount nor interest or fees on it. If we did not, you pay it with its interest and fees, and we tell you the amount and the day it is due.",
      "Dentro de 30 días de recibir su carta le decimos que la recibimos. Dentro de 90 días corregimos el error o explicamos por qué creemos que la factura está bien. Mientras revisamos, no podemos tratar de cobrar la cantidad en disputa ni informar que usted está atrasado con ella, aunque el interés puede seguir sobre ella y puede contar contra su límite; usted paga el resto de su saldo. Si nos equivocamos, usted no paga esa cantidad ni su interés ni sus cargos. Si no, usted la paga con su interés y sus cargos, y le decimos la cantidad y el día en que vence."),
    P(lang, "If you still disagree after our explanation, write to us within 10 days that you refuse to pay. Then we cannot report you as late without also reporting that you question the bill; we tell you to whom we reported, and we tell them when the matter is settled. If we do not follow these rules, you do not have to pay the first $50 of the amount in question, even if the bill is right.",
      "Si después de nuestra explicación sigue sin estar de acuerdo, escríbanos dentro de 10 días que se niega a pagar. Entonces no podemos informar que está atrasado sin informar también que usted disputa la factura; le decimos a quién informamos y les avisamos cuando el asunto se resuelva. Si no seguimos estas reglas, no tiene que pagar los primeros $50 de la cantidad en disputa, aunque la factura esté bien."),
  ] }), lang);
}

/** The agreement of a line that has no home equity papers: an overdraft line of a person, and every business or organization line. */
async function plainAgreement(c: Ctx, l: LineRow): Promise<void> {
  const b = await borrower(c, l.customer), lang = await langOf(c.q, l.customer), t = l.terms;
  const others = await many<{ name: string; role: string }>(c.q, "select c.name, p.role from app_party p join customer c on c.id = p.customer where p.loan = $1 order by c.name", [l.id]);
  const names = [b.name, ...others.filter((o) => o.role === "co").map((o) => o.name)];
  const i = l.idx ? (await one<{ name: string }>(c.q, "select name from rate_index where id = $1", [l.idx]))! : null;
  const pledged = (await many<{ what: string }>(c.q, "select co.what from pledge p join collateral co on co.id = p.collateral where p.loan = $1 and co.released is null order by co.id", [l.id])).map((x) => x.what);
  await write(c, ({ lang }) => ({ customer: l.customer, about: l.id, kind: "line-agreement", title: P(lang, "Credit line agreement to sign", "Contrato de línea de crédito para firmar"), body: [P(lang, DRAFT, DRAFT_ES),
    P(lang, `CREDIT LINE AGREEMENT. Line ${l.id}. ${names.join(" and ")} may take up to ${money(t.limit)} from ${bank(c, lang)} and ${names.length > 1 ? "promise" : "promises"} to pay it back with interest.`, `CONTRATO DE LÍNEA DE CRÉDITO. Línea ${l.id}. ${names.join(" y ")}: se puede tomar hasta ${money(t.limit)} de ${bank(c, lang)}, y ${names.length > 1 ? "prometen" : "promete"} devolverlo con interés.`),
    i ? P(lang, `The rate is ${percent(t.rate)} a year today. It follows the index "${i.name}" plus a margin of ${l.margin ?? "0"} points, and can change on the first of each month.`, `La tasa hoy es ${percent(t.rate)} al año. Sigue el índice "${i.name}" más un margen de ${l.margin ?? "0"} puntos, y puede cambiar el primer día de cada mes.`)
      : consumerOverdraft(l) ? P(lang, `The rate is ${percent(t.rate)} a year. We may change it. A higher rate starts only 45 days or more after a written notice.`, `La tasa es ${percent(t.rate)} al año. Podemos cambiarla. Una tasa más alta empieza solo 45 días o más después de un aviso escrito.`)
        : P(lang, `The rate is ${percent(t.rate)} a year. We may change it.`, `La tasa es ${percent(t.rate)} al año. Podemos cambiarla.`),
    payments(l, lang),
    P(lang, `A payment more than ${t.graceDays} days late has a fee of ${money(t.lateFee)}. We may stop new borrowing or lower the limit after our own review of the line, also when no payment is late; we tell you in writing. If payments are not made, we may also ask for all that is owed and use what protects the line, as the law allows.`, `Un pago con más de ${t.graceDays} días de atraso tiene un cargo de ${money(t.lateFee)}. Podemos no dar más dinero o bajar el límite después de nuestra propia revisión de la línea, también cuando no hay pagos atrasados; se lo decimos por escrito. Si no se hacen los pagos, también podemos pedir todo lo que se debe y usar lo que protege la línea, como lo permite la ley.`),
    ...(pledged.length ? [P(lang, `Protected by: ${pledged.join("; ")}.`, `Protegida por: ${pledged.join("; ")}.`)] : []),
    ...(consumerOverdraft(l) ? [P(lang, "The paper with the costs of this line is part of this agreement.", "El papel con los costos de esta línea es parte de este contrato.")] : [P(lang, "This is credit for a business or an organization. Federal Truth in Lending rules do not cover it (12 CFR 1026.3(a)).", "Este es un crédito para un negocio o una organización. Las reglas federales de Truth in Lending no lo cubren (12 CFR 1026.3(a)).")]),
    ...signLines(lang, names, others.filter((o) => o.role === "guarantor").map((o) => o.name)),
  ] }), lang);
}

/** A higher limit than the one that was signed for needs a signed paper of its own. */
export async function limitPaper(c: Ctx, l: LineRow, was: Cents, limit: Cents): Promise<void> {
  const b = await borrower(c, l.customer), lang = await langOf(c.q, l.customer);
  const others = await many<{ name: string; role: string }>(c.q, "select c.name, p.role from app_party p join customer c on c.id = p.customer where p.loan = $1 order by c.name", [l.id]);
  const names = [b.name, ...others.filter((o) => o.role === "co").map((o) => o.name)];
  await write(c, ({ lang }) => ({ customer: l.customer, about: l.id, kind: "line-agreement", title: P(lang, "Change of your credit line agreement to sign", "Cambio de su contrato de línea de crédito para firmar"), body: [P(lang, DRAFT, DRAFT_ES),
    P(lang, `CHANGE OF THE CREDIT LINE AGREEMENT. Line ${l.id}. The limit goes up from ${money(was)} to ${money(limit)}. ${names.join(" and ")} may take up to ${money(limit)} from ${bank(c, lang)} and ${names.length > 1 ? "promise" : "promises"} to pay it back with interest.`, `CAMBIO DEL CONTRATO DE LÍNEA DE CRÉDITO. Línea ${l.id}. El límite sube de ${money(was)} a ${money(limit)}. ${names.join(" y ")}: se puede tomar hasta ${money(limit)} de ${bank(c, lang)}, y ${names.length > 1 ? "prometen" : "promete"} devolverlo con interés.`),
    P(lang, `Nothing above ${money(was)} can be taken until everyone here signed this change. All other terms of the agreement and of the paper with the costs stay as they are.`, `No se puede tomar nada por encima de ${money(was)} hasta que todos los de aquí firmen este cambio. Las demás condiciones del contrato y del papel con los costos no cambian.`),
    ...signLines(lang, names, others.filter((o) => o.role === "guarantor").map((o) => o.name)),
  ] }), lang);
}

/** At the yes: what a person must be told before the first draw (12 CFR 1026.6) and, for every line, the agreement to sign. */
export async function openingPapers(c: Ctx, l: LineRow): Promise<void> {
  if (!consumerHome(l)) {
    if (consumerOverdraft(l)) { await overdraftPaper(c, l); await addTask(c, { area: "origination", text: "Give the paper with the costs of the overdraft line", who: "lender", page: "lines", about: `line-opening-${l.id}` }); }
    await plainAgreement(c, l);
    await addTask(c, { area: "origination", text: "Give the credit line agreement to sign", who: "lender", page: "lines", about: `line-agreement-${l.id}` });
    return;
  }
  const b = await borrower(c, l.customer), lang = await langOf(c.q, l.customer);
  const others = await many<{ name: string; role: string }>(c.q, "select c.name, p.role from app_party p join customer c on c.id = p.customer where p.loan = $1 order by c.name", [l.id]);
  const daily = (Number(l.terms.rate) / 365).toFixed(5);
  await write(c, async ({ lang }) => ({ customer: l.customer, about: l.id, kind: "line-opening", title: P(lang, "What your home equity line costs", "Lo que cuesta su línea de crédito sobre la casa"), body: [P(lang, DRAFT, DRAFT_ES),
    P(lang, `To ${b.name}. From ${bank(c, lang)}. Line ${l.id}, limit ${money(l.terms.limit)}.`, `Para ${b.name}. De ${bank(c, lang)}. Línea ${l.id}, límite ${money(l.terms.limit)}.`),
    P(lang, `Interest runs from the day money is taken. There is no time without interest. A day's periodic rate is ${daily}%, which is ${percent(l.terms.rate)} a year (Annual Percentage Rate) divided by 365. It applies to any balance. Each day we take the money in use at the end of that day and count one day of interest on it. No other finance charge.`, `El interés corre desde el día en que se toma el dinero. No hay un período sin interés. La tasa de un día es ${daily}%, que es ${percent(l.terms.rate)} al año (Tasa de Porcentaje Anual) dividido entre 365. Vale para cualquier saldo. Cada día tomamos el dinero en uso al final del día y contamos un día de interés. No hay otro cargo financiero.`),
    ...(await variable(c, l, lang)), payments(l, lang), fees(l, lang), risk(lang), `${actions(lang)}\n${reasons(lang)}`,
    P(lang, "Your billing rights: if a statement is wrong, write to us within 60 days of the first statement with the error. We answer within 30 days and settle it within two billing periods, at most 90 days. While we look, you need not pay the amount you dispute, and we may not report it as late.", "Sus derechos de facturación: si un estado está mal, escríbanos dentro de 60 días del primer estado con el error. Contestamos dentro de 30 días y lo resolvemos dentro de dos períodos de facturación, como máximo 90 días. Mientras revisamos, no tiene que pagar la cantidad que disputa y no podemos informarla como atrasada."),
  ] }), lang);
  const names = [b.name, ...others.filter((o) => o.role === "co").map((o) => o.name)];
  await write(c, async ({ lang }) => ({ customer: l.customer, about: l.id, kind: "line-agreement", title: P(lang, "Home equity line agreement to sign", "Contrato de la línea de crédito sobre la casa para firmar"), body: [P(lang, DRAFT, DRAFT_ES),
    P(lang, `HOME EQUITY LINE AGREEMENT. Line ${l.id}. ${names.join(" and ")} may take up to ${money(l.terms.limit)} from ${bank(c, lang)} and ${names.length > 1 ? "promise" : "promises"} to pay it back with interest.`, `CONTRATO DE LÍNEA DE CRÉDITO SOBRE LA CASA. Línea ${l.id}. ${names.join(" y ")}: se puede tomar hasta ${money(l.terms.limit)} de ${bank(c, lang)}, y ${names.length > 1 ? "prometen" : "promete"} devolverlo con interés.`),
    payments(l, lang), ...(await variable(c, l, lang)), P(lang, "The house on file protects this line. You keep it insured. In a flood zone it needs flood insurance.", "La casa registrada protege esta línea. Usted la mantiene asegurada. En una zona de inundación necesita seguro contra inundaciones."),
    `${actions(lang)}\n${reasons(lang)}`,
    ...signLines(lang, names, others.filter((o) => o.role === "guarantor").map((o) => o.name)),
  ] }), lang);
  for (const [kind, text] of [["line-opening", "Give the paper with the costs of the home line"], ["line-agreement", "Give the home line agreement to sign"]] as const) await addTask(c, { area: "origination", text, who: "lender", page: "lines", about: `${kind}-${l.id}` });
}

export interface Right { line: string; n: number; what: "open" | "house" | "raise"; day: Day; limit_from: Cents | null; collateral: number | null; canceled: Day | null }
export const rightsOf = (c: Ctx, line: string): Promise<Right[]> => many<Right>(c.q, "select * from line_right where line = $1 and canceled is null order by n", [line]);
/** Everyone who gets the notice of the right to cancel: the borrower and each owner of a home that protects the line (12 CFR 1026.15(a)(1), (b)). */
export async function homeOwners(c: Ctx, l: LineRow): Promise<string[]> {
  const more = await many<{ owner: string }>(c.q, "select distinct co.owner from pledge p join collateral co on co.id = p.collateral where p.loan = $1 and co.kind in ('house','land') and co.released is null order by 1", [l.id]);
  return [...new Set([l.customer, ...more.map((x) => x.owner)])];
}

/** One new right to cancel (the line, a new claim on a home, or a higher limit), with two copies of the notice for each owner (12 CFR 1026.15(b)). */
export async function startRight(c: Ctx, l: LineRow, what: Right["what"], more: { limit?: Cents; limitFrom?: Cents; collateral?: number } = {}): Promise<void> {
  if (!consumerHome(l)) return;
  const n = (await one<{ n: number }>(c.q, "select coalesce(max(n), 0)::int + 1 n from line_right where line = $1", [l.id]))!.n;
  await c.q.query("insert into line_right (line, n, what, day, limit_from, collateral) values ($1,$2,$3,$4,$5,$6)", [l.id, n, what, c.day, more.limitFrom ?? null, more.collateral ?? null]);
  const days = await rule(c, "line-cancel-days"), until = specificDays(c.day, days);
  for (const who of await homeOwners(c, l)) {
    const b = await borrower(c, who), lang = await langOf(c.q, who);
    for (const copy of [1, 2]) {
      const letter = await write(c, ({ lang }) => ({ customer: who, about: l.id, kind: "right-to-cancel", title: P(lang, `Your right to cancel (copy ${copy} of 2)`, `Su derecho a cancelar (copia ${copy} de 2)`), body: [P(lang, DRAFT, DRAFT_ES),
        P(lang, `NOTICE OF YOUR RIGHT TO CANCEL. ${bank(c, lang)} to ${b.name}.`, `AVISO DE SU DERECHO A CANCELAR. ${bank(c, lang)} para ${b.name}.`),
        what === "open" ? P(lang, `Home equity line ${l.id} is being opened. It puts a claim on a home that you own or that protects your debt. You may cancel it at no cost to you.`, `Se está abriendo la línea de crédito sobre la casa ${l.id}. Pone un gravamen sobre una casa que es suya o que protege su deuda. Usted puede cancelarla sin costo.`)
          : what === "house" ? P(lang, `A new claim on a home is being added to home equity line ${l.id}. You may cancel the new claim at no cost to you.`, `Se está agregando un nuevo gravamen sobre una casa a la línea de crédito ${l.id}. Usted puede cancelar el gravamen nuevo sin costo.`)
            : P(lang, `The limit of home equity line ${l.id} is going up to ${money(more.limit!)}. You may cancel the higher limit at no cost to you. The old limit stays.`, `El límite de la línea de crédito sobre la casa ${l.id} sube a ${money(more.limit!)}. Usted puede cancelar el límite más alto sin costo. El límite anterior sigue.`),
        P(lang, `You may cancel until midnight of business day ${days} after the latest of: the day this happens, the day each owner gets this notice, and the day the paper with the costs is received. If all of that is today, it is midnight of ${until}. If something comes later, count from that day. A business day here is any day but Sundays and federal holidays. The cancellation of one owner cancels it for everyone.`, `Puede cancelar hasta la medianoche del día hábil número ${days} después del último de estos días: el día en que esto pasa, el día en que cada dueño recibe este aviso y el día en que se recibe el papel con los costos. Si todo es hoy, es la medianoche del ${until}. Si algo llega más tarde, cuente desde ese día. Aquí un día hábil es cualquier día menos los domingos y los días festivos federales. La cancelación de un dueño la cancela para todos.`),
        P(lang, `To cancel, tell us in writing at ${bank(c, lang)}. If you cancel, the claim on the home ends for what you cancel, you owe no charge for it, and we give back within 20 days any money or property you gave us for it.`, `Para cancelar, avísenos por escrito en ${bank(c, lang)}. Si cancela, el gravamen sobre la casa termina para lo que cancela, usted no debe ningún cargo por ello y le devolvemos dentro de 20 días cualquier dinero o bien que nos haya dado por ello.`),
        P(lang, "I CANCEL.  Signature: ______________  Date: ________", "CANCELO.  Firma: ______________  Fecha: ________"),
      ] }), lang);
      await c.q.query("insert into line_right_notice (letter, line, n) values ($1,$2,$3)", [letter, l.id, n]);
    }
  }
  await addTask(c, { area: "origination", text: "Give the notices of the right to cancel a home line", who: "lender", page: "lines", about: `right-to-cancel-${l.id}` });
}

interface Sent { day: Day; sent: Day | null; way: string | null; name: string }
/** The day a paper reached the borrower: by mail three days later (12 CFR 1026.19(f)(1)(iii)). */
const got = (x: Sent): Day => (x.way === "mail" ? specificDays(x.sent!, 3) : x.sent!);
/** The last day on which this right may still be used: three business days after the latest of the event, each owner's notices and the paper with the costs. */
export async function lastDayOf(c: Ctx, l: LineRow, r: Right): Promise<Day> {
  const costs = await one<Sent>(c.q, "select l.day, l.sent, l.way, '' name from letter l where l.about = $1 and l.kind = 'line-opening' and l.sent is not null order by l.id limit 1", [l.id]);
  if (!costs) throw new RuleError("Give the borrower the paper with the costs of the line first.");
  const notices = await many<Sent>(c.q, "select l.day, l.sent, l.way, k.name from line_right_notice n join letter l on l.id = n.letter join customer k on k.id = l.customer where n.line = $1 and n.n = $2 order by l.id", [l.id, r.n]);
  const waits = notices.find((x) => !x.sent);
  if (waits || !notices.length) throw new RuleError(`Give ${waits?.name ?? l.borrower} the notice of the right to cancel first.`);
  const start = [r.day, got(costs), ...notices.map(got)].sort().at(-1)!;
  return specificDays(start, await rule(c, "line-cancel-days"));
}

export const houseOnFile = async (c: Ctx, line: string): Promise<boolean> => !!(await one(c.q, "select 1 from pledge p join collateral co on co.id = p.collateral where p.loan = $1 and co.kind in ('house','land') and co.released is null", [line]));

/** An insider's line that needed the board needs a board yes that is not older than 14 months (12 CFR 215.4(b)(3)). Credit unions have another rule. */
async function insiderYesIsFresh(c: Ctx, l: LineRow): Promise<void> {
  if (c.bank.cfg.kind === "cu") return;
  const from = await insiderBoardFrom(c), limit = l.state?.limit ?? l.terms.limit;
  for (const who of await insidersOn(c, l.customer, l.id)) {
    if ((await insiderOwes(c, who, l.id)) + limit <= from) continue;
    const months = await rule(c, "insider-line-months");
    if (!(await boardSaidYes(c, l.id, addMonths(c.day, -months)))) throw new RuleError(`The board's yes for this insider's line is older than ${months} months. The board must say yes again before money goes out (12 CFR 215.4(b)(3)).`);
    return;
  }
}

/** No new debt in the name of a person who died. A living co-borrower does not keep the line open: the program has no step that moves a line to them. */
export async function notAfterDeath(c: Ctx, l: LineRow): Promise<void> {
  const who = [l.customer, ...(await many<{ customer: string }>(c.q, "select customer from app_party where loan = $1 and role = 'co'", [l.id])).map((p) => p.customer)];
  for (const x of who) if (await isDead(c.q, x)) throw new RuleError("A person on this line has died. No more money can go out. Settle the line with the estate, or close it and ask for a new one.");
}
/**
 * May money go out on this line now? Every way to money asks this: a draw at the window, the overdraft link for checks, cards and payments, and more room on the line.
 * Every line needs its signed agreement. A home line needs the house, and a person's home line also the end of every time to cancel. Every building that protects a line needs its flood rules.
 */
export async function mayDraw(c: Ctx, l: LineRow, amount: Cents): Promise<void> {
  await notAfterDeath(c, l);
  const f = await fileOf(c.q, l.id);
  if (!consumerHome(l) && !f?.signed) throw new RuleError("The agreement of this credit line is not signed yet. Record the signing first.");
  if (l.kind === "home") {
    if (!(await houseOnFile(c, l.id))) throw new RuleError("A home equity line needs the house on file that protects it. Add it to the line first.");
    if (consumerHome(l)) {
      if (!f?.signed) throw new RuleError("The agreement of this home line is not signed yet. Record the signing first.");
      for (const r of await rightsOf(c, l.id)) {
        if (r.what === "raise" && (l.state?.principal ?? 0) + amount <= r.limit_from!) continue;
        const last = await lastDayOf(c, l, r);
        if (c.day > last) continue;
        if (r.what === "raise") throw new RuleError(`The borrower may still cancel the higher limit until the end of ${last}. Until then nothing above ${money(r.limit_from!)} can go out.`);
        throw new RuleError(`The borrower may still cancel ${r.what === "house" ? "the new claim on the home " : ""}until the end of ${last}. No money can go out before that.`);
      }
    }
  }
  if (f?.signed_limit != null && (l.state?.principal ?? 0) + amount > f.signed_limit) throw new RuleError(`The limit was raised, and the change is not signed yet. Until it is, nothing above ${money(f.signed_limit)} can go out.`);
  await floodReady(c, l.id);
  await insiderYesIsFresh(c, l);
}

/** A claim on a thing that the borrower canceled ends at once; the thing is released when it protects nothing else. */
export async function dropClaim(c: Ctx, collateral: number, line: string): Promise<void> {
  await c.q.query("delete from pledge where collateral = $1 and loan = $2", [collateral, line]);
  if (await one(c.q, "select 1 from pledge where collateral = $1", [collateral])) return;
  await c.q.query("update collateral set released = $2 where id = $1", [collateral, c.day]);
  for (const about of [`rel-${collateral}`, `ins-${collateral}`, `claim-${collateral}`, `flood-${collateral}`]) await finishTask(c, "origination", about);
}
