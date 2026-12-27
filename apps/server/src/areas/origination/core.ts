// The shared parts of the lending area: the file of an application, the tests before a yes or a payout.
import { addBusinessDays, addDays, addMonths, daysBetween, GL, replay, RuleError, ruleOn, schedule } from "@cb/engine";
import type { Cents, Day, LoanEvent, LoanState } from "@cb/engine";
import { loadRules, many, one } from "../../db.ts";
import type { Q } from "../../db.ts";
import type { Ctx } from "../../ledger.ts";
import { events, firstDueFor, getLoan } from "../../loans.ts";
import { post } from "../../ledger.ts";
import { writeBankCheck } from "../cash/helpers.ts";
import type { LoanRow } from "../../loans.ts";
import { show } from "../../secrets.ts";
import { addDocument, addLetter, addTask, finishTask, sendLetter } from "../../shared.ts";
import { aprOf, change, usd } from "../../work.ts";
import { BREACH, BUREAU, factorsFor, factorsForEs, floodZone, isHome, militaryOf, needed, PAPERS, POLICY, REASONS, REASONS_ES, scoreOf, specificDays } from "./math.ts";
import type { Breach } from "./math.ts";
import { costPapers, estimate, noLetter } from "./papers.ts";
import { langOf, write } from "../letters/core.ts";
import type { Lang } from "../letters/core.ts";
import { otherHouseDebt } from "./hmda.ts";

export const AREA = "origination";
export interface Refund { day: Day; from: Day; rate: string; amount: Cents }
export interface AppFile {
  loan: string; use: string | null; asked: Day; numbers_day: Day | null; complete: Day | null; income: Cents | null; debts: Cents | null; business_cash: Cents | null; payment: Cents | null; add_ons: Cents; signed_by: string[] | null; signed_limit: Cents | null;
  score: number | null; dti: string | null; dscr: string | null; mapr: string | null; military: boolean; summary: string | null; exceptions: { what: Breach; why: string }[]; papers: string[]; warnings: string[];
  outcome: string | null; decided: Day | null; reasons: string[] | null; signed: Day | null; service_from: Day | null; service_refunds: Refund[];
  disclosed_apr: string | null; disclosed_product: string | null; disclosed_first_due: Day | null; disclosed_day: Day | null;
  cancel_by: string | null; cancel_signed: boolean | null; cancel_note: string | null;
}
export interface Collateral {
  id: number; owner: string; kind: keyof typeof POLICY.ltv; what: string; value: Cents; valued_by: string; valued: Day; claim_no: string | null; claim_from: Day | null; claim_until: Day | null;
  insured_by: string | null; insured_until: Day | null; insured: Cents | null; deposit: string | null; hold: number | null; flood_zone: string | null; building: Cents | null; flood_told: Day | null; short_told: Day | null; forced: Day | null; released: Day | null; made: Day;
}
export const fileOf = (q: Q, loan: string): Promise<AppFile | undefined> => one<AppFile>(q, "select * from app_file where loan = $1", [loan]);
export async function rule(c: Ctx, id: string): Promise<number> {
  const x = ruleOn(await loadRules(c.q, c.bank.cfg.kind), id, c.bank.cfg.kind, c.day);
  if (!x) throw new RuleError(`There is no legal number ${id} for today.`);
  return Number(x.value);
}
/** Practice institutions turn this on. Without it, a loan can be approved without the numbers. */
export const required = async (c: Ctx): Promise<boolean> => (await one<{ value: unknown }>(c.q, "select value from setting where key = 'underwriting'"))?.value === true;

export interface Borrower { id: string; name: string; kind: string; tax: string | null; address: string | null }
export async function borrower(c: Ctx, id: string): Promise<Borrower> {
  const r = await one<{ id: string; name: string; kind: string; tax_secret: string | null; address: string | null }>(c.q, "select id, name, kind, tax_secret, address from customer where id = $1", [id]);
  if (!r) throw new RuleError(`There is no customer ${id}.`);
  return { id: r.id, name: r.name, kind: r.kind, address: r.address, tax: r.tax_secret ? show(r.tax_secret) : null };
}
/** A loan to a person that is not for a business. The consumer laws are about these (12 CFR 1026.3(a)). */
export const consumer = (person: boolean, use: string | null | undefined): boolean => person && use !== "business";
export const homeSecured = async (q: Q, loan: string): Promise<boolean> => !!(await one(q, "select 1 from pledge p join collateral c on c.id = p.collateral where p.loan = $1 and c.kind = 'house' and c.released is null", [loan]));
/** A loan on a home, or a consumer loan that puts a claim on a house (12 CFR 1026.19(e)(1)(i)). */
export const homeLoan = async (q: Q, loan: string, f: AppFile | undefined, person: boolean): Promise<boolean> => consumer(person, f?.use) && (isHome(f?.use) || await homeSecured(q, loan));

