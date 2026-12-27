// Lending papers: the people, the numbers, the protection, the letters and the fair-treatment answers around a loan.
import { addDays, addMonths, daysBetween, GL, replay, RuleError, ruleOn } from "@cb/engine";
import type { Cents, Day, LoanEvent } from "@cb/engine";
import { z } from "zod";
import { ADMIN, BOSSES, date, def, id, LENDERS, longText, money, rate, text } from "../define.ts";
import { loadRules, many, one } from "../db.ts";
import type { Ctx } from "../ledger.ts";
import { getDeposit, post, totals, trial } from "../ledger.ts";
import { activeLoan, events, getLoan, owes, promisedPart } from "../loans.ts";
import type { LoanRow } from "../loans.ts";
import { area } from "../registry.ts";
import { addLetter, addTask, finishTask, sendLetter } from "../shared.ts";
import { aprOf, change, usd } from "../work.ts";
import { AREA, aprMoved, asked, atNo, atWithdraw, beforeFunding, beforeYes, borrower, breaches, consumer, ensureEstimate, fileOf, firstStart, floodNeed, giveBack, homeSecured, isFlood, keepCopy, missingPapers, olderLoans, otherOwed, owedOn, paymentOf, payoutTerms, productKey, received, refreshMilitary, heldEnough, releaseDeposits, rule, tellNow, zoneOf } from "./origination/core.ts";
import { getLine, protectLine } from "./plans/lines.ts";
import { consumerHome, consumerOverdraft, startRight } from "./plans/linepapers.ts";
import type { LineRow } from "./plans/lines.ts";
import type { Collateral } from "./origination/core.ts";
import { BREACH, isHome, PAPERS, PAPERS_ES, REASONS, REASONS_ES, scoreOf, specificDays, USES } from "./origination/math.ts";
import { langOf, wordsOf, write } from "./letters/core.ts";
import type { Lang, Words } from "./letters/core.ts";
import { counterLetter, disclosure, truthPaper } from "./origination/papers.ts";
import { fairReads, hmdaReport } from "./origination/views.ts";
import { hmdaFileSetup, saveHmdaData } from "./origination/hmda.ts";
import { practice } from "./origination/practice.ts";

const cents = z.number().int().min(0).max(100_000_000_000), reasons = z.array(z.string().max(40)).min(1).max(4);
const PAPER_KINDS = ["loan-estimate", "closing-disclosure", "right-to-cancel", "truth-in-lending", "note", "no-letter", "counteroffer", "incomplete", "flood-notice", "release", "flood-short", "flood-forced", "line-application", "line-opening", "line-agreement"];
/** Everyone on the paper must sign it, and the record names them. Not all signed means not signed. */
async function everyoneSigned(c: Ctx, loan: string, borrowedBy: string, signers: string[] | undefined): Promise<string[]> {
  const more = await many<{ customer: string; name: string }>(c.q, "select p.customer, k.name from app_party p join customer k on k.id = p.customer where p.loan = $1 order by k.name", [loan]);
  const need = [borrowedBy, ...more.map((x) => x.customer)];
  if (!signers) {
    if (need.length === 1) return need;
    throw new RuleError("Name everyone who signed: the borrower, every co-borrower and every guarantor. Not all signed means not signed.");
  }
  const other = signers.find((s) => !need.includes(s));
  if (other) throw new RuleError(`${other} is not on this paper.`);
  const missing = need.find((n) => !signers.includes(n));
  if (missing) throw new RuleError(`${(await borrower(c, missing)).name} has not signed. Not all signed means not signed.`);
  return need;
}
const stillAsked = async (c: Ctx, loan: string): Promise<LoanRow> => { const l = await getLoan(c, loan); if (l.status !== "asked") throw new RuleError("This loan was decided before."); return l; };
/** A loan or a credit line that a person can still add to: the same words for both. A line that is open counts as "active". */
interface Target { id: string; customer: string; status: string; asked: Day; line?: LineRow }
async function target(c: Ctx, idText: string): Promise<Target> {
  if (!idText.startsWith("R-")) return getLoan(c, idText);
  const l = await getLine(c, idText);
  return { id: l.id, customer: l.customer, asked: l.asked, status: l.status === "open" ? "active" : l.status, line: l };
}
/** A person's home can protect only a home equity line, which has the papers and the time to cancel. An overdraft line of a person cannot take it. */
function homeAllowed(l: Target, kind: string): void {
  if ((kind === "house" || kind === "land") && l.line?.kind === "overdraft" && l.line.person) throw new RuleError("A person's overdraft line cannot be protected by a home or land. Ask for a home equity line, which has the papers and the time to cancel.");
}
/** A claim on a home added after the signature has its own notice and three business days (12 CFR 1026.15(a)(1)). */
async function newHomeClaim(c: Ctx, l: Target, kind: string, collateral: number): Promise<void> {
  if ((kind === "house" || kind === "land") && l.line && l.line.status === "open" && (await fileOf(c.q, l.id))?.signed) await startRight(c, l.line, "house", { collateral });
}
/** The loan or line must still wait for its answer. */
async function stillOpen(c: Ctx, idText: string): Promise<Target> {
  const l = await target(c, idText);
  if (l.status !== "asked") throw new RuleError(`This ${idText.startsWith("R-") ? "line" : "loan"} was decided before.`);
  return l;
}
const things = async (c: Ctx, idNo: number): Promise<Collateral> => { const x = await one<Collateral>(c.q, "select * from collateral where id = $1 for update", [idNo]); if (!x || x.released) throw new RuleError("There is no such thing, or our claim on it was released."); return x; };
const onFile = async (c: Ctx, l: Target): Promise<string[]> => [l.customer, ...(await many<{ customer: string }>(c.q, "select customer from app_party where loan = $1", [l.id])).map((p) => p.customer)];
const thing = z.number().int().positive();

async function setHold(c: Ctx, deposit: string, amount: Cents, what: string, old: number | null): Promise<number> {
  const d = await getDeposit(c, deposit), free = (await one<{ n: Cents }>(c.q, "select (-a.balance - coalesce((select sum(amount) from hold where deposit = a.id and until > $2 and id is distinct from $3), 0))::bigint n from acct a where a.id = $1", [d.id, c.day, old]))!.n;
  if (free < amount) throw new RuleError(`Account ${d.id} does not have ${usd(amount)} free.`);
  if (old) { await c.q.query("update hold set amount = $2 where id = $1", [old, amount]); return old; }
  return (await one<{ id: number }>(c.q, "insert into hold (deposit, amount, until, why) values ($1,$2,'2099-12-31',$3) returning id", [d.id, amount, `It protects a loan: ${what}`]))!.id;
}
/** A flood zone building needs a notice before the money goes out. */
async function floodNotice(c: Ctx, idNo: number, customer: string, what: string, line = false): Promise<void> {
  const lang = await langOf(c.q, customer);
  await write(c, ({ T }) => ({ customer, about: `col-${idNo}`, kind: "flood-notice", title: T("Your building is in a flood zone", "Su edificio está en una zona de inundación"), body: [T(`PRACTICE DRAFT. The flood map (pretend) puts this building in a high-risk flood area: ${what}.`, `BORRADOR DE PRÁCTICA. El mapa de inundaciones (ficticio) pone este edificio en una zona de alto riesgo de inundación: ${what}.`), line ? T("The law says that you must have flood insurance for as long as the credit line lasts, at least for its limit, up to the value of the building and the most that the federal program sells.", "La ley dice que usted debe tener seguro contra inundaciones mientras dure la línea de crédito, por lo menos por su límite, hasta el valor del edificio y el máximo que vende el programa federal.") : T("The law says that you must have flood insurance for as long as the loan lasts, at least for what you owe, up to the value of the building and the most that the federal program sells.", "La ley dice que usted debe tener seguro contra inundaciones mientras dure el préstamo, por lo menos por lo que debe, hasta el valor del edificio y el máximo que vende el programa federal."), T("You can buy it from the National Flood Insurance Program or from a private insurer. Federal disaster help may be limited without it.", "Puede comprarlo al Programa Nacional de Seguro contra Inundaciones o a una aseguradora privada. La ayuda federal por desastres puede ser limitada sin él."), T(`${c.bank.cfg.name} (made up)`, `${c.bank.cfg.name} (ficticio)`)] }), lang);
  await addTask(c, { area: AREA, text: "Give the flood notice and see the flood insurance", who: "lender", page: "collateral", about: `flood-${idNo}` });
}

