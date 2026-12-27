// Home loan data for the HMDA loan/application register: 12 CFR part 1003, 12 CFR 1003.4(a), and the FFIEC filing guide.
// The file is pipe-delimited: one transmittal sheet row and one row of 110 fields for each loan or application.
import { daysBetween, makeUli, RuleError, ruleOn, uliValid, yearOf } from "@cb/engine";
import type { Cents, Day } from "@cb/engine";
import { pipeCell } from "../../cells.ts";
import { loadRules, many, one } from "../../db.ts";
import type { Bank, Q } from "../../db.ts";
import type { Ctx } from "../../ledger.ts";
import { settings } from "../letters/core.ts";
import { REASONS } from "./math.ts";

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
  if (!(await one(c.q, "select 1 from loan where id = $1 union all select 1 from credit_line where id = $1 and kind = 'home'", [loan]))) throw new RuleError(`There is no loan ${loan}.`);
  const clean = Object.fromEntries(Object.entries(values).filter(([, v]) => v !== undefined));
  await c.q.query("insert into hmda_data (loan, values, day, made_by) values ($1,$2,$3,$4) on conflict (loan) do update set values = hmda_data.values || excluded.values, day = excluded.day, made_by = excluded.made_by", [loan, JSON.stringify(clean), c.day, c.staff === "system" ? null : c.staff]);
}

export interface HmdaRow {
  id: string; customer: string; name: string; born: Day | null; status: string; purpose: string; fee: Cents; principal: Cents; rate: string; count: number; start: Day;
  asked: Day; decided: Day | null; outcome: string | null; use: string | null; income: Cents | null; dti: string | null; score: number | null; reasons: string[] | null;
  value: Cents | null; what: string | null; ethnicity: string | null; race: string | null; sex: string | null; age: number | null; co: boolean; values: Record<string, unknown>;
  kind: string; races: string | null; taken: string | null; seen: string | null; co_id: string | null; place: number | null; co_answers: CoAnswers | null; co_kind: string | null; co_born: Day | null; detail: Subs | null; asked_amount: Cents | null; canceled: Day | null; closed_incomplete: boolean; cltv_debt: Cents | null; line: boolean;
}
export interface HmdaLine { row: HmdaRow; uli: string; action: string | null; actionDate: Day | null; fields: string[]; missing: string[] }
export interface HmdaCheck { id: string; name: string; pass: boolean | null; text: string }
export interface HmdaReport {
  day: Day; year: number; from: Day; to: Day; setup: HmdaSetup; lines: HmdaLine[]; checks: HmdaCheck[];
  partial: { applies: boolean; closed: number[]; open: number[]; limitClosed: number; limitOpen: number; closedExempt: boolean; openExempt: boolean; cite: string; url: string; note: string };
  rows: (string | number | null)[][]; heads: string[];
  counts: { lines: number; filed: number; missing: number };
}
interface Subs { ethnicitySubs?: string[]; raceSubs?: string[]; ethnicityText?: string; tribe?: string; asianText?: string; pacificText?: string }
const subCode: Record<string, string> = { mexican: "11", "puerto-rican": "12", cuban: "13", "other-hispanic": "14", "asian-indian": "21", chinese: "22", filipino: "23", japanese: "24", korean: "25", vietnamese: "26", "other-asian": "27", "native-hawaiian": "41", guamanian: "42", samoan: "43", "other-pacific": "44" };
interface CoAnswers extends Subs { person?: string; ethnicity: string; race: string; sex: string; races?: string[]; seen?: string[]; age: number | null }
const ethCode: Record<string, string> = { hispanic: "1", "not-hispanic": "2", "not-given": "3" };
const raceCode: Record<string, string> = { native: "1", asian: "2", black: "3", pacific: "4", white: "5", "not-given": "6" };
const sexCode: Record<string, string> = { male: "1", female: "2", "not-given": "3", both: "6" };
const money = (c: Cents): string => (c % 100 === 0 ? String(c / 100) : (c / 100).toFixed(2));
const ymd = (d: Day): string => d.replaceAll("-", "");

