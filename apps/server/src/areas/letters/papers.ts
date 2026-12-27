// The papers that a customer gets at opening, made from the real settings of the account:
// rates and fees (12 CFR 1030.4), when money is free (12 CFR 229.16), electronic payments (12 CFR 1005.7), privacy (12 CFR 1016).
import { apyOfRate, usd } from "@cb/engine";
import { GRACE_DAYS } from "../../close.ts";
import { many, one } from "../../db.ts";
import type { Ctx } from "../../ledger.ts";
import { sha256 } from "../../secrets.ts";
import { langOf, num, settings, write } from "./core.ts";
import type { Lang, Settings } from "./core.ts";

export const PAPERS = ["paper-rates", "paper-funds", "paper-electronic", "paper-privacy"] as const;
export type Paper = (typeof PAPERS)[number];
const FEES: Record<string, [string, string]> = { monthly: ["Monthly fee", "Cargo mensual"], returned: ["Returned item fee", "Cargo por pago devuelto"], overdraft: ["Overdraft fee", "Cargo por sobregiro"], statement: ["Paper statement fee", "Cargo por estado de cuenta en papel"], copy: ["Fee for copies", "Cargo por copias"], analysis: ["Account analysis fee", "Cargo por análisis de cuenta"] };

interface Product { id: string; name: string; type: string; months: number | null; penalty_days: number; min_balance: number; rate: string; fees: [string, number][] }
async function productOf(c: Ctx, id: string): Promise<Product> {
  const p = (await one<Product>(c.q, "select p.id, p.name, p.type, p.months, p.penalty_days, p.min_balance, coalesce((select rate from product_rate r where r.product = p.id and r.from_day <= $2 order by from_day desc limit 1), 0)::text rate from product p where p.id = $1", [id, c.day]))!;
  // The fee list comes with the kinds of account. A bank without that part has no fees.
  const has = (await one<{ t: string | null }>(c.q, "select to_regclass('public.fee')::text t"))!.t;
  p.fees = has ? (await many<{ kind: string; amount: number }>(c.q, "select distinct on (kind) kind, amount from fee where product = $1 and from_day <= $2 order by kind, from_day desc", [id, c.day])).filter((f) => f.amount > 0).map((f) => [f.kind, f.amount]) : [];
  return p;
}

