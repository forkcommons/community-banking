// Home loan data for the HMDA loan/application register: 12 CFR part 1003, 12 CFR 1003.4(a), and the FFIEC filing guide.
// The file is pipe-delimited: one transmittal sheet row and one row of 110 fields for each loan or application.
import { daysBetween, makeUli, RuleError, ruleOn, uliValid, yearOf } from "@cb/engine";
import type { Cents, Day } from "@cb/engine";
import { loadRules, many, one } from "../../db.ts";
import type { Bank, Q } from "../../db.ts";
import type { Ctx } from "../../ledger.ts";
import { settings } from "../letters/core.ts";

export interface HmdaSetup { lei: string; contact: string; phone: string; email: string; street: string; city: string; state: string; zip: string; agency: string }
export async function hmdaSetup(q: Q, bank: Bank): Promise<HmdaSetup> {
  const s = await settings(q), raw = new Map((await many<{ key: string; value: unknown }>(q, "select key, value from setting where key like 'hmda.%'")).map((r) => [r.key, r.value]));
  const str = (k: string, d: string): string => { const v = raw.get(`hmda.${k}`); return typeof v === "string" ? v : d; };
  return { lei: str("lei", "99990000000000000001"), contact: str("contact", "Compliance Officer (made up)"), phone: str("phone", s.phone), email: str("email", "compliance@example.test"), street: str("street", s.street), city: str("city", s.city), state: str("state", s.state), zip: str("zip", s.zip), agency: str("agency", bank.cfg.kind === "cu" ? "5" : "3") };
}
export async function saveHmdaSetup(c: Ctx, x: Partial<HmdaSetup>): Promise<HmdaSetup> {
  for (const [k, v] of Object.entries(x)) if (v !== undefined) await c.q.query("insert into setting (key, value) values ($1, $2) on conflict (key) do update set value = excluded.value", [`hmda.${k}`, JSON.stringify(v)]);
  return hmdaSetup(c.q, c.bank);
}
/** Saves what staff typed for one loan. Later entries add to it and do not wipe the rest. */
export async function saveHmdaData(c: Ctx, loan: string, values: Record<string, unknown>): Promise<void> {
  if (!(await one(c.q, "select 1 from loan where id = $1", [loan]))) throw new RuleError(`There is no loan ${loan}.`);
  const clean = Object.fromEntries(Object.entries(values).filter(([, v]) => v !== undefined));
  await c.q.query("insert into hmda_data (loan, values, day, made_by) values ($1,$2,$3,$4) on conflict (loan) do update set values = hmda_data.values || excluded.values, day = excluded.day, made_by = excluded.made_by", [loan, JSON.stringify(clean), c.day, c.staff === "system" ? null : c.staff]);
}

export interface HmdaRow {
  id: string; customer: string; name: string; born: Day | null; status: string; purpose: string; fee: Cents; principal: Cents; rate: string; count: number; start: Day;
  asked: Day; decided: Day | null; outcome: string | null; use: string | null; income: Cents | null; dti: string | null; score: number | null; reasons: string[] | null;
  value: Cents | null; what: string | null; ethnicity: string | null; race: string | null; sex: string | null; age: number | null; co: boolean; values: Record<string, unknown>;
}
export interface HmdaLine { row: HmdaRow; uli: string; action: string | null; actionDate: Day | null; fields: string[]; missing: string[] }
export interface HmdaCheck { id: string; name: string; pass: boolean | null; text: string }
export interface HmdaReport {
  day: Day; year: number; from: Day; to: Day; setup: HmdaSetup; lines: HmdaLine[]; checks: HmdaCheck[];
  partial: { applies: boolean; closed: number[]; open: number[]; limitClosed: number; limitOpen: number; closedExempt: boolean; openExempt: boolean; cite: string; url: string; note: string };
  rows: (string | number | null)[][]; heads: string[];
  counts: { lines: number; filed: number; missing: number };
}
const ethCode: Record<string, string> = { hispanic: "1", "not-hispanic": "2", "not-given": "3" };
const raceCode: Record<string, string> = { native: "1", asian: "2", black: "3", pacific: "4", white: "5", more: "6", "not-given": "6" };
const sexCode: Record<string, string> = { male: "1", female: "2", "not-given": "3" };
const money = (c: Cents): string => (c % 100 === 0 ? String(c / 100) : (c / 100).toFixed(2));
const ymd = (d: Day): string => d.replaceAll("-", "");