/** What other loans on the same house owe, for the combined loan to value. */
export async function otherHouseDebt(q: Q, loan: string): Promise<Cents> {
  return (await one<{ n: Cents }>(q, `select coalesce(sum(case when o.status = 'active' then (o.state->>'principal')::bigint else (o.terms->>'principal')::bigint end), 0)::bigint n from loan o
    where o.id <> $1 and o.status in ('approved','active') and exists (select 1 from pledge p join pledge m on m.collateral = p.collateral join collateral co on co.id = p.collateral where p.loan = o.id and m.loan = $1 and co.kind in ('house','land') and co.released is null)`, [loan]))!.n;
}
/** A home equity line is in the file only when the bank opened enough lines in each of the two years before (12 CFR 1003.3(c)(12)). */
export async function linesReported(q: Q, bank: Bank, day: Day, year: number): Promise<boolean> {
  const least = Number(ruleOn(await loadRules(q, bank.cfg.kind), "hmda-open-min", bank.cfg.kind, day)?.value ?? 200);
  for (const y of [year - 1, year - 2]) if ((await openLines(q, y)) < least) return false;
  return true;
}
const openLines = async (q: Q, year: number): Promise<number> => (await one<{ n: number }>(q, "select count(*) n from credit_line where kind = 'home' and status in ('open','closed','lost') and extract(year from (terms->>'start')::date) = $1", [year]))!.n;

