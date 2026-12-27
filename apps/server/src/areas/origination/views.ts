// What the screens read, and the fair-treatment figures. The answers about groups are read only here, never by a decision.
import { theirNumbers } from "../../limits.ts";
import { RuleError, ruleOn, usd, yearOf } from "@cb/engine";
import type { Cents, Day } from "@cb/engine";
import { loadRules, many, one } from "../../db.ts";
import type { Bank, Q } from "../../db.ts";
import type { Role } from "../../define.ts";
import type { Tools } from "../../registry.ts";
import type { Report } from "../../reports.ts";
import type { Ctx } from "../../ledger.ts";
import { getLine } from "../plans/lines.ts";
import { mayDraw } from "../plans/linepapers.ts";
import { breaches, fileOf, missingPapers, owedOn } from "./core.ts";
import type { AppFile, Collateral } from "./core.ts";
import { hmdaFileText, hmdaReport as buildHmda } from "./hmda.ts";
import { BREACH, isHome, PAPERS, POLICY, REASONS } from "./math.ts";

const SEE: Role[] = ["teller", "lender", "manager", "operations", "compliance", "auditor"], FAIR: Role[] = ["compliance", "auditor"];
type Open = { id: string; status: string; borrower: string; kind: string; purpose: string; asked: Day; amount: Cents; rate: string; fee: Cents; terms: { principal: Cents } };
const OPEN = "select l.id, l.status, c.name borrower, c.kind, l.purpose, l.asked, (l.terms->>'principal')::bigint amount, l.terms->>'rate' rate, l.fee, l.terms from loan l join customer c on c.id = l.customer";

/** What a person still has to do with this application. */
async function missing(b: Bank, l: Open, f: AppFile | undefined): Promise<string[]> {
  const person = l.kind === "person", out: string[] = [];
  const decisions = await many<{ title: string }>(b.pool, "select title from letter where about = $1 and sent is null and kind in ('no-letter','counteroffer','incomplete') order by id", [l.id]);
  out.push(...decisions.map((x) => `Give: ${x.title}`));
  if (l.status === "asked") {
    if (!f?.numbers_day) return ["The numbers behind the yes", ...out];
    out.push(...missingPapers(f, person).map((p) => PAPERS[p]!));
    out.push(...(await breaches(b.pool, l as never, f, person)).filter((x) => !f.exceptions.some((e) => e.what === x)).map((x) => `${BREACH[x]} (needs an exception)`));
    return out;
  }
  if (l.status !== "approved") return out;
  const unsent = await many<{ title: string }>(b.pool, "select title from letter where about = $1 and sent is null and kind in ('closing-disclosure','right-to-cancel','truth-in-lending','loan-estimate') order by id", [l.id]);
  out.push(...unsent.map((x) => `Give: ${x.title}`));
  if (f && person && !f.signed) out.push("The signed note");
  return out;
}

async function collateralList(b: Bank, loan?: string): Promise<object[]> {
  const rows = await many<Collateral & { owner_name: string }>(b.pool, `select c.*, o.name owner_name from collateral c join customer o on o.id = c.owner ${loan ? "where exists (select 1 from pledge p where p.collateral = c.id and p.loan = $1)" : "where c.released is null"} order by c.id desc limit 200`, loan ? [loan] : []);
  const out: object[] = [];
  for (const x of rows) {
    const owed = x.released ? 0 : await owedOn(b.pool, x.id), loans = (await many<{ loan: string }>(b.pool, "select loan from pledge where collateral = $1 order by loan", [x.id])).map((p) => p.loan);
    out.push({ ...x, loans, owed, ltv: ((100 * owed) / x.value).toFixed(0), limit: POLICY.ltv[x.kind] });
  }
  return out;
}

/** A thing that protects a loan can belong to someone who is not on the loan. */
const THING_HIDE = "owner_name what value owed ltv claim_no insured_by insured building";

