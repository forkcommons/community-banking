// Tax forms: 1099-INT, 1098 and 1099-C, copies for customers, a draft file for the IRS (IRIS CSV), and held-back tax.
import { ageAtEnd, GL, nextBusinessDay, RuleError, usd, yearOf } from "@cb/engine";
import type { Cents, Day, LoanState, LoanTerms } from "@cb/engine";
import { findCredit } from "../../credits.ts";
import { z } from "zod";
import { csvRow } from "../../cells.ts";
import { date, def, id, money, OFFICE, text, LENDERS } from "../../define.ts";
import { many, one } from "../../db.ts";
import type { Bank, Q } from "../../db.ts";
import { post, taxHeld } from "../../ledger.ts";
import type { Ctx } from "../../ledger.ts";
import { interestFor } from "../../reports.ts";
import { hide, show } from "../../secrets.ts";
import { addTask, finishTask } from "../../shared.ts";
import { bNotice } from "./backup.ts";
import { by, langOf, next, num, settings, write } from "./core.ts";
import type { Settings } from "./core.ts";

export const TYPES = ["1099-INT", "1098", "1099-C", "1099-DIV", "1099-R", "5498"] as const;
export type Type = (typeof TYPES)[number];
export interface Form { type: Type; customer: string; name: string; about: string; boxes: Record<string, string | number> }