/** The loan `l` and the loans that took it over with new terms. The house and the co-borrowers moved to the newest one. */
const AND_LATER = "(with recursive n (id) as (select l.id union all select h.new_loan from loan_help h join n on h.old_loan = n.id) select id from n)";
/** Every home loan application and home equity line asked for by `to`. The year of the action is chosen later. */
export async function hmdaRows(q: Q, to: Day, lines: boolean): Promise<HmdaRow[]> {
  const loans = await many<HmdaRow>(q, `select l.id, l.customer, c.name, c.born, c.kind, l.status, l.purpose, l.fee, (l.terms->>'principal')::bigint principal, l.terms->>'rate' rate, (l.terms->>'count')::int count, (l.terms->>'start')::date start,
    f.asked, f.decided, f.outcome, f.use, f.income, f.dti, f.score, f.reasons, f.asked_amount, f.canceled, f.closed_incomplete, f.cltv_debt, false line,
    (select sum(co.value)::bigint from pledge p join collateral co on co.id = p.collateral where p.loan in ${AND_LATER} and co.kind in ('house','land')) value,
    (select co.what from pledge p join collateral co on co.id = p.collateral where p.loan in ${AND_LATER} and co.kind = 'house' order by co.id limit 1) what,
    x.ethnicity, x.race, x.races, x.sex, x.age, x.taken, x.seen, x.co co_answers, x.detail, coalesce(h.values, '{}') values,
    (select c2.kind from app_party a join customer c2 on c2.id = a.customer where a.loan in ${AND_LATER} and a.role = 'co' order by a.added, a.customer limit 1) co_kind,
    (select c2.born from app_party a join customer c2 on c2.id = a.customer where a.loan in ${AND_LATER} and a.role = 'co' order by a.added, a.customer limit 1) co_born,
    (select a.customer from app_party a where a.loan in ${AND_LATER} and a.role = 'co' order by a.added, a.customer limit 1) co_id, (select place from home_place where id = l.id) place,
    exists (select 1 from app_party a where a.loan in ${AND_LATER} and a.role = 'co') co
    from app_file f join loan l on l.id = f.loan join customer c on c.id = l.customer
    left join app_fair x on x.loan = f.loan left join hmda_data h on h.loan = l.id
    where f.use in ('buy-home','refinance-home','home-equity') and f.asked <= $1 and not exists (select 1 from loan_help h2 where h2.new_loan = l.id) order by l.id`, [to]);
  if (!lines) return loans;
  const open = await many<HmdaRow>(q, `select l.id, l.customer, c.name, c.born, c.kind, l.status, l.purpose, 0::bigint fee, (l.terms->>'limit')::bigint principal, l.terms->>'rate' rate,
    ((extract(year from age((l.terms->>'ends')::date, (l.terms->>'start')::date)) * 12) + extract(month from age((l.terms->>'ends')::date, (l.terms->>'start')::date)))::int count, (l.terms->>'start')::date start,
    l.asked, l.decided, a.outcome, 'home-equity' use, f.income, f.dti, a.score, a.reasons, null asked_amount, a.canceled, false closed_incomplete, f.house_debt cltv_debt, true line,
    f.value, (select co.what from pledge p join collateral co on co.id = p.collateral where p.loan = l.id and co.kind = 'house' order by co.id limit 1) what, x.ethnicity, x.race, x.races, x.sex, x.age, x.taken, x.seen, x.co co_answers, x.detail, coalesce(h.values, '{}') values,
    (select c2.kind from app_party p join customer c2 on c2.id = p.customer where p.loan = l.id and p.role = 'co' order by p.added, p.customer limit 1) co_kind,
    (select c2.born from app_party p join customer c2 on c2.id = p.customer where p.loan = l.id and p.role = 'co' order by p.added, p.customer limit 1) co_born,
    (select p.customer from app_party p where p.loan = l.id and p.role = 'co' order by p.added, p.customer limit 1) co_id, (select place from home_place where id = l.id) place,
    exists (select 1 from app_party p where p.loan = l.id and p.role = 'co') co
    from credit_line l join customer c on c.id = l.customer left join app_file a on a.loan = l.id left join line_file f on f.line = l.id left join line_fair x on x.line = l.id left join hmda_data h on h.loan = l.id where l.kind = 'home' and l.asked <= $1 order by l.id`, [to]);
  return [...loans, ...open];
}
/** The action of 12 CFR 1003.4(a)(8) and its day. An application that still waits for someone has no action. */
export function actionOf(r: HmdaRow): { code: string | null; date: Day | null } {
  // Canceled in the time to cancel, before that year's register was due on March 1: approved but not accepted (comment 4(a)(8)(i)-10).
  if (r.line && r.status === "closed" && r.canceled && r.canceled <= `${yearOf(r.start!) + 1}-03-01`) return { code: "2", date: r.canceled };
  if (r.line) return ["open", "closed", "lost"].includes(r.status) ? { code: "1", date: r.start } : r.status === "declined" ? { code: "3", date: r.decided ?? r.asked } : { code: null, date: null };
  if (["active", "paid", "lost"].includes(r.status)) return { code: "1", date: r.start ?? r.asked };
  if (r.status !== "declined") return { code: null, date: null };
  if (r.closed_incomplete) return { code: "5", date: r.decided ?? r.asked };
  if (r.outcome === "yes") return { code: "2", date: r.canceled ?? r.decided ?? r.asked };
  // A counteroffer that the person did not take is a denial of what they asked for (comment 4(a)(8)(i)-9).
  if (r.outcome === "no" || r.outcome === "counter") return { code: "3", date: r.canceled ?? r.decided ?? r.asked };
  return { code: "4", date: r.canceled ?? r.decided ?? r.asked };
}
const DENIAL: Record<string, string> = { "debts-high": "1", debt: "1", "job-short": "2", "job-irregular": "2", "job-unknown": "2", "no-file": "3", "history-short": "3", "bad-with-us": "3", "late-others": "3", collection: "3", garnish: "3", foreclosure: "3", bankruptcy: "3", inquiries: "3", "income-low": "1", "income-unknown": "6", "refs-unknown": "6", "home-unknown": "6", collateral: "4", incomplete: "7", other: "9" };
const purposeDefault = (r: HmdaRow): string => (r.use === "buy-home" ? "1" : r.use === "refinance-home" ? "31" : "4");