function rates(p: Product, lang: Lang): [string, string[]] {
  const es = lang === "es", apy = apyOfRate(p.rate), cd = p.type === "certificate";
  const fees = p.fees.length ? p.fees.map(([k, a]) => `${FEES[k]?.[es ? 1 : 0] ?? k}: ${usd(a)}`).join(". ") : es ? "Esta cuenta no tiene cargos." : "This account has no fees.";
  return es ? [`Tasas y cargos: ${p.name}`, [
    `Tasa de interés: ${p.rate}%. Rendimiento porcentual anual (APY): ${apy}%.`,
    cd ? `La tasa no cambia durante el plazo de ${p.months} meses.` : "La tasa es variable. El banco puede cambiarla en cualquier momento. La nueva tasa vale desde el día que el banco fije.",
    "El interés se cuenta cada día sobre el saldo de ese día y se paga al final de cada mes. Empieza el día hábil en que recibimos el dinero.",
    "Si cierra la cuenta, le pagamos el interés contado hasta ese día.",
    p.min_balance ? `Saldo mínimo para abrir y para mantener la cuenta: ${usd(p.min_balance)}.` : "No hay saldo mínimo.",
    `Cargos: ${fees}`,
    ...(cd ? [`Plazo: ${p.months} meses. Si saca el dinero antes, paga una penalidad de ${p.penalty_days} días de interés. Se renueva sola por el mismo plazo. Cuando se renueva, tiene ${GRACE_DAYS} días para sacar el dinero sin penalidad.`] : []),
  ]] : [`Rates and fees: ${p.name}`, [
    `Interest rate: ${p.rate}%. Annual percentage yield (APY): ${apy}%.`,
    cd ? `The rate does not change during the ${p.months} months.` : "The rate is variable. The bank may change it at any time. A new rate counts from the day that the bank sets.",
    "Interest is counted each day on the balance of that day, and paid at the end of each month. It starts on the business day that we get the money.",
    "If you close the account, we pay the interest counted up to that day.",
    p.min_balance ? `Smallest balance to open and to keep the account: ${usd(p.min_balance)}.` : "There is no smallest balance.",
    `Fees: ${fees}`,
    ...(cd ? [`Term: ${p.months} months. If you take the money out early, you pay a penalty of ${p.penalty_days} days of interest. It renews by itself for the same time. When it renews, you have ${GRACE_DAYS} days to take the money out without a penalty.`] : []),
  ]];
}
function funds(first: number, days: number, large: number, lang: Lang): [string, string[]] {
  return lang === "es" ? ["Cuándo puede usar su dinero", [
    "Los días hábiles son de lunes a viernes, sin contar los feriados federales.",
    "El efectivo que entrega en la ventanilla se puede usar de inmediato. Los pagos electrónicos que recibimos se pueden usar el mismo día.",
    `De los cheques que deposita, los primeros ${usd(first)} del día se pueden usar el siguiente día hábil. El resto se puede usar el día hábil número ${days} después del depósito.`,
    `A veces retenemos más tiempo un cheque: en una cuenta nueva, cuando los cheques de un día pasan de ${usd(large)}, si el cheque vuelve a depositarse, si la cuenta ha estado muchas veces en sobregiro, si dudamos que se pueda cobrar. Entonces le avisamos por escrito y le decimos cuándo podrá usar el dinero.`,
  ]] : ["When you can use your money", [
    "Business days are Monday to Friday, without federal holidays.",
    "Cash that you give us at the window can be used at once. Electronic payments that we get can be used the same day.",
    `Of the checks that you deposit, the first ${usd(first)} of a day can be used on the next business day. The rest can be used on business day ${days} after the deposit.`,
    `Sometimes we hold a check longer: on a new account, when the checks of one day are more than ${usd(large)}, when a returned check is deposited again, when an account was often below zero, when we doubt that the check can be paid. Then we tell you in writing, with the day when you can use the money.`,
  ]];
}
function electronic(s: Settings, limit: number, first: number, late: number, soon: number, lang: Lang): [string, string[]] {
  return lang === "es" ? ["Pagos electrónicos: sus derechos", [
    `Avísenos de inmediato si pierde su tarjeta o código, o si cree que hubo una transferencia sin su permiso: teléfono ${s.phone}, o escriba a ${s.address}. Nuestros días hábiles son de lunes a viernes, sin feriados federales.`,
    `Si nos avisa dentro de ${soon} días hábiles de saber de la pérdida, usted puede perder como máximo ${usd(first)}. Si no, hasta ${usd(late)}. Si un estado de cuenta muestra una transferencia que usted no autorizó y no nos avisa dentro de 60 días después de que lo enviamos, puede perder todo lo que se sacó después de esos 60 días.`,
    `Puede enviar dinero a otro banco, recibirlo y pagar préstamos automáticamente. Las transferencias grandes, de más de ${usd(limit)}, necesitan una segunda persona.`,
    "No cobramos cargos por transferencias electrónicas, salvo los que figuran en la hoja de tasas y cargos. Un cajero automático de otra empresa puede cobrar un cargo.",
    "Tiene derecho a recibos y a un estado de cuenta: cada mes en que haya una transferencia electrónica, y al menos cada trimestre.",
    "Puede pedirnos por escrito que detengamos un cheque. También puede programar pagos que se repiten solos, como una transferencia mensual o el pago mensual de una cuenta. Puede detener un pago repetido de su cuenta si nos avisa al menos tres días hábiles antes del día en que está programado. Puede avisarnos por teléfono o por escrito. Si nos avisa por teléfono, podemos pedirle que lo confirme por escrito dentro de 14 días. Si no hacemos una transferencia correctamente, podemos ser responsables de sus pérdidas, según la ley.",
    "Damos información de su cuenta a terceros solo cuando hace falta para una transferencia, para verificar la cuenta, por orden de un tribunal o del gobierno, o con su permiso escrito.",
    "En caso de errores o preguntas: llámenos o escríbanos lo antes posible, a más tardar 60 días después del primer estado de cuenta donde aparece el problema. Díganos su nombre y número de cuenta, la transferencia y por qué cree que hay un error, y la cantidad. Si nos lo dice por teléfono, podemos pedirle que lo escriba en 10 días hábiles. Decidimos en 10 días hábiles. Podemos tardar hasta 45 días (90 en cuentas nuevas, compras con tarjeta o pagos desde el extranjero) si le devolvemos el dinero mientras tanto en 10 días hábiles (20 en cuentas nuevas).",
  ]] : ["Electronic payments: your rights", [
    `Tell us at once if you lose your card or code, or if you think that a transfer was made without your permission: telephone ${s.phone}, or write to ${s.address}. Our business days are Monday to Friday, without federal holidays.`,
    `If you tell us within ${soon} business days after you learn of the loss, you can lose at most ${usd(first)}. If not, up to ${usd(late)}. If a statement shows a transfer that you did not allow, and you do not tell us within 60 days after we sent it, you can lose all that was taken after those 60 days.`,
    `You can send money to another bank, receive money, and pay loans by themselves. Large transfers, more than ${usd(limit)}, need a second person.`,
    "We charge no fee for electronic transfers, except what the rates and fees paper lists. A cash machine of another company may charge a fee.",
    "You have a right to receipts and to a statement: for each month with an electronic transfer, and at least each quarter.",
    "You can ask us in writing to stop a check. You can also set up payments that go again and again by themselves, such as a monthly transfer or a monthly bill payment. You can stop a repeat payment from your account if you tell us at least three business days before the day it is set to go. You can tell us by telephone or in writing. If you tell us by telephone, we may ask you to confirm in writing within 14 days. If we do not make a transfer in the right way, the law may make us pay your loss.",
    "We give facts about your account to others only when a transfer needs it, to check the account, by order of a court or the government, or with your written permission.",
    "In case of errors or questions: call or write us as soon as you can, and no later than 60 days after we sent the first statement that shows the problem. Tell us your name and account number, the transfer and why you think it is wrong, and the amount. If you tell us by telephone, we may ask you to write it within 10 business days. We decide within 10 business days. We may take up to 45 days (90 for new accounts, card purchases or payments from abroad) if we give the money back for now within 10 business days (20 for new accounts).",
  ]];
}
/** The model form of 12 CFR part 1016: what is collected, and a table of yes and no. */
function privacy(bank: string, s: Settings, lang: Lang): [string, string[]] {
  const es = lang === "es", yes = es ? "Sí" : "Yes", no = "No", none = es ? "No compartimos" : "We don't share", limit = (x: boolean): string => (x ? no : none);
  const joint = s.joint === "yes", marketing = s.marketing === "yes";
  const rows: [string, boolean, string][] = es
    ? [["Para nuestras operaciones diarias, como procesar sus transacciones, mantener su cuenta, responder a órdenes judiciales o informar a agencias de crédito", true, no], ["Para nuestro propio mercadeo", marketing, limit(marketing)], ["Para mercadeo conjunto con otras empresas financieras", joint, limit(joint)], ["Para las operaciones diarias de nuestras afiliadas: información sobre transacciones y experiencias", false, none], ["Para las operaciones diarias de nuestras afiliadas: información sobre su crédito", false, none], ["Para que nuestras afiliadas le ofrezcan productos", false, none], ["Para que empresas no afiliadas le ofrezcan productos", false, none]]
    : [["For our everyday business purposes, such as to process your transactions, keep your account, answer court orders or report to credit bureaus", true, no], ["For our marketing purposes", marketing, limit(marketing)], ["For joint marketing with other financial companies", joint, limit(joint)], ["For our affiliates' everyday business purposes: information about your transactions and experiences", false, none], ["For our affiliates' everyday business purposes: information about your creditworthiness", false, none], ["For our affiliates to market to you", false, none], ["For nonaffiliates to market to you", false, none]];
  return [es ? `¿Qué hace ${bank} con su información personal?` : `What does ${bank} do with your personal information?`, [
    es ? "Las empresas financieras deciden cómo comparten su información personal. La ley le permite limitar parte, pero no toda, y nos obliga a decirle cómo la recogemos, compartimos y protegemos." : "Financial companies choose how they share your personal information. The law lets you limit some but not all sharing. It also requires us to tell you how we collect, share and protect it.",
    es ? "Qué recogemos: número de Seguro Social e ingresos; saldos e historial de pagos; historial de transacciones y de crédito." : "What we collect: Social Security number and income; account balances and payment history; transaction history and credit history.",
    es ? "| Razones por las que podemos compartir | ¿Comparte el banco? | ¿Puede limitarlo? |" : "| Reasons we can share your personal information | Does the bank share? | Can you limit this sharing? |",
    ...rows.map(([r, shares, can]) => `| ${r} | ${shares ? yes : no} | ${can} |`),
    es ? "Cómo protegemos su información: usamos medidas de seguridad que cumplen con la ley federal, como programas de computadora y archivos protegidos." : "How we protect your information: we use security measures that follow federal law, such as protected computers and protected files.",
    es ? "Cómo la recogemos: cuando abre una cuenta o deposita dinero, paga sus cuentas o pide un préstamo, o usa su tarjeta." : "How we collect it: when you open an account or deposit money, pay your bills or apply for a loan, or use your card.",
    es ? "Definiciones. Afiliadas: empresas con el mismo dueño o control. No afiliadas: empresas sin ese vínculo. Mercadeo conjunto: un acuerdo formal con otra empresa financiera para ofrecerle productos." : "Definitions. Affiliates are companies related by ownership or control. Nonaffiliates are companies not related in this way. Joint marketing is a formal agreement with another financial company to offer you products.",
    es ? `Preguntas: ${s.phone}.` : `Questions: ${s.phone}.`,
  ]];
}
/** The policy itself, without words. A yearly notice is needed only after it changes (12 CFR 1016.5(e)). */
export const policyOf = (s: Settings): string => sha256(`joint=${s.joint};marketing=${s.marketing}`).slice(0, 12);