export async function hmdaRows(q: Q, from: Day, to: Day): Promise<HmdaRow[]> {
  return many<HmdaRow>(q, `select l.id, l.customer, c.name, c.born, l.status, l.purpose, l.fee, (l.terms->>'principal')::bigint principal, l.terms->>'rate' rate, (l.terms->>'count')::int count, (l.terms->>'start')::date start,
    f.asked, f.decided, f.outcome, f.use, f.income, f.dti, f.score, f.reasons,
    (select sum(co.value)::bigint from pledge p join collateral co on co.id = p.collateral where p.loan = l.id and co.kind in ('house','land')) value,
    (select co.what from pledge p join collateral co on co.id = p.collateral where p.loan = l.id and co.kind = 'house' order by co.id limit 1) what,
    x.ethnicity, x.race, x.sex, x.age, coalesce(h.values, '{}') values,
    exists (select 1 from app_party a where a.loan = l.id and a.role = 'co') co
    from app_file f join loan l on l.id = f.loan join customer c on c.id = l.customer
    left join app_fair x on x.loan = f.loan left join hmda_data h on h.loan = l.id
    where f.use in ('buy-home','refinance-home','home-equity') and f.asked between $1 and $2 order by l.id`, [from, to]);
}
function actionOf(r: HmdaRow): { code: string | null; date: Day | null } {
  if (["active", "paid", "lost"].includes(r.status)) return { code: "1", date: r.start ?? r.asked };
  if (r.outcome === "yes" && r.status === "declined") return { code: "2", date: r.decided ?? r.asked };
  if (r.outcome === "no") return { code: "3", date: r.decided ?? r.asked };
  if (r.outcome === "counter" || r.status === "declined") return { code: "4", date: r.decided ?? r.asked };
  if (r.outcome === "incomplete") return { code: "5", date: r.decided ?? r.asked };
  return { code: null, date: null };
}
const DENIAL: Record<string, string> = { "debts-high": "1", debt: "1", "job-short": "2", "job-irregular": "2", "job-unknown": "2", "no-file": "3", "history-short": "3", "bad-with-us": "3", "late-others": "3", collection: "3", garnish: "3", foreclosure: "3", bankruptcy: "3", inquiries: "3", "income-low": "5", "income-unknown": "6", "refs-unknown": "6", "home-unknown": "6", collateral: "4", incomplete: "7", other: "9" };
const purposeDefault = (r: HmdaRow): string => (r.use === "buy-home" ? "1" : r.use === "refinance-home" ? "31" : "4");