/** What each form would say for a year, from the books as they are now. */
export async function amounts(q: Q, bank: Bank, year: number): Promise<Form[]> {
  const held = new Map((await many<{ customer: string; tax: Cents }>(q, "select customer, sum(tax)::bigint tax from backup_tax where day between $1 and $2 group by customer", [`${year}-01-01`, `${year}-12-31`])).map((r) => [r.customer, r.tax]));
  // The early penalty of a certificate is the fee line of the entry that closed it.
  const penalty = new Map((await many<{ customer: string; n: Cents }>(q, "select e.customer, sum(-l.amount)::bigint n from entry e join line l on l.entry = e.id where e.kind = 'close' and l.acct = $3 and e.day between $1 and $2 group by e.customer", [`${year}-01-01`, `${year}-12-31`, GL.inFees])).map((r) => [r.customer, r.n]));
  const out: Form[] = (await interestFor(q, bank, year, [...held.keys()])).map((r) => ({ type: "1099-INT", customer: r.id, name: r.name, about: "", boxes: { "1": r.amount, "2": penalty.get(r.id) ?? 0, "4": held.get(r.id) ?? 0 } }));
  const limit = async (rule: string): Promise<number> => Number((await one<{ value: string }>(q, "select value from rule where id = $1 and from_day <= $2 order by from_day desc limit 1", [rule, `${year}-12-31`]))?.value ?? 60_000);
  // Home loans and home equity lines of people. For a line that is new in the year, box 2 is the first money taken.
  const homes = await many<{ loan: string; customer: string; name: string; address: string | null; terms: LoanTerms; state: LoanState; upto: Cents | null; before: Cents | null; left: Cents | null; first: Cents }>(q, `select l.id loan, l.customer, c.name, c.address, l.terms, l.state, y.interest upto, p.interest "before", p.principal "left",
      case when l.kind = 'line' then coalesce((select (e.data->>'amount')::bigint from line_event e where e.line = l.id and e.type = 'draw' order by e.n limit 1), 0) else (l.terms->>'principal')::bigint end "first"
    from credits l join customer c on c.id = l.customer left join home_year y on y.loan = l.id and y.year = $1 left join home_year p on p.loan = l.id and p.year = $1 - 1
    where ((l.kind = 'loan' and l.purpose = 'Home') or l.product = 'home') and c.kind = 'person' and l.state is not null and l.terms->>'start' <= $2 order by l.id`, [year, `${year}-12-31`]);
  const min1098 = await limit("form-1098");
  for (const h of homes) {
    const paid = (h.upto ?? h.state.interestPaid) - (h.before ?? 0);
    if (paid >= min1098) out.push({ type: "1098", customer: h.customer, name: h.name, about: h.loan, boxes: { "1": paid, "2": h.left ?? h.first, "3": h.terms.start, "8": h.address ?? "" } });
  }
  const min1099c = await limit("form-1099c");
  for (const f of await many<{ loan: string; customer: string; name: string; day: string; amount: Cents; code: string; what: string }>(q, "select f.loan, f.customer, c.name, max(f.day) \"day\", sum(f.amount)::bigint amount, min(f.code) code, min(f.what) what from forgiven_debt f join customer c on c.id = f.customer where f.day between $1 and $2 group by f.loan, f.customer, c.name order by f.loan", [`${year}-01-01`, `${year}-12-31`])) {
    if (f.amount >= min1099c) out.push({ type: "1099-C", customer: f.customer, name: f.name, about: f.loan, boxes: { "1": f.day, "2": f.amount, "4": f.what, "6": f.code } });
  }
  // Form 1099-DIV: dividends that owners were paid in the year. A credit union pays its members on Form 1099-INT, not here.
  const minDiv = await limit("dividend-form");
  for (const d of await many<{ customer: string; name: string; amount: Cents }>(q, "select c.id customer, c.name, sum(p.amount)::bigint amount from dividend_payee p join dividend d on d.id = p.dividend join customer c on c.id = p.customer where extract(year from d.paid) = $1 and c.kind = 'person' group by c.id, c.name having sum(p.amount) >= $2 order by c.id", [year, minDiv])) {
    out.push({ type: "1099-DIV", customer: d.customer, name: d.name, about: "", boxes: { "1a": d.amount, "1b": d.amount } });
  }
  // Form 1099-R: each retirement account, person who got the money and distribution code. After a death the beneficiary is reported, not the owner who died.
  // IRS instructions: a traditional IRA payout goes in boxes 1 and 2a with 2b checked; for a Roth IRA box 2a is blank and "IRA/SEP/SIMPLE" is not checked.
  const minR = await limit("form-1099r");
  for (const r of await many<{ deposit: string; customer: string; name: string; code: string; gross: Cents; tax: Cents }>(q, "select m.deposit, c.id customer, c.name, m.code, sum(m.amount)::bigint gross, sum(m.withheld)::bigint tax from ira_move m join deposit d on d.id = m.deposit join customer c on c.id = coalesce(m.payee, d.customer) where m.way = 'out' and m.tax_year = $1 and m.code is not null group by m.deposit, c.id, c.name, m.code having sum(m.amount) >= $2 order by m.deposit, m.code", [year, minR])) {
    out.push({ type: "1099-R", customer: r.customer, name: r.name, about: `${r.deposit}:${r.code}`, boxes: { "1": r.gross, "4": r.tax, "7": r.code, ...(["J", "T", "Q"].includes(r.code) ? (r.code === "Q" ? {} : { "2b": "Y" }) : { "2a": r.gross, "2b": "Y", "7b": "Y" }) } });
  }
  // Form 5498: each retirement account that was open in the year, or had money for it: what went in for the year, the value at the end, and if a forced payout comes next.
  for (const r of await many<{ deposit: string; customer: string; name: string; kind: string; born: Day | null; put: Cents; rothPut: Cents; value: Cents }>(q, `select i.deposit, d.customer, c.name, i.kind, c.born,
    coalesce((select sum(m.amount) from ira_move m where m.deposit = i.deposit and m.way = 'in' and m.tax_year = $1 and i.kind = 'traditional'), 0)::bigint put,
    coalesce((select sum(m.amount) from ira_move m where m.deposit = i.deposit and m.way = 'in' and m.tax_year = $1 and i.kind = 'roth'), 0)::bigint "rothPut",
    greatest(0, -coalesce((select sum(l.amount) from line l join entry e on e.id = l.entry where l.acct = d.id and e.day <= $2), 0))::bigint value
    from ira i join deposit d on d.id = i.deposit join customer c on c.id = d.customer
    where (d.opened <= $2 and (d.closed is null or d.closed >= $3)) or exists (select 1 from ira_move m where m.deposit = i.deposit and m.tax_year = $1) order by i.deposit`, [year, `${year}-12-31`, `${year}-01-01`])) {
    const rmd = r.kind === "traditional" && r.born !== null && ageAtEnd(r.born, year + 1) >= (yearOf(r.born) <= 1950 ? 72 : yearOf(r.born) <= 1959 ? 73 : 75);
    out.push({ type: "5498", customer: r.customer, name: r.name, about: r.deposit, boxes: { "1": r.put, "5": r.value, "7": r.kind === "roth" ? "Roth IRA" : "IRA", "10": r.rothPut, "11": rmd ? "Y" : "N" } });
  }
  return out;
}

