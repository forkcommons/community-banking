// The papers and the waiting times of a credit line: the application, the opening of a home equity line and the tests before money goes out.
import { add, addDays, RuleError, usd as money } from "@cb/engine";
import type { Cents, Day } from "@cb/engine";
import { many, one } from "../../db.ts";
import type { Ctx } from "../../ledger.ts";
import { addTask } from "../../shared.ts";
import { langOf, write } from "../letters/core.ts";
import type { Lang } from "../letters/core.ts";
import { borrower, fileOf, floodReady, rule } from "../origination/core.ts";
import type { Application } from "../origination/core.ts";
import { scoreOf, specificDays } from "../origination/math.ts";
import { HOME_REASONS, HOME_REASONS_ES } from "./lines.ts";
import type { LineRow } from "./lines.ts";

/** A home equity line of a person is consumer credit on a home: 12 CFR 1026.6, 1026.15 and 1026.40 are about it. */
export const consumerHome = (l: LineRow): boolean => l.kind === "home" && l.person;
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

/** How the smallest payment is worked out, and how long $10,000 takes when only that is paid (12 CFR 1026.40(d)(5)). */
function example(l: LineRow): { first: Cents; months: number; left: Cents } {
  const t = l.terms, last = lineMonths(l);
  let owed: Cents = 1_000_000, first: Cents = 0, months = 0;
  while (owed > 0 && months < last) {
    const interest = Math.round((owed * Number(t.rate)) / 1200);
    const pay = Math.min(owed + interest, Math.max(t.minAmount, interest + Math.ceil((owed * Number(t.minPercent)) / 100)));
    if (!months) first = pay;
    owed = add([owed, interest, -pay]); months++;
  }
  return { first, months, left: owed };
}
function payments(l: LineRow, lang: Lang): string {
  const t = l.terms, x = example(l);
  return P(lang, `You can take money until ${t.drawUntil}. Everything must be paid by ${t.ends}. A bill is made on the first of each month and is due on day ${t.dueDay}. The smallest payment is the interest and fees of the month plus ${t.minPercent}% of the money in use, and at least ${money(t.minAmount)}. Example: with ${money(1_000_000)} in use at ${Number(t.rate).toFixed(2)}% and no more money taken, the first smallest payment is ${money(x.first)}, and paying only the smallest payment takes ${x.months} months.${x.left > 0 ? ` At the end ${money(x.left)} is still owed and must be paid at once (a balloon payment).` : ""}`,
    `Puede tomar dinero hasta el ${t.drawUntil}. Todo debe estar pagado el ${t.ends}. La factura se hace el primer día de cada mes y vence el día ${t.dueDay}. El pago mínimo es el interés y los cargos del mes más ${t.minPercent}% del dinero en uso, y por lo menos ${money(t.minAmount)}. Ejemplo: con ${money(1_000_000)} en uso al ${Number(t.rate).toFixed(2)}% y sin tomar más dinero, el primer pago mínimo es ${money(x.first)}, y pagando solo el mínimo tarda ${x.months} meses.${x.left > 0 ? ` Al final todavía se deben ${money(x.left)} que hay que pagar de una vez (un pago global).` : ""}`);
}
const variable = (l: LineRow, lang: Lang): string => P(lang,
  `The Annual Percentage Rate can change on the first of each month. It is a public rate plus a margin of ${l.margin ?? "0"} points. Today it is ${Number(l.terms.rate).toFixed(2)}%. It is never above ${l.max_rate}%. A higher rate makes the interest and the smallest payment larger. The rate does not include costs other than interest.`,
  `La Tasa de Porcentaje Anual (APR) puede cambiar el primer día de cada mes. Es una tasa pública más un margen de ${l.margin ?? "0"} puntos. Hoy es ${Number(l.terms.rate).toFixed(2)}%. Nunca pasa de ${l.max_rate}%. Una tasa más alta hace mayores el interés y el pago mínimo. La tasa no incluye costos distintos del interés.`);