export const paymentOf = (l: LoanRow): Cents => { const r = schedule(l.terms).rows[0]!; return r.principal + r.interest; };
/** The military annual percentage rate: the APR rules, with all fees and add-ons (32 CFR 232.4(c)). */
export const maprOf = (l: LoanRow, addOns: Cents): string => aprOf(l.terms, l.fee + addOns);
/** Loans to buy a home or a car, secured by it, and business loans are outside the military rules (32 CFR 232.3(f)). */
async function militaryStop(c: Ctx, l: LoanRow, f: AppFile): Promise<void> {
  if (!f.military || f.use === "business") return;
  if (isHome(f.use) || await homeSecured(c.q, l.id) || f.use === "car") return;
  const cap = await rule(c, "military-cap"), mapr = Number(maprOf(l, f.add_ons));
  if (mapr > cap) throw new RuleError(`The law does not allow this. The borrower is in the military. The total cost rate is ${mapr.toFixed(2)}%. The most is ${cap}%.`);
}
/** Every person who owes on the loan counts, including co-borrowers and guarantors (32 CFR 232.3(g)). */
export async function refreshMilitary(c: Ctx, l: LoanRow, f?: AppFile): Promise<void> {
  const file = f ?? (await fileOf(c.q, l.id)) ?? (await one<AppFile>(c.q, "insert into app_file (loan, asked) values ($1, $2) on conflict (loan) do update set loan = excluded.loan returning *", [l.id, l.asked]))!;
  const people = await many<{ tax_secret: string | null }>(c.q, "select tax_secret from customer where id = $1 and kind = 'person' union all select c.tax_secret from app_party p join customer c on c.id = p.customer where p.loan = $2 and c.kind = 'person'", [l.customer, l.id]);
  const military = people.some((x) => x.tax_secret && militaryOf(show(x.tax_secret)));
  const mapr = maprOf(l, file.add_ons);
  if (file.military !== military || String(file.mapr ?? "") !== mapr) {
    await c.q.query("update app_file set military = $2, mapr = $3 where loan = $1", [l.id, military, mapr]);
    file.military = military; file.mapr = mapr;
  }
  await militaryStop(c, l, file);
}

/** The highest rate that a loan of a person in military service may have (50 USC 3937), or null when the loan has no such protection. */
export async function serviceCap(c: Ctx, loan: string): Promise<string | null> {
  return (await one(c.q, "select 1 from app_file where loan = $1 and service_from is not null", [loan])) ? String(await rule(c, "service-rate")) : null;
}
/** A rate that moves by itself stops at the military cap. */
export async function capRate(c: Ctx, loan: string, rate: string): Promise<string> {
  const cap = await serviceCap(c, loan);
  return cap !== null && Number(rate) > Number(cap) ? cap : rate;
}
/** A rate that a person asks for is refused above the military cap. */
export async function mustKeepCap(c: Ctx, loan: string, rate: string): Promise<void> {
  const cap = await serviceCap(c, loan);
  if (cap !== null && Number(rate) > Number(cap)) throw new RuleError(`The law does not allow this. This borrower is protected for military service, so the rate can be at most ${cap}% (50 USC 3937).`);
}

/** The loans that this one took the place of after new terms, the nearest first. */
export const olderLoans = async (q: Q, loan: string): Promise<string[]> => (await many<{ id: string }>(q, `with recursive chain (id, n) as (select old_loan, 1 from loan_help where new_loan = $1 union all select h.old_loan, chain.n + 1 from loan_help h join chain on h.new_loan = chain.id)
  select id from chain order by n`, [loan])).map((r) => r.id);