export function fairReads({ read, log, today, need, staffGate, hide, hidden }: Tools): void {
  read("loan-file/:id", SEE, async (b, w, { params, query }) => {
    const l = need(await one<Open & { customer: string }>(b.pool, `${OPEN.replace("select l.id,", "select l.customer, l.id,")} where l.id = $1`, [params["id"]]), "loan");
    await staffGate(b, w, [l.customer, ...(await many<{ customer: string }>(b.pool, "select customer from app_party where loan = $1", [l.id])).map((x) => x.customer)], query, `loan file ${l.id}`);
    await log(b, w.id, "looked at a loan file", l.id);
    const f = await fileOf(b.pool, l.id), teller = w.role === "teller";
    const parties = await many(b.pool, "select p.customer, c.name, p.role, p.share, p.benefit, p.common, p.spouse, p.joint from app_party p join customer c on c.id = p.customer where p.loan = $1 order by c.name", [l.id]);
    const things = await collateralList(b, l.id) as { id: number; owner: string; deposit: string | null; loans: string[] }[];
    // A letter about a thing names what it is, so it follows the thing's owner.
    const letters = teller ? [] : await many<{ about: string | null }>(b.pool, "select id, about, kind, title, body, day, sent, way from letter where about = $1 or about in (select 'col-' || collateral from pledge where loan = $1) order by id desc limit 30", [l.id]);
    await hide(b, w, [letters, (x) => things.filter((t) => `col-${t.id}` === x.about).map((t) => t.owner), "title body"], [things, (x) => [x.owner, x.deposit, x.loans], THING_HIDE]);
    const shown = f && teller ? { ...f, score: null, income: null, debts: null, business_cash: null, payment: null, dti: null, dscr: null, summary: null, exceptions: [], military: false, mapr: null } : f ?? null;
    const toSign = !!f && !f.signed && (l.status === "approved" || (l.status === "active" && !!(await one(b.pool, "select 1 from loan_help where new_loan = $1", [l.id]))));
    return { loan: l.id, status: l.status, kind: l.kind, customer: l.customer, toSign, file: shown, parties, letters, things, missing: ["asked", "approved"].includes(l.status) ? await missing(b, l, f) : [],
      reasons: f?.reasons?.map((r) => REASONS[r] ?? r) ?? [], clocks: await many(b.pool, "select text, due from task where area = 'origination' and done is null and about like '%' || $1 order by due", [l.id]) };
  });
  read("line-papers/:id", SEE, async (b, w, { params, query }) => {
    const l = need(await one<{ id: string; customer: string; kind: string; status: string; person: boolean }>(b.pool, "select l.id, l.customer, l.kind, l.status, c.kind = 'person' person from credit_line l join customer c on c.id = l.customer where l.id = $1", [params["id"]]), "credit line");
    await staffGate(b, w, [l.customer, ...(await many<{ customer: string }>(b.pool, "select customer from app_party where loan = $1", [l.id])).map((x) => x.customer)], query, `loan file ${l.id}`);
    await log(b, w.id, "looked at a loan file", l.id);
    const teller = w.role === "teller", f = await fileOf(b.pool, l.id);
    const parties = await many<{ score: number | null }>(b.pool, "select p.customer, c.name, p.role, p.share, p.score, p.spouse, p.joint from app_party p join customer c on c.id = p.customer where p.loan = $1 order by c.name", [l.id]);
    const things = await collateralList(b, l.id) as { id: number; owner: string; deposit: string | null; loans: string[] }[];
    // A letter about a thing names what it is, so it follows the thing's owner.
    const letters = teller ? [] : await many<{ about: string | null }>(b.pool, "select id, about, kind, title, body, day, sent, way from letter where about = $1 or about in (select 'col-' || collateral from pledge where loan = $1) order by id desc limit 30", [l.id]);
    await hide(b, w, [letters, (x) => things.filter((t) => `col-${t.id}` === x.about).map((t) => t.owner), "title body"], [things, (x) => [x.owner, x.deposit, x.loans], THING_HIDE]);
    const state = (await one<{ state: { limit: number } | null }>(b.pool, "select state from credit_line where id = $1", [l.id]))!.state, raised = !!f?.signed_limit && (state?.limit ?? 0) > f.signed_limit;
    const noPapers = l.status === "open" && !f?.signed && !(await one(b.pool, "select 1 from letter where about = $1 and kind = 'line-agreement' limit 1", [l.id]));
    return { id: l.id, customer: l.customer, noPapers, toSign: l.status === "open" && !noPapers && (!f?.signed || raised), person: l.person, score: teller ? null : f?.score ?? null, signed: f?.signed ?? null, parties: teller ? parties.map((p) => ({ ...p, score: null })) : parties, letters, things, toDo: await drawStops(b, l.id),
      reasons: f?.reasons?.map((r) => REASONS[r] ?? r) ?? [], clocks: await many(b.pool, "select text, due from task where area = 'origination' and done is null and about like '%' || $1 order by due", [l.id]) };
  });
  read("applications", SEE, async (b, w) => {
    await log(b, w.id, "looked at the loan desk");
    const rows = await many<Open>(b.pool, `${OPEN} where l.status in ('asked','approved') or exists (select 1 from letter x where x.about = l.id and x.sent is null and x.kind in ('no-letter','counteroffer','incomplete')) order by l.asked, l.id limit 100`), out: object[] = [];
    for (const l of rows) {
      const f = await fileOf(b.pool, l.id), clock = await one<{ text: string; due: Day }>(b.pool, "select text, due from task where area = 'origination' and done is null and about like '%' || $1 and due is not null order by due limit 1", [l.id]);
      out.push({ id: l.id, status: l.status, borrower: l.borrower, purpose: l.purpose, amount: l.amount, asked: l.asked, score: w.role === "teller" ? null : f?.score ?? null, missing: await missing(b, l, f), outcome: f?.outcome ?? null, clock: clock ?? null });
    }
    const shown = { day: await today(b), rows: out };
    await hide(b, w, [shown.rows, (x) => [x.id], "borrower purpose amount score outcome clock"]);
    return shown;
  });
  read("collateral", SEE, async (b, w) => { await log(b, w.id, "looked at what protects the loans"); const out = { day: await today(b), rows: await collateralList(b) };
      await hide(b, w, [out.rows, (x) => [x.owner, x.deposit, x.loans], THING_HIDE]);
      return out; });
  read("fair", FAIR, async (b, w) => {
    await log(b, w.id, "looked at the fair-treatment figures");
    return { groups: await fairGroups(b.pool), test: await reportTest(b), small: SMALL };
  });
  const HMDA: Role[] = ["lender", "manager", "operations", "compliance", "auditor"];
  const hmdaYear = async (b: Bank, query: Record<string, string | undefined>): Promise<{ day: Day; year: number }> => {
    const day = await today(b), year = Number(query["year"] ?? day.slice(0, 4));
    if (!Number.isInteger(year) || year < 2000 || year > 2100) throw new RuleError("That is not a year.");
    return { day, year };
  };
  read("hmda", HMDA, async (b, w, { query }) => {
    const { day, year } = await hmdaYear(b, query);
    await log(b, w.id, "looked at home loan data", String(year));
    const r = await buildHmda(b.pool, b, day, `${year}-01-01`, `${year}-12-31`, FAIR.includes(w.role));
    // The loan number, what was done, when and why stay. The rest of a colleague's row is hidden.
    await hide(b, w, [r.rows, (x) => [x[0]], r.heads.map((_, i) => i).slice(4).join(" ")]);
    return { day, year, from: r.from, to: r.to, heads: r.heads, rows: r.rows, checks: r.checks, partial: r.partial, setup: r.setup, counts: r.counts };
  });
  read("hmda/file", HMDA, async (b, w, { query }, reply) => {
    const { day, year } = await hmdaYear(b, query);
    const f = await hmdaFileText(b.pool, b, day, `${year}-01-01`, `${year}-12-31`, FAIR.includes(w.role));
    if ((await theirNumbers(b.pool, f.report.lines.map((l) => l.row.id))).size) await staffGate(b, w, await hidden(b, w), query, `home loan data file ${year}`);
    await log(b, w.id, "took the home loan data file", String(year));
    return reply.type("text/plain").header("content-disposition", `attachment; filename="hmda-lar-${year}-draft.txt"`).send(f.text);
  });
}