const BOXES: Record<Type, Record<string, string>> = {
  "1099-INT": { "1": "Interest income", "2": "Early withdrawal penalty", "4": "Federal income tax withheld" },
  "1098": { "1": "Mortgage interest received", "2": "Principal still owed", "3": "Day the loan was made", "8": "Address of the property" },
  "1099-C": { "1": "Day of the event", "2": "Amount of debt cancelled", "4": "What the debt was", "6": "Event code" },
  "1099-DIV": { "1a": "Total ordinary dividends", "1b": "Qualified dividends" },
  "1099-R": { "1": "Gross distribution", "2a": "Taxable amount", "2b": "Taxable amount not determined", "4": "Federal income tax withheld", "7": "Distribution code", "7b": "IRA/SEP/SIMPLE" },
  "5498": { "1": "IRA contribution", "5": "Fair market value at year end", "7": "IRA type", "10": "ROTH IRA contributions", "11": "Forced payout (RMD) required next year" },
};
const BOXES_ES: Record<Type, Record<string, string>> = {
  "1099-INT": { "1": "Ingresos por intereses", "2": "Penalidad por retiro anticipado", "4": "Impuesto federal retenido" },
  "1098": { "1": "Intereses hipotecarios recibidos", "2": "Capital que aún se debe", "3": "Día en que se hizo el préstamo", "8": "Dirección de la propiedad" },
  "1099-C": { "1": "Día del evento", "2": "Monto de la deuda cancelada", "4": "Qué era la deuda", "6": "Código del evento" },
  "1099-DIV": { "1a": "Dividendos ordinarios totales", "1b": "Dividendos calificados" },
  "1099-R": { "1": "Distribución bruta", "2a": "Monto gravable", "2b": "Monto gravable no determinado", "4": "Impuesto federal retenido", "7": "Código de distribución", "7b": "IRA/SEP/SIMPLE" },
  "5498": { "1": "Contribución a IRA", "5": "Valor razonable de mercado al fin del año", "7": "Tipo de IRA", "10": "Contribuciones a ROTH IRA", "11": "Pago forzado (RMD) requerido el próximo año" },
};
const MONEY = new Set(["1099-INT:1", "1099-INT:2", "1099-INT:4", "1098:1", "1098:2", "1099-C:2", "1099-DIV:1a", "1099-DIV:1b", "1099-R:1", "1099-R:2a", "1099-R:4", "5498:1", "5498:5", "5498:10"]);
export const boxText = (type: Type, boxes: Record<string, string | number>, es = false): [string, string, string][] => Object.entries(boxes).map(([b, v]) => [b, (es ? BOXES_ES[type][b] : BOXES[type][b]) ?? b, MONEY.has(`${type}:${b}`) ? usd(Number(v)) : String(v)]);

interface Kept { id: number; type: Type; customer: string; about: string; version: number; boxes: Record<string, string | number> }
const latest = (q: Q, year: number): Promise<Kept[]> => many<Kept>(q, "select distinct on (type, customer, about) * from tax_form where year = $1 order by type, customer, about, version desc", [year]);
const same = (a: Record<string, unknown>, b: Record<string, unknown>): boolean => Object.keys({ ...a, ...b }).every((k) => a[k] === b[k]);