/** New terms do not make a new debt: the day that counts is the day of the first loan. */
export async function firstStart(c: Ctx, l: LoanRow): Promise<Day> {
  const first = (await olderLoans(c.q, l.id)).at(-1);
  return first ? (await getLoan(c, first)).terms.start : l.terms.start;
}
const paid = (x: LoanState): Cents => x.interestPaid + Math.round(Number(x.accrued));
/** The events as they would have been with the cap from `from`. A later rise of a moving rate does not count either. */
function capped(all: LoanEvent[], from: Day, cap: string): LoanEvent[] {
  const at = all.findIndex((e) => e.day >= from), out = all.map((e) => (e.type === "rate" && e.day >= from && Number(e.rate) > Number(cap) ? { ...e, rate: cap } : e));
  out.splice(at < 0 ? out.length : at, 0, { type: "rate", day: from, rate: cap } as LoanEvent);
  return out;
}
/** The interest that a rate change from `from` would have saved, by playing the loan again. */
async function extraInterest(c: Ctx, l: LoanRow, from: Day, cap: string): Promise<Cents> {
  const all = await events(c, l.id), s = l.state!;
  // This loan cannot have saved anything before it began. A loan made by new terms began later than the service.
  if (from < l.terms.start) from = l.terms.start;
  try {
    const old = replay(l.terms, all, c.day);
    if (old.principal === s.principal) return Math.max(0, paid(old) - paid(replay(l.terms, capped(all, from, cap), c.day)));
  } catch (x) { if (!(x instanceof RuleError)) throw x; }
  // A loan from an older system cannot be played again. Then use what is owed now.
  return Math.max(0, Math.round((s.principal * (Number(l.terms.rate) - Number(cap)) * daysBetween(from, c.day)) / 36500));
}
/** The same for a loan that new terms paid off, up to that day. */
async function extraOnOld(c: Ctx, loan: string, from: Day, cap: string): Promise<Cents> {
  const l = await getLoan(c, loan), all = await events(c, loan), end = all.find((e) => e.type === "new-terms")?.day;
  if (!end || from >= end || Number(l.terms.rate) <= Number(cap)) return 0;
  const before = all.filter((e) => e.type !== "new-terms");
  try { return Math.max(0, paid(replay(l.terms, before, end)) - paid(replay(l.terms, capped(before, from, cap), end))); } catch (x) { if (!(x instanceof RuleError)) throw x; }
  return Math.max(0, Math.round((l.terms.principal * (Number(l.terms.rate) - Number(cap)) * daysBetween(from, end)) / 36500));
}
/** Gives back the interest above the cap that was not given back before, on this loan and on the ones before it. */
export async function giveBack(c: Ctx, loan: string, from: Day, cap: string): Promise<Cents> {
  const l = await getLoan(c, loan), f = await fileOf(c.q, loan);
  let entitled = l.status === "active" ? await extraInterest(c, l, from, cap) : 0;
  for (const older of await olderLoans(c.q, loan)) entitled += await extraOnOld(c, older, from, cap);
  const already = (f?.service_refunds ?? []).reduce((t, r) => t + r.amount, 0), back = Math.max(0, entitled - already);
  const refunds = [...(f?.service_refunds ?? []), { day: c.day, from, rate: cap, amount: back }];
  await c.q.query("insert into app_file (loan, asked, service_from, service_refunds) values ($1,$2,$3,$4) on conflict (loan) do update set service_from = $3, service_refunds = $4, military = true", [loan, l.asked, from, JSON.stringify(refunds)]);
  if (back > 0) {
    const d = await one<{ id: string }>(c.q, "select d.id from deposit d join product p on p.id = d.product where d.customer = $1 and d.status = 'open' and p.type <> 'certificate' order by (d.id = $2) desc, d.id limit 1", [l.customer, l.autopay]);
    const entry = await post(c, { kind: "refund", memo: `Interest above ${cap}% given back, loan ${l.id}`, customer: l.customer, forced: true }, [[GL.inLoans, back], [d?.id ?? GL.bankChecks, -back]]);
    if (!d) await writeBankCheck(c, { amount: back, payee: (await one<{ name: string }>(c.q, "select name from customer where id = $1", [l.customer]))!.name, entry, about: `service-${l.id}`, customer: l.customer });
  }
  return back;
}
/** Undoing a change must not take the military cap away. */
export async function keepCapAfterUndo(c: Ctx, loan: string): Promise<void> {
  const cap = await serviceCap(c, loan);
  if (cap === null) return;
  const l = await getLoan(c, loan);
  if (l.status !== "active" || Number(l.state!.rate) <= Number(cap)) return;
  await change(c, loan, { type: "rate", day: c.day, rate: cap }, `Rate kept at ${cap}% for military service`);
  await giveBack(c, loan, (await fileOf(c.q, loan))!.service_from!, cap);
}