/** Works out the 110 fields of one loan or application. Empty strings are fields that staff have not typed yet. */
export function hmdaLine(r: HmdaRow, setup: HmdaSetup): HmdaLine {
  const v = (k: string): string => (r.values[k] === undefined || r.values[k] === null ? "" : String(r.values[k]).trim());
  const pick = (k: string, d: string): string => v(k) || d;
  const flag = (k: string): boolean => r.values[k] === true || r.values[k] === "true";
  const moneyOf = (k: string): Cents | null => (r.values[k] === undefined || r.values[k] === null || r.values[k] === "" ? null : Number(r.values[k]));
  const { code: action, date: actionDate } = actionOf(r), a = action ?? "";
  const street = v("propertyStreet") || (r.what ?? "").replace(/^(House|Building|Property) at /i, "");
  const city = v("propertyCity"), state = v("propertyState"), zip = v("propertyZip"), county = v("county"), tract = v("censusTract");
  const occupancy = v("occupancy");
  const body = `${setup.lei.toUpperCase()}${r.id.replace(/[^A-Za-z0-9]/g, "").toUpperCase()}`;
  const uli = makeUli(body);
  const missing: string[] = [];
  if (!street) missing.push("property street");
  if (!city) missing.push("property city");
  if (!state) missing.push("property state");
  if (!zip) missing.push("property ZIP code");
  if (!/^\d{5}$/.test(county)) missing.push("county FIPS code");
  if (!/^\d{11}$/.test(tract)) missing.push("census tract");
  if (!/^[1-3]$/.test(occupancy)) missing.push("occupancy type");
  const rateSpread = v("rateSpread");
  if ((a === "1" || a === "2") && !/^-?\d+(\.\d{1,15})?$/.test(rateSpread)) missing.push("rate spread");
  if ((a === "1" || a === "2") && actionDate === null) missing.push("action date");
  const propValue = moneyOf("propertyValue") ?? r.value;
  const costs = a === "1";
  const totalCosts = moneyOf("totalCosts") ?? r.fee, origCharges = moneyOf("originationCharges") ?? r.fee, discount = moneyOf("discountPoints") ?? 0, credits = moneyOf("lenderCredits") ?? 0;
  const income = r.income === null ? "NA" : String(Math.round(r.income / 100_000));
  const age = r.age ?? (r.born ? Math.floor(daysBetween(r.born, r.asked) / 365.25) : null);
  const denied = a === "3", reasons = denied ? (r.reasons ?? []).map((x) => DENIAL[x] ?? "9") : [];
  const den = [0, 1, 2, 3].map((i) => reasons[i] ?? (i === 0 && !denied ? "10" : ""));
  const model = pick("creditModel", "8");
  const f = new Array<string>(110).fill("");
  const set = (n: number, val: string): void => { f[n - 1] = val; };
  set(1, "2"); set(2, setup.lei.toUpperCase()); set(3, uli); set(4, ymd(r.asked)); set(5, pick("loanType", "1")); set(6, pick("purpose", purposeDefault(r))); set(7, pick("preapproval", "2")); set(8, pick("construction", "1")); set(9, occupancy);
  set(10, money(r.principal)); set(11, a); set(12, actionDate ? ymd(actionDate) : ""); set(13, street || "NA"); set(14, city || "NA"); set(15, state || "NA"); set(16, zip || "NA"); set(17, county || "NA"); set(18, tract || "NA");
  set(19, ethCode[r.ethnicity ?? ""] ?? "3"); set(25, r.co ? "3" : "5"); set(31, "2"); set(32, r.co ? "2" : "4");
  set(33, raceCode[r.race ?? ""] ?? "6"); set(41, r.co ? "6" : "8"); set(49, "2"); set(50, r.co ? "2" : "4");
  set(51, sexCode[r.sex ?? ""] ?? "3"); set(52, r.co ? "3" : "5"); set(53, "2"); set(54, r.co ? "2" : "4");
  set(55, age === null ? "8888" : String(age)); set(56, r.co ? "8888" : "9999"); set(57, income); set(58, pick("purchaser", "0"));
  set(59, a === "1" || a === "2" ? rateSpread || "NA" : rateSpread || "NA");
  set(60, a === "1" || a === "2" ? pick("hoepa", "2") : pick("hoepa", "3")); set(61, pick("lien", r.use === "home-equity" ? "2" : "1"));
  set(62, r.score === null ? "8888" : String(r.score)); set(63, r.co ? "8888" : "9999"); set(64, model); set(65, model === "8" ? pick("creditModelText", "Made-up credit score of this prototype") : ""); set(66, r.co ? "9" : "10");
  set(68, den[0]!); set(69, den[1]!); set(70, den[2]!); set(71, den[3]!); set(72, denied && reasons.includes("9") ? pick("denialText", "Other reason given by the bank") : "");
  set(73, costs ? money(totalCosts) : "NA"); set(74, "NA"); set(75, costs ? money(origCharges) : "NA"); set(76, costs && discount > 0 ? money(discount) : costs ? "" : "NA"); set(77, costs && credits > 0 ? money(credits) : costs ? "" : "NA");
  set(78, r.rate); set(79, pick("prepaymentTerm", "0")); set(80, r.dti ?? "NA"); set(81, propValue && propValue > 0 ? ((r.principal / propValue) * 100).toFixed(2) : "NA"); set(82, pick("term", String(r.count))); set(83, pick("introMonths", "NA"));
  set(84, flag("balloon") ? "1" : "2"); set(85, flag("interestOnly") ? "1" : "2"); set(86, flag("negativeAmort") ? "1" : "2"); set(87, flag("otherNonAmort") ? "1" : "2");
  set(88, propValue ? money(propValue) : "NA"); set(89, "3"); set(90, "5"); set(91, pick("units", "1")); set(92, "NA"); set(93, pick("submission", "1")); set(94, pick("payable", "1")); set(95, v("nmlsr") || "NA");
  const aus = pick("aus", "6");
  set(96, aus); set(102, pick("ausResult", aus === "6" ? "17" : "17")); set(108, flag("reverse") ? "1" : "2"); set(109, flag("openEnd") ? "1" : "2"); set(110, flag("business") ? "1" : "2");
  return { row: r, uli, action, actionDate, fields: f, missing };
}

