// Tax held back from interest (backup withholding): 26 USC 3406 and IRS Publication 1281.
import { add, addBusinessDays, dec, GL, nextBusinessDay, toCents } from "@cb/engine";
import type { Cents } from "@cb/engine";
import { NOT_ON_1099 } from "../../close.ts";
import { many, one } from "../../db.ts";
import { post } from "../../ledger.ts";
import type { Ctx } from "../../ledger.ts";
import { addTask } from "../../shared.ts";
import { langOf, next, num, write, writeBy } from "./core.ts";

/** People who must have tax held back today: no tax number, or a notice from the IRS whose time ran out. */
const DUE = `select c.id from customer c where c.kind = 'person' and (c.tax_secret is null or exists (select 1 from withholding w where w.customer = c.id and w.reason <> 'no-number' and w.stopped is null and w.starts <= $1))`;

/** A person without a tax number gets one letter, and a row that says why tax is held. */
export async function askForNumber(c: Ctx, customer: string): Promise<void> {
  if (await one(c.q, "select 1 from withholding where customer = $1 and reason = 'no-number' and stopped is null", [customer])) return;
  const percent = await num(c, "backup-withholding"), es = (await langOf(c.q, customer)) === "es";
  const letter = await write(c, es ? { customer, kind: "tax-number", title: "Necesitamos su número de contribuyente", body: ["No tenemos su número de contribuyente (TIN). Tráiganos un formulario W-9 firmado.", `Mientras no lo tengamos, la ley nos obliga a retener el ${percent}% de cada pago de intereses y enviarlo al IRS.`] }
    : { customer, kind: "tax-number", title: "We need your tax number", body: ["We do not have your tax number (TIN). Please bring us a signed Form W-9.", `Until we have it, the law makes us hold back ${percent}% of each interest payment and send it to the IRS.`] }, es ? "es" : "en");
  await c.q.query("insert into withholding (id, customer, reason, notice_day, starts, letter) values ($1,$2,'no-number',$3,$3,$4)", [await next(c.q, "withhold_no"), customer, c.day, letter]);
}
/** A B notice: the IRS says that a name and number do not match. The first and the second notice get different letters. */
export async function bNotice(c: Ctx, customer: string, noticeDay: string): Promise<{ notice: "first" | "second" | "ignored"; starts: string; letter: number | null }> {
  const before = await many<{ notice_day: string }>(c.q, "select notice_day from withholding where customer = $1 and reason <> 'no-number' and notice_day > ($2::date - interval '3 years') and notice_day <= $2", [customer, noticeDay]);
  const starts = addBusinessDays(noticeDay, await num(c, "b-notice-start")), percent = await num(c, "backup-withholding");
  // IRS Publication 1281, question 17: a second notice in the same calendar year as the first may be disregarded.
  if (before.some((r) => r.notice_day.slice(0, 4) === noticeDay.slice(0, 4))) return { notice: "ignored", starts, letter: null };
  const second = before.length > 0, lang = await langOf(c.q, customer), es = lang === "es";
  const letter = await writeBy(c, { customer, kind: second ? "b-notice-second" : "b-notice-first", title: es ? "Información fiscal importante" : "Important tax information enclosed", body: es ? (second ? [
    "Segundo aviso de retención de respaldo. El IRS nos dijo dos veces en tres años que su nombre y su número de contribuyente no coinciden con sus registros.",
    "Tráiganos una copia de su tarjeta de Seguro Social con el nombre y el número correctos, o para un número de negocio la carta 147C del IRS. Un formulario W-9 ya no basta.",
    `Si no lo tenemos antes del ${starts}, debemos retener el ${percent}% de cada pago de intereses y enviarlo al IRS.`,
  ] : [
    "Primer aviso de retención de respaldo. El IRS nos dijo que su nombre y su número de contribuyente no coinciden con sus registros.",
    "Revise su nombre y su número. Luego firme un nuevo formulario W-9 y tráiganoslo o envíenoslo.",
    `Si no lo tenemos antes del ${starts}, debemos retener el ${percent}% de cada pago de intereses y enviarlo al IRS. El IRS también puede cobrarle una multa de $50.`,
  ]) : (second ? [
    "Second backup withholding warning. The IRS told us twice in three years that your name and tax number do not match its records.",
    "Bring us a copy of your Social Security card with the right name and number, or for a business number the IRS letter 147C. A W-9 alone is not enough now.",
    `If we do not have it by ${starts}, we must hold back ${percent}% of each interest payment and send it to the IRS.`,
  ] : [
    "First backup withholding warning. The IRS told us that your name and tax number do not match its records.",
    "Check your name and number. Then sign a new Form W-9 and bring or send it to us.",
    `If we do not have it by ${starts}, we must hold back ${percent}% of each interest payment and send it to the IRS. The IRS may also charge you a $50 penalty.`,
  ]) }, addBusinessDays(c.day, await num(c, "b-notice-send")), second ? "Send the second B notice to the customer" : "Send the first B notice to the customer", lang);
  await c.q.query("insert into withholding (id, customer, reason, notice_day, starts, letter) values ($1,$2,$3,$4,$5,$6)", [await next(c.q, "withhold_no"), customer, second ? "b-second" : "b-first", noticeDay, starts, letter]);
  return { notice: second ? "second" : "first", starts, letter };
}