/** What other loans already use of this thing, so one thing cannot secure more than it is worth. */
export async function owedOn(q: Q, collateral: number, only: string[] = ["asked", "approved", "active"]): Promise<Cents> {
  return (await one<{ n: Cents }>(q, "select coalesce(sum(l.amount), 0)::bigint n from pledge p join debt l on l.id = p.loan where p.collateral = $1 and l.status = any($2)", [collateral, only]))!.n;
}
export async function otherOwed(q: Q, collateral: number, notLoan: string): Promise<Cents> {
  return (await one<{ n: Cents }>(q, "select coalesce(sum(l.amount), 0)::bigint n from pledge p join debt l on l.id = p.loan where p.collateral = $1 and l.id <> $2 and l.status in ('asked','approved','active')", [collateral, notLoan]))!.n;
}

/** True when things protect this loan or line and they are not worth enough for `amount` after all the other debts that they secure. */
export async function tooLittleCover(q: Q, debt: string, amount: Cents): Promise<boolean> {
  const things = await many<{ id: number; kind: Collateral["kind"]; value: Cents }>(q, "select c.id, c.kind, c.value from pledge p join collateral c on c.id = p.collateral where p.loan = $1 and c.released is null", [debt]);
  let room = 0;
  for (const x of things) room += Math.max(0, (x.value * POLICY.ltv[x.kind]) / 100 - (await otherOwed(q, x.id, debt)));
  return things.length > 0 && amount > room;
}
/** A deposit that protects something must hold all the debts that it secures, with `amount` for this one. */
export async function heldEnough(q: Q, debt: string, amount: Cents): Promise<void> {
  for (const x of await many<{ id: number; value: Cents }>(q, "select c.id, c.value from pledge p join collateral c on c.id = p.collateral where p.loan = $1 and c.released is null and c.deposit is not null", [debt])) {
    const all = (await otherOwed(q, x.id, debt)) + amount;
    if (all > x.value) throw new RuleError(`The hold on the deposit is ${usd(x.value)}. It must be at least ${usd(all)}, all that it protects.`);
  }
}
export async function breaches(q: Q, l: LoanRow, f: AppFile, person: boolean): Promise<Breach[]> {
  const out: Breach[] = [];
  if (f.score !== null && f.score < POLICY.score) out.push("score");
  if (person && consumer(person, f.use) && (f.dti === null || Number(f.dti) > POLICY.dti)) out.push("debt");
  if (f.dscr !== null && Number(f.dscr) < POLICY.dscr) out.push("cash");
  if (await tooLittleCover(q, l.id, l.terms.principal)) out.push("value");
  return out;
}
export const missingPapers = (f: AppFile, person: boolean): string[] => needed(f.use ?? "personal", person).filter((p) => !f.papers.includes(p));
const answerDue = async (c: Ctx, l: Application, f: AppFile | undefined): Promise<Day> => addDays(f?.complete ?? f?.asked ?? l.asked, await rule(c, "answer-days"));

/** Before the yes: the file must be whole, and each thing outside our policy needs a written reason. */
export async function beforeYes(c: Ctx, l: LoanRow): Promise<void> {
  const f = await fileOf(c.q, l.id), b = await borrower(c, l.customer), person = b.kind === "person", on = await required(c);
  if (!f) throw new RuleError("The file of this application is missing.");
  await refreshMilitary(c, l, f);
  if (on && person) {
    if (!f.numbers_day) throw new RuleError("Enter the numbers for this application first. Open the loan and choose “The numbers behind the yes”.");
    const missing = missingPapers(f, person);
    if (missing.length) throw new RuleError(`Papers are missing: ${missing.map((p) => PAPERS[p]).join(", ")}.`);
    const open = (await breaches(c.q, l, f, person)).filter((x) => !f.exceptions.some((e) => e.what === x));
    if (open.length) throw new RuleError(`This is outside our policy. ${open.map((x) => BREACH[x]).join(". ")}. Write an exception with a reason, or say no.`);
  }
  if (f.outcome === "counter") {
    const sent = await one(c.q, "select 1 from letter where about = $1 and kind = 'counteroffer' and sent is not null limit 1", [l.id]);
    if (!sent) throw new RuleError("Give the counteroffer letter first. The yes is for the other terms.");
  }
  await c.q.query("update app_file set outcome = 'yes', decided = $2, cltv_debt = $3 where loan = $1", [l.id, c.day, await otherHouseDebt(c.q, l.id)]);
  for (const about of [l.id, `file-${l.id}`, `counter-${l.id}`, `wait-${l.id}`, `send-${l.id}`, `til-${l.id}`]) await finishTask(c, AREA, about);
  await costPapers(c, l, f, b);
}