/** Works out the 110 fields of one loan or application. Empty strings are fields that staff have not typed yet. */
export function hmdaLine(r: HmdaRow, setup: HmdaSetup): HmdaLine {
  const v = (k: string): string => (r.values[k] === undefined || r.values[k] === null ? "" : String(r.values[k]).trim());
  const pick = (k: string, d: string): string => v(k) || d;
  const flag = (k: string): boolean => r.values[k] === true || r.values[k] === "true";
  const moneyOf = (k: string): Cents | null => (r.values[k] === undefined || r.values[k] === null || r.values[k] === "" ? null : Number(r.values[k]));
  const { code: action, date: actionDate } = actionOf(r), a = action ?? "";
  const made = a === "1" || a === "2", dropped = a === "4" || a === "5", natural = r.kind === "person", business = flag("business") || !natural, openEnd = r.line || flag("openEnd");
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
  if (made && !business && !/^-?\d+(\.\d{1,15})?$/.test(rateSpread)) missing.push("rate spread");
  if (made && actionDate === null) missing.push("action date");
  // Numbers that a decision did not use are not missing: they are NA.
  const coNatural = r.co && (r.co_kind ?? "person") === "person", other = coNatural && r.co_answers?.person === r.co_id ? r.co_answers : null;
  if (natural && action && !dropped && r.ethnicity === null) missing.push("the applicant's answers");
  if (coNatural && action && !dropped && !other) missing.push("the co-applicant's answers");
  const races = (r.races ?? "").split(",").filter((x) => x in raceCode);
  if (natural && r.race === "more" && !races.length) missing.push("which races (the answer was more than one)");
  const propValue = moneyOf("propertyValue") ?? r.value;
  // The ratios of a line are only the numbers its decision used: none written before the yes or no means NA.
  const ratioValue = r.line ? r.value : propValue;
  // The amount is what was asked for, unless a loan was made or approved (comment 4(a)(7)).
  const amount = !made && r.asked_amount !== null ? r.asked_amount : r.principal;
  const costs = a === "1" && !openEnd && !business;
  const totalCosts = moneyOf("totalCosts") ?? r.fee, origCharges = moneyOf("originationCharges") ?? r.fee, discount = moneyOf("discountPoints") ?? 0, credits = moneyOf("lenderCredits") ?? 0;
  // Income is by the year, in thousands. The file of the application keeps cents for one month.
  const income = r.income === null || !natural ? "NA" : String(Math.round((r.income * 12) / 100_000));
  const age = r.age ?? (r.born ? Math.floor(daysBetween(r.born, r.asked) / 365.25) : null);
  const denied = a === "3", reasons = denied ? [...new Set((r.reasons?.length ? r.reasons : ["other"]).map((x) => DENIAL[x] ?? "9"))] : [];
  const den = [0, 1, 2, 3].map((i) => reasons[i] ?? (i === 0 && !denied ? "10" : ""));
  const noScore = dropped || !natural || r.score === null, model = noScore ? "9" : pick("creditModel", "8");
  const f = new Array<string>(110).fill("");
  const set = (n: number, val: string): void => { f[n - 1] = val; };
  set(1, "2"); set(2, setup.lei.toUpperCase()); set(3, uli); set(4, ymd(r.asked)); set(5, pick("loanType", "1")); set(6, pick("purpose", purposeDefault(r))); set(7, pick("preapproval", "2")); set(8, pick("construction", "1")); set(9, occupancy);
  set(10, money(amount)); set(11, a); set(12, actionDate ? ymd(actionDate) : ""); set(13, street || "NA"); set(14, city || "NA"); set(15, state || "NA"); set(16, zip || "NA"); set(17, county || "NA"); set(18, tract || "NA");
  // Appendix B: a person's answers as given (3 and 6: not provided by mail, internet or telephone), and whether they were noted by sight or surname.
  // An applicant that is not a person has the "not applicable" codes. With no co-applicant each co field says so.
  const about = (first: { eth: number; race: number; sex: number; seenEth: number; seenRace: number; seenSex: number; ethText: number; raceText: number }, a: (Subs & { ethnicity: string | null; race: string | null; sex: string | null; races: string[]; seen: string[] }) | null, is: "person" | "not-person" | "none"): void => {
    if (is !== "person") { set(first.eth, is === "none" ? "5" : "4"); set(first.race, is === "none" ? "8" : "7"); set(first.sex, is === "none" ? "5" : "4"); for (const n of [first.seenEth, first.seenRace, first.seenSex]) set(n, is === "none" ? "4" : "3"); return; }
    // The main categories first, then the subcategories, five at most. "Not provided" only when nothing at all was given.
    const eth = [...(a?.ethnicity === "both" ? ["1", "2"] : a && ethCode[a.ethnicity ?? ""] && a.ethnicity !== "not-given" ? [ethCode[a.ethnicity!]!] : []), ...(a?.ethnicitySubs ?? []).map((x) => subCode[x]!)];
    const race = [...(a?.race === "more" ? a.races.map((x) => raceCode[x]!) : a?.race && a.race !== "not-given" ? [raceCode[a.race]!] : []), ...(a?.raceSubs ?? []).map((x) => subCode[x]!)];
    if (!eth.length && !a?.ethnicityText) eth.push("3");
    if (!race.length && !a?.tribe && !a?.asianText && !a?.pacificText) race.push("6");
    eth.slice(0, 5).forEach((x, i) => set(first.eth + i, x));
    race.slice(0, 5).forEach((x, i) => set(first.race + i, x));
    set(first.ethText, a?.ethnicityText ?? ""); [a?.tribe, a?.asianText, a?.pacificText].forEach((x, i) => set(first.raceText + i, x ?? ""));
    set(first.sex, sexCode[a?.sex ?? ""] ?? "3");
    set(first.seenEth, a?.seen.includes("ethnicity") ? "1" : "2"); set(first.seenRace, a?.seen.includes("race") ? "1" : "2"); set(first.seenSex, a?.seen.includes("sex") ? "1" : "2");
  };
  about({ eth: 19, race: 33, sex: 51, seenEth: 31, seenRace: 49, seenSex: 53, ethText: 24, raceText: 38 }, { ...r.detail, ethnicity: r.ethnicity, race: r.race, sex: r.sex, races, seen: (r.seen ?? "").split(",") }, natural ? "person" : "not-person");
  about({ eth: 25, race: 41, sex: 52, seenEth: 32, seenRace: 50, seenSex: 54, ethText: 30, raceText: 46 }, other ? { ...other, races: other.races ?? [], seen: other.seen ?? [] } : null, !r.co ? "none" : coNatural ? "person" : "not-person");
  const coAge = other?.age ?? (r.co_born ? Math.floor(daysBetween(r.co_born, r.asked) / 365.25) : null);
  set(55, !natural || age === null ? "8888" : String(age)); set(56, !r.co ? "9999" : !coNatural || coAge === null ? "8888" : String(coAge)); set(57, income); set(58, a === "1" ? pick("purchaser", "0") : "0");
  set(59, made && !business ? rateSpread || "NA" : "NA");
  set(60, a === "1" ? pick("hoepa", "2") : "3"); set(61, r.place ? String(r.place) : pick("lien", r.use === "home-equity" ? "2" : "1"));
  set(62, noScore ? "8888" : String(r.score));
  // With no co-applicant the score is 9999, but a withdrawn or closed file asks for 8888 in both (edit V664).
  set(63, r.co || dropped ? "8888" : "9999"); set(64, model); set(65, model === "8" ? pick("creditModelText", "Made-up credit score of this prototype") : ""); set(66, r.co || dropped ? "9" : "10");
  set(68, den[0]!); set(69, den[1]!); set(70, den[2]!); set(71, den[3]!); set(72, reasons.includes("9") ? pick("denialText", "Other reason given by the bank") : "");
  set(73, costs ? money(totalCosts) : "NA"); set(74, "NA"); set(75, costs ? money(origCharges) : "NA"); set(76, costs && discount > 0 ? money(discount) : costs ? "" : "NA"); set(77, costs && credits > 0 ? money(credits) : costs ? "" : "NA");
  const prepay = Number(pick("prepaymentTerm", "0")), debt = amount + (r.cltv_debt ?? 0);
  set(78, made ? r.rate : "NA"); set(79, prepay > 0 && !business ? String(prepay) : "NA"); set(80, dropped || !natural ? "NA" : r.dti ?? "NA"); set(81, !dropped && ratioValue && ratioValue > 0 ? ((debt / ratioValue) * 100).toFixed(2) : "NA"); set(82, pick("term", String(r.count))); set(83, pick("introMonths", "NA"));
  set(84, flag("balloon") ? "1" : "2"); set(85, flag("interestOnly") ? "1" : "2"); set(86, flag("negativeAmort") ? "1" : "2"); set(87, flag("otherNonAmort") ? "1" : "2");
  set(88, !dropped && propValue ? money(propValue) : "NA"); set(89, "3"); set(90, "5"); set(91, pick("units", "1")); set(92, "NA"); set(93, pick("submission", "1")); set(94, pick("payable", "1")); set(95, v("nmlsr") || "NA");
  const aus = pick("aus", "6");
  set(96, aus); set(102, pick("ausResult", "17")); set(108, flag("reverse") ? "1" : "2"); set(109, openEnd ? "1" : "2"); set(110, business ? "1" : "2");
  for (let i = 0; i < f.length; i++) f[i] = pipeCell(f[i]);
  return { row: r, uli, action, actionDate, fields: f, missing };
}