/** The tax to hold from one interest payment to this account. */
export async function holdBack(c: Ctx, d: { id: string; customer: string }, interest: Cents): Promise<Cents> {
  if (interest <= 0 || !(await one(c.q, `${DUE} and c.id = $2 and not exists (select 1 from deposit k where k.id = $3 and k.product in (${NOT_ON_1099}))`, [c.day, d.customer, d.id]))) return 0;
  await askForNumberIfNone(c, d.customer);
  return toCents(dec(interest).times(await num(c, "backup-withholding")).div(100));
}
async function askForNumberIfNone(c: Ctx, customer: string): Promise<void> { if (await one(c.q, "select 1 from customer where id = $1 and tax_secret is null", [customer])) await askForNumber(c, customer); }
/** Keeps what `holdBack` took, with the entry that was written just before. */
export async function noteHeld(c: Ctx, d: { id: string; customer: string }, interest: Cents, tax: Cents): Promise<void> {
  if (tax <= 0) return;
  await c.q.query("insert into backup_tax (id, customer, deposit, day, interest, tax, entry) select $1,$2,$3,$4,$5,$6, max(id) from entry where command = $7", [await next(c.q, "backup_no"), d.customer, d.id, c.day, interest, tax, c.command]);
  await noteTaxDue(c);
}
/** A task for the next deposit day of held-back tax (Form 945, monthly schedule). */
export async function noteTaxDue(c: Ctx): Promise<void> {
  const dayNo = await num(c, "tax-deposit-day"), y = Number(c.day.slice(0, 4)), m = Number(c.day.slice(5, 7));
  const ny = m === 12 ? y + 1 : y, nm = m === 12 ? 1 : m + 1;
  const due = nextBusinessDay(`${ny}-${String(nm).padStart(2, "0")}-${String(dayNo).padStart(2, "0")}`);
  await addTask(c, { area: "letters", text: `Send the held-back tax to the IRS by ${due}`, due, who: "operations", page: "tax-forms", about: `tax-pay-${due.slice(0, 7)}` });
}

/** After the night work pays interest, takes the tax from each payment that needs it. */
export async function nightHold(c: Ctx): Promise<Cents> {
  const rows = await many<{ deposit: string; customer: string; interest: Cents; no_number: boolean }>(c.q, `select d.id deposit, d.customer, sum(-l.amount)::bigint interest, c.tax_secret is null no_number
    from entry e join line l on l.entry = e.id join deposit d on d.id = l.acct join customer c on c.id = d.customer
    where e.day = $1 and e.kind = 'interest' and d.product not in (${NOT_ON_1099}) and d.customer in (${DUE}) group by d.id, c.id having sum(-l.amount) > 0 order by d.id`, [c.day]);
  if (!rows.length) return 0;
  const percent = await num(c, "backup-withholding"), take = rows.map((r) => ({ ...r, tax: toCents(dec(r.interest).times(percent).div(100)) })).filter((r) => r.tax > 0);
  if (!take.length) return 0;
  for (const who of new Set(take.filter((r) => r.no_number).map((r) => r.customer))) await askForNumber(c, who);
  const total = add(take.map((r) => r.tax));
  const entry = await post(c, { kind: "tax-held", memo: "Tax held back from interest for the IRS", forced: true }, [...take.map((r): [string, Cents] => [r.deposit, r.tax]), [GL.taxHeld, -total]]);
  await c.q.query("insert into backup_tax (id, customer, deposit, day, interest, tax, entry) select nextval('backup_no'), x.customer, x.deposit, x.day, x.interest, x.tax, $6 from unnest($1::text[], $2::text[], $3::date[], $4::bigint[], $5::bigint[]) x(customer, deposit, day, interest, tax)",
    [take.map((r) => r.customer), take.map((r) => r.deposit), take.map(() => c.day), take.map((r) => r.interest), take.map((r) => r.tax), entry]);
  await noteTaxDue(c);
  return total;
}