/** What still stops money from going out of a home equity line, in the words of the refusal, or null. It changes nothing. */
async function drawStops(b: Bank, line: string): Promise<string | null> {
  const q = await b.pool.connect();
  try {
    await q.query("begin");
    const c: Ctx = { q, bank: b, day: (await one<{ day: Day }>(q, "select day from bank_day"))!.day, staff: "system", command: null }, l = await getLine(c, line);
    if (l.status !== "open") return null;
    await mayDraw(c, l, 1);
    return null;
  } catch (e) { if (e instanceof RuleError) return e.message; throw e; }
  finally { await q.query("rollback"); q.release(); }
}

/** Below this many applications, a difference between groups can be chance. */
export const SMALL = 20;
type Said = { ethnicitySubs?: string[]; raceSubs?: string[] } | null;
/** A person who marked only a subcategory said the category too, as the data file counts it (Appendix B). */
const raceOf = (race: string, races: string | null, detail: Said): string => {
  const said = new Set(race === "more" ? (races ?? "").split(",").filter(Boolean) : race === "not-given" ? [] : [race]);
  for (const s of detail?.raceSubs ?? []) said.add(/hawaiian|guamanian|samoan|pacific/.test(s) ? "pacific" : "asian");
  return said.size > 1 || (race === "more" && !said.size) ? "more" : ([...said][0] ?? "not-given");
};
const ethnicityOf = (ethnicity: string, detail: Said): string => (!detail?.ethnicitySubs?.length ? ethnicity : ethnicity === "not-hispanic" || ethnicity === "both" ? "both" : "hispanic");
export interface FairGroup { by: string; group: string; applications: number; yes: number; no: number; days: number | null; rate: number | null; lineRate: number | null; spread: number | null; costs: number | null; charges: number | null; small: boolean }
export async function fairGroups(q: Q): Promise<FairGroup[]> {
  // Price is what the home loan file has: the rate spread as typed, and for closed-end loans to people the total loan costs and origination charges (the fee when nobody typed one).
  const price = `case when coalesce(h.values->>'business', '') <> 'true' and coalesce(h.values->>'openEnd', '') <> 'true' then coalesce(nullif(h.values->>'totalCosts', '')::bigint, l.fee) end costs,
    case when coalesce(h.values->>'business', '') <> 'true' and coalesce(h.values->>'openEnd', '') <> 'true' then coalesce(nullif(h.values->>'originationCharges', '')::bigint, l.fee) end charges`;
  const found = await many<{ ethnicity: string; race: string; races: string | null; detail: Said; sex: string; age: number | null; outcome: string | null; days: number | null; rate: number; line: boolean; spread: string | null; costs: number | null; charges: number | null }>(q,
    // Home equity lines count too: a line that was opened is a yes and a declined one is a no.
    `select x.ethnicity, x.race, x.races, x.detail, x.sex, x.age, f.outcome, (f.decided - f.asked) days, (l.terms->>'rate')::float8 rate, false line, h.values->>'rateSpread' spread, ${price}
       from app_fair x join app_file f on f.loan = x.loan join loan l on l.id = x.loan left join hmda_data h on h.loan = l.id where not exists (select 1 from loan_help h2 where h2.new_loan = l.id)
     union all
     select x.ethnicity, x.race, x.races, x.detail, x.sex, x.age, case when l.status = 'declined' then 'no' when l.status in ('open','closed','lost') then 'yes' end, (l.decided - l.asked) days, (l.terms->>'rate')::float8 rate, true line, h.values->>'rateSpread', null::bigint, null::bigint
       from line_fair x join credit_line l on l.id = x.line left join hmda_data h on h.loan = l.id`);
  const rows = found.map((r) => ({ ...r, race: raceOf(r.race, r.races, r.detail), ethnicity: ethnicityOf(r.ethnicity, r.detail) }));
  const out: FairGroup[] = [], mean = (xs: (number | null)[]): number | null => { const n = xs.filter((x): x is number => x !== null && Number.isFinite(x)); return n.length ? Math.round((100 * n.reduce((a, b) => a + b, 0)) / n.length) / 100 : null; };
  const by: [string, (r: (typeof rows)[number]) => string][] = [["Race", (r) => r.race], ["Ethnicity", (r) => r.ethnicity], ["Sex", (r) => r.sex], ["Age", (r) => (r.age === null ? "not known" : r.age >= 62 ? "62 or older" : "under 62")]];
  for (const [name, key] of by) {
    for (const g of [...new Set(rows.map(key))].sort()) {
      const xs = rows.filter((r) => key(r) === g), yes = xs.filter((r) => r.outcome === "yes"), no = xs.filter((r) => r.outcome === "no");
      out.push({ by: name, group: g, applications: xs.length, yes: yes.length, no: no.length, days: mean(xs.flatMap((r) => (r.days === null || r.outcome === null ? [] : [r.days]))),
        rate: mean(yes.filter((r) => !r.line).map((r) => r.rate)), lineRate: mean(yes.filter((r) => r.line).map((r) => r.rate)), spread: mean(yes.map((r) => (r.spread === null || r.spread === "" ? null : Number(r.spread)))),
        costs: mean(yes.map((r) => r.costs)), charges: mean(yes.map((r) => r.charges)), small: xs.length < SMALL });
    }
  }
  return out;
}