export async function hmdaPartial(q: Q, bank: Bank, day: Day): Promise<HmdaReport["partial"]> {
  const rules = await loadRules(q, bank.cfg.kind), y = yearOf(day);
  const limitClosed = Number(ruleOn(rules, "hmda-partial-closed", bank.cfg.kind, day)?.value ?? 500), limitOpen = Number(ruleOn(rules, "hmda-partial-open", bank.cfg.kind, day)?.value ?? 500);
  const closedCount = async (yr: number): Promise<number> => Number((await one<{ n: number }>(q, `select count(*) n from loan l left join app_file f on f.loan = l.id
    where l.status in ('active','paid','lost') and (f.use in ('buy-home','refinance-home','home-equity') or (f.use is null and l.purpose = 'Home')) and extract(year from (l.terms->>'start')::date) = $1`, [yr]))!.n);
  const openCount = async (yr: number): Promise<number> => Number((await one<{ n: number }>(q, "select count(*) n from credit_line where kind = 'home' and status in ('open','closed','lost') and extract(year from asked) = $1", [yr]))!.n);
  const closed = [await closedCount(y - 1), await closedCount(y - 2)], open = [await openCount(y - 1), await openCount(y - 2)];
  const closedExempt = closed.every((n) => n < limitClosed), openExempt = open.every((n) => n < limitOpen);
  return { applies: closedExempt || openExempt, closed, open, limitClosed, limitOpen, closedExempt, openExempt, cite: "12 CFR 1003.3(d)", url: "https://www.ecfr.gov/current/title-12/section-1003.3",
    note: "A small insured bank or credit union is partly exempt from collecting some home loan data if it made fewer than 500 closed-end home loans or fewer than 500 open-end lines in each of the two years before. The program can still report all of the data (12 CFR 1003.3(d)(4))." };
}

const HEADS = ["Loan", "Action", "Action date", "Purpose", "ULI", "Property", "County", "Census tract", "Rate spread", "$Amount", ">$Loan costs", "$Points", "$Origination charges", "Occupancy", "Lien", "Ethnicity", "Race", "Sex", "Age", "Missing"];
function tableRow(l: HmdaLine): (string | number | null)[] {
  const f = l.fields, r = l.row;
  return [r.id, l.action ?? "open", l.actionDate, f[5]!, l.uli, [f[12], f[13], f[14], f[15]].filter((x) => x && x !== "NA").join(", "), f[16]!, f[17]!, f[58]!, r.principal, f[72]!, f[75]!, f[74]!, f[8]!, f[60]!, r.ethnicity ?? "not given", r.race ?? "not given", r.sex ?? "not given", f[54]!, l.missing.join("; ") || "nothing"];
}

