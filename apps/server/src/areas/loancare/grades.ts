// I10: risk grades 1 to 8, history, reasons, watch list, yearly review tasks, missing papers,
// old financial statements, and the automatic lower grade at 90 days late.
import { addDays, RuleError } from "@cb/engine";
import type { Cents, Day } from "@cb/engine";
import { z } from "zod";
import { BOSSES, date, def, id, LENDERS, money, text } from "../../define.ts";
import { finishTask } from "../../shared.ts";
import { many, one } from "../../db.ts";
import type { Q } from "../../db.ts";
import type { Ctx } from "../../ledger.ts";
import { credits, findCredit, lateDays } from "../../credits.ts";
import { REVIEW_LIMIT_DEFAULT, REVIEW_LIMIT_KEY, getSetting, setSetting } from "./common.ts";

export const GRADE_NAMES: Record<number, string> = { 1: "Strong", 2: "Good", 3: "Satisfactory", 4: "Watch", 5: "Special mention", 6: "Substandard", 7: "Doubtful", 8: "Loss" };
/** Plain names for the screen. The usual bank names are in the words of the page. */
export const GRADE_PLAIN: Record<number, string> = { 1: "Strongest", 2: "Strong", 3: "Good", 4: "Watch", 5: "Watch closely", 6: "Poor", 7: "Very poor", 8: "Lost" };

export interface GradeRow { loan: string; customer: string; borrower: string; purpose: string; principal: Cents; status: string; daysLate: number; grade: number | null; gradeDay: Day | null; reason: string | null; by: string | null; missing: number; oldFinancial: string | null }

export const latestGrade = async (q: Q, loan: string): Promise<{ grade: number; day: Day; reason: string; by: string } | undefined> =>
  one<{ grade: number; day: Day; reason: string; by: string }>(q, "select grade, day, reason, by from loan_grade where loan = $1 order by id desc limit 1", [loan]);

export async function gradeHistory(q: Q, loan: string): Promise<{ id: number; day: Day; grade: number; reason: string; by: string }[]> {
  return many(q, "select id, day, grade, reason, by from loan_grade where loan = $1 order by id desc", [loan]);
}

/** All loans and credit lines with a state, their grade and paper needs. */
export async function gradeRows(q: Q, day: Day): Promise<GradeRow[]> {
  const loans = await credits(q, ["active", "lost"]);
  const grades = new Map((await many<{ loan: string; grade: number; day: Day; reason: string; by: string }>(q, "select distinct on (loan) loan, grade, day, reason, by from loan_grade order by loan, id desc")).map((g) => [g.loan, g]));
  const papers = await many<{ loan: string; missing: boolean; kind: string; as_of: Day | null }>(q, "select loan, missing, kind, as_of from loan_paper");
  const out: GradeRow[] = [];
  for (const l of loans) {
    const g = grades.get(l.id), mine = papers.filter((p) => p.loan === l.id);
    // Only the newest financial statement counts. An older one is cleared by a newer one.
    const latest = mine.filter((p) => !p.missing && p.kind === "financial" && p.as_of).map((p) => p.as_of!).sort().at(-1) ?? null;
    const old = latest && addDays(latest, 365) <= day ? latest : null;
    out.push({
      loan: l.id, customer: l.customer, borrower: l.borrower, purpose: l.purpose, principal: l.state!.principal, status: l.status, daysLate: l.status === "active" ? lateDays(l) : 0,
      grade: g?.grade ?? null, gradeDay: g?.day ?? null, reason: g?.reason ?? null, by: g?.by ?? null, missing: mine.filter((p) => p.missing).length, oldFinancial: old,
    });
  }
  return out;
}