const fees = (l: LineRow, lang: Lang): string => P(lang,
  `Fees of the lender: ${money(l.terms.lateFee)} if a payment is more than ${l.terms.graceDays} days late. No fee to open or keep the line. Fees of other people to open it: none in this practice. There is no smallest amount that you must take and no limit on the number of times that you take money. Your payments always cover the interest, so the debt cannot grow by itself (no negative amortization). Ask a tax adviser whether the interest can be deducted from your taxes.`,
  `Cargos del prestamista: ${money(l.terms.lateFee)} si un pago tiene más de ${l.terms.graceDays} días de atraso. No cuesta nada abrir ni mantener la línea. Cargos de otras personas para abrirla: ninguno en esta práctica. No hay una cantidad mínima que deba tomar ni un límite de veces. Sus pagos siempre cubren el interés, así que la deuda no puede crecer sola (no hay amortización negativa). Pregunte a un asesor de impuestos si el interés se puede deducir.`);
const risk = (lang: Lang): string => P(lang, "We will take a claim on your home. If you do not pay, you can lose your home.", "Tomaremos un gravamen sobre su casa. Si usted no paga, puede perder su casa.");
const actions = (lang: Lang): string => P(lang, "We may end the line and ask for all of the money at once, stop new borrowing, or lower the limit, only for these reasons:", "Podemos terminar la línea y pedir todo el dinero de una vez, no dar más dinero o bajar el límite, solo por estas razones:");

/** The papers that go with an application for a home equity line (12 CFR 1026.40(b) and (d)). */
export async function applicationPaper(c: Ctx, l: LineRow): Promise<void> {
  if (!consumerHome(l)) return;
  const b = await borrower(c, l.customer), lang = await langOf(c.q, l.customer);
  await write(c, ({ lang }) => ({ customer: l.customer, about: l.id, kind: "line-application", title: P(lang, "Facts about our home equity line, to keep", "Datos de nuestra línea de crédito sobre la casa, para guardar"), body: [P(lang, DRAFT, DRAFT_ES),
    P(lang, `To ${b.name}. From ${bank(c, lang)}. Application ${l.id}. Keep a copy of this paper.`, `Para ${b.name}. De ${bank(c, lang)}. Solicitud ${l.id}. Guarde una copia de este papel.`),
    P(lang, "These terms can change before the line opens. If a term other than the public rate changes and you do not open the line, you get back any fee you paid.", "Estas condiciones pueden cambiar antes de abrir la línea. Si cambia una condición que no sea la tasa pública y usted no abre la línea, se le devuelve cualquier cargo que pagó."),
    risk(lang), `${actions(lang)}\n${reasons(lang)}`, payments(l, lang), variable(l, lang), fees(l, lang),
    P(lang, "The federal booklet about home equity lines comes with this paper. This practice does not copy it.", "El folleto federal sobre las líneas de crédito sobre la casa acompaña este papel. Esta práctica no lo copia."),
  ] }), lang);
  await addTask(c, { area: "origination", text: "Give the home line application papers", due: c.day, who: "lender", page: "lines", about: `line-application-${l.id}` });
}