/** Makes the forms of a year, and a corrected form where the numbers changed since the last one. */
async function make(c: Ctx, year: number): Promise<{ made: number; corrected: number }> {
  if (c.day <= `${year}-12-31`) throw new RuleError(`Make the forms for ${year} after December 31, ${year}. Until then the page shows what they would say.`);
  const now = await amounts(c.q, c.bank, year), old = new Map((await latest(c.q, year)).map((f) => [`${f.type}/${f.customer}/${f.about}`, f]));
  const todo: (Form & { version: number })[] = [];
  for (const f of now) {
    const key = `${f.type}/${f.customer}/${f.about}`, was = old.get(key);
    old.delete(key);
    if (!was || !same(was.boxes, f.boxes)) todo.push({ ...f, version: (was?.version ?? 0) + 1 });
  }
  // A form that should not be there any more is corrected to zero.
  for (const was of old.values()) {
    const zero = Object.fromEntries(Object.entries(was.boxes).map(([b, v]) => [b, MONEY.has(`${was.type}:${b}`) ? 0 : v]));
    if (!same(was.boxes, zero)) todo.push({ type: was.type, customer: was.customer, name: "", about: was.about, boxes: zero, version: was.version + 1 });
  }
  const s = await settings(c.q);
  for (const f of todo) {
    // A retirement form is about an account: the code after ":" is only for the program.
    const account = f.type === "1099-R" || f.type === "5498", about = f.about.split(":")[0];
    const lang = await langOf(c.q, f.customer);
    const letter = await write(c, ({ es }) => {
    const title = es ? `${f.version > 1 ? "CORREGIDO " : ""}Formulario ${f.type} de ${year} (copia para usted)` : `${f.version > 1 ? "CORRECTED " : ""}Form ${f.type} for ${year} (copy for you)`;
    const body = es ? [
      `De ${c.bank.cfg.name}, ${s.address}. Número de contribuyente del pagador: ${s.tin} (inventado).${about ? ` ${account ? "Cuenta" : about.startsWith("R-") ? "Línea de crédito" : "Préstamo"} ${about}.` : ""}`,
      "| Recuadro | Qué es | Cantidad |",
      ...boxText(f.type, f.boxes, true).map((r) => `| ${r.join(" | ")} |`),
      "Esta es información fiscal importante. Se envía al IRS. Esta copia es un borrador de un programa de práctica, no es un formulario oficial.",
    ] : [
      `From ${c.bank.cfg.name}, ${s.address}. Tax number of the payer: ${s.tin} (made up).${about ? ` ${account ? "Account" : about.startsWith("R-") ? "Credit line" : "Loan"} ${about}.` : ""}`,
      "| Box | What it is | Amount |",
      ...boxText(f.type, f.boxes).map((r) => `| ${r.join(" | ")} |`),
      "This is important tax information. It goes to the IRS. This copy is a draft of a practice program, not an official form.",
    ];
    return { customer: f.customer, kind: "tax-form", about: `${f.type}:${year}`, title, body };
    }, lang);
    await c.q.query("insert into tax_form (id, year, type, customer, about, version, boxes, letter, made, made_by) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)", [await next(c.q, "tax_form_no"), year, f.type, f.customer, f.about, f.version, f.boxes, letter, c.day, by(c)]);
  }
  if (todo.length) {
    // IRS Publication 1220, section 6: copies to people by January 31, the file to the IRS by March 31 (electronic).
    // Form 5498 goes to the IRS by May 31. Its yearly value statement to the participant goes by February 1.
    const kinds = new Set(todo.map((f) => f.type));
    await addTask(c, { area: "letters", text: `Send the ${year} tax form copies to customers`, due: nextBusinessDay(`${year + 1}-01-31`), who: "operations", page: "tax-forms", about: `tax-copies-${year}` });
    if ([...kinds].some((t) => t !== "5498")) await addTask(c, { area: "letters", text: `Send the ${year} tax forms to the IRS`, due: nextBusinessDay(`${year + 1}-03-31`), who: "operations", page: "tax-forms", about: `tax-file-${year}` });
    if (kinds.has("5498")) await addTask(c, { area: "letters", text: `Send the ${year} Form 5498 to the IRS`, due: nextBusinessDay(`${year + 1}-05-31`), who: "operations", page: "tax-forms", about: `tax-file-5498-${year}` });
  }
  return { made: todo.filter((f) => f.version === 1).length, corrected: todo.filter((f) => f.version > 1).length };
}

// The columns of the IRS's CSV templates for tax year 2025, in order. See docs in the report: this file was not sent to the IRS.
const HEAD = ["Form Type", "Tax Year", "Payer TIN Type", "Payer Taxpayer ID Number", "Payer Name Type", "Payer Business or Entity Name Line 1", "Payer Business or Entity Name Line 2", "Payer First Name", "Payer Middle Name", "Payer Last Name", "Payer Suffix", "Payer Country", "Payer Address Line 1", "Payer Address Line 2", "Payer City/Town", "Payer State/Province/Territory", "Payer ZIP/Postal Code", "Payer Phone Type", "Payer Phone",
  "Recipient TIN Type", "Recipient Taxpayer ID Number", "Recipient Name Type", "Recipient Business or Entity Name Line 1", "Recipient Business or Entity Name Line 2", "Recipient First Name", "Recipient Middle Name", "Recipient Last Name", "Recipient Suffix", "Recipient Country", "Recipient Address Line 1", "Recipient Address Line 2", "Recipient City/Town", "Recipient State/Province/Territory", "Recipient ZIP/Postal Code", "Office Code", "Form Account Number"];
const HEAD_5498 = ["Form Type", "Tax Year", "Issuer TIN Type", "Issuer Taxpayer ID Number", "Issuer Name Type", "Issuer Business or Entity Name Line 1", "Issuer Business or Entity Name Line 2", "Issuer First Name", "Issuer Middle Name", "Issuer Last Name (Surname)", "Issuer Suffix", "Issuer Country", "Issuer Address Line 1", "Issuer Address Line 2", "Issuer City/Town", "Issuer State/Province/Territory", "Issuer ZIP/Postal Code", "Issuer Phone Type", "Issuer Phone",
  "Participant TIN Type", "Participant Taxpayer ID Number", "Participant Name Type", "Participant Business or Entity Name Line 1", "Participant Business or Entity Name Line 2", "Participant First Name", "Participant Middle Name", "Participant Last Name (Surname)", "Participant Suffix", "Participant Country", "Participant Address Line 1", "Participant Address Line 2", "Participant City/Town", "Participant State/Province/Territory", "Participant ZIP/Postal Code", "Office Code", "Form Account Number"];