export async function hmdaPartial(q: Q, bank: Bank, day: Day): Promise<HmdaReport["partial"]> {
  const rules = await loadRules(q, bank.cfg.kind), y = yearOf(day);
  const limitClosed = Number(ruleOn(rules, "hmda-partial-closed", bank.cfg.kind, day)?.value ?? 500), limitOpen = Number(ruleOn(rules, "hmda-partial-open", bank.cfg.kind, day)?.value ?? 500);
  const closedCount = async (yr: number): Promise<number> => Number((await one<{ n: number }>(q, `select count(*) n from loan l left join app_file f on f.loan = l.id
    where l.status in ('active','paid','lost') and (f.use in ('buy-home','refinance-home','home-equity') or (f.use is null and l.purpose = 'Home')) and extract(year from (l.terms->>'start')::date) = $1`, [yr]))!.n);
  const closed = [await closedCount(y - 1), await closedCount(y - 2)], open = [await openLines(q, y - 1), await openLines(q, y - 2)];
  const closedExempt = closed.every((n) => n < limitClosed), openExempt = open.every((n) => n < limitOpen);
  return { applies: closedExempt || openExempt, closed, open, limitClosed, limitOpen, closedExempt, openExempt, cite: "12 CFR 1003.3(d)", url: "https://www.ecfr.gov/current/title-12/section-1003.3",
    note: "A small insured bank or credit union is partly exempt from collecting some home loan data if it made fewer than 500 closed-end home loans or fewer than 500 open-end lines in each of the two years before. The program can still report all of the data (12 CFR 1003.3(d)(4))." };
}

