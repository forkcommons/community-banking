// Tax forms: 1099-INT, 1098 and 1099-C, copies for customers, a draft file for the IRS (IRIS CSV), and held-back tax.
import { add, GL, nextBusinessDay, RuleError, usd, yearOf } from "@cb/engine";
import type { Cents, LoanState, LoanTerms } from "@cb/engine";
import { z } from "zod";
import { date, def, id, money, OFFICE, text, LENDERS } from "../../define.ts";
import { many, one } from "../../db.ts";
import type { Bank, Q } from "../../db.ts";
import { post, taxHeld } from "../../ledger.ts";
import type { Ctx } from "../../ledger.ts";
import { interestFor } from "../../reports.ts";
import { hide, show } from "../../secrets.ts";
import { addTask, finishTask } from "../../shared.ts";
import { bNotice } from "./backup.ts";
import { by, next, num, settings, write } from "./core.ts";
import type { Settings } from "./core.ts";

export const TYPES = ["1099-INT", "1098", "1099-C"] as const;
export type Type = (typeof TYPES)[number];
export interface Form { type: Type; customer: string; name: string; about: string; boxes: Record<string, string | number> }

/** What each form would say for a year, from the books as they are now. */
export async function amounts(q: Q, bank: Bank, year: number): Promise<Form[]> {
  const held = new Map((await many<{ customer: string; tax: Cents }>(q, "select customer, sum(tax)::bigint tax from backup_tax where day between $1 and $2 group by customer", [`${year}-01-01`, `${year}-12-31`])).map((r) => [r.customer, r.tax]));
  // The early penalty of a certificate is the fee line of the entry that closed it.
  const penalty = new Map((await many<{ customer: string; n: Cents }>(q, "select e.customer, sum(-l.amount)::bigint n from entry e join line l on l.entry = e.id where e.kind = 'close' and l.acct = $3 and e.day between $1 and $2 group by e.customer", [`${year}-01-01`, `${year}-12-31`, GL.inFees])).map((r) => [r.customer, r.n]));
  const out: Form[] = (await interestFor(q, bank, year, [...held.keys()])).map((r) => ({ type: "1099-INT", customer: r.id, name: r.name, about: "", boxes: { "1": r.amount, "2": penalty.get(r.id) ?? 0, "4": held.get(r.id) ?? 0 } }));
  const limit = async (rule: string): Promise<number> => Number((await one<{ value: string }>(q, "select value from rule where id = $1 and from_day <= $2 order by from_day desc limit 1", [rule, `${year}-12-31`]))?.value ?? 60_000);
  const homes = await many<{ loan: string; customer: string; name: string; address: string | null; terms: LoanTerms; state: LoanState; upto: Cents | null; before: Cents | null; left: Cents | null }>(q, `select l.id loan, l.customer, c.name, c.address, l.terms, l.state, y.interest upto, p.interest "before", p.principal "left"
    from loan l join customer c on c.id = l.customer left join home_year y on y.loan = l.id and y.year = $1 left join home_year p on p.loan = l.id and p.year = $1 - 1
    where l.purpose = 'Home' and c.kind = 'person' and l.state is not null and l.terms->>'start' <= $2 order by l.id`, [year, `${year}-12-31`]);
  const min1098 = await limit("form-1098");
  for (const h of homes) {
    const paid = (h.upto ?? h.state.interestPaid) - (h.before ?? 0);
    if (paid >= min1098) out.push({ type: "1098", customer: h.customer, name: h.name, about: h.loan, boxes: { "1": paid, "2": h.left ?? h.terms.principal, "3": h.terms.start, "8": h.address ?? "" } });
  }
  const min1099c = await limit("form-1099c");
  for (const f of await many<{ loan: string; customer: string; name: string; day: string; amount: Cents; code: string; what: string }>(q, "select f.loan, f.customer, c.name, max(f.day) \"day\", sum(f.amount)::bigint amount, min(f.code) code, min(f.what) what from forgiven_debt f join customer c on c.id = f.customer where f.day between $1 and $2 group by f.loan, f.customer, c.name order by f.loan", [`${year}-01-01`, `${year}-12-31`])) {
    if (f.amount >= min1099c) out.push({ type: "1099-C", customer: f.customer, name: f.name, about: f.loan, boxes: { "1": f.day, "2": f.amount, "4": f.what, "6": f.code } });
  }
  return out;
}