const TAIL: Record<Type, string[]> = {
  "1099-INT": ["FATCA Filing Requirements", "2nd TIN Notice", "Payer's RTN", "Box 1 - Interest Income", "Box 2 - Early withdrawal penalty", "Box 3 - Interest on U.S. Savings Bonds and Treasury obligations", "Box 4 - Federal income tax withheld", "Box 5 - Investment expenses", "Box 6 - Foreign tax paid", "Box 7 - Foreign country or U.S. territory", "Box 8 - Tax-exempt interest", "Box 9 - Specified private activity bond interest", "Box 10 - Market discount", "Box 11 - Bond premium", "Box 12 - Bond premium on Treasury obligations", "Box 13 - Bond premium on tax-exempt bond", "Box 14 - Tax-exempt and tax credit bond CUSIP no.",
    "Combined Federal/State Filing", "State 1", "State 1 - State Tax Withheld", "State 1 - State/Payer state number", "State 1 - State income", "State 1 - Local income tax withheld", "State 1 - Special Data Entries", "State 2", "State 2 - State Tax Withheld", "State 2 - State/Payer state number", "State 2 - State income", "State 2 - Local income tax withheld", "State 2 - Special Data Entries"],
  "1098": ["Box 1 - Mortgage interest received", "Box 2 - Outstanding mortgage principal", "Box 3 - Mortgage Origination Date", "Box 4 - Refund of Overpaid Interest", "Box 5 - Mortgage Insurance Premiums", "Box 6 - Points paid on purchase of principal residence", "Box 7 - Same Payer Address as Property", "Box 8 - Address or description of property", "Country", "Address Line 1", "Address Line 2", "City/Town", "State/Province/Territory", "ZIP/Postal Code", "Provide a Legal Description", "Box 9 - Number of Properties", "Box 10 - Other", "Box 11 - Mortgage Acquisition Date"],
  "1099-C": ["Box 1 - Date of identifiable event", "Box 2 - Amount of debt discharged", "Box 3 - Interest if included in box 2", "Box 4 - Debt description", "Box 5 - If checked, the debtor was personally liable", "Box 6 - Identifiable event code", "Box 7 - Fair market value of property"],
  "1099-DIV": ["FATCA Filing Requirements", "2nd TIN Notice", "Box 1a - Total ordinary dividends", "Box 1b - Qualified dividends", "Box 2a - Total capital gain distribution", "Box 2b - Unrecap. Sec. 1250 gain", "Box 2c - Section 1202 gain", "Box 2d - Collectibles (28%) gain", "Box 2e - Section 897 ordinary dividends", "Box 2f - Section 897 capital gain", "Box 3 - Nondividend distributions", "Box 4 - Federal income tax withheld", "Box 5 - Section 199A dividends", "Box 6 - Investment expenses", "Box 7 - Foreign tax paid", "Box 8 - Foreign country or U.S. possession", "Box 9 - Cash liquidation distributions", "Box 10 - Noncash liquidation distributions", "Box 12 - Exempt-interest dividends", "Box 13 - Specified private activity bond interest dividends",
    "Combined Federal/State Filing", "State 1", "State 1 - State Tax Withheld", "State 1 - State/Payer state number", "State 1 - State income", "State 1 - Local income tax withheld", "State 1 - Special Data Entries", "State 2", "State 2 - State Tax Withheld", "State 2 - State/Payer state number", "State 2 - State income", "State 2 - Local income tax withheld", "State 2 - Special Data Entries"],
  "1099-R": ["FATCA Filing Requirements", "Box 1 - Gross distribution", "Box 2a - Taxable amount", "Box 2b - Taxable amount not determined", "Box 2b - Total distribution", "Box 3 - Capital gain (included in box 2a)", "Box 4 - Federal income tax withheld", "Box 5 - Employee contributions/Desginated Roth contributions or insurance premiums", "Box 6 - Net unrealized appreciation in employer's securities", "Box 7 - Distribution code(s)", "IRA/SEP/SIMPLE", "Box 8 - Other/Amount", "Box 8 - Other/Percentage", "Box 9a - Your percentage of total distribution", "Box 9b - Total employee contributions", "Box 10 - Amount allocable to IRR within 5 years", "Box 11 - 1st year of designated Roth contributions", "Box 13 - Date of Payment",
    "Combined Federal/State Filing", "State 1", "State 1 - State Tax Withheld", "State 1 - State/Payer state number", "State 1 - State income", "State 1 - Local income tax withheld", "State 1 - Special Data Entries", "State 2", "State 2 - State Tax Withheld", "State 2 - State/Payer state number", "State 2 - State income", "State 2 - Local income tax withheld", "State 2 - Special Data Entries"],
  "5498": ["Box 1 - IRA Contribution", "Box 2 - Rollover Contributions", "Box 3 - Roth IRA Conversion Amount", "Box 4 - Recharacterized Contributions", "Box 5 - FMV of Account", "Box 6 - Life Insurance Cost", "Box 7 - Distribution Code(s)", "Box 8 - SEP Contributions", "Box 9 - SIMPLE Contributions", "Box 10 - ROTH IRA Contributions", "Box 11 - Check if RMD for 2026", "Box 12a - RMD Date", "Box 12b - RMD Amount", "Box 13a - Postponed/Late Contribution", "Box 13b - Year", "Box 13c - Code", "Box 13c - Postponed or Late Contribution Reason", "Box 14a - Repayments", "Box 14b - Code", "Box 15a - FMV of Certain Specified Assets", "Box 15b - Code(s)",
    "Combined Federal/State Filing", "State 1", "State tax withheld", "State/Payer's state number", "State income", "Local income tax withheld", "Special Data Entries"],
};
const dollars = (c: unknown): string => (Number(c) / 100).toFixed(2);
const usDate = (d: unknown): string => { const [y, m, day] = String(d).split("-"); return `${m}/${day}/${y}`; };
const utf8 = (s: unknown): string => { const t = String(s ?? ""); return /Ã[\u0080-\u00bf]|â€/.test(t) ? Buffer.from(t, "latin1").toString("utf8") : t; };
const clean = (s: unknown, max = 40): string => utf8(s).normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^A-Za-z0-9 #()&'/-]/g, "").trim().slice(0, max);

