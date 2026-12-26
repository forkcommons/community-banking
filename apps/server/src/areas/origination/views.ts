// What the screens read, and the fair-treatment figures. The answers about groups are read only here, never by a decision.
import { ruleOn, usd, yearOf } from "@cb/engine";
import type { Cents, Day } from "@cb/engine";
import { loadRules, many, one } from "../../db.ts";
import type { Bank, Q } from "../../db.ts";
import type { Role } from "../../define.ts";
import type { Tools } from "../../registry.ts";
import type { Report } from "../../reports.ts";
import { breaches, fileOf, missingPapers, owedOn } from "./core.ts";
import type { AppFile, Collateral } from "./core.ts";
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

export function fairReads({ read, log, today, need }: Tools): void {
  read("loan-file/:id", SEE, async (b, w, { params }) => {
    const l = need(await one<Open & { customer: string }>(b.pool, `${OPEN.replace("select l.id,", "select l.customer, l.id,")} where l.id = $1`, [params["id"]]), "loan");
    await log(b, w.id, "looked at a loan file", l.id);
    const f = await fileOf(b.pool, l.id), teller = w.role === "teller";
    const parties = await many(b.pool, "select p.customer, c.name, p.role, p.share, p.benefit, p.common, p.spouse, p.joint from app_party p join customer c on c.id = p.customer where p.loan = $1 order by c.name", [l.id]);
    const letters = teller ? [] : await many(b.pool, "select id, kind, title, body, day, sent, way from letter where about = $1 or about in (select 'col-' || collateral from pledge where loan = $1) order by id desc limit 30", [l.id]);
    const shown = f && teller ? { ...f, score: null, income: null, debts: null, business_cash: null, payment: null, dti: null, dscr: null, summary: null, exceptions: [], military: false, mapr: null } : f ?? null;
    return { loan: l.id, status: l.status, kind: l.kind, file: shown, parties, letters, things: await collateralList(b, l.id), missing: ["asked", "approved"].includes(l.status) ? await missing(b, l, f) : [],
      reasons: f?.reasons?.map((r) => REASONS[r] ?? r) ?? [], clocks: await many(b.pool, "select text, due from task where area = 'origination' and done is null and about like '%' || $1 order by due", [l.id]) };
  });
  read("applications", SEE, async (b, w) => {
    await log(b, w.id, "looked at the loan desk");
    const rows = await many<Open>(b.pool, `${OPEN} where l.status in ('asked','approved') or exists (select 1 from letter x where x.about = l.id and x.sent is null and x.kind in ('no-letter','counteroffer','incomplete')) order by l.asked, l.id limit 100`), out: object[] = [];
    for (const l of rows) {
      const f = await fileOf(b.pool, l.id), clock = await one<{ text: string; due: Day }>(b.pool, "select text, due from task where area = 'origination' and done is null and about like '%' || $1 and due is not null order by due limit 1", [l.id]);
      out.push({ id: l.id, status: l.status, borrower: l.borrower, purpose: l.purpose, amount: l.amount, asked: l.asked, score: w.role === "teller" ? null : f?.score ?? null, missing: await missing(b, l, f), outcome: f?.outcome ?? null, clock: clock ?? null });
    }
    return { day: await today(b), rows: out };
  });
  read("collateral", SEE, async (b, w) => { await log(b, w.id, "looked at what protects the loans"); return { day: await today(b), rows: await collateralList(b) }; });
  read("fair", FAIR, async (b, w) => {
    await log(b, w.id, "looked at the fair-treatment figures");
    return { groups: await fairGroups(b.pool), test: await reportTest(b), small: SMALL };
  });
}