/** The parts of an application that the answer letters need. A loan row has them, and a credit line can give them. */
export type Application = Pick<LoanRow, "id" | "customer" | "purpose" | "asked"> & { terms: Pick<LoanRow["terms"], "principal" | "rate" | "count"> };
/** Keeps a copy of an answer for as long as the law says, and writes down the reasons. */
export async function keepCopy(c: Ctx, l: Application, b: Borrower, title: string, body: string[], english: string[] | null = null): Promise<void> {
  // A paper in Spanish keeps its English words in the same copy.
  const months = await rule(c, b.kind === "person" ? "keep-person" : "keep-business");
  await addDocument(c, { customer: l.customer, about: l.id, name: `${title} ${l.id}.txt`, type: "text/plain", data: Buffer.from((english ? [...body, "--- In English ---", ...english] : body).join("\n\n")).toString("base64"), keepUntil: addMonths(c.day, months) });
}
export async function atNo(c: Ctx, l: Application, why: string | undefined, chosen: string[] | undefined): Promise<void> {
  const b = await borrower(c, l.customer), codes = chosen?.length ? [...new Set(chosen)] : ["other"];
  const unknown = codes.find((x) => !Object.hasOwn(REASONS, x));
  if (unknown !== undefined) throw new RuleError(`${unknown} is not one of the reasons on the form.`);
  if (codes.includes("other") && !why) throw new RuleError("Say what the other reason is.");
  await c.q.query("insert into app_file (loan, asked) values ($1, $2) on conflict do nothing", [l.id, l.asked]);
  // A file that waited for papers and got none is "closed for incompleteness", not a denial (comment 4(a)(8)(i)).
  await c.q.query("update app_file set closed_incomplete = coalesce(outcome = 'incomplete', false) and $4, outcome = 'no', decided = $2, reasons = $3, cltv_debt = $5 where loan = $1", [l.id, c.day, JSON.stringify(codes), codes.length === 1 && codes[0] === "incomplete", await otherHouseDebt(c.q, l.id)]);
  const lang = await langOf(c.q, l.customer);
  const f = (await fileOf(c.q, l.id))!;
  const bodyIn = (lang: Lang): string[] => noLetter(c, l, b, f, codes.map((x) => (x === "other" ? (lang === "es" ? `Otra: ${why}` : `Other: ${why}`) : (lang === "es" ? REASONS_ES[x]! : REASONS[x]!))), lang);
  await write(c, ({ lang }) => ({ customer: l.customer, about: l.id, kind: "no-letter", title: l.id.startsWith("R-") ? (lang === "es" ? "Nuestra respuesta a su solicitud de línea de crédito" : "Our answer to your credit line application") : lang === "es" ? "Nuestra respuesta a su solicitud de préstamo" : "Our answer to your loan application", body: bodyIn(lang) }), lang);
  await keepCopy(c, l, b, "No letter", bodyIn(lang), lang === "es" ? bodyIn("en") : null);
  await addTask(c, { area: AREA, text: "Give the no letter", due: await answerDue(c, l, f), who: "lender", page: l.id.startsWith("R-") ? "lines" : "loans", about: `send-${l.id}` });
  for (const about of [`le-${l.id}`, `counter-${l.id}`, `wait-${l.id}`]) await finishTask(c, AREA, about);
  await releaseDeposits(c, l.id);
}
/** Gives back a deposit that only protected this loan, after a no or a cancel. */
export async function releaseDeposits(c: Ctx, loanId: string): Promise<void> {
  const rows = await many<{ id: number; hold: number | null }>(c.q, "select distinct c.id, c.hold from collateral c join pledge p on p.collateral = c.id where p.loan = $1 and c.deposit is not null and c.released is null", [loanId]);
  for (const t of rows) {
    if (await one(c.q, "select 1 from pledge p join debt l on l.id = p.loan where p.collateral = $1 and l.id <> $2 and l.status in ('asked','approved','active','lost')", [t.id, loanId])) continue;
    if (t.hold) await c.q.query("update hold set until = $2 where id = $1", [t.hold, c.day]);
    await c.q.query("update collateral set released = $2 where id = $1", [t.id, c.day]);
    for (const about of [`rel-${t.id}`, `ins-${t.id}`, `flood-${t.id}`]) await finishTask(c, AREA, about);
  }
}
/** A person withdrew the application: keep who said it and whether it was signed. */
export async function atWithdraw(c: Ctx, l: LoanRow, why: string | undefined, signed: boolean): Promise<void> {
  await c.q.query("insert into app_file (loan, asked) values ($1, $2) on conflict do nothing", [l.id, l.asked]);
  await c.q.query("update app_file set cancel_by = 'customer', cancel_signed = $2, cancel_note = $3, canceled = $4, cltv_debt = coalesce(cltv_debt, $5) where loan = $1", [l.id, signed, why ?? null, c.day, await otherHouseDebt(c.q, l.id)]);
  for (const about of [l.id, `file-${l.id}`, `counter-${l.id}`, `wait-${l.id}`, `le-${l.id}`, `cd-${l.id}`, `send-${l.id}`]) await finishTask(c, AREA, about);
  await releaseDeposits(c, l.id);
}
export const scoreBlock = (f: AppFile, lang: Lang = "en"): string[] => (f.score === null ? [] : lang === "es" ? [
  `Usamos un informe de crédito de ${BUREAU.replace("(made up)", "(ficticio)")}. La agencia no tomó esta decisión y no puede decir por qué la tomamos.`,
  `Su puntaje de crédito: ${f.score}, el ${f.numbers_day ?? f.asked}. Los puntajes van de 300 a 850. Las cosas principales que lo bajaron: ${factorsForEs(f.score).join("; ")}.`,
  "Puede pedir una copia gratis de su informe a la agencia si lo pide dentro de 60 días. Puede disputar cualquier cosa del informe que esté mal o incompleta.",
] : [
  `We used a credit report from ${BUREAU}. The bureau did not make this decision and cannot say why we made it.`,
  `Your credit score: ${f.score}, on ${f.numbers_day ?? f.asked}. Scores go from 300 to 850. Main things that lowered it: ${factorsFor(f.score).join("; ")}.`,
  "You may get a free copy of your report from the bureau if you ask within 60 days. You may dispute anything in it that is wrong or not complete.",
]);