/** The draft file for one kind of form. It holds full tax numbers. `batch` is the request that filed it; without one, what has not been filed yet. */
export async function irisFile(q: Q, bank: Bank, year: number, type: Type, corrected: boolean, batch?: string): Promise<string> {
  const s: Settings = await settings(q), version = corrected ? "version > 1" : "version = 1";
  const rows = await many<Kept>(q, `select * from (select distinct on (customer, about) * from tax_form where year = $1 and type = $2 and ${version} and batch is not distinct from $3 order by customer, about, version desc) x order by id`, [year, type, batch ?? null]);
  const people = new Map((await many<{ id: string; kind: string; name: string; tax_secret: string | null; address: string | null }>(q, "select id, kind, name, tax_secret, address from customer where id = any($1)", [rows.map((r) => r.customer)])).map((p) => [p.id, p]));
  const lines = rows.map((f) => {
    const p = people.get(f.customer)!, tax = p.tax_secret ? show(p.tax_secret) : "", parts = clean(p.name, 80).split(" "), last = parts.length > 1 ? parts.pop()! : parts[0]!, street = (p.address ?? "").split(",")[0]!;
    const who = [type, year, "EIN", s.tin, "B", clean(bank.cfg.name), "", "", "", "", "", "US", clean(s.street, 35), "", clean(s.city), s.state, s.zip, "D", s.phone,
      // A trust, an estate or a business has an employer number and one name.
      ...(p.kind === "person" ? [tax ? "SSN" : "", tax ? `${tax.slice(0, 3)}-${tax.slice(3, 5)}-${tax.slice(5)}` : "", "I", "", "", clean(parts.join(" "), 20), "", clean(last, 20), ""] : [tax ? "EIN" : "", tax ? `${tax.slice(0, 2)}-${tax.slice(2)}` : "", "B", clean(p.name), "", "", "", "", ""]), "US", clean(street, 35), "", clean(s.city), s.state, s.zip, "", f.about || f.customer];
    const b = f.boxes, tail: (string | number)[] = TAIL[type].map(() => "");
    const put = (name: string, v: string | number): void => { const at = TAIL[type].findIndex((h) => h.startsWith(name)); if (at >= 0) tail[at] = v; };
    if (type === "1099-INT") { put("Box 1 ", dollars(b["1"])); put("Box 2 ", dollars(b["2"])); put("Box 4 ", dollars(b["4"])); }
    else if (type === "1098") { put("Box 1 ", dollars(b["1"])); put("Box 2 ", dollars(b["2"])); put("Box 3 ", usDate(b["3"])); put("Box 7 ", "Y"); }
    else if (type === "1099-C") { put("Box 1 ", usDate(b["1"])); put("Box 2 ", dollars(b["2"])); put("Box 4 ", clean(b["4"], 100)); put("Box 5 ", "Y"); put("Box 6 ", String(b["6"])); }
    else if (type === "1099-DIV") { put("Box 1a ", dollars(b["1a"])); put("Box 1b ", dollars(b["1b"])); }
    else if (type === "1099-R") { put("Box 1 - Gross", dollars(b["1"])); if (b["2a"] !== undefined) put("Box 2a ", dollars(b["2a"])); if (b["2b"] !== undefined) put("Box 2b - Taxable amount not determined", "Y"); put("Box 4 ", dollars(b["4"])); put("Box 7 ", String(b["7"])); put("IRA/SEP/SIMPLE", String(b["7b"] ?? "N")); }
    else { put("Box 1 ", dollars(b["1"])); put("Box 5 ", dollars(b["5"])); put("Box 7 ", String(b["7"])); put("Box 10 ", dollars(b["10"])); put("Box 11 ", String(b["11"])); }
    return csvRow([...who, ...tail]);
  });
  return [csvRow([...(type === "5498" ? HEAD_5498 : HEAD), ...TAIL[type]]), ...lines].join("\r\n") + "\r\n";
}