/** The month's payment on a line as if all of its limit were in use: a month's interest and the smallest part of the money, and never less than the smallest payment. */
const linePayment = (limit: Cents, rate: string, t: { minPercent: string; minAmount: Cents }): Cents => Math.max(t.minAmount, Math.ceil((limit * (Number(rate) / 12 + Number(t.minPercent))) / 100));

/** A home equity line. Its numbers are written before the yes or no and then stay; the answers may still be written once. */
// Ethnicity, race and sex by 12 CFR 1003 Appendix B. "not-given" is "information not provided" on an application by mail, internet or telephone.
// "seen" names what the lender noted by sight or surname, which the rule asks for when the applicant does not say it in person (or by video).
const answers = {
  ethnicity: z.enum(["hispanic", "not-hispanic", "both", "not-given"]), race: z.enum(["native", "asian", "black", "pacific", "white", "more", "not-given"]), sex: z.enum(["female", "male", "both", "not-given"]),
  races: z.array(z.enum(["native", "asian", "black", "pacific", "white"])).min(1).max(5).optional(),
  // The subcategories and the applicant's own words, as Appendix B (instructions 8 and 9) asks: only the applicant gives them.
  ethnicitySubs: z.array(z.enum(["mexican", "puerto-rican", "cuban", "other-hispanic"])).optional(),
  raceSubs: z.array(z.enum(["asian-indian", "chinese", "filipino", "japanese", "korean", "vietnamese", "other-asian", "native-hawaiian", "guamanian", "samoan", "other-pacific"])).optional(),
  ethnicityText: z.string().trim().max(100).optional(), tribe: z.string().trim().max(100).optional(), asianText: z.string().trim().max(100).optional(), pacificText: z.string().trim().max(100).optional(),
  taken: z.enum(["in-person", "remote"]).default("remote"), seen: z.array(z.enum(["ethnicity", "race", "sex"])).optional(),
};
const MARITAL = z.enum(["married", "unmarried", "separated", "not-given"]);
type Answers = z.infer<z.ZodObject<typeof answers>>;
const detailOf = (x: Answers): Record<string, unknown> => ({ ethnicitySubs: x.ethnicitySubs, raceSubs: x.raceSubs, ethnicityText: x.ethnicityText || undefined, tribe: x.tribe || undefined, asianText: x.asianText || undefined, pacificText: x.pacificText || undefined });
function checkAnswers(x: Answers): void {
  const ownEthnicity = !!(x.ethnicitySubs?.length || x.ethnicityText), ownRace = !!(x.raceSubs?.length || x.tribe || x.asianText || x.pacificText);
  if (x.race === "more" && !x.races?.length) throw new RuleError("The race is \"more than one\": mark which ones.");
  if ((x.seen?.includes("ethnicity") && ownEthnicity) || (x.seen?.includes("race") && ownRace)) throw new RuleError("By sight or surname only the main categories are noted, not a subcategory.");
  if (x.taken === "in-person" && [ownEthnicity ? "" : x.ethnicity, ownRace ? "" : x.race, x.sex].includes("not-given")) throw new RuleError("The application was taken in person. What the applicant does not say is noted by sight or surname: choose it and mark it as noted.");
  if (x.seen?.length && x.taken !== "in-person") throw new RuleError("Sight or surname is used only for an application taken in person.");
  if ((x.seen?.includes("ethnicity") && x.ethnicity === "both") || (x.seen?.includes("sex") && x.sex === "both")) throw new RuleError("By sight or surname, choose one.");
}

/** The answers of the first co-applicant, as they are kept. */
async function coAnswers(c: Ctx, id: string, x: Answers | undefined, asked: Day): Promise<object | null> {
  if (!x) return null;
  const other = await one<{ id: string; born: Day | null }>(c.q, "select c.id, c.born from app_party a join customer c on c.id = a.customer where a.loan = $1 and a.role = 'co' order by a.added, a.customer limit 1", [id]);
  if (!other) throw new RuleError("This application has no co-borrower. Add the person first.");
  checkAnswers(x);
  return { person: other.id, ...detailOf(x), ethnicity: x.ethnicity, race: x.race, sex: x.sex, races: x.race === "more" ? x.races : undefined, taken: x.taken, seen: x.seen, age: other.born ? Math.floor(daysBetween(other.born, asked) / 365.25) : null };
}

async function homeLine(c: Ctx, line: string, table: "line_file" | "line_fair"): Promise<LineRow> {
  const l = await getLine(c, line);
  if (l.kind !== "home") throw new RuleError("These questions are only for a home equity line.");
  if (l.status !== "asked") {
    if (table === "line_file") throw new RuleError("The line was decided. Numbers written now were not used for that decision.");
    if (await one(c.q, "select 1 from line_fair where line = $1", [l.id])) throw new RuleError("The line was decided, and these answers are written. They stay as they are.");
  }
  return l;
}