/** The automatic grade, the yearly review tasks for loans above the limit, and the paper tasks. */
export async function gradesNight(c: Ctx): Promise<{ autoGrades: number; reviewTasks: number; paperTasks: number }> {
  let autoGrades = 0;
  const loans = await credits(c.q);
  const grades = new Map((await many<{ loan: string; grade: number }>(c.q, "select distinct on (loan) loan, grade from loan_grade order by loan, id desc")).map((g) => [g.loan, g.grade]));
  for (const l of loans) {
    if (lateDays(l) < 90) continue;
    const now = grades.get(l.id);
    if (now === undefined || now < 6) {
      await c.q.query("insert into loan_grade (loan, day, grade, reason, by) values ($1,$2,$3,$4,$5)", [l.id, c.day, 6, `Automatic: the ${l.kind === "line" ? "credit line" : "loan"} is 90 days late (substandard)`, c.staff]);
      grades.set(l.id, 6);
      autoGrades++;
    }
  }
  const limit = await getSetting(c.q, REVIEW_LIMIT_KEY, REVIEW_LIMIT_DEFAULT);
  const review = await c.q.query(`insert into task (area, text, due, who, page, about, made)
    select 'grade', 'Yearly review of ' || case when l.kind = 'line' then 'credit line ' else 'loan ' end || l.id, coalesce(g.last + 365, $2::date + 30), 'lender', 'grades', l.id, $2::date
    from credits l left join lateral (select max(day) last from loan_grade z where z.loan = l.id) g on true
    where l.status = 'active' and l.state is not null and l.original > $1
      and (g.last is null or $2::date >= g.last + 335)
      and not exists (select 1 from task t where t.area = 'grade' and t.about = l.id and t.done is null)
    on conflict do nothing`, [limit, c.day]);
  const papers = await c.q.query(`insert into task (area, text, due, who, page, about, made)
    select 'paper',
      case when p.missing then 'Missing paper for ' || case when l.kind = 'line' then 'credit line ' else 'loan ' end || p.loan || ': ' || p.name
           else 'New financial statement for ' || case when l.kind = 'line' then 'credit line ' else 'loan ' end || p.loan || ': the last one is dated ' || p.as_of end,
      case when p.missing then $1::date + 30 else p.as_of + 365 end, 'lender', 'grades', p.loan, $1::date
    from loan_paper p join credits l on l.id = p.loan
    join lateral (select max(q.as_of) as_of from loan_paper q where q.loan = p.loan and q.kind = 'financial' and not q.missing and q.as_of is not null) f on true
    where l.status = 'active' and l.state is not null and (p.missing or (p.kind = 'financial' and not p.missing and p.as_of = f.as_of and f.as_of + 365 <= $1::date))
      and not exists (select 1 from task t where t.area = 'paper' and t.about = p.loan and t.done is null and t.text = case when p.missing then 'Missing paper for ' || case when l.kind = 'line' then 'credit line ' else 'loan ' end || p.loan || ': ' || p.name else 'New financial statement for ' || case when l.kind = 'line' then 'credit line ' else 'loan ' end || p.loan || ': the last one is dated ' || p.as_of end)
    on conflict do nothing`, [c.day]);
  return { autoGrades, reviewTasks: review.rowCount ?? 0, paperTasks: papers.rowCount ?? 0 };
}

export const gradeCommands = {
  "grade.set": def({
    title: "Give a loan a risk grade", who: LENDERS,
    input: z.strictObject({ loan: id, grade: z.number().int().min(1).max(8), reason: text }),
    second: async (c, x) => {
      const now = await one<{ grade: number }>(c.q, "select grade from loan_grade where loan = $1 order by id desc limit 1", [x.loan]);
      return now && x.grade < now.grade ? "A better grade needs a second person." : null;
    },
    run: async (c, x) => {
      if (!(await findCredit(c.q, x.loan))) throw new RuleError(`There is no loan or credit line ${x.loan}.`);
      await c.q.query("insert into loan_grade (loan, day, grade, reason, by) values ($1,$2,$3,$4,$5)", [x.loan, c.day, x.grade, x.reason, c.staff]);
      await finishTask(c, "grade", x.loan);
      return { loan: x.loan, grade: x.grade };
    },
  }),
  "grade.limit": def({
    title: "Set the loan size that needs a yearly review", who: BOSSES, input: z.strictObject({ amount: money }),
    run: async (c, x) => { await setSetting(c, REVIEW_LIMIT_KEY, x.amount); return { limit: x.amount }; },
  }),
  "paper.need": def({
    title: "List a missing paper for a loan", who: LENDERS,
    input: z.strictObject({ loan: id, name: text, kind: z.enum(["financial", "tax", "insurance", "appraisal", "other"]) }),
    run: async (c, x) => {
      if (!(await findCredit(c.q, x.loan))) throw new RuleError(`There is no loan or credit line ${x.loan}.`);
      const row = await one<{ id: number }>(c.q, "insert into loan_paper (loan, name, kind, missing, by, day) values ($1,$2,$3,true,$4,$5) returning id", [x.loan, x.name, x.kind, c.staff, c.day]);
      return { paper: row!.id };
    },
  }),
  "paper.get": def({
    title: "Record a paper we received", who: LENDERS,
    input: z.strictObject({ paper: z.number().int().positive(), asOf: date.optional() }),
    run: async (c, x) => {
      const p = await one<{ id: number; loan: string; missing: boolean; kind: string }>(c.q, "select id, loan, missing, kind from loan_paper where id = $1 for update", [x.paper]);
      if (!p) throw new RuleError("There is no such paper.");
      if (!p.missing && p.kind !== "financial") throw new RuleError("That paper is not on the missing list.");
      // A newer financial statement replaces the old one and clears its task.
      const asOf = x.asOf ?? (p.missing ? null : c.day);
      await c.q.query("update loan_paper set missing = false, got = $2, as_of = coalesce($3::date, as_of) where id = $1", [p.id, c.day, asOf]);
      await finishTask(c, "paper", p.loan);
      return { paper: p.id };
    },
  }),
};
export { GRADE_NAMES as NAMES, GRADE_PLAIN as PLAIN };