/** At the yes: what a person must be told before the first draw (12 CFR 1026.6(a)) and the agreement to sign. */
export async function openingPapers(c: Ctx, l: LineRow): Promise<void> {
  if (!consumerHome(l)) return;
  const b = await borrower(c, l.customer), lang = await langOf(c.q, l.customer);
  const others = await many<{ name: string; role: string }>(c.q, "select c.name, p.role from app_party p join customer c on c.id = p.customer where p.loan = $1 order by c.name", [l.id]);
  const daily = (Number(l.terms.rate) / 365).toFixed(5);
  await write(c, ({ lang }) => ({ customer: l.customer, about: l.id, kind: "line-opening", title: P(lang, "What your home equity line costs", "Lo que cuesta su línea de crédito sobre la casa"), body: [P(lang, DRAFT, DRAFT_ES),
    P(lang, `To ${b.name}. From ${bank(c, lang)}. Line ${l.id}, limit ${money(l.terms.limit)}.`, `Para ${b.name}. De ${bank(c, lang)}. Línea ${l.id}, límite ${money(l.terms.limit)}.`),
    P(lang, `Interest runs from the day money is taken. There is no time without interest. A day's periodic rate is ${daily}%, which is ${Number(l.terms.rate).toFixed(2)}% a year (Annual Percentage Rate) divided by 365. It applies to any balance. Each day we take the money in use at the end of that day and count one day of interest on it. No other finance charge.`, `El interés corre desde el día en que se toma el dinero. No hay un período sin interés. La tasa de un día es ${daily}%, que es ${Number(l.terms.rate).toFixed(2)}% al año (Tasa de Porcentaje Anual) dividido entre 365. Vale para cualquier saldo. Cada día tomamos el dinero en uso al final del día y contamos un día de interés. No hay otro cargo financiero.`),
    variable(l, lang), payments(l, lang), fees(l, lang), risk(lang), `${actions(lang)}\n${reasons(lang)}`,
    P(lang, "Your billing rights: if a statement is wrong, write to us within 60 days of the first statement with the error. We answer within 30 days and settle it within two billing periods, at most 90 days. While we look, you need not pay the amount you dispute, and we may not report it as late.", "Sus derechos de facturación: si un estado está mal, escríbanos dentro de 60 días del primer estado con el error. Contestamos dentro de 30 días y lo resolvemos dentro de dos períodos de facturación, como máximo 90 días. Mientras revisamos, no tiene que pagar la cantidad que disputa y no podemos informarla como atrasada."),
  ] }), lang);
  await write(c, ({ lang }) => ({ customer: l.customer, about: l.id, kind: "line-agreement", title: P(lang, "Home equity line agreement to sign", "Contrato de la línea de crédito sobre la casa para firmar"), body: [P(lang, DRAFT, DRAFT_ES),
    P(lang, `HOME EQUITY LINE AGREEMENT. Line ${l.id}. ${[b.name, ...others.filter((o) => o.role === "co").map((o) => o.name)].join(" and ")} may take up to ${money(l.terms.limit)} from ${bank(c, lang)} and promise to pay it back with interest.`, `CONTRATO DE LÍNEA DE CRÉDITO SOBRE LA CASA. Línea ${l.id}. ${[b.name, ...others.filter((o) => o.role === "co").map((o) => o.name)].join(" y ")} pueden tomar hasta ${money(l.terms.limit)} de ${bank(c, lang)} y prometen devolverlo con interés.`),
    payments(l, lang), variable(l, lang), P(lang, "The house on file protects this line. You keep it insured. In a flood zone it needs flood insurance.", "La casa registrada protege esta línea. Usted la mantiene asegurada. En una zona de inundación necesita seguro contra inundaciones."),
    ...others.filter((o) => o.role === "guarantor").map((o) => P(lang, `Guarantee: ${o.name} promises to pay if the borrower does not. Signature: ______________`, `Garantía: ${o.name} promete pagar si el deudor no paga. Firma: ______________`)),
    P(lang, "Borrower: ______________  Date: ________", "Deudor: ______________  Fecha: ________"),
  ] }), lang);
  for (const [kind, text] of [["line-opening", "Give the paper with the costs of the home line"], ["line-agreement", "Give the home line agreement to sign"]] as const) await addTask(c, { area: "origination", text, who: "lender", page: "lines", about: `${kind}-${l.id}` });
}