async function forgive(c: Ctx, x: { loan: string; amount: Cents; code: string; what: string }): Promise<object> {
  await c.q.query("select 1 from loan where id = $1 for update", [x.loan]);
  await c.q.query("select 1 from credit_line where id = $1 for update", [x.loan]);
  const l = await findCredit(c.q, x.loan), line = l?.kind === "line";
  if (l?.state?.status !== "lost") throw new RuleError("Only a debt that was written off can be forgiven. Write the loan or line off first.");
  const before = (await one<{ n: Cents }>(c.q, "select coalesce(sum(amount), 0)::bigint n from forgiven_debt where loan = $1", [x.loan]))!.n, most = l.state.lost - l.state.recovered - before;
  if (x.amount > most) throw new RuleError(`At most ${usd(most)} is still owed on this ${line ? "credit line" : "loan"}.`);
  await c.q.query("insert into forgiven_debt (id, loan, customer, day, amount, code, what, made_by) values ($1,$2,$3,$4,$5,$6,$7,$8)", [await next(c.q, "forgiven_no"), x.loan, l.customer, c.day, x.amount, x.code, x.what, by(c)]);
  const lang = await langOf(c.q, l.customer);
  await write(c, async ({ es }) => ({ customer: l.customer, kind: "debt-forgiven", about: x.loan, title: es ? "Perdonamos una deuda" : "We forgave a debt", body: es ? [`El ${c.day} perdonamos ${usd(x.amount)} de ${line ? "la línea de crédito" : "el préstamo"} ${x.loan}. Ya no debe esta parte.`, `Si es ${usd(await num(c, "form-1099c"))} o más, lo informamos al IRS en el formulario 1099-C. Una deuda perdonada puede contar como ingreso en sus impuestos.`] : [`On ${c.day} we forgave ${usd(x.amount)} of ${line ? "credit line" : "loan"} ${x.loan}. You no longer owe this part.`, `If it is ${usd(await num(c, "form-1099c"))} or more, we report it to the IRS on form 1099-C. A forgiven debt can count as income on your taxes.`] }), lang);
  return { loan: x.loan, forgiven: x.amount };
}