const BOXES: Record<Type, Record<string, string>> = {
  "1099-INT": { "1": "Interest income", "2": "Early withdrawal penalty", "4": "Federal income tax withheld" },
  "1098": { "1": "Mortgage interest received", "2": "Principal still owed", "3": "Day the loan was made", "8": "Address of the property" },
  "1099-C": { "1": "Day of the event", "2": "Amount of debt cancelled", "4": "What the debt was", "6": "Event code" },
};
const MONEY = new Set(["1099-INT:1", "1099-INT:2", "1099-INT:4", "1098:1", "1098:2", "1099-C:2"]);
export const boxText = (type: Type, boxes: Record<string, string | number>): [string, string, string][] => Object.entries(boxes).map(([b, v]) => [b, BOXES[type][b] ?? b, MONEY.has(`${type}:${b}`) ? usd(Number(v)) : String(v)]);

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
    const letter = await write(c, { customer: f.customer, kind: "tax-form", about: `${f.type}:${year}`, title: `${f.version > 1 ? "CORRECTED " : ""}Form ${f.type} for ${year} (copy for you)`, body: [
      `From ${c.bank.cfg.name}, ${s.address}. Tax number of the payer: ${s.tin} (made up).${f.about ? ` Loan ${f.about}.` : ""}`,
      "| Box | What it is | Amount |",
      ...boxText(f.type, f.boxes).map((r) => `| ${r.join(" | ")} |`),
      "This is important tax information. It goes to the IRS. This copy is a draft of a practice program, not an official form.",
    ] });
    await c.q.query("insert into tax_form (id, year, type, customer, about, version, boxes, letter, made, made_by) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)", [await next(c.q, "tax_form_no"), year, f.type, f.customer, f.about, f.version, f.boxes, letter, c.day, by(c)]);
  }
  if (todo.length) {
    // IRS Publication 1220, section 6: copies to people by January 31, the file to the IRS by March 31 (electronic).
    await addTask(c, { area: "letters", text: `Send the ${year} tax form copies to customers`, due: nextBusinessDay(`${year + 1}-01-31`), who: "operations", page: "tax-forms", about: `tax-copies-${year}` });
    await addTask(c, { area: "letters", text: `Send the ${year} tax forms to the IRS`, due: nextBusinessDay(`${year + 1}-03-31`), who: "operations", page: "tax-forms", about: `tax-file-${year}` });
  }
  return { made: todo.filter((f) => f.version === 1).length, corrected: todo.filter((f) => f.version > 1).length };
}

// The columns of the IRS's CSV templates for tax year 2025, in order. See docs in the report: this file was not sent to the IRS.
const HEAD = ["Form Type", "Tax Year", "Payer TIN Type", "Payer Taxpayer ID Number", "Payer Name Type", "Payer Business or Entity Name Line 1", "Payer Business or Entity Name Line 2", "Payer First Name", "Payer Middle Name", "Payer Last Name", "Payer Suffix", "Payer Country", "Payer Address Line 1", "Payer Address Line 2", "Payer City/Town", "Payer State/Province/Territory", "Payer ZIP/Postal Code", "Payer Phone Type", "Payer Phone",
  "Recipient TIN Type", "Recipient Taxpayer ID Number", "Recipient Name Type", "Recipient Business or Entity Name Line 1", "Recipient Business or Entity Name Line 2", "Recipient First Name", "Recipient Middle Name", "Recipient Last Name", "Recipient Suffix", "Recipient Country", "Recipient Address Line 1", "Recipient Address Line 2", "Recipient City/Town", "Recipient State/Province/Territory", "Recipient ZIP/Postal Code", "Office Code", "Form Account Number"];