/** Who must report home loan data (12 CFR 1003.2(g)), as far as our own books can say. */
export async function reportTest(b: Bank): Promise<{ must: boolean; lines: { text: string; ok: boolean }[] }> {
  const day = (await one<{ day: Day }>(b.pool, "select day from bank_day"))!.day, y = yearOf(day), rules = await loadRules(b.pool, b.cfg.kind), kind = b.cfg.kind;
  const limit = Number(ruleOn(rules, "hmda-assets", kind, day)!.value), count = Number(ruleOn(rules, "hmda-loans", kind, day)!.value);
  const assets = (await one<{ n: Cents }>(b.pool, "select coalesce(sum(a.balance), 0)::bigint n from acct a join gl g on g.code = a.gl where g.grp = 'asset'"))!.n;
  const made = async (year: number): Promise<number> => (await one<{ n: number }>(b.pool, "select count(*) n from loan l left join app_file f on f.loan = l.id where l.status in ('active','paid','lost') and (f.use in ('buy-home','refinance-home','home-equity') or (f.use is null and l.purpose = 'Home')) and extract(year from l.asked) = $1 and not exists (select 1 from loan_help h where h.new_loan = l.id)", [year]))!.n;
  const [last, before] = [await made(y - 1), await made(y - 2)];
  const lines = [
    { text: `Assets now ${usd(assets)}, more than ${usd(limit)}. The law looks at December 31 of last year.`, ok: assets > limit },
    { text: "It has an office in a metropolitan area (assumed: this is made up).", ok: true },
    { text: "It is federally insured (assumed).", ok: true },
    { text: `Home loans made in ${y - 2}: ${before}, and in ${y - 1}: ${last}. At least ${count} in each year are needed. Loans from before this program are not all known.`, ok: before >= count && last >= count },
  ];
  return { must: lines.every((x) => x.ok), lines };
}

export const hmdaReport: { title: string; who: Role[]; run: (q: Q, bank: Bank, from: Day, to: Day) => Promise<Report> } = {
  title: "Home loan data (HMDA) lines", who: FAIR,
  run: async (q, bank, from, to) => {
    const day = (await one<{ day: Day }>(q, "select day from bank_day"))!.day, r = await buildHmda(q, bank, day, from, to, true);
    return { title: "Home loan data (HMDA) lines", note: `Draft of the HMDA loan/application register (12 CFR 1003.4(a)) in the official pipe layout. ${r.counts.filed} rows with a final action; ${r.counts.missing} still miss fields that staff must type. Small lender part-exemption (12 CFR 1003.3(d)): ${r.partial.applies ? "may apply" : "does not apply"}. The draft file is on the Home loan data page.`,
      heads: r.heads, rows: r.rows };
  },
};