/** After the application is written: the pretend checks, and the first clock. */
export async function asked(c: Ctx, id: string): Promise<void> {
  const l = await getLoan(c, id), b = await borrower(c, l.customer), person = b.kind === "person";
  const score = person && b.tax ? scoreOf(b.tax) : null, military = person && !!b.tax && militaryOf(b.tax);
  await c.q.query("insert into app_file (loan, asked, score, military, mapr) values ($1,$2,$3,$4,$5)", [id, c.day, score, military, maprOf(l, 0)]);
  const f = (await fileOf(c.q, id))!;
  await refreshMilitary(c, l, f);
  if (await required(c)) await addTask(c, { area: AREA, text: "Finish the file of a loan application", due: addDays(c.day, await rule(c, "answer-days")), who: "lender", page: "loans", about: `file-${id}` });
}

/** Everyone who signs the note or agreement: the borrower, every co-borrower and every guarantor. */
export async function onPaper(q: Q, id: string): Promise<string[]> {
  return (await q.query<{ customer: string }>("select customer from loan where id = $1 union all select customer from credit_line where id = $1 union all select customer from app_party where loan = $1", [id])).rows.map((x) => x.customer);
}
/** The day a paper reached the borrower: by mail it counts three days later (12 CFR 1026.19(f)(1)(iii)). The latest paper counts. */
export async function received(q: Q, about: string, kind: string): Promise<Day | null> {
  const x = await one<{ sent: Day | null; way: string | null }>(q, "select sent, way from letter where about = $1 and kind = $2 and sent is not null order by id desc limit 1", [about, kind]);
  return x?.sent ? (x.way === "mail" ? specificDays(x.sent, 3) : x.sent) : null;
}
/** The terms with the real payout day. `loan.fund` sets the same dates. */
export const payoutTerms = (l: LoanRow, day: Day): LoanRow["terms"] => ({ ...l.terms, start: day, firstDue: firstDueFor(day, l.terms.dueDay!) });
/** An irregular loan has unequal payments in the middle; the law allows twice the APR tolerance for it (12 CFR 1026.22(a)(3)). */
export function irregularLoan(l: LoanRow): boolean {
  const rows = schedule(l.terms).rows, middle = rows.slice(1, -1).map((r) => r.principal + r.interest);
  return new Set(middle).size > 1;
}
export const productKey = (l: LoanRow, f: AppFile): string => `${l.terms.principal}:${l.terms.rate}:${l.terms.count}:${l.terms.basis}:${l.fee}:${l.terms.dueDay ?? 1}:${f.use ?? ""}`;
export async function aprMoved(c: Ctx, l: LoanRow, f: AppFile, aprNow: string): Promise<boolean> {
  if (f.disclosed_apr === null) return true;
  const tol = await rule(c, irregularLoan(l) ? "apr-tolerance-irregular" : "apr-tolerance");
  return Math.abs(Number(aprNow) - Number(f.disclosed_apr)) > tol + 1e-9;
}