export default area({
  id: "origination",
  tables: [["app_file", "loan"], ["app_party", "loan, customer"], ["app_fair", "loan"], ["line_file", "line"], ["line_fair", "line"], ["collateral", "id"], ["pledge", "collateral, loan"], ["hmda_data", "loan"]],
  sequences: ["collateral_id_seq"],
  loanAsked: asked,
  loanDecided: async (c, loanId, d) => {
    const l = await getLoan(c, loanId);
    if (d.cancel) { if (d.cancel.by === "customer") await atWithdraw(c, l, d.why, d.cancel.signed); else await atNo(c, l, d.why, undefined); return; }
    if (d.yes) await beforeYes(c, l); else await atNo(c, l, d.why, d.reasons);
  },
  loanFunding: beforeFunding,
  // All debts of the people on a loan count together when the law says so (12 CFR 32.5; 12 CFR 723.2 for credit unions).
  loanChecks: async (c, x) => {
    const family = await many<{ id: string }>(c.q, "with r as (select coalesce(linked_to, id) id from customer where id = $1) select c.id from customer c, r where c.id = r.id or c.linked_to = r.id", [x.customer]);
    const group = new Set(family.map((f) => f.id));
    if (x.id) for (const p of await many<{ customer: string }>(c.q, "select customer from app_party where loan = $1 and (role = 'co' or benefit or common)", [x.id])) group.add(p.customer);
    const ids = [...group], more = await many<{ customer: string }>(c.q, "select p.customer from app_party p join debt l on l.id = p.loan where p.customer = any($1) and (p.role = 'co' or p.benefit or p.common) and l.status in ('approved','active') and l.id <> $2", [ids, x.id ?? ""]);
    if (ids.length === family.length && !more.length) return [];
    // Each person's family counts as in a normal test. Loans of other people that this group must pay count too.
    let debts = 0;
    const roots = (await many<{ id: string }>(c.q, "select distinct coalesce(linked_to, id) id from customer where id = any($1) order by 1", [ids])).map((r) => r.id);
    for (const r of roots) debts += await owes(c, r, x.id);
    debts += (await one<{ n: Cents }>(c.q, `select coalesce(sum(l.ours), 0)::bigint n
      from debt l join customer k on k.id = l.customer where l.status in ('approved','active') and l.id <> $2 and coalesce(k.linked_to, k.id) <> all($3)
        and exists (select 1 from app_party p where p.loan = l.id and p.customer = any($1) and (p.role = 'co' or p.benefit or p.common))`, [ids, x.id ?? "", roots]))!.n;
    const kind = c.bank.cfg.kind, r = ruleOn(await loadRules(c.q, kind), "one-borrower", kind, c.day);
    if (!r) return [];
    const max = Math.floor((totals(await trial(c.q)).ownersMoney * Number(r.value)) / 100), now = debts + x.ownPart - (await promisedPart(c, x));
    return [{ id: "one-borrower-group", name: "All debts of the people on this loan", plain: "Co-borrowers, and guarantors who get the money or pay from the same source, count together.", now: usd(now), limit: usd(max), status: now > max ? "fail" : now > max * 0.9 ? "watch" : "pass", cite: kind === "cu" ? "12 CFR 723.2 and 701.21(c)(5)" : "12 CFR 32.5", url: `https://www.ecfr.gov/current/title-12/section-${kind === "cu" ? "723.2" : "32.5"}` }];
  },
  commands: {
    "app.require": def({
      title: "Make the numbers a must before a yes", who: ADMIN, input: z.strictObject({ on: z.boolean() }), second: () => "This rule of the house needs a second person.",
      run: async (c, x) => { await c.q.query("insert into setting values ('underwriting', $1) on conflict (key) do update set value = excluded.value", [JSON.stringify(x.on)]); return { on: x.on }; },
    }),
    "app.numbers": def({
      title: "The numbers behind the yes", who: LENDERS,
      input: z.strictObject({ loan: id, use: z.enum(USES), income: cents, debts: cents, businessCash: cents.optional(), addOns: cents.default(0), summary: longText, exceptions: z.array(z.strictObject({ what: z.enum(["score", "debt", "cash", "value"]), why: text })).max(4).default([]), papers: z.array(z.enum(Object.keys(PAPERS) as [string, ...string[]])).max(8) }),
      run: async (c, x) => {
        const l = await stillAsked(c, x.loan), b = await borrower(c, l.customer), person = b.kind === "person";
        if ((!person || x.use === "business") && x.businessCash === undefined) throw new RuleError("Enter the business cash flow in a year for this loan.");
        await c.q.query("insert into app_file (loan, asked) values ($1, $2) on conflict do nothing", [l.id, l.asked]);
        const old = (await fileOf(c.q, l.id))!;
        const others = await many<{ id: string; status: string; terms: LoanRow["terms"]; owed: { amount: Cents; paid: Cents }[] }>(c.q, "select id, status, terms, owed from loan where customer = $1 and status in ('approved','active') and id <> $2", [l.customer, l.id]);
        let ours = 0;
        for (const m of others) {
          const unpaid = (m.owed ?? []).find((o) => o.paid < o.amount);
          ours += m.status === "active" ? (unpaid ? unpaid.amount - unpaid.paid : 0) : paymentOf({ terms: m.terms } as LoanRow);
        }
        const payment = paymentOf(l), month = x.debts + ours + payment;
        const dti = person && x.use !== "business" ? (x.income > 0 ? Math.min(999, (100 * month) / x.income).toFixed(2) : null) : null;
        const dscr = (!person || x.use === "business") ? Math.min(999, x.businessCash! / (12 * month)).toFixed(2) : null;
        const next = { ...old, use: x.use, papers: x.papers }, missing = missingPapers(next, person), complete = missing.length ? null : (old.complete ?? c.day);
        await c.q.query("update app_file set use = $2, numbers_day = $3, complete = $4, income = $5, debts = $6, business_cash = $7, payment = $8, add_ons = $9, dti = $10, dscr = $11, mapr = $12, summary = $13, exceptions = $14, papers = $15 where loan = $1",
          [l.id, x.use, c.day, complete, x.income, x.debts, x.businessCash ?? null, payment, x.addOns, dti, dscr, aprOf(l.terms, l.fee + x.addOns), x.summary, JSON.stringify(x.exceptions), JSON.stringify(x.papers)]);
        const f = (await fileOf(c.q, l.id))!;
        await refreshMilitary(c, l, f);
        if (complete) { await finishTask(c, AREA, `file-${l.id}`); if (!old.complete) await addTask(c, { area: AREA, text: "Answer a loan application", due: addDays(complete, await rule(c, "answer-days")), who: "manager", page: "loans", about: l.id }); }
        await ensureEstimate(c, l);
        return { loan: l.id, score: f.score, dti, dscr, mapr: f.mapr, missing, outside: (await breaches(c.q, l, f, person)).map((k) => BREACH[k]) };
      },
    }),
    "app.party.add": def({
      title: "Add a co-borrower or a guarantor", who: LENDERS,
      input: z.strictObject({ loan: id, customer: id, role: z.enum(["co", "guarantor"]), share: z.number().min(1).max(100), benefit: z.boolean().default(false), common: z.boolean().default(false), spouse: z.boolean().default(false), joint: z.boolean().default(false) }),
      run: async (c, x) => {
        const l = await stillOpen(c, x.loan), line = l.id.startsWith("R-");
        if (x.customer === l.customer) throw new RuleError("That person is the borrower already.");
        const who = await borrower(c, x.customer);
        // The pretend credit report is asked for every person who owes or promises to pay.
        const score = who.kind === "person" && who.tax ? scoreOf(who.tax) : null;
        if (!(await c.q.query("insert into app_party values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) on conflict do nothing", [l.id, x.customer, x.role, x.share, x.benefit, x.common, x.spouse, x.joint, c.day, score])).rowCount) throw new RuleError("That person is on it already.");
        if (!line) await refreshMilitary(c, l as LoanRow);
        let warning: string | null = null;
        if (x.spouse && !x.joint) {
          await c.q.query("insert into app_file (loan, asked) values ($1, $2) on conflict do nothing", [l.id, l.asked]);
          const f = (await fileOf(c.q, l.id))!, person = (await borrower(c, l.customer)).kind === "person", alone = !line && f.numbers_day && !(await breaches(c.q, l as LoanRow, f, person)).length;
          warning = alone ? "The borrower is good enough alone. The law does not let us ask for the husband's or wife's signature (12 CFR 1002.7(d))." : "Ask for a husband's or wife's signature only if the borrower alone is not good enough (12 CFR 1002.7(d)).";
          await c.q.query("update app_file set warnings = warnings || $2::jsonb where loan = $1", [l.id, JSON.stringify([warning])]);
        }
        return { loan: l.id, warning };
      },
    }),
    "app.party.remove": def({
      title: "Take a person off an application", who: LENDERS, input: z.strictObject({ loan: id, customer: id }),
      run: async (c, x) => { const l = await stillOpen(c, x.loan); if (!(await c.q.query("delete from app_party where loan = $1 and customer = $2", [l.id, x.customer])).rowCount) throw new RuleError("That person is not on it."); if (!l.id.startsWith("R-")) await refreshMilitary(c, l as LoanRow); return { loan: l.id }; },
    }),
    "app.incomplete": def({
      title: "Ask the borrower for what is missing", who: LENDERS, input: z.strictObject({ loan: id, need: z.array(z.enum(Object.keys(PAPERS) as [string, ...string[]])).min(1).max(8), days: z.number().int().min(10).max(60) }),
      run: async (c, x) => {
        const l = await stillAsked(c, x.loan), b = await borrower(c, l.customer), by = addDays(c.day, x.days);
        const lang = await langOf(c.q, l.customer);
        const need = x.need.map((p) => PAPERS[p]).join(", "), needEs = x.need.map((p) => PAPERS_ES[p] ?? PAPERS[p]).join(", ");
        const bodyIn = ({ T }: Words): string[] => [T(`To ${b.name}. From ${c.bank.cfg.name} (made up).`, `Para ${b.name}. De ${c.bank.cfg.name} (ficticio).`), T(`Your application ${l.id} is not complete. We need: ${T(need, needEs)}.`, `Su solicitud ${l.id} está incompleta. Necesitamos: ${T(need, needEs)}.`), T(`Please send it by ${by}. If you do not, we will not look at your application further.`, `Por favor, envíelo a más tardar el ${by}. Si no lo envía, no seguiremos revisando su solicitud.`)];
        await write(c, ({ T, lang }) => ({ customer: l.customer, about: l.id, kind: "incomplete", title: T("Your application is not complete", "Su solicitud está incompleta"), body: bodyIn(wordsOf(lang)) }), lang);
        await keepCopy(c, l, b, "Not complete", bodyIn(wordsOf(lang)), lang === "es" ? bodyIn(wordsOf("en")) : null);
        await c.q.query("insert into app_file (loan, asked) values ($1, $2) on conflict do nothing", [l.id, l.asked]);
        await c.q.query("update app_file set outcome = 'incomplete', decided = $2 where loan = $1", [l.id, c.day]);
        await addTask(c, { area: AREA, text: "Give the notice that the application is not complete", due: addDays(l.asked, await rule(c, "answer-days")), who: "lender", page: "loans", about: `send-${l.id}` });
        await addTask(c, { area: AREA, text: "Look at an application that waits for papers", due: by, who: "lender", page: "loans", about: `wait-${l.id}` });
        return { loan: l.id, by };
      },
    }),
    "app.counter": def({
      title: "Offer other terms", who: BOSSES, input: z.strictObject({ loan: id, amount: money, rate, count: z.number().int().min(1).max(480), reasons, why: text.optional() }),
      run: async (c, x) => {
        const l = await stillAsked(c, x.loan);
        if (l.asked_by === c.staff) throw new RuleError("A second person must decide. You wrote this application.");
        if (l.weights.length > 1) throw new RuleError("Partner lenders own parts of this loan. An offer with new terms is not made here.");
        const bad = x.reasons.find((r) => !Object.hasOwn(REASONS, r));
        if (bad !== undefined) throw new RuleError(`${bad} is not one of the reasons on the form.`);
        if (x.reasons.includes("other") && !x.why) throw new RuleError("Say what the other reason is.");
        const terms = { ...l.terms, principal: x.amount, rate: x.rate, count: x.count }, original = { ...l };
        await c.q.query("update loan set terms = $2, apr = $3, own_part = $4 where id = $1", [l.id, terms, aprOf(terms, l.fee), x.amount]);
        l.terms = terms;
        await c.q.query("insert into app_file (loan, asked) values ($1, $2) on conflict do nothing", [l.id, l.asked]);
        await c.q.query("update app_file set outcome = 'counter', decided = $2, reasons = $3, asked_amount = coalesce(asked_amount, $4) where loan = $1", [l.id, c.day, JSON.stringify(x.reasons), original.terms.principal]);
        const b = await borrower(c, l.customer), f = (await fileOf(c.q, l.id))!, lang = await langOf(c.q, l.customer);
        const bodyIn = (lang: Lang): string[] => counterLetter(c, original, b, f, x, x.reasons.map((r) => (r === "other" ? (lang === "es" ? `Otra: ${x.why}` : `Other: ${x.why}`) : (lang === "es" ? REASONS_ES[r]! : REASONS[r]!))), lang);
        await write(c, ({ lang }) => ({ customer: l.customer, about: l.id, kind: "counteroffer", title: lang === "es" ? "Otras condiciones que podemos ofrecerle" : "Other terms that we can offer", body: bodyIn(lang) }), lang);
        await keepCopy(c, l, b, "Counteroffer", bodyIn(lang), lang === "es" ? bodyIn("en") : null);
        await refreshMilitary(c, l, f);
        await addTask(c, { area: AREA, text: "Give the counteroffer", due: addDays(f.complete ?? f.asked, await rule(c, "answer-days")), who: "lender", page: "loans", about: `send-${l.id}` });
        await finishTask(c, AREA, `wait-${l.id}`);
        await addTask(c, { area: AREA, text: "See if the borrower accepts our other terms", due: addDays(c.day, await rule(c, "counter-days")), who: "manager", page: "loans", about: `counter-${l.id}` });
        return { loan: l.id, amount: x.amount, rate: x.rate, count: x.count };
      },
    }),
    "papers.give": def({
      title: "Give a paper to the borrower", who: LENDERS, input: z.strictObject({ letter: z.number().int().positive(), way: z.enum(["mail", "online", "window"]) }),
      run: async (c, x) => {
        const l = await one<{ kind: string; about: string }>(c.q, "select kind, about from letter where id = $1", [x.letter]);
        if (!l || !PAPER_KINDS.includes(l.kind)) throw new RuleError("That is not a lending paper.");
        await sendLetter(c, x.letter, x.way);
        if (l.kind === "flood-notice") await c.q.query("update collateral set flood_told = $2 where id = $1", [Number(l.about.slice(4)), c.day]);
        if (l.kind === "loan-estimate") await finishTask(c, AREA, `le-${l.about}`);
        if (l.kind === "closing-disclosure") await finishTask(c, AREA, `cd-${l.about}`);
        if (l.kind === "truth-in-lending") await finishTask(c, AREA, `til-${l.about}`);
        // The task for the notices of the right to cancel stays until every copy went out.
        if (l.about.startsWith("R-") && !(l.kind === "right-to-cancel" && (await one(c.q, "select 1 from letter where about = $1 and kind = 'right-to-cancel' and sent is null limit 1", [l.about])))) await finishTask(c, AREA, `${l.kind}-${l.about}`);
        if (["no-letter", "counteroffer", "incomplete"].includes(l.kind)) for (const about of [l.about, `file-${l.about}`, `send-${l.about}`]) await finishTask(c, AREA, about);
        return { letter: x.letter };
      },
    }),
    "papers.sign": def({
      title: "Record that the note or agreement was signed", who: LENDERS, input: z.strictObject({ loan: id, signers: z.array(id).max(30).optional() }),
      run: async (c, x) => {
        if (x.loan.startsWith("R-")) {
          const line = await getLine(c, x.loan);
          if (line.status !== "open") throw new RuleError("Only an open credit line has an agreement to sign.");
          const before = await fileOf(c.q, line.id), limit = line.state!.limit, change = !!before?.signed;
          if (change && limit <= (before!.signed_limit ?? limit)) throw new RuleError("It was signed before.");
          if (!(await one(c.q, "select 1 from letter where about = $1 and kind = 'line-agreement' limit 1", [line.id]))) throw new RuleError("Make the papers of this line first: it has no agreement to sign.");
          if (!change) {
            if (consumerHome(line)) {
              // Mailed home line application papers count from the third business day (12 CFR 1026.40(h)). The other line papers have no such rule: they count from the day given.
              const got = await received(c.q, line.id, "line-application");
              if (!got) throw new RuleError("Give the application papers of the line first.");
              if (got > c.day) throw new RuleError(`The application papers were mailed. Signing can be on ${got} at the earliest.`);
            }
            if ((consumerHome(line) || consumerOverdraft(line)) && !(await received(c.q, line.id, "line-opening"))) throw new RuleError("Give the paper with the costs of the line first.");
          }
          const who = await everyoneSigned(c, line.id, line.customer, x.signers);
          await c.q.query("update app_file set signed = $2, signed_limit = $3, signed_by = $4 where loan = $1", [line.id, c.day, limit, JSON.stringify(who)]);
          await finishTask(c, AREA, `line-agreement-${line.id}`);
          if (!change) await startRight(c, line, "open");
          return { loan: line.id };
        }
        const l = await getLoan(c, x.loan), f = await fileOf(c.q, x.loan);
        // A loan with new terms pays the old one off at once, and its note is signed after.
        const help = l.status === "active" && !!(await one(c.q, "select 1 from loan_help where new_loan = $1", [l.id]));
        if (!(l.status === "approved" || help) || !f) throw new RuleError("Only an approved loan with its papers can be signed.");
        if (f.signed) throw new RuleError("It was signed before.");
        const person = (await borrower(c, l.customer)).kind === "person";
        if (!help && consumer(person, f.use) && (isHome(f.use) || await homeSecured(c.q, l.id))) {
          const le = await received(c.q, l.id, "loan-estimate"), cd = await received(c.q, l.id, "closing-disclosure");
          const first = (from: Day | null, days: number, what: string): void => { if (!from) throw new RuleError(`Give the ${what} first.`); const ok = specificDays(from, days); if (c.day < ok) throw new RuleError(`The ${what} is too new. Signing can be on ${ok} at the earliest.`); };
          const sent = (await one<{ sent: Day | null }>(c.q, "select sent from letter where about = $1 and kind = 'loan-estimate' order by id limit 1", [l.id]))?.sent ?? null;
          first(le && sent, await rule(c, "estimate-before"), "Loan Estimate");
          first(cd, await rule(c, "closing-before"), "Closing Disclosure");
        } else if (!help && consumer(person, f.use) && !(await received(c.q, l.id, "truth-in-lending"))) throw new RuleError("Give the paper that says what the loan costs first.");
        const who = await everyoneSigned(c, l.id, l.customer, x.signers);
        await c.q.query("update app_file set signed = $2, signed_by = $3 where loan = $1", [l.id, c.day, JSON.stringify(who)]);
        await finishTask(c, AREA, `note-${l.id}`);
        return { loan: l.id };
      },
    }),
    "papers.again": def({
      title: "Work out the cost papers again for the payout date", who: LENDERS, input: z.strictObject({ loan: id }),
      run: async (c, x) => {
        const l = await getLoan(c, x.loan), f = await fileOf(c.q, l.id);
        if (l.status !== "approved" || !f) throw new RuleError("Only an approved loan with its papers can be worked out again.");
        const b = await borrower(c, l.customer), person = b.kind === "person";
        if (!consumer(person, f.use)) throw new RuleError("This loan has no cost papers to work out again.");
        const terms = payoutTerms(l, c.day), real: LoanRow = { ...l, terms }, home = isHome(f.use) || await homeSecured(c.q, l.id);
        const aprNow = aprOf(terms, l.fee), product = productKey(l, f);
        if (!await aprMoved(c, l, f, aprNow) && f.disclosed_product === product && f.disclosed_first_due === terms.firstDue) return { loan: l.id, apr: aprNow, firstDue: terms.firstDue, unchanged: true };
        if (home) {
          const latest = await one<{ sent: Day | null }>(c.q, "select sent from letter where about = $1 and kind = 'closing-disclosure' order by id desc limit 1", [l.id]);
          if (latest && !latest.sent) throw new RuleError("Give the Closing Disclosure that was made before.");
          const lang = await langOf(c.q, l.customer);
          await write(c, ({ lang }) => ({ customer: l.customer, about: l.id, kind: "closing-disclosure", title: lang === "es" ? "Declaración de cierre (Closing Disclosure)" : "Closing Disclosure", body: disclosure(c, real, b, f, lang) }), lang);
          await addTask(c, { area: AREA, text: "Give the Closing Disclosure before signing", who: "lender", page: "loans", about: `cd-${l.id}` });
        } else {
          const latest = await one<{ sent: Day | null }>(c.q, "select sent from letter where about = $1 and kind = 'truth-in-lending' order by id desc limit 1", [l.id]);
          if (latest && !latest.sent) throw new RuleError("Give the paper that says what the loan costs that was made before.");
          const lang = await langOf(c.q, l.customer);
          await write(c, ({ lang }) => ({ customer: l.customer, about: l.id, kind: "truth-in-lending", title: lang === "es" ? "Lo que cuesta este préstamo" : "What this loan costs", body: truthPaper(c, real, b, lang) }), lang);
          await addTask(c, { area: AREA, text: "Give the paper that says what the loan costs", who: "lender", page: "loans", about: `til-${l.id}` });
        }
        await c.q.query("update app_file set disclosed_apr = $2, disclosed_product = $3, disclosed_first_due = $4, disclosed_day = $5 where loan = $1", [l.id, aprNow, product, terms.firstDue, c.day]);
        return { loan: l.id, apr: aprNow, firstDue: terms.firstDue };
      },
    }),
    "loan.service-rate": def({
      title: "Lower the rate for military service", who: LENDERS, input: z.strictObject({ loan: id, from: date }), second: () => "A new rate needs a second person.",
      run: async (c, x) => {
        if (x.loan.startsWith("R-")) return protectLine(c, x.loan, x.from);
        const l = await activeLoan(c, x.loan), cap = String(await rule(c, "service-rate"));
        if (l.weights.length > 1) throw new RuleError("Partner lenders own parts of this loan. Its rate cannot change here.");
        if ((await borrower(c, l.customer)).kind !== "person") throw new RuleError("This protection is for people.");
        if (x.from > c.day) throw new RuleError("Service has not started yet.");
        if ((await firstStart(c, l)) >= x.from) throw new RuleError("This protection is for debts from before military service.");
        if (l.status !== "active" || (Math.max(Number(l.terms.rate), Number(l.state.rate)) <= Number(cap) && !(await olderLoans(c.q, l.id)).length)) throw new RuleError(`The rate is not above ${cap}%.`);
        const oldFrom = (await fileOf(c.q, l.id))?.service_from ?? null, from = oldFrom && oldFrom < x.from ? oldFrom : x.from;
        if (Number(l.state!.rate) > Number(cap)) await change(c, l.id, { type: "rate", day: c.day, rate: cap }, `Rate lowered to ${cap}% for military service`);
        return { loan: l.id, rate: cap, givenBack: await giveBack(c, l.id, from, cap) };
      },
    }),
    "col.add": def({
      title: "Add a thing that protects a loan", who: LENDERS,
      input: z.strictObject({ loan: id, owner: id.optional(), kind: z.enum(["house", "land", "car", "machine", "stock", "deposit"]), what: text, value: money, valuedBy: text, claimNo: text.optional(), insuredBy: text.optional(), insuredUntil: date.optional(), insured: money.optional(), deposit: id.optional(), building: cents.optional() }),
      run: async (c, x) => {
        const l = await target(c, x.loan), owner = x.owner ?? l.customer, line = l.id.startsWith("R-");
        if (!["asked", "approved", "active"].includes(l.status)) throw new RuleError(`This ${line ? "line" : "loan"} is closed.`);
        if (!(await onFile(c, l)).includes(owner)) throw new RuleError("The owner must be a borrower or a guarantor of this loan.");
        homeAllowed(l, x.kind);
        if ((x.kind === "house" || x.kind === "land") && x.building === undefined) throw new RuleError("Say whether there is a building on it and what it is worth. Enter 0 if there is no building.");
        if ((x.kind === "deposit") !== !!x.deposit) throw new RuleError("Name an account only, and always, for a deposit.");
        let hold: number | null = null;
        if (x.deposit) { const owed = (await one<{ n: Cents }>(c.q, "select amount n from debt where id = $1", [l.id]))!.n; if (x.value < owed) throw new RuleError(`A hold on a deposit must be at least what is owed on the loan (${usd(owed)}).`); if ((await getDeposit(c, x.deposit)).customer !== owner) throw new RuleError("That account belongs to another customer."); hold = await setHold(c, x.deposit, x.value, x.what, null); }
        const zone = zoneOf(x.building ?? null, x.what), ucc = x.kind === "machine" || x.kind === "stock";
        const row = (await one<{ id: number }>(c.q, "insert into collateral (owner, kind, what, value, valued_by, valued, claim_no, claim_from, claim_until, insured_by, insured_until, insured, deposit, hold, flood_zone, building, made) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$6) returning id",
          [owner, x.kind, x.what, x.value, x.valuedBy, c.day, x.claimNo ?? null, x.claimNo ? c.day : null, x.claimNo && ucc ? addMonths(c.day, await rule(c, "claim-years")) : null, x.insuredBy ?? null, x.insuredUntil ?? null, x.insured ?? null, x.deposit ?? null, hold, zone, x.building ?? null]))!.id;
        await c.q.query("insert into pledge values ($1, $2, $3)", [row, l.id, c.day]);
        if (zone === "AE") await floodNotice(c, row, l.customer, x.what, line);
        await newHomeClaim(c, l, x.kind, row);
        if (!line) await ensureEstimate(c, l as LoanRow);
        return { collateral: row, floodZone: zone };
      },
    }),
    "col.pledge": def({
      title: "Use a thing for one more loan", who: LENDERS, input: z.strictObject({ collateral: thing, loan: id }),
      run: async (c, x) => {
        const t = await things(c, x.collateral), l = await target(c, x.loan);
        if (!["asked", "approved", "active"].includes(l.status)) throw new RuleError("This loan is closed.");
        if (!(await onFile(c, l)).includes(t.owner)) throw new RuleError("The owner of this thing is not on that loan.");
        homeAllowed(l, t.kind);
        if (!(await c.q.query("insert into pledge values ($1,$2,$3) on conflict do nothing", [t.id, l.id, c.day])).rowCount) throw new RuleError("It protects that loan already.");
        // A held deposit must cover everything that it now secures.
        if (t.deposit) await heldEnough(c.q, l.id, (await one<{ n: Cents }>(c.q, "select amount n from debt where id = $1", [l.id]))!.n);
        await newHomeClaim(c, l, t.kind, t.id);
        return { collateral: t.id };
      },
    }),
    "col.value": def({
      title: "Write down a new value", who: LENDERS, input: z.strictObject({ collateral: thing, value: money, valuedBy: text }), second: () => "A new value needs a second person.",
      run: async (c, x) => {
        const t = await things(c, x.collateral);
        if (t.deposit) { const owed = await otherOwed(c.q, t.id, ""); if (x.value < owed) throw new RuleError(`A hold on a deposit must be at least what is owed on the loans it protects (${usd(owed)}).`); await setHold(c, t.deposit, x.value, t.what, t.hold); }
        await c.q.query("update collateral set value = $2, valued_by = $3, valued = $4 where id = $1", [t.id, x.value, x.valuedBy, c.day]);
        return { collateral: t.id };
      },
    }),
    "col.insure": def({
      title: "Write down the insurance", who: LENDERS, input: z.strictObject({ collateral: thing, by: text, until: date, amount: money }),
      run: async (c, x) => {
        const t = await things(c, x.collateral);
        if (x.until <= c.day) throw new RuleError("The insurance has ended already.");
        const enough = !isFlood(t) || x.amount >= (await floodNeed(c, t));
        await c.q.query(`update collateral set insured_by = $2, insured_until = $3, insured = $4${enough ? ", forced = null, short_told = null" : ""} where id = $1`, [t.id, x.by, x.until, x.amount]);
        await finishTask(c, AREA, `ins-${t.id}`);
        if (enough) await finishTask(c, AREA, `flood-${t.id}`);
        return { collateral: t.id };
      },
    }),
    "col.claim": def({
      title: "File or continue our claim", who: LENDERS, input: z.strictObject({ collateral: thing, claimNo: text }),
      run: async (c, x) => {
        const t = await things(c, x.collateral), years = await rule(c, "claim-years"), ucc = t.kind === "machine" || t.kind === "stock";
        let until: Day | null = null, from: Day = c.day;
        if (ucc && t.claim_until && c.day < t.claim_until) {
          // A continuation can be filed only in the last six months (UCC 9-515(d)).
          if (c.day < addMonths(t.claim_until, -6)) throw new RuleError(`A continuation can be filed only from ${addMonths(t.claim_until, -6)}.`);
          until = addMonths(t.claim_until, years); from = t.claim_from!;
        } else if (ucc) until = addMonths(c.day, years);
        await c.q.query("update collateral set claim_no = $2, claim_from = $3, claim_until = $4 where id = $1", [t.id, x.claimNo, from, until]);
        await finishTask(c, AREA, `claim-${t.id}`);
        return { collateral: t.id, until };
      },
    }),
    "col.release": def({
      title: "Release our claim", who: LENDERS, input: z.strictObject({ collateral: thing }),
      run: async (c, x) => {
        const t = await things(c, x.collateral);
        if (await one(c.q, "select 1 from pledge p join debt l on l.id = p.loan where p.collateral = $1 and l.status in ('asked','approved','active','lost')", [t.id])) throw new RuleError("A loan or credit line that it protects is not paid off.");
        if (t.hold) await c.q.query("update hold set until = $2 where id = $1", [t.hold, c.day]);
        await c.q.query("update collateral set released = $2 where id = $1", [t.id, c.day]);
        const lang = await langOf(c.q, t.owner);
        await write(c, ({ T }) => ({ customer: t.owner, about: `col-${t.id}`, kind: "release", title: T("Our claim is released", "Liberamos nuestro gravamen"), body: [T(`We released our claim on: ${t.what}.${t.claim_no ? ` Filing number ${t.claim_no}.` : ""}`, `Liberamos nuestro gravamen sobre: ${t.what}.${t.claim_no ? ` Número de registro ${t.claim_no}.` : ""}`), t.kind === "house" || t.kind === "land" ? T("We will record the release with the county clerk and recorder (C.R.S. 38-35-124).", "Registraremos la liberación con el secretario y registrador del condado (C.R.S. 38-35-124).") : T("We will file the end of our claim.", "Presentaremos el fin de nuestro gravamen."), T(`${c.bank.cfg.name} (made up)`, `${c.bank.cfg.name} (ficticio)`)] }), lang);
        for (const about of [`rel-${t.id}`, `ins-${t.id}`, `claim-${t.id}`, `flood-${t.id}`]) await finishTask(c, AREA, about);
        return { collateral: t.id };
      },
    }),
    "fair.answers": def({
      title: "Write the fair-treatment answers", who: ["lender", "operations"], hide: (x) => ({ loan: x.loan, answers: "(kept apart)" }),
      input: z.strictObject({ loan: id, ...answers, marital: MARITAL, co: z.strictObject(answers).optional() }),
      run: async (c, x) => {
        const l = await getLoan(c, x.loan), f = await fileOf(c.q, x.loan);
        if (f?.use !== "buy-home" && f?.use !== "refinance-home" && f?.use !== "home-equity") throw new RuleError("These questions are only for a loan to buy or refinance a home, or a home equity loan.");
        checkAnswers(x);
        const co = await coAnswers(c, l.id, x.co, f.asked);
        const born = (await one<{ born: Day | null }>(c.q, "select born from customer where id = $1", [l.customer]))?.born;
        await c.q.query("insert into app_fair (loan, ethnicity, race, sex, marital, age, day, races, taken, seen, co, detail) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) on conflict (loan) do update set ethnicity = $2, race = $3, sex = $4, marital = $5, age = $6, day = $7, races = $8, taken = $9, seen = $10, co = coalesce($11, app_fair.co), detail = $12",
          [l.id, x.ethnicity, x.race, x.sex, x.marital, born ? Math.floor(daysBetween(born, f.asked) / 365.25) : null, c.day, x.race === "more" && x.races ? x.races.join(",") : null, x.taken, x.seen?.join(",") || null, co, detailOf(x)]);
        return { loan: l.id };
      },
    }),
    "line.numbers": def({
      title: "The numbers of a home equity line application", who: LENDERS,
      input: z.strictObject({ line: id, income: cents, debts: cents, propertyValue: z.number().int().min(1).max(100_000_000_000), houseDebt: cents.default(0) }),
      run: async (c, x) => {
        const l = await homeLine(c, x.line, "line_file");
        const payment = linePayment(l.terms.limit, l.terms.rate, l.terms);
        // What the customer pays the bank already: loans running and loans that have a yes, and the other open credit lines.
        const loans = await many<{ status: string; terms: LoanRow["terms"]; owed: { amount: Cents; paid: Cents }[] | null }>(c.q, "select status, terms, owed from loan where customer = $1 and status in ('approved','active')", [l.customer]);
        let ours = loans.reduce((t, m) => { const u = (m.owed ?? []).find((o) => o.paid < o.amount); return t + (m.status === "active" ? (u ? u.amount - u.paid : 0) : paymentOf({ terms: m.terms } as LoanRow)); }, 0);
        const lines = await many<{ terms: LineRow["terms"]; state: LineRow["state"] }>(c.q, "select terms, state from credit_line where customer = $1 and status = 'open' and id <> $2", [l.customer, l.id]);
        for (const m of lines) ours += linePayment(m.state?.limit ?? m.terms.limit, m.state?.rate ?? m.terms.rate, m.terms);
        const dti = x.income > 0 ? Math.min(999, (100 * (x.debts + ours + payment)) / x.income).toFixed(2) : null;
        await c.q.query("insert into line_file (line, income, debts, value, house_debt, payment, ours, dti, day, made_by) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) on conflict (line) do update set income = $2, debts = $3, value = $4, house_debt = $5, payment = $6, ours = $7, dti = $8, day = $9, made_by = $10",
          [l.id, x.income, x.debts, x.propertyValue, x.houseDebt, payment, ours, dti, c.day, c.staff === "system" ? null : c.staff]);
        return { line: l.id, dti, payment, ours };
      },
    }),
    "line.answers": def({
      title: "Write the fair-treatment answers of a home equity line", who: ["lender", "operations"], hide: (x) => ({ line: x.line, answers: "(kept apart)" }),
      input: z.strictObject({ line: id, ...answers, marital: MARITAL, co: z.strictObject(answers).optional() }),
      run: async (c, x) => {
        checkAnswers(x);
        const l = await homeLine(c, x.line, "line_fair");
        const co = await coAnswers(c, l.id, x.co, l.asked);
        const born = (await one<{ born: Day | null }>(c.q, "select born from customer where id = $1", [l.customer]))?.born;
        await c.q.query("insert into line_fair (line, ethnicity, race, sex, marital, age, day, races, taken, seen, detail, co) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) on conflict (line) do update set ethnicity = $2, race = $3, sex = $4, marital = $5, age = $6, day = $7, races = $8, taken = $9, seen = $10, detail = $11, co = $12",
          [l.id, x.ethnicity, x.race, x.sex, x.marital, born ? Math.floor(daysBetween(born, l.asked) / 365.25) : null, c.day, x.race === "more" && x.races ? x.races.join(",") : null, x.taken, x.seen?.join(",") || null, detailOf(x), co]);
        return { line: l.id };
      },
    }),
    "hmda.setup": def({
      title: "Set the bank's details for the home loan data file", who: ["operations", "manager", "compliance"],
      input: z.strictObject({ lei: z.string().regex(/^[A-Za-z0-9]{20}$/, "An LEI has 20 letters and numbers.").optional(), contact: text.optional(), phone: z.string().regex(/^\d{3}-\d{3}-\d{4}$/, "Write the telephone like 303-555-0100.").optional(), email: text.optional(), street: text.optional(), city: text.optional(), state: z.string().regex(/^[A-Z]{2}$/, "Write the state as two capital letters.").optional(), zip: z.string().regex(/^\d{5}$/, "Write the ZIP code as five digits.").optional(), agency: z.enum(["1", "2", "3", "5", "7", "9"]).optional() }),
      run: (c, x) => hmdaFileSetup(c, x),
    }),
    "hmda.set": def({
      title: "Write home loan data for the official file", who: [...LENDERS, "operations"],
      input: z.strictObject({ loan: id, propertyStreet: text.optional(), propertyCity: text.optional(), propertyState: z.string().regex(/^[A-Z]{2}$/, "Write the state as two capital letters.").optional(), propertyZip: z.string().regex(/^\d{5}$/, "Write the ZIP code as five digits.").optional(), county: z.string().regex(/^\d{5}$/, "A county code has five digits.").optional(), censusTract: z.string().regex(/^\d{11}$/, "A census tract has 11 digits.").optional(), rateSpread: z.string().regex(/^-?\d+(\.\d{1,15})?$/, "Write the rate spread as a number, such as 0.428 or -0.126.").optional(), totalCosts: cents.optional(), originationCharges: cents.optional(), discountPoints: cents.optional(), lenderCredits: cents.optional(), propertyValue: cents.optional(), loanType: z.enum(["1", "2", "3", "4"]).optional(), purpose: z.enum(["1", "2", "31", "32", "4", "5"]).optional(), preapproval: z.enum(["1", "2"]).optional(), construction: z.enum(["1", "2"]).optional(), occupancy: z.enum(["1", "2", "3"]).optional(), lien: z.enum(["1", "2"]).optional(), creditModel: z.string().regex(/^\d{1,2}$/, "Use the number of the scoring model on the form.").optional(), creditModelText: text.optional(), purchaser: z.enum(["0", "1", "2", "3", "4", "5", "6", "71", "72", "8", "9"]).optional(), hoepa: z.enum(["1", "2", "3"]).optional(), term: z.number().int().min(1).max(600).optional(), introMonths: z.number().int().min(0).max(600).optional(), prepaymentTerm: z.number().int().min(0).max(600).optional(), units: z.number().int().min(1).max(1000).optional(), submission: z.enum(["1", "2", "3"]).optional(), payable: z.enum(["1", "2", "3"]).optional(), nmlsr: z.string().regex(/^\d{4,12}$/, "The originator number has 4 to 12 digits.").optional(), aus: z.enum(["1", "2", "3", "4", "5", "6", "7"]).optional(), ausResult: z.string().regex(/^\d{1,2}$/, "Use the result number on the form.").optional(), balloon: z.boolean().optional(), interestOnly: z.boolean().optional(), negativeAmort: z.boolean().optional(), otherNonAmort: z.boolean().optional(), reverse: z.boolean().optional(), openEnd: z.boolean().optional(), business: z.boolean().optional() }),
      run: async (c, x) => { const { loan, ...values } = x; await saveHmdaData(c, loan, values); return { loan }; },
    }),
  },
  reads: fairReads,
  reports: { hmda: hmdaReport },
  night: async (c, n) => {
    const soon = async (text: string, due: Day | null, about: string, page = "collateral"): Promise<void> => addTask(c, { area: AREA, text, due, who: "lender", page, about });
    for (const x of await many<Collateral>(c.q, "select * from collateral where released is null order by id")) {
      const loans = await many<{ id: string; status: string; customer: string }>(c.q, "select l.id, l.status, l.customer from pledge p join debt l on l.id = p.loan where p.collateral = $1 order by l.id", [x.id]);
      if (loans.every((l) => l.status === "paid" || l.status === "declined")) {
        const days = await rule(c, "release-days"), land = x.kind === "house" || x.kind === "land";
        await soon("Release our claim: nothing is owed", addDays(c.day, land ? days : 30), `rel-${x.id}`);
        continue;
      }
      const live = loans.find((l) => l.status === "active");
      if (!live) continue;
      if (x.insured_until && daysBetween(n.next, x.insured_until) <= 30) await soon("Insurance on a protected thing ends soon", x.insured_until, `ins-${x.id}`);
      if (x.claim_until && n.next >= addMonths(x.claim_until, -6)) await soon("Continue a filed claim before it ends", x.claim_until, `claim-${x.id}`);
      if (!isFlood(x)) continue;
      const need = await floodNeed(c, x, ["active"]), short = (x.insured ?? 0) < need || !x.insured_until || x.insured_until <= n.next;
      if (!short) { if (x.short_told) await c.q.query("update collateral set short_told = null where id = $1", [x.id]); continue; }
      if (!x.short_told) {
        const days = await rule(c, "flood-force");
        await tellNow(c, live.customer, `col-${x.id}`, "flood-short", { en: "Your flood insurance is missing or too small", es: "Su seguro contra inundaciones falta o es muy pequeño" }, { en: [`PRACTICE DRAFT. ${x.what} needs flood insurance of at least ${usd(need)}.`, `Please buy it now. If we do not see it within ${days} days, we will buy it for you and you will pay for it. Ours may cost more and cover less.`], es: [`BORRADOR DE PRÁCTICA. ${x.what} necesita seguro contra inundaciones de por lo menos ${usd(need)}.`, `Por favor, cómprelo ahora. Si no lo vemos dentro de ${days} días, lo compraremos por usted y usted lo pagará. El nuestro puede costar más y cubrir menos.`] });
        await c.q.query("update collateral set short_told = $2 where id = $1", [x.id, c.day]);
        await soon("Flood insurance is missing", addDays(c.day, await rule(c, "flood-force")), `flood-${x.id}`);
      } else if (daysBetween(x.short_told, c.day) >= (await rule(c, "flood-force"))) {
        await c.q.query("update collateral set insured_by = 'Forced insurance (pretend insurer)', insured = $2, insured_until = $3, forced = $4, short_told = null where id = $1", [x.id, need, addMonths(c.day, 12), c.day]);
        await tellNow(c, live.customer, `col-${x.id}`, "flood-forced", { en: "We bought flood insurance for you", es: "Compramos seguro contra inundaciones por usted" }, { en: [`PRACTICE DRAFT. We bought flood insurance of ${usd(need)} for ${x.what}. Send us proof of your own insurance and we will cancel ours and give back what overlaps.`], es: [`BORRADOR DE PRÁCTICA. Compramos seguro contra inundaciones de ${usd(need)} para ${x.what}. Envíenos la prueba de su propio seguro y cancelaremos el nuestro y le devolveremos lo que se traslape.`] });
        await finishTask(c, AREA, `flood-${x.id}`);
      }
    }
    // An application that was canceled has no more clocks, unless its answer letter still must go out.
    const gone = await many<{ about: string }>(c.q, "select t.about from task t join loan l on l.id = regexp_replace(t.about, '^[a-z]+-', '', '') where t.area = 'origination' and t.done is null and t.about ~ '^(file-|le-|cd-|counter-|wait-)?L-' and l.status not in ('asked','approved') and not exists (select 1 from letter x where x.about = l.id and x.sent is null and x.kind in ('no-letter','counteroffer','incomplete'))");
    for (const g of gone) await finishTask(c, AREA, g.about);
  },
  proof: async (q) => (await many<{ id: number }>(q, "select c.id from collateral c left join hold h on h.id = c.hold where c.deposit is not null and c.released is null and (h.id is null or h.amount <> c.value or h.until <= (select day from bank_day))")).map((x) => `Deposit protection ${x.id} has no hold that matches it.`),
  practice,
});