/** Below this many applications, a difference between groups can be chance. */
export const SMALL = 20;
export async function fairGroups(q: Q): Promise<{ by: string; group: string; applications: number; yes: number; no: number; days: number | null; rate: number | null; small: boolean }[]> {
  const rows = await many<{ ethnicity: string; race: string; sex: string; age: number | null; outcome: string | null; days: number | null; rate: number }>(q,
    "select x.ethnicity, x.race, x.sex, x.age, f.outcome, (f.decided - f.asked) days, (l.terms->>'rate')::float8 rate from app_fair x join app_file f on f.loan = x.loan join loan l on l.id = x.loan where not exists (select 1 from loan_help h where h.new_loan = l.id)");
  const out: Awaited<ReturnType<typeof fairGroups>> = [], mean = (xs: number[]): number | null => (xs.length ? Math.round((100 * xs.reduce((a, b) => a + b, 0)) / xs.length) / 100 : null);
  const by: [string, (r: (typeof rows)[number]) => string][] = [["Race", (r) => r.race], ["Ethnicity", (r) => r.ethnicity], ["Sex", (r) => r.sex], ["Age", (r) => (r.age === null ? "not known" : r.age >= 62 ? "62 or older" : "under 62")]];
  for (const [name, key] of by) {
    for (const g of [...new Set(rows.map(key))].sort()) {
      const xs = rows.filter((r) => key(r) === g), yes = xs.filter((r) => r.outcome === "yes"), no = xs.filter((r) => r.outcome === "no");
      out.push({ by: name, group: g, applications: xs.length, yes: yes.length, no: no.length, days: mean(xs.flatMap((r) => (r.days === null || r.outcome === null ? [] : [r.days]))), rate: mean(yes.map((r) => r.rate)), small: xs.length < SMALL });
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

const ACTION: Record<string, string> = { yes: "Approved", no: "Denied", counter: "Counteroffer", incomplete: "Closed or waiting: not complete" };
export const hmdaReport: { title: string; who: Role[]; run: (q: Q, bank: Bank, from: Day, to: Day) => Promise<Report> } = {
  title: "Home loan data (HMDA) lines", who: FAIR,
  run: async (q, _bank, from, to) => {
    const rows = await many<{ id: string; asked: Day; decided: Day | null; outcome: string | null; status: string; use: string; amount: Cents; rate: string; count: number; income: Cents | null; dti: string | null; reasons: string[] | null; value: Cents | null; ethnicity: string | null; race: string | null; sex: string | null; age: number | null }>(q,
      `select l.id, f.asked, f.decided, f.outcome, l.status, f.use, (l.terms->>'principal')::bigint amount, l.terms->>'rate' rate, (l.terms->>'count')::int count, f.income, f.dti, f.reasons,
       (select sum(c.value)::bigint from pledge p join collateral c on c.id = p.collateral where p.loan = l.id and c.kind in ('house','land')) value, x.ethnicity, x.race, x.sex, x.age
       from app_file f join loan l on l.id = f.loan left join app_fair x on x.loan = f.loan where f.use in ('buy-home','refinance-home','home-equity') and f.asked between $1 and $2 and not exists (select 1 from loan_help h where h.new_loan = l.id) order by l.id`, [from, to]);
    const action = (r: (typeof rows)[number]): string => (["active", "paid", "lost"].includes(r.status) ? "Loan made" : r.outcome === "yes" && r.status === "declined" ? "Approved, not accepted" : r.outcome ? ACTION[r.outcome]! : r.status === "declined" ? "Withdrawn" : "Open");
    return { title: "Home loan data (HMDA) lines", note: "Practice draft of the main fields of 12 CFR 1003.4. Not in it: identifiers, property location and census tract, rate spread, costs and points, loan officer number and other fields.",
      heads: ["Loan", "Applied", "Purpose", "Action", "Action date", "$Amount", "Rate", "Months", "$Monthly income", "Debt to income", "$Property value", "Loan to value", "Reasons", "Ethnicity", "Race", "Sex", "Age"],
      rows: rows.map((r) => [r.id, r.asked, r.use, action(r), r.decided, r.amount, r.rate, r.count, r.income, r.dti, r.value, r.value ? ((100 * r.amount) / r.value).toFixed(0) : null, r.reasons?.map((x) => REASONS[x] ?? x).join("; ") ?? null, r.ethnicity, r.race, r.sex, r.age]) };
  },
};