const HEADS = ["Loan", "Action", "Action date", "Purpose", "ULI", "Property", "County", "Census tract", "Rate spread", "$Amount", ">$Loan costs", "$Points", "$Origination charges", "Occupancy", "Lien", "Ethnicity", "Race", "Sex", "Age", "$Income a month", "Debt to income", "$Property value", "Loan to value", "Reasons", "Missing"];
function tableRow(l: HmdaLine, fair: boolean): (string | number | null)[] {
  const f = l.fields, r = l.row;
  return [r.id, l.action ?? "open", l.actionDate, f[5]!, l.uli, [f[12], f[13], f[14], f[15]].filter((x) => x && x !== "NA").join(", "), f[16]!, f[17]!, f[58]!, r.principal, f[72]!, f[75]!, f[74]!, f[8]!, f[60]!, ...(fair ? [r.ethnicity ?? "not given", r.races ?? r.race ?? "not given", r.sex ?? "not given", f[54]!] : ["hidden", "hidden", "hidden", "hidden"]),
    r.income, r.dti, r.value, r.value ? ((100 * r.principal) / r.value).toFixed(0) : null, r.reasons?.map((x) => REASONS[x] ?? x).join("; ") ?? null, l.missing.join("; ") || "nothing"];
}

/** The answers about ethnicity, race, sex and age (fields 19 to 56) are only for compliance and audit, as the other fair-treatment answers are. */
function hide(l: HmdaLine): HmdaLine {
  return { ...l, fields: l.fields.map((x, i) => (i >= 18 && i <= 55 && x !== "" ? "hidden" : x)), missing: l.missing.map((x) => (x.startsWith("which races") ? "an answer that only compliance can see" : x)) };
}
export async function hmdaReport(q: Q, bank: Bank, day: Day, from: Day, to: Day, fair = false): Promise<HmdaReport> {
  const setup = await hmdaSetup(q, bank), partial = await hmdaPartial(q, bank, day), rows = await hmdaRows(q, to, await linesReported(q, bank, day, yearOf(to)));
  // A row belongs to the year of its action. An application that still waits is shown only while the year is not over.
  const all = rows.map((r) => hmdaLine(r, setup)).filter((l) => (l.actionDate ? l.actionDate >= from && l.actionDate <= to : day <= to));
  const lines = fair ? all : all.map(hide);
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
  check("fits-action", "Fields that do not fit the action say NA (edits V657, V658, V663, V677)", filed.filter((l) => {
    const a = l.action!, f = l.fields;
    return (["3", "4", "5"].includes(a) && (f[58] !== "NA" || f[77] !== "NA")) || (a !== "1" && f[59] !== "3") || (["4", "5"].includes(a) && (f[61] !== "8888" || f[63] !== "9" || f[79] !== "NA" || f[80] !== "NA" || f[87] !== "NA"));
  }).map((l) => `Loan ${l.row.id}: a field does not fit action ${l.action}.`), "Every row has NA where its action asks for it.");
  check("rate-spread", "Rate spread is reported for a loan made or approved", filed.filter((l) => (l.action === "1" || l.action === "2") && l.fields[109] !== "1" && !/^-?\d+(\.\d{1,15})?$/.test(l.fields[58]!)).map((l) => `Loan ${l.row.id}: rate spread is missing or not a number.`), "Every loan made or approved has a rate spread.");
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
  return { day, year: yearOf(to), from, to, setup, lines, checks, partial, rows: lines.map((l) => tableRow(l, fair)), heads: HEADS, counts: { lines: lines.length, filed: filed.length, missing: lines.length - linesFilled } };
}

/** The file in the CFPB pipe layout: a transmittal sheet row (1) and one row for each loan or application (2). */
export async function hmdaFileText(q: Q, bank: Bank, day: Day, from: Day, to: Day, fair = false): Promise<{ text: string; report: HmdaReport }> {
  const report = await hmdaReport(q, bank, day, from, to, fair), s = report.setup, filed = report.lines.filter((l) => l.action !== null);
  const transmittal = ["1", bank.cfg.name, String(report.year), "4", s.contact, s.phone, s.email, s.street, s.city, s.state, s.zip, s.agency, String(filed.length), (await settings(q)).tin, s.lei.toUpperCase()];
  const rows = [transmittal.map(pipeCell).join("|"), ...filed.map((l) => l.fields.join("|"))];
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