/** Flood insurance must cover what is owed, up to the value of the building and the most that the federal program sells. */
export async function floodNeed(c: Ctx, x: Collateral, statuses: string[] = ["asked", "approved", "active"], more: Cents = 0): Promise<Cents> {
  return Math.min((await owedOn(c.q, x.id, statuses)) + more, x.building ?? x.value, await rule(c, x.kind === "house" ? "flood-max-home" : "flood-max-other"));
}
export const isFlood = (x: { flood_zone: string | null }): boolean => x.flood_zone === "AE";
export const zoneOf = (building: Cents | null, what: string): string | null => (building && building > 0 ? floodZone(what) : null);

/** The six facts of an application (12 CFR 1026.2(a)(3)). The Loan Estimate clock starts when they are all there. */
export async function ensureEstimate(c: Ctx, l: LoanRow): Promise<void> {
  const f = await fileOf(c.q, l.id), b = await borrower(c, l.customer), person = b.kind === "person";
  if (!f || !consumer(person, f.use)) return;
  if (!isHome(f.use) && !(await homeSecured(c.q, l.id))) return;
  if ((await c.q.query("select 1 from letter where about = $1 and kind = 'loan-estimate'", [l.id])).rowCount) return;
  const home = await one<{ made: Day; what: string }>(c.q, "select c.made, c.what from pledge p join collateral c on c.id = p.collateral where p.loan = $1 and c.kind in ('house','land') and c.released is null and c.value > 0 order by c.id limit 1", [l.id]);
  if (!b.name || f.income === null || !b.tax || !home || !home.what || l.terms.principal <= 0) return;
  const dates = [l.asked, f.numbers_day, home.made].filter((x): x is Day => !!x).sort();
  const appDay = dates[dates.length - 1]!;
  const lang = await langOf(c.q, l.customer);
  await write(c, ({ lang }) => ({ customer: l.customer, about: l.id, kind: "loan-estimate", title: lang === "es" ? "Estimación del préstamo" : "Loan Estimate", body: estimate(c, l, b, f, lang) }), lang);
  await addTask(c, { area: AREA, text: "Give the Loan Estimate", due: addBusinessDays(appDay, await rule(c, "estimate-days")), who: "lender", page: "loans", about: `le-${l.id}` });
}
export { addBusinessDays };