export async function hmdaReport(q: Q, bank: Bank, day: Day, from: Day, to: Day): Promise<HmdaReport> {
  const setup = await hmdaSetup(q, bank), partial = await hmdaPartial(q, bank, day), rows = await hmdaRows(q, from, to), lines = rows.map((r) => hmdaLine(r, setup));
  const filed = lines.filter((l) => l.action !== null), checks: HmdaCheck[] = [];
  const check = (id: string, name: string, bad: string[], okText: string): void => {
    if (!filed.length) checks.push({ id, name, pass: null, text: "No loans or applications with a final action in this period." });
    else if (bad.length) checks.push({ id, name, pass: false, text: bad.join(" ") });
    else checks.push({ id, name, pass: true, text: okText });
  };
  check("syntax", "Each row has 110 fields and the right record number", filed.filter((l) => l.fields.length !== 110 || l.fields[0] !== "2").map((l) => `Loan ${l.row.id}: row does not have 110 fields.`), `${filed.length} rows of 110 fields.`);
  check("uli", "Each ULI ends with its two check digits (Appendix C)", filed.filter((l) => !uliValid(l.uli)).map((l) => `Loan ${l.row.id}: ULI ${l.uli} fails the check digit.`), "Every ULI has a check digit that agrees with appendix C.");
  check("dates", "Dates are YYYYMMDD and the action is not before the application", filed.filter((l) => !/^\d{8}$/.test(l.fields[3]!) || !/^\d{8}$/.test(l.fields[11]!) || l.fields[11]! < l.fields[3]!).map((l) => `Loan ${l.row.id}: application date ${l.fields[3]}, action date ${l.fields[11]}.`), "Every application date and action date is in order.");
  check("location", "County is 5 digits and census tract is 11 digits", filed.filter((l) => !/^\d{5}$/.test(l.fields[16]!) || !/^\d{11}$/.test(l.fields[17]!)).map((l) => `Loan ${l.row.id}: county ${l.fields[16]}, census tract ${l.fields[17]}.`), "Every county and census tract has the right shape.");
  check("rate-spread", "Rate spread is reported for a loan made or approved", filed.filter((l) => (l.action === "1" || l.action === "2") && !/^-?\d+(\.\d{1,15})?$/.test(l.fields[58]!)).map((l) => `Loan ${l.row.id}: rate spread is missing or not a number.`), "Every loan made or approved has a rate spread.");
  const discBad = filed.filter((l) => l.action === "1" && l.fields[75]! !== "" && Number(l.fields[75]) > (l.row.principal / 100) * 0.15);
  check("points", "Discount points are not more than 15% of the loan (quality edit Q616)", discBad.map((l) => `Loan ${l.row.id}: discount points are more than 15% of the loan.`), "No discount points are above 15% of the loan.");
  const cltvBad = filed.filter((l) => l.fields[80] !== "NA" && Number(l.fields[80]) >= 150);
  check("cltv", "Combined loan to value is less than 150 (quality edit Q651)", cltvBad.map((l) => `Loan ${l.row.id}: combined loan to value is ${l.fields[80]}%.`), "Every combined loan to value is under 150%.");
  const nmlsrBad = filed.filter((l) => l.fields[94] !== "NA" && !/^\d{4,12}$/.test(l.fields[94]!));
  check("nmlsr", "Mortgage loan originator number has 4 to 12 digits (edits V695 and Q621)", nmlsrBad.map((l) => `Loan ${l.row.id}: NMLSR number ${l.fields[94]}.`), "Every originator number has 4 to 12 digits.");
  const denialBad = filed.filter((l) => {
    const got = [l.fields[67], l.fields[68], l.fields[69], l.fields[70]].filter((x): x is string => !!x);
    if (l.action === "3") return !got.length || got[0] === "10" || got.some((x) => !/^[1-9]$/.test(x)) || new Set(got).size !== got.length;
    return got.length > 1 || (got.length === 1 && got[0] !== "10");
  });
  check("denial", "Reasons for denial are present only on a denied application (1 to 9, no repeat)", denialBad.map((l) => `Loan ${l.row.id}: denial reasons ${[l.fields[67], l.fields[68], l.fields[69], l.fields[70]].filter(Boolean).join(", ")}.`), "Every denied application has its reasons and other rows say 10.");
  const missBad = lines.filter((l) => l.missing.length > 0);
  check("missing", "Every field that staff must type is filled", missBad.map((l) => `Loan ${l.row.id}: ${l.missing.join(", ")}.`), "Every loan has its place, county, tract, occupancy and rate spread.");
  checks.push({ id: "partial", name: "Small lender part-exemption (12 CFR 1003.3(d))", pass: true, text: `${partial.applies ? "It may apply" : "It does not apply"}: closed-end home loans in the two years before ${partial.closed.join(" and ")} (limit ${partial.limitClosed} each); open-end lines ${partial.open.join(" and ")} (limit ${partial.limitOpen} each). ${partial.note}` });
  const linesFilled = filed.filter((l) => l.missing.length === 0).length;
  return { day, year: yearOf(to), from, to, setup, lines, checks, partial, rows: lines.map(tableRow), heads: HEADS, counts: { lines: lines.length, filed: filed.length, missing: lines.length - linesFilled } };
}

/** The file in the CFPB pipe layout: a transmittal sheet row (1) and one row for each loan or application (2). */
export async function hmdaFileText(q: Q, bank: Bank, day: Day, from: Day, to: Day): Promise<{ text: string; report: HmdaReport }> {
  const report = await hmdaReport(q, bank, day, from, to), s = report.setup, filed = report.lines.filter((l) => l.action !== null);
  const transmittal = ["1", bank.cfg.name, String(report.year), "4", s.contact, s.phone, s.email, s.street, s.city, s.state, s.zip, s.agency, String(filed.length), (await settings(q)).tin, s.lei.toUpperCase()];
  const rows = [transmittal.join("|"), ...filed.map((l) => l.fields.join("|"))];
  return { text: rows.join("\n") + "\n", report };
}

export async function hmdaFileSetup(c: Ctx, x: Partial<HmdaSetup>): Promise<HmdaSetup> {
  if (x.lei !== undefined && !/^[A-Za-z0-9]{20}$/.test(x.lei)) throw new RuleError("An LEI has 20 letters and numbers.");
  if (x.phone !== undefined && !/^\d{3}-\d{3}-\d{4}$/.test(x.phone)) throw new RuleError("Write the telephone like 303-555-0100.");
  if (x.state !== undefined && !/^[A-Z]{2}$/.test(x.state)) throw new RuleError("Write the state as two capital letters.");
  if (x.zip !== undefined && !/^\d{5}$/.test(x.zip)) throw new RuleError("Write the ZIP code as five digits.");
  if (x.agency !== undefined && !["1", "2", "3", "5", "7", "9"].includes(x.agency)) throw new RuleError("Choose the federal agency from the list.");
  return saveHmdaSetup(c, x);
}