/** The notice of the right to cancel a home equity line, or a higher limit of one (12 CFR 1026.15(b)). `from` is the day the time starts. */
export async function cancelPaper(c: Ctx, l: LineRow, what: "open" | "raise", limit: Cents): Promise<void> {
  if (!consumerHome(l)) return;
  const b = await borrower(c, l.customer), lang = await langOf(c.q, l.customer), days = await rule(c, "line-cancel-days"), until = specificDays(c.day, days);
  await write(c, ({ lang }) => ({ customer: l.customer, about: l.id, kind: "right-to-cancel", title: P(lang, "Your right to cancel", "Su derecho a cancelar"), body: [P(lang, DRAFT, DRAFT_ES),
    P(lang, `NOTICE OF YOUR RIGHT TO CANCEL. ${bank(c, lang)} to ${b.name}. Two copies for each owner of the home.`, `AVISO DE SU DERECHO A CANCELAR. ${bank(c, lang)} para ${b.name}. Dos copias para cada dueño de la casa.`),
    what === "open" ? P(lang, `You are opening home equity line ${l.id}. It puts a claim on your home. You may cancel it at no cost to you.`, `Usted está abriendo la línea de crédito sobre la casa ${l.id}. Pone un gravamen sobre su casa. Usted puede cancelarla sin costo.`)
      : P(lang, `The limit of home equity line ${l.id} is going up to ${money(limit)}. You may cancel the higher limit at no cost to you. The old limit stays.`, `El límite de la línea de crédito sobre la casa ${l.id} sube a ${money(limit)}. Usted puede cancelar el límite más alto sin costo. El límite anterior sigue.`),
    P(lang, `You may cancel until midnight of business day ${days} after the latest of: the day you sign, the day you get this notice, and the day you get the paper with the costs. If you get all of them today, that is midnight of ${until}. If you get one later, count from that day. A business day here is any day but Sundays and federal holidays.`, `Puede cancelar hasta la medianoche del día hábil número ${days} después del último de estos días: el día en que firma, el día en que recibe este aviso y el día en que recibe el papel con los costos. Si hoy recibe todo, es la medianoche del ${until}. Si recibe algo más tarde, cuente desde ese día. Aquí un día hábil es cualquier día menos los domingos y los días festivos federales.`),
    P(lang, `To cancel, tell us in writing at ${bank(c, lang)}. If you cancel, the claim on your home ends, you owe no charge, and we give back within 20 days any money or property you gave us.`, `Para cancelar, avísenos por escrito en ${bank(c, lang)}. Si cancela, el gravamen sobre su casa termina, usted no debe ningún cargo y le devolvemos dentro de 20 días cualquier dinero o bien que nos haya dado.`),
    P(lang, "I CANCEL.  Signature: ______________  Date: ________", "CANCELO.  Firma: ______________  Fecha: ________"),
  ] }), lang);
  await addTask(c, { area: "origination", text: "Give the notice of the right to cancel a home line", who: "lender", page: "lines", about: `right-to-cancel-${l.id}` });
}

interface Sent { day: Day; sent: Day | null; way: string | null }
/** The day a paper reached the borrower: by mail three days later (12 CFR 1026.19(f)(1)(iii)). */
const got = (x: Sent): Day => (x.way === "mail" ? specificDays(x.sent!, 3) : x.sent!);
const notices = (c: Ctx, line: string, kind: string): Promise<Sent[]> => many<Sent>(c.q, "select day, sent, way from letter where about = $1 and kind = $2 order by id", [line, kind]);
/** The last day on which the borrower may still cancel: three business days after the latest of the signing, the notice and the costs. */
export async function lastCancelDay(c: Ctx, l: LineRow, paper: "first" | "last" = "first"): Promise<Day> {
  const f = await fileOf(c.q, l.id);
  if (!f?.signed) throw new RuleError("The agreement of this home line is not signed yet. Record the signing first.");
  const all = await notices(c, l.id, "right-to-cancel"), notice = paper === "first" ? all[0] : all.at(-1), costs = (await notices(c, l.id, "line-opening")).find((x) => x.sent);
  if (!costs) throw new RuleError("Give the borrower the paper with the costs of the line first.");
  if (!notice?.sent) throw new RuleError("Give the borrower the notice of the right to cancel first.");
  const start = [got(notice), paper === "first" ? f.signed : l.raised!.day, paper === "first" ? got(costs) : got(notice)].sort().at(-1)!;
  return specificDays(start, await rule(c, "line-cancel-days"));
}

export const houseOnFile = async (c: Ctx, line: string): Promise<boolean> => !!(await one(c.q, "select 1 from pledge p join collateral co on co.id = p.collateral where p.loan = $1 and co.kind in ('house','land') and co.released is null", [line]));
/** Everything that must be done before money goes out of a home line: the house, the signature, the time to cancel and flood insurance. */
export async function readyToDraw(c: Ctx, l: LineRow, amount: Cents): Promise<void> {
  if (l.kind !== "home") return;
  if (!(await houseOnFile(c, l.id))) throw new RuleError("A home equity line needs the house on file that protects it. Add it to the line first.");
  if (consumerHome(l)) {
    const last = await lastCancelDay(c, l);
    if (c.day <= last) throw new RuleError(`The borrower may still cancel until the end of ${last}. No money can go out before that.`);
    if (l.raised && (l.state?.principal ?? 0) + amount > l.raised.from) {
      const more = await lastCancelDay(c, l, "last");
      if (c.day <= more) throw new RuleError(`The borrower may still cancel the higher limit until the end of ${more}. Until then nothing above ${money(l.raised.from)} can go out.`);
    }
  }
  await floodReady(c, l.id);
}