const TAIL: Record<Type, string[]> = {
  "1099-INT": ["FATCA Filing Requirements", "2nd TIN Notice", "Payer's RTN", "Box 1 - Interest Income", "Box 2 - Early withdrawal penalty", "Box 3 - Interest on U.S. Savings Bonds and Treasury obligations", "Box 4 - Federal income tax withheld", "Box 5 - Investment expenses", "Box 6 - Foreign tax paid", "Box 7 - Foreign country or U.S. territory", "Box 8 - Tax-exempt interest", "Box 9 - Specified private activity bond interest", "Box 10 - Market discount", "Box 11 - Bond premium", "Box 12 - Bond premium on Treasury obligations", "Box 13 - Bond premium on tax-exempt bond", "Box 14 - Tax-exempt and tax credit bond CUSIP no.",
    "Combined Federal/State Filing", "State 1", "State 1 - State Tax Withheld", "State 1 - State/Payer state number", "State 1 - State income", "State 1 - Local income tax withheld", "State 1 - Special Data Entries", "State 2", "State 2 - State Tax Withheld", "State 2 - State/Payer state number", "State 2 - State income", "State 2 - Local income tax withheld", "State 2 - Special Data Entries"],
  "1098": ["Box 1 - Mortgage interest received", "Box 2 - Outstanding mortgage principal", "Box 3 - Mortgage Origination Date", "Box 4 - Refund of Overpaid Interest", "Box 5 - Mortgage Insurance Premiums", "Box 6 - Points paid on purchase of principal residence", "Box 7 - Same Payer Address as Property", "Box 8 - Address or description of property", "Country", "Address Line 1", "Address Line 2", "City/Town", "State/Province/Territory", "ZIP/Postal Code", "Provide a Legal Description", "Box 9 - Number of Properties", "Box 10 - Other", "Box 11 - Mortgage Acquisition Date"],
  "1099-C": ["Box 1 - Date of identifiable event", "Box 2 - Amount of debt discharged", "Box 3 - Interest if included in box 2", "Box 4 - Debt description", "Box 5 - If checked, the debtor was personally liable", "Box 6 - Identifiable event code", "Box 7 - Fair market value of property"],
};
const dollars = (c: unknown): string => (Number(c) / 100).toFixed(2);
const usDate = (d: unknown): string => { const [y, m, day] = String(d).split("-"); return `${m}/${day}/${y}`; };
const utf8 = (s: unknown): string => { const t = String(s ?? ""); return /Ã[\u0080-\u00bf]|â€/.test(t) ? Buffer.from(t, "latin1").toString("utf8") : t; };
const clean = (s: unknown, max = 40): string => utf8(s).normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^A-Za-z0-9 #()&'/-]/g, "").trim().slice(0, max);
const csv = (row: (string | number)[]): string => row.map((v) => { const s = String(v); return /[",\n\r]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s; }).join(",");

/** The draft file for one kind of form. It holds full tax numbers. */
export async function irisFile(q: Q, bank: Bank, year: number, type: Type, corrected: boolean): Promise<string> {
  const s: Settings = await settings(q);
  const rows = corrected
    ? await many<Kept>(q, "select distinct on (customer, about) * from tax_form where year = $1 and type = $2 and version > 1 order by customer, about, version desc", [year, type])
    : await many<Kept>(q, "select * from tax_form where year = $1 and type = $2 and version = 1 order by id", [year, type]);
  const people = new Map((await many<{ id: string; name: string; tax_secret: string | null; address: string | null }>(q, "select id, name, tax_secret, address from customer where id = any($1)", [rows.map((r) => r.customer)])).map((p) => [p.id, p]));
  const lines = rows.map((f) => {
    const p = people.get(f.customer)!, tax = p.tax_secret ? show(p.tax_secret) : "", parts = clean(p.name, 80).split(" "), last = parts.length > 1 ? parts.pop()! : parts[0]!, street = (p.address ?? "").split(",")[0]!;
    const who = [type, year, "EIN", s.tin, "B", clean(bank.cfg.name), "", "", "", "", "", "US", clean(s.street, 35), "", clean(s.city), s.state, s.zip, "D", s.phone,
      tax ? "SSN" : "", tax ? `${tax.slice(0, 3)}-${tax.slice(3, 5)}-${tax.slice(5)}` : "", "I", "", "", clean(parts.join(" "), 20), "", clean(last, 20), "", "US", clean(street, 35), "", clean(s.city), s.state, s.zip, "", f.about || f.customer];
    const b = f.boxes, tail: (string | number)[] = TAIL[type].map(() => "");
    const put = (name: string, v: string | number): void => { tail[TAIL[type].findIndex((h) => h.startsWith(name))] = v; };
    if (type === "1099-INT") { put("Box 1 ", dollars(b["1"])); put("Box 2 ", dollars(b["2"])); put("Box 4 ", dollars(b["4"])); }
    else if (type === "1098") { put("Box 1 ", dollars(b["1"])); put("Box 2 ", dollars(b["2"])); put("Box 3 ", usDate(b["3"])); put("Box 7 ", "Y"); }
    else { put("Box 1 ", usDate(b["1"])); put("Box 2 ", dollars(b["2"])); put("Box 4 ", clean(b["4"], 100)); put("Box 5 ", "Y"); put("Box 6 ", String(b["6"])); }
    return csv([...who, ...tail]);
  });
  return [csv([...HEAD, ...TAIL[type]]), ...lines].join("\r\n") + "\r\n";
}

async function forgive(c: Ctx, x: { loan: string; amount: Cents; code: string; what: string }): Promise<object> {
  const l = await one<{ customer: string; state: LoanState | null }>(c.q, "select customer, state from loan where id = $1 for update", [x.loan]);
  if (l?.state?.status !== "lost") throw new RuleError("Only a debt that was written off can be forgiven. Write the loan off first.");
  const before = (await one<{ n: Cents }>(c.q, "select coalesce(sum(amount), 0)::bigint n from forgiven_debt where loan = $1", [x.loan]))!.n, most = l.state.lost - l.state.recovered - before;
  if (x.amount > most) throw new RuleError(`At most ${usd(most)} is still owed on this loan.`);
  await c.q.query("insert into forgiven_debt (id, loan, customer, day, amount, code, what, made_by) values ($1,$2,$3,$4,$5,$6,$7,$8)", [await next(c.q, "forgiven_no"), x.loan, l.customer, c.day, x.amount, x.code, x.what, by(c)]);
  await write(c, { customer: l.customer, kind: "debt-forgiven", about: x.loan, title: "We forgave a debt", body: [`On ${c.day} we forgave ${usd(x.amount)} of loan ${x.loan}. You no longer owe this part.`, `If it is ${usd(await num(c, "form-1099c"))} or more, we report it to the IRS on form 1099-C. A forgiven debt can count as income on your taxes.`] });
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
      const ready = await one(c.q, `select 1 from tax_form where year = $1 and type = $2 and ${x.corrected ? "version > 1" : "version = 1"} limit 1`, [x.year, x.type]);
      if (!ready) throw new RuleError("There is no such form to put in a file. Make the forms first.");
      await finishTask(c, "letters", `tax-file-${x.year}`);
      return { ready: c.command };
    },
  }),
};

/** At the end of a year, keeps how much interest each home loan had paid, so that the next year counts only its own. */
export async function snapshotLoans(c: Ctx): Promise<void> {
  await c.q.query(`insert into home_year select id, $1, (state->>'interestPaid')::bigint, (state->>'principal')::bigint from loan where purpose = 'Home' and state is not null
    on conflict (loan, year) do update set interest = excluded.interest, principal = excluded.principal`, [yearOf(c.day)]);
}
export async function taxProof(q: Q): Promise<string[]> {
  const bad = await many<{ entry: number }>(q, `select entry from (select entry, sum(tax)::bigint tax from backup_tax group by entry) b where b.tax <> coalesce((select -sum(l.amount) from line l where l.entry = b.entry and l.acct = '2340'), 0)`);
  return bad.map((r) => `Held-back tax: entry ${r.entry} does not agree with the list of held-back tax.`);
}
