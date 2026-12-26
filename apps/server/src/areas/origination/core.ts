// The shared parts of the lending area: the file of an application, the tests before a yes or a payout.
import { addDays, addMonths, RuleError, ruleOn, schedule } from "@cb/engine";
import type { Cents, Day } from "@cb/engine";
import { loadRules, many, one } from "../../db.ts";
import type { Q } from "../../db.ts";
import type { Ctx } from "../../ledger.ts";
import { getLoan } from "../../loans.ts";
import type { LoanRow } from "../../loans.ts";
import { show } from "../../secrets.ts";
import { addDocument, addLetter, addTask, finishTask, sendLetter } from "../../shared.ts";
import { aprOf, usd } from "../../work.ts";
import { BREACH, BUREAU, FACTORS, floodZone, isHome, militaryOf, needed, PAPERS, POLICY, REASONS, scoreOf, specificDays } from "./math.ts";
import type { Breach } from "./math.ts";
import { costPapers, noLetter } from "./papers.ts";

export const AREA = "origination";
export interface AppFile {
  loan: string; use: string | null; asked: Day; numbers_day: Day | null; complete: Day | null; income: Cents | null; debts: Cents | null; business_cash: Cents | null; payment: Cents | null; add_ons: Cents;
  score: number | null; dti: string | null; dscr: string | null; mapr: string | null; military: boolean; summary: string | null; exceptions: { what: Breach; why: string }[]; papers: string[]; warnings: string[];
  outcome: string | null; decided: Day | null; reasons: string[] | null; signed: Day | null; service_from: Day | null;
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
/** A loan to a person that is not for a business. The consumer laws are about these. */
export const consumer = (person: boolean, use: string | null | undefined): boolean => person && use !== "business";

export const paymentOf = (l: LoanRow): Cents => { const r = schedule(l.terms).rows[0]!; return r.principal + r.interest; };
/** The military annual percentage rate: the APR rules, with all fees and add-ons (32 CFR 232.4(c)). */
export const maprOf = (l: LoanRow, addOns: Cents): string => aprOf(l.terms, l.fee + addOns);
/** Loans to buy a home or a car, secured by it, are outside the military rules (32 CFR 232.3(f)(2)). */
async function militaryStop(c: Ctx, l: LoanRow, f: AppFile): Promise<void> {
  if (!f.military || f.use === "buy-home" || f.use === "car") return;
  const cap = await rule(c, "military-cap"), mapr = Number(maprOf(l, f.add_ons));
  if (mapr > cap) throw new RuleError(`The law does not allow this. The borrower is in the military. The total cost rate is ${mapr.toFixed(2)}%. The most is ${cap}%.`);
}

export async function breaches(q: Q, l: LoanRow, f: AppFile, person: boolean): Promise<Breach[]> {
  const out: Breach[] = [];
  if (f.score !== null && f.score < POLICY.score) out.push("score");
  if (person && consumer(person, f.use) && f.dti !== null && Number(f.dti) > POLICY.dti) out.push("debt");
  if (f.dscr !== null && Number(f.dscr) < POLICY.dscr) out.push("cash");
  const things = await many<{ kind: Collateral["kind"]; value: Cents }>(q, "select c.kind, c.value from pledge p join collateral c on c.id = p.collateral where p.loan = $1 and c.released is null", [l.id]);
  const room = things.reduce((t, x) => t + (x.value * POLICY.ltv[x.kind]) / 100, 0);
  if (things.length && l.terms.principal > room) out.push("value");
  return out;
}
export const missingPapers = (f: AppFile, person: boolean): string[] => needed(f.use ?? "personal", person).filter((p) => !f.papers.includes(p));

/** Before the yes: the file must be whole, and each thing outside our policy needs a written reason. */
export async function beforeYes(c: Ctx, l: LoanRow): Promise<void> {
  const f = await fileOf(c.q, l.id), b = await borrower(c, l.customer), person = b.kind === "person", on = await required(c);
  if (on && person) {
    if (!f?.numbers_day) throw new RuleError("Enter the numbers for this application first. Open the loan and choose “The numbers behind the yes”.");
    const missing = missingPapers(f, person);
    if (missing.length) throw new RuleError(`Papers are missing: ${missing.map((p) => PAPERS[p]).join(", ")}.`);
    const open = (await breaches(c.q, l, f, person)).filter((x) => !f.exceptions.some((e) => e.what === x));
    if (open.length) throw new RuleError(`This is outside our policy. ${open.map((x) => BREACH[x]).join(". ")}. Write an exception with a reason, or say no.`);
  }
  if (!f) return;
  await militaryStop(c, l, f);
  await c.q.query("update app_file set outcome = 'yes', decided = $2 where loan = $1", [l.id, c.day]);
  for (const about of [l.id, `file-${l.id}`, `counter-${l.id}`, `wait-${l.id}`]) await finishTask(c, AREA, about);
  if (on || f.numbers_day) await costPapers(c, l, f, b);
}

/** Keeps a copy of an answer for as long as the law says, and writes down the reasons. */
export async function keepCopy(c: Ctx, l: LoanRow, b: Borrower, title: string, body: string[]): Promise<void> {
  const months = await rule(c, b.kind === "person" ? "keep-person" : "keep-business");
  await addDocument(c, { customer: l.customer, about: l.id, name: `${title} ${l.id}.txt`, type: "text/plain", data: Buffer.from(body.join("\n\n")).toString("base64"), keepUntil: addMonths(c.day, months) });
}
export async function atNo(c: Ctx, l: LoanRow, why: string | undefined, chosen: string[] | undefined): Promise<void> {
  const b = await borrower(c, l.customer), codes = chosen?.length ? [...new Set(chosen)] : ["other"];
  const unknown = codes.find((x) => !Object.hasOwn(REASONS, x));
  if (unknown !== undefined) throw new RuleError(`${unknown} is not one of the reasons on the form.`);
  if (codes.includes("other") && !why) throw new RuleError("Say what the other reason is.");
  await c.q.query("insert into app_file (loan, asked) values ($1, $2) on conflict do nothing", [l.id, l.asked]);
  await c.q.query("update app_file set outcome = 'no', decided = $2, reasons = $3 where loan = $1", [l.id, c.day, JSON.stringify(codes)]);
  const text = codes.map((x) => (x === "other" ? `Other: ${why}` : REASONS[x]!)), f = (await fileOf(c.q, l.id))!;
  const body = noLetter(c, l, b, f, text);
  await addLetter(c, { customer: l.customer, about: l.id, kind: "no-letter", title: "Our answer to your loan application", body });
  await keepCopy(c, l, b, "No letter", body);
  for (const about of [l.id, `file-${l.id}`, `counter-${l.id}`, `wait-${l.id}`, `le-${l.id}`]) await finishTask(c, AREA, about);
}
export const scoreBlock = (f: AppFile): string[] => (f.score === null ? [] : [
  `We used a credit report from ${BUREAU}. The bureau did not make this decision and cannot say why we made it.`,
  `Your credit score: ${f.score}, on ${f.numbers_day ?? f.asked}. Scores go from 300 to 850. Main things that lowered it: ${FACTORS.join("; ")}.`,
  "You may get a free copy of your report from the bureau if you ask within 60 days. You may dispute anything in it that is wrong or not complete.",
]);

/** After the application is written: the pretend checks, and the first clock. */
export async function asked(c: Ctx, id: string): Promise<void> {
  const l = await getLoan(c, id), b = await borrower(c, l.customer), person = b.kind === "person";
  const score = person && b.tax ? scoreOf(b.tax) : null, military = person && !!b.tax && militaryOf(b.tax);
  await c.q.query("insert into app_file (loan, asked, score, military, mapr) values ($1,$2,$3,$4,$5)", [id, c.day, score, military, maprOf(l, 0)]);
  await militaryStop(c, l, (await fileOf(c.q, id))!);
  if (await required(c)) await addTask(c, { area: AREA, text: "Finish the file of a loan application", due: addDays(c.day, await rule(c, "answer-days")), who: "lender", page: "loans", about: `file-${id}` });
}

/** The day a paper reached the borrower: by mail it counts three days later (12 CFR 1026.19(f)(1)(iii)). */
export async function received(q: Q, about: string, kind: string): Promise<Day | null> {
  const x = await one<{ sent: Day | null; way: string | null }>(q, "select sent, way from letter where about = $1 and kind = $2 and sent is not null order by id limit 1", [about, kind]);
  return x?.sent ? (x.way === "mail" ? specificDays(x.sent, 3) : x.sent) : null;
}

export async function owedOn(q: Q, collateral: number): Promise<Cents> {
  return (await one<{ n: Cents }>(q, "select coalesce(sum(case when l.status = 'active' then (l.state->>'principal')::bigint else (l.terms->>'principal')::bigint end), 0)::bigint n from pledge p join loan l on l.id = p.loan where p.collateral = $1 and l.status in ('asked','approved','active')", [collateral]))!.n;
}
/** Flood insurance must cover what is owed, up to the value of the building and the most that the federal program sells. */
export async function floodNeed(c: Ctx, x: Collateral): Promise<Cents> {
  return Math.min(await owedOn(c.q, x.id), x.building ?? x.value, await rule(c, x.kind === "house" ? "flood-max-home" : "flood-max-other"));
}
export const isFlood = (x: { flood_zone: string | null }): boolean => x.flood_zone === "AE";
export const zoneOf = (building: Cents | null, what: string): string | null => (building ? floodZone(what) : null);

export async function beforeFunding(c: Ctx, loanId: string): Promise<void> {
  const l = await getLoan(c, loanId), f = await fileOf(c.q, loanId);
  if (f) {
    await militaryStop(c, l, f);
    if (isHome(f.use) && (await borrower(c, l.customer)).kind === "person") {
      if (!f.signed) throw new RuleError("The note is not signed yet. Record the signing first.");
      if (f.use !== "buy-home") {
        const got = await received(c.q, l.id, "right-to-cancel");
        if (!got) throw new RuleError("Give the borrower the notice of the right to cancel first.");
        const last = specificDays(got > f.signed ? got : f.signed, await rule(c, "cancel-days"));
        if (c.day <= last) throw new RuleError(`The borrower may still cancel until the end of ${last}. No money can go out before that.`);
      }
    }
  }
  for (const x of await many<Collateral>(c.q, "select c.* from pledge p join collateral c on c.id = p.collateral where p.loan = $1 and c.released is null order by c.id", [loanId])) {
    if (!isFlood(x)) continue;
    if (!x.flood_told || x.flood_told >= c.day) throw new RuleError(`${x.what} is in a flood zone. The borrower must get the flood notice at least one day before the money goes out.`);
    const need = await floodNeed(c, x);
    if ((x.insured ?? 0) < need || !x.insured_until || x.insured_until <= c.day) throw new RuleError(`${x.what} is in a flood zone. It needs flood insurance of at least ${usd(need)} that has not ended.`);
  }
}
/** Sends a letter at once. Night work uses it for a notice that must not wait for a person. */
export async function tellNow(c: Ctx, customer: string, about: string, kind: string, title: string, body: string[]): Promise<void> {
  await sendLetter(c, await addLetter(c, { customer, about, kind, title, body }), "mail");
}
