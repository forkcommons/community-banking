// Quarterly report versions: make a draft after the quarter ends, sign it with a second person, and make an amended report.
import { addDays, RuleError } from "@cb/engine";
import type { Day } from "@cb/engine";
import { many, one } from "../../db.ts";
import type { Bank, Q } from "../../db.ts";
import { sha256 } from "../../secrets.ts";
import { addTask, finishTask } from "../../shared.ts";
import type { Ctx } from "../../ledger.ts";
import { buildReport, draftCsv, formFor, isQuarterEnd, lastEndedOf, loadDefs, applyTyped, loadTyped, quarterEndOf } from "./form.ts";
import type { CheckResult, FormId, LineResult, ReportData } from "./form.ts";

export interface QuarterRow {
  id: number; period: Day; form: FormId; version: number; signed_by: string | null; signed_day: Day | null;
  second_by: string | null; second_day: Day | null; amends: number | null; lines: LineResult[]; checks: CheckResult[];
  made_day: Day; made_by: string | null;
}
export interface QuarterView extends QuarterRow { report: ReportData; saved: boolean }
const about = (form: FormId, period: Day): string => `quarter-${form}-${period}`;
export const fingerprintOf = (period: Day, form: FormId, lines: LineResult[], checks: CheckResult[]): string => sha256(JSON.stringify({
  period, form,
  lines: lines.map((l) => [l.code, l.state, l.value, l.unit, l.why]),
  checks: checks.map((c) => [c.id, c.pass, c.text])
}));

export async function makeDraft(c: Ctx, period: Day): Promise<{ report: number; version: number; amended: boolean; form: FormId; fingerprint: string }> {
  const form = formFor(c.bank.cfg.kind), last = lastEndedOf(c.day);
  if (!isQuarterEnd(period)) throw new RuleError("A quarterly report date is March 31, June 30, September 30 or December 31.");
  if (period >= c.day) throw new RuleError(`A quarterly report is made after its quarter ends. The last ended quarter is ${last}.`);
  if (!(await one(c.q, "select 1 from day_balance where day = $1 limit 1", [period]))) throw new RuleError(`The books for ${period} are not closed yet.`);
  const data = await buildReport(c.q, c.bank, c.day, form, period);
  const fingerprint = fingerprintOf(period, form, data.lines, data.checks);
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
  await addTask(c, { area: "returns", text: `Sign the quarterly report for ${period}`, due: addDays(period, 30), who: "manager", page: "quarter", about: about(form, period) });
  return { report: id, version, amended, form, fingerprint };
}

export async function signReport(c: Ctx, id: number, fingerprint: string): Promise<{ report: number; signed_by: string; second_by: string | null }> {
  const r = await one<QuarterRow>(c.q, "select * from quarter_report where id = $1 for update", [id]);
  if (!r) throw new RuleError("There is no such quarterly report.");
  if (r.signed_by !== null) throw new RuleError("This report is signed already. Make an amended report to change it.");
  const newer = await one(c.q, "select 1 from quarter_report where period = $1 and form = $2 and version > $3", [r.period, r.form, r.version]);
  if (newer) throw new RuleError("A newer version of this report exists. Sign that one.");
  if (fingerprint !== fingerprintOf(r.period, r.form, r.lines, r.checks)) throw new RuleError("This report changed after you looked at it. Ask to sign the new content.");
  // On the first request this runs before the question waits, and is rolled back. On the second person's yes, decided_by is set.
  const second = await one<{ decided_by: string | null }>(c.q, "select decided_by from command where key = $1", [c.command]);
  const by = second?.decided_by ?? null;
  await c.q.query("update quarter_report set signed_by = $2, signed_day = $3, second_by = $4, second_day = $3 where id = $1", [id, c.staff, c.day, by]);
  await finishTask(c, "returns", about(r.form, r.period));
  return { report: id, signed_by: c.staff, second_by: by };
}