export async function beforeFunding(c: Ctx, loanId: string): Promise<Cents> {
  const l = await getLoan(c, loanId), f = await fileOf(c.q, loanId), b = await borrower(c, l.customer), person = b.kind === "person";
  const home = person && await homeLoan(c.q, l.id, f, person), consumerLoan = !!f && consumer(person, f.use);
  if (f) await refreshMilitary(c, l, f);
  // Every loan, also to a business, pays out only on a signed note.
  if (!f) throw new RuleError("The file of this application is missing.");
  if (!f.signed) throw new RuleError("The note is not signed yet. Record the signing first.");
  if (person) {
    if (home && f.use !== "buy-home") {
      const got = await received(c.q, l.id, "right-to-cancel");
      if (!got) throw new RuleError("Give the borrower the notice of the right to cancel first.");
      const last = specificDays(got > f.signed ? got : f.signed, await rule(c, "cancel-days"));
      if (c.day <= last) throw new RuleError(`The borrower may still cancel until the end of ${last}. No money can go out before that.`);
    }
    if (f.use) {
      const kinds = new Set((await many<{ kind: string }>(c.q, "select c.kind from pledge p join collateral c on c.id = p.collateral where p.loan = $1 and c.released is null", [l.id])).map((x) => x.kind));
      if ((isHome(f.use) || await homeSecured(c.q, l.id)) && !kinds.has("house") && !kinds.has("land")) throw new RuleError("A home loan needs the house or land on file that protects it.");
      if (f.use === "car" && !kinds.has("car")) throw new RuleError("A car loan needs the car on file that protects it.");
      if (f.use === "business" && !kinds.size) throw new RuleError("A business loan needs the thing on file that protects it.");
    }
    const on = await required(c);
    if (on) {
      if (!f.numbers_day) throw new RuleError("Enter the numbers for this application first. Open the loan and choose “The numbers behind the yes”.");
      const missing = missingPapers(f, person);
      if (missing.length) throw new RuleError(`Papers are missing: ${missing.map((p) => PAPERS[p]).join(", ")}.`);
      const open = (await breaches(c.q, l, f, person)).filter((x) => !f.exceptions.some((e) => e.what === x));
      if (open.length) throw new RuleError(`This is outside our policy. ${open.map((x) => BREACH[x]).join(". ")}. Write an exception with a reason, or say no.`);
    }
    if (home) {
      const terms = payoutTerms(l, c.day), aprNow = aprOf(terms, l.fee), product = productKey(l, f);
      if (await aprMoved(c, l, f, aprNow) || f.disclosed_product !== product) throw new RuleError("The loan terms changed. Work out the cost papers again before the money goes out.");
      const lastCd = await one<{ sent: Day | null; way: string | null }>(c.q, "select sent, way from letter where about = $1 and kind = 'closing-disclosure' order by id desc limit 1", [l.id]);
      if (!lastCd?.sent) throw new RuleError("Give the Closing Disclosure first.");
      const got = lastCd.way === "mail" ? specificDays(lastCd.sent, 3) : lastCd.sent;
      const earliest = specificDays(got, await rule(c, "closing-before"));
      if (c.day < earliest) throw new RuleError(`The Closing Disclosure is too new. The money can go out on ${earliest} at the earliest.`);
    } else if (consumerLoan) {
      const terms = payoutTerms(l, c.day), aprNow = aprOf(terms, l.fee), product = productKey(l, f);
      if (await aprMoved(c, l, f, aprNow) || f.disclosed_product !== product) throw new RuleError("The loan terms changed. Work out the cost papers again before the money goes out.");
      const last = await one<{ sent: Day | null }>(c.q, "select sent from letter where about = $1 and kind = 'truth-in-lending' order by id desc limit 1", [l.id]);
      if (!last?.sent) throw new RuleError("Give the paper that says what the loan costs first.");
    }
  }
  await floodReady(c, loanId);
  return f?.add_ons ?? 0;
}
/** Before money goes out, or a line gets more room: each building in a flood zone has had its notice and is insured. `more` is money that will be owed beyond today. */
export async function floodReady(c: Ctx, loanId: string, more: Cents = 0): Promise<void> {
  for (const x of await many<Collateral>(c.q, "select c.* from pledge p join collateral c on c.id = p.collateral where p.loan = $1 and c.released is null order by c.id", [loanId])) {
    if (!isFlood(x)) continue;
    if (!x.flood_told || x.flood_told >= c.day) throw new RuleError(`${x.what} is in a flood zone. The borrower must get the flood notice at least one day before the money goes out.`);
    const need = await floodNeed(c, x, ["approved", "active"], more);
    if ((x.insured ?? 0) < need || !x.insured_until || x.insured_until <= c.day) throw new RuleError(`${x.what} is in a flood zone. It needs flood insurance of at least ${usd(need)} that has not ended.`);
  }
}
/** Sends a letter at once. Night work uses it for a notice that must not wait for a person. */
export async function tellNow(c: Ctx, customer: string, about: string, kind: string, title: { en: string; es: string }, body: { en: string[]; es: string[] }): Promise<void> {
  const lang = await langOf(c.q, customer);
  await sendLetter(c, await write(c, ({ lang }) => ({ customer, about, kind, title: lang === "es" ? title.es : title.en, body: lang === "es" ? body.es : body.en }), lang), "mail");
}