export const taxCommands = {
  "tax.make": def({ title: "Make the tax forms of a year", who: OFFICE, input: z.strictObject({ year: z.number().int().min(2000).max(2100) }), run: (c, x) => make(c, x.year) }),
  "tax.forgive": def({ title: "Forgive a written-off debt", who: LENDERS, input: z.strictObject({ loan: id, amount: money, code: z.enum(["A", "B", "C", "D", "E", "F", "G", "H"]).default("F"), what: text }), second: () => "Forgiving a debt needs a second person.", run: forgive }),
  "tax.b-notice": def({
    title: "Record an IRS notice about a wrong tax number", who: OFFICE, input: z.strictObject({ customer: id, noticeDay: date }),
    run: async (c, x) => {
      if (x.noticeDay > c.day) throw new RuleError("The notice cannot come after today.");
      if (!(await one(c.q, "select 1 from customer where id = $1 and kind = 'person'", [x.customer]))) throw new RuleError(`There is no person ${x.customer}.`);
      return bNotice(c, x.customer, x.noticeDay);
    },
  }),
  "tax.cure": def({
    title: "Stop holding tax back", who: OFFICE, hide: (x) => ({ ...x, ...(x.taxId ? { taxId: `(ends in ${x.taxId.slice(-4)})` } : {}) }),
    input: z.strictObject({ customer: id, how: z.enum(["w9", "ssa"]), taxId: z.string().regex(/^\d{9}$/, "A tax number has nine digits.").optional() }),
    run: async (c, x) => {
      const open = await many<{ reason: string }>(c.q, "select reason from withholding where customer = $1 and stopped is null", [x.customer]);
      const who = await one<{ tax_secret: string | null }>(c.q, "select tax_secret from customer where id = $1", [x.customer]);
      if (!who || (!open.length && who.tax_secret)) throw new RuleError("No tax is held back for this person.");
      if (!who.tax_secret && !x.taxId) throw new RuleError("Type the tax number from the W-9.");
      if (x.how !== "ssa" && open.some((o) => o.reason === "b-second")) throw new RuleError("After a second notice, a W-9 is not enough. The customer must bring the Social Security card or the IRS letter.");
      if (x.taxId) await c.q.query("update customer set tax_secret = $2, tax_last4 = $3 where id = $1", [x.customer, hide(x.taxId), x.taxId.slice(-4)]);
      await c.q.query("update withholding set stopped = $2, stop_how = $3 where customer = $1 and stopped is null", [x.customer, c.day, x.how]);
      return { customer: x.customer };
    },
  }),
  "held-tax.pay": def({
    title: "Send the held-back tax to the IRS", who: OFFICE, input: z.strictObject({}), second: () => "Sending money to the IRS needs a second person.",
    run: async (c) => {
      const rows = await many<{ id: number; tax: Cents }>(c.q, "select id, tax from backup_tax where paid is null order by id for update"), total = (await taxHeld(c.q)).customers;
      if (!total) throw new RuleError("No held-back tax is waiting.");
      const entry = await post(c, { kind: "tax-paid", memo: "Held-back tax sent to the IRS (pretend)" }, [[GL.taxHeld, total], [GL.fed, -total]]);
      await c.q.query("update backup_tax set paid = $2, paid_entry = $3 where id = any($1)", [rows.map((r) => r.id), c.day, entry]);
      await c.q.query("update task set done = $1, done_by = $2 where area = 'letters' and text like 'Send the held-back tax to the IRS%' and done is null", [c.day, by(c)]);
      return { paid: total };
    },
  }),
  "tax.file": def({
    title: "Make the file of tax forms for the IRS", who: OFFICE, input: z.strictObject({ year: z.number().int().min(2000).max(2100), type: z.enum(TYPES), corrected: z.boolean().default(false) }),
    second: () => "The file holds full tax numbers. It needs a second person.",
    run: async (c, x) => {
      // Each form and each correction goes in one file only.
      const taken = await c.q.query(`update tax_form set batch = $3 where year = $1 and type = $2 and batch is null and ${x.corrected ? "version > 1" : "version = 1"}`, [x.year, x.type, c.command]);
      if (!taken.rowCount) throw new RuleError("There is no new form to put in a file. Make the forms first.");
      await finishTask(c, "letters", x.type === "5498" ? `tax-file-5498-${x.year}` : `tax-file-${x.year}`);
      return { ready: c.command };
    },
  }),
};

/** At the end of a year, keeps how much interest each home loan had paid, so that the next year counts only its own. */
export async function snapshotLoans(c: Ctx): Promise<void> {
  await c.q.query(`insert into home_year select id, $1, (state->>'interestPaid')::bigint, (state->>'principal')::bigint from credits where ((kind = 'loan' and purpose = 'Home') or product = 'home') and state is not null
    on conflict (loan, year) do update set interest = excluded.interest, principal = excluded.principal`, [yearOf(c.day)]);
}
export async function taxProof(q: Q): Promise<string[]> {
  const bad = await many<{ entry: number }>(q, `select entry from (select entry, sum(tax)::bigint tax from backup_tax group by entry) b where b.tax <> coalesce((select -sum(l.amount) from line l where l.entry = b.entry and l.acct = '2340'), 0)`);
  return bad.map((r) => `Held-back tax: entry ${r.entry} does not agree with the list of held-back tax.`);
}