export async function quarterRead(q: Q, bank: Bank, day: Day, want?: Day): Promise<{
  period: Day; form: FormId; title: string; preview: boolean; lastEnded: Day; due: Day; unit: string; officialChecks: number; sendFormat: { accepted: string; public: string; missing: string } | null;
  periods: { period: Day; ended: boolean; saved: boolean; signed: boolean; version: number | null }[];
  versions: Omit<QuarterRow, "lines" | "checks">[]; view: QuarterView | null; report: ReportData;
  saved: boolean; id: number | null; signed_by: string | null; signed_day: Day | null; second_by: string | null; amends: number | null; fingerprint: string;
}> {
  const form = formFor(bank.cfg.kind), def = loadDefs(form), running = quarterEndOf(day), lastEnded = lastEndedOf(day);
  const first = (await one<{ d: Day | null }>(q, "select min(day) d from day_balance"))?.d ?? null;
  const ended: Day[] = [];
  if (first) for (let p = quarterEndOf(first); p <= lastEnded; p = quarterEndOf(addDays(p, 1))) ended.push(p);
  const options = [...ended.map((period) => ({ period, ended: true })), ...(running > lastEnded ? [{ period: running, ended: false }] : [])];
  const rows = await many<QuarterRow>(q, "select * from quarter_report where form = $1 order by period desc, version desc", [form]);
  const latestBy = new Map<Day, QuarterRow>();
  for (const r of rows) if (!latestBy.has(r.period)) latestBy.set(r.period, r);
  const periods = options.map((x) => { const r = latestBy.get(x.period); return { ...x, saved: !!r, signed: !!r?.signed_by, version: r?.version ?? null }; });
  const picked = want && periods.some((x) => x.period === want) ? want : (ended[ended.length - 1] ?? running);
  const selected = periods.find((x) => x.period === picked)!;
  const period = picked, preview = !selected.ended, due = addDays(period, 30), unit = form === "051" ? "thousands of dollars" : "whole dollars";
  const mine = rows.filter((r) => r.period === period);
  const latest = mine[0] ?? null;
  const versions = mine.map(({ lines: _l, checks: _c, ...rest }) => rest);
  let report: ReportData, saved = false;
  if (preview || !latest) {
    report = await buildReport(q, bank, day, form, period);
  } else {
    // A signed report never changes. A saved draft shows typed lines saved since it was made, so it must be refreshed before signing.
    const lines = latest.signed_by === null ? applyTyped(latest.lines, await loadTyped(q, form, period)) : latest.lines;
    report = { form, title: `${def.title}: ${bank.cfg.name}`, source: def.source, period, day: latest.made_day, schedules: def.schedules.map((s) => ({ id: s.id, name: s.name })), lines, checks: latest.checks, unplaced: [], counts: { filled: lines.filter((l) => l.state === "filled").length, zero: lines.filter((l) => l.state === "zero").length, unknown: lines.filter((l) => l.state === "unknown").length } };
    saved = true;
  }
  const view: QuarterView | null = latest && !preview ? { ...latest, report, saved: true } : null;
  const fingerprint = latest && !preview ? fingerprintOf(period, form, latest.lines, latest.checks) : fingerprintOf(period, form, report.lines, report.checks);
  return { period, form, title: def.title, preview, lastEnded, due, unit, officialChecks: (def.validityChecks ?? []).length, sendFormat: def.sendFormat ?? null, periods, versions, view, report, saved, id: view?.id ?? null, signed_by: view?.signed_by ?? null, signed_day: view?.signed_day ?? null, second_by: view?.second_by ?? null, amends: view?.amends ?? null, fingerprint };
}

export async function draftOf(q: Q, id: number): Promise<string | null> {
  const r = await one<{ form: FormId; lines: LineResult[] }>(q, "select form, lines from quarter_report where id = $1", [id]);
  return r ? draftCsv({ form: r.form, lines: r.lines }) : null;
}

/** Saves a value that staff type for one line of a quarterly report and one quarter. */
export async function setTyped(c: Ctx, period: Day, code: string, raw: number | string): Promise<{ form: FormId; period: Day; code: string; value: number; day: Day; made_by: string }> {
  const form = formFor(c.bank.cfg.kind), def = loadDefs(form);
  if (!isQuarterEnd(period)) throw new RuleError("A quarterly report date is March 31, June 30, September 30 or December 31.");
  if (period >= c.day) throw new RuleError(`A typed line is for a quarter that ended. The last ended quarter is ${lastEndedOf(c.day)}.`);
  const line = def.schedules.flatMap((s) => s.lines).find((l) => l.code === code);
  if (!line) throw new RuleError(`${code} is not a line of the ${form} form.`);
  if (line.how !== "typed") throw new RuleError("This line is worked out from the books and is not typed. Choose a line that says a person types it.");
  if (await one(c.q, "select 1 from quarter_report where period = $1 and form = $2 and signed_by is not null limit 1", [period, form])) throw new RuleError("This report is signed and cannot change. Make an amended report to change a line.");
  let value: number;
  if (typeof raw === "number") value = raw;
  else {
    const clean = raw.replace(/[$,\s]/g, "");
    if (clean === "" || !Number.isFinite(Number(clean))) throw new RuleError("The value is not a number.");
    value = line.unit === "cents" ? Math.round(Number(clean) * 100) : Number(clean);
  }
  if (!Number.isFinite(value)) throw new RuleError("The value is not a number.");
  await c.q.query("insert into quarter_typed (form, period, code, value, day, made_by) values ($1,$2,$3,$4,$5,$6) on conflict (form, period, code) do update set value = excluded.value, day = excluded.day, made_by = excluded.made_by", [form, period, code, value, c.day, c.staff]);
  return { form, period, code, value, day: c.day, made_by: c.staff };
}
