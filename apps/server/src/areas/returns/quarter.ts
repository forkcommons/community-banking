// Quarterly report versions: make a draft, sign it with a second person, and make an amended report.
import { RuleError } from "@cb/engine";
import type { Day } from "@cb/engine";
import { many, one } from "../../db.ts";
import type { Bank, Q } from "../../db.ts";
import { addTask, finishTask } from "../../shared.ts";
import type { Ctx } from "../../ledger.ts";
import { buildReport, draftCsv, formFor, isQuarterEnd, loadDefs, quarterEndOf } from "./form.ts";
import type { CheckResult, FormId, LineResult, ReportData } from "./form.ts";

export interface QuarterRow {
  id: number; period: Day; form: FormId; version: number; signed_by: string | null; signed_day: Day | null;
  second_by: string | null; second_day: Day | null; amends: number | null; lines: LineResult[]; checks: CheckResult[];
  made_day: Day; made_by: string | null;
}
export interface QuarterView extends QuarterRow { report: ReportData; saved: boolean }
const about = (form: FormId, period: Day): string => `quarter-${form}-${period}`;

export async function makeDraft(c: Ctx, period: Day): Promise<{ report: number; version: number; amended: boolean; form: FormId }> {
  const form = formFor(c.bank.cfg.kind), want = quarterEndOf(c.day);
  if (!isQuarterEnd(period)) throw new RuleError("A quarterly report date is March 31, June 30, September 30 or December 31.");
  if (period !== want) throw new RuleError(`Make the report for the quarter that holds the bank day, ${c.day}. Use ${want}.`);
  const data = await buildReport(c.q, c.bank, c.day, form, period);
  const latest = await one<QuarterRow>(c.q, "select * from quarter_report where period = $1 and form = $2 order by version desc limit 1 for update", [period, form]);
  let id: number, version: number, amended = false;
  if (latest && latest.signed_by === null) {
    id = latest.id; version = latest.version;
    await c.q.query("update quarter_report set lines = $2, checks = $3, made_day = $4, made_by = $5 where id = $1", [id, JSON.stringify(data.lines), JSON.stringify(data.checks), c.day, c.staff]);
  } else {
    amended = !!latest;
    version = (latest?.version ?? 0) + 1;
    id = (await one<{ id: number }>(c.q, "insert into quarter_report (period, form, version, amends, lines, checks, made_day, made_by) values ($1,$2,$3,$4,$5,$6,$7,$8) returning id", [period, form, version, latest?.id ?? null, JSON.stringify(data.lines), JSON.stringify(data.checks), c.day, c.staff]))!.id;
  }
  await addTask(c, { area: "returns", text: `Sign the quarterly report for ${period}`, due: period, who: "manager", page: "quarter", about: about(form, period) });
  return { report: id, version, amended, form };
}

export async function signReport(c: Ctx, id: number): Promise<{ report: number; signed_by: string; second_by: string | null }> {
  const r = await one<QuarterRow>(c.q, "select * from quarter_report where id = $1 for update", [id]);
  if (!r) throw new RuleError("There is no such quarterly report.");
  if (r.signed_by !== null) throw new RuleError("This report is signed already. Make an amended report to change it.");
  const newer = await one(c.q, "select 1 from quarter_report where period = $1 and form = $2 and version > $3", [r.period, r.form, r.version]);
  if (newer) throw new RuleError("A newer version of this report exists. Sign that one.");
  // On the first request this runs before the question waits, and is rolled back. On the second person's yes, decided_by is set.
  const second = await one<{ decided_by: string | null }>(c.q, "select decided_by from command where key = $1", [c.command]);
  const by = second?.decided_by ?? null;
  await c.q.query("update quarter_report set signed_by = $2, signed_day = $3, second_by = $4, second_day = $3 where id = $1", [id, c.staff, c.day, by]);
  await finishTask(c, "returns", about(r.form, r.period));
  return { report: id, signed_by: c.staff, second_by: by };
}

export async function quarterRead(q: Q, bank: Bank, day: Day): Promise<{ period: Day; form: FormId; title: string; versions: Omit<QuarterRow, "lines" | "checks">[]; view: QuarterView | null }> {
  const form = formFor(bank.cfg.kind), period = quarterEndOf(day), def = loadDefs(form);
  const rows = await many<QuarterRow>(q, "select * from quarter_report where period = $1 and form = $2 order by version desc", [period, form]);
  const latest = rows[0] ?? null;
  const versions = rows.map(({ lines: _l, checks: _c, ...rest }) => rest);
  if (!latest) return { period, form, title: def.title, versions, view: null };
  const data: ReportData = { form, title: `${def.title}: ${bank.cfg.name}`, source: def.source, period, day: latest.made_day, schedules: def.schedules.map((s) => ({ id: s.id, name: s.name })), lines: latest.lines, checks: latest.checks, counts: { filled: latest.lines.filter((l) => l.state === "filled").length, zero: latest.lines.filter((l) => l.state === "zero").length, unknown: latest.lines.filter((l) => l.state === "unknown").length } };
  return { period, form, title: def.title, versions, view: { ...latest, report: data, saved: true } };
}

export async function draftOf(q: Q, id: number): Promise<string | null> {
  const r = await one<{ lines: LineResult[] }>(q, "select lines from quarter_report where id = $1", [id]);
  return r ? draftCsv({ lines: r.lines }) : null;
}