/** Writes one paper for a customer, in the customer's language. The letter keeps the version that the customer got. */
export async function givePaper(c: Ctx, customer: string, paper: Paper, product: string | null): Promise<number> {
  const lang = await langOf(c.q, customer), s = await settings(c.q);
  const p = product ? await productOf(c, product) : null;
  const about = paper === "paper-rates" ? `product:${product}` : paper === "paper-privacy" ? `policy:${policyOf(s)}` : null;
  return write(c, async ({ es, lang }) => {
  const [title, body] = paper === "paper-rates" ? rates(p!, lang)
    : paper === "paper-funds" ? funds(await num(c, "check-first"), await num(c, "check-days"), await num(c, "large-check"), lang)
      : paper === "paper-electronic" ? electronic(s, c.bank.cfg.tellerLimit, await num(c, "loss-soon"), await num(c, "loss-late"), await num(c, "loss-soon-days"), lang)
        : privacy(c.bank.cfg.name, s, lang);
  return { customer, kind: paper, about, title, body: es ? [...body, "Esta traducción no ha sido revisada por un traductor."] : body };
  }, lang);
}

/** The papers for a new account. Rates and funds go to every customer; the other two are consumer papers. */
export async function openingPapers(c: Ctx, customer: string, product: string): Promise<number[]> {
  const who = await one<{ kind: string }>(c.q, "select kind from customer where id = $1", [customer]), p = await one<{ type: string }>(c.q, "select type from product where id = $1", [product]);
  if (!who || !p) return [];
  const list: Paper[] = ["paper-rates", ...(p.type === "certificate" ? [] : ["paper-funds" as const]), ...(who.kind === "person" ? [...(p.type === "certificate" ? [] : ["paper-electronic" as const]), "paper-privacy" as const] : [])];
  const made: number[] = [];
  for (const paper of list) {
    // A paper that the customer has already, with the same facts, is not made again.
    if (paper !== "paper-rates" && (await one(c.q, "select 1 from letter where customer = $1 and kind = $2", [customer, paper]))) continue;
    made.push(await givePaper(c, customer, paper, product));
  }
  return made;
}

/** At the end of a year: a new privacy notice only for people whose last notice showed another policy. */
export async function yearlyPrivacy(c: Ctx): Promise<number> {
  const now = `policy:${policyOf(await settings(c.q))}`;
  const rows = await many<{ id: string }>(c.q, `select c.id from customer c where c.kind = 'person' and exists (select 1 from deposit d where d.customer = c.id and d.status = 'open')
    and coalesce((select l.about from letter l where l.customer = c.id and l.kind = 'paper-privacy' order by l.id desc limit 1), 'policy:${policyOf({ joint: "no", marketing: "no" } as Settings)}') <> $1 order by c.id`, [now]);
  for (const r of rows) await givePaper(c, r.id, "paper-privacy", null);
  return rows.length;
}
