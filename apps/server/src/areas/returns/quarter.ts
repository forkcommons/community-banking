// Quarterly report versions: make a draft after the quarter ends, sign it with a second person, and make an amended report.
import { addDays, RuleError } from "@cb/engine";
import type { Day } from "@cb/engine";
import { many, one } from "../../db.ts";
import type { Bank, Q } from "../../db.ts";
import { sha256 } from "../../secrets.ts";
import { addTask, finishTask } from "../../shared.ts";
import type { Ctx } from "../../ledger.ts";
import { buildReport, draftCsv, formFor, isQuarterEnd, lastEndedOf, loadDefs, quarterEndOf, charterOf } from "./form.ts";
import { draftXbrl, hasTaxonomy, loadEdits, loadExplanations } from "./edits.ts";
import type { Charter, CheckResult, FormId, LineResult, ReportData, Unit } from "./form.ts";

export interface QuarterRow {
  id: number; period: Day; form: FormId; version: number; signed_by: string | null; signed_day: Day | null;
  second_by: string | null; second_day: Day | null; amends: number | null; lines: LineResult[]; checks: CheckResult[];
  made_day: Day; made_by: string | null;
}
export interface QuarterView extends QuarterRow { report: ReportData; saved: boolean }
const about = (form: FormId, period: Day): string => `quarter-${form}-${period}`;
export const fingerprintOf = (period: Day, form: FormId, lines: LineResult[], checks: CheckResult[]): string => sha256(JSON.stringify({
  period, form,
  lines: lines.map((l) => [l.code, l.state, l.value, l.text ?? null, l.unit, l.why]),
  checks: checks.map((c) => [c.id, c.pass, c.text])
}));

/** The lines and checks that are not the same in the saved draft and in a new working out. */
function changedCodes(r: Pick<QuarterRow, "lines" | "checks">, now: Pick<ReportData, "lines" | "checks">): string[] {
  const of = (l: LineResult): string => JSON.stringify([l.state, l.value, l.text ?? null, l.unit, l.why]);
  const old = new Map(r.lines.map((l) => [l.code, of(l)])), was = new Map(r.checks.map((c) => [c.id, `${c.pass} ${c.text}`]));
  return [...now.lines.filter((l) => old.get(l.code) !== of(l)).map((l) => l.code), ...now.checks.filter((c) => was.get(c.id) !== `${c.pass} ${c.text}`).map((c) => `check ${c.id}`)];
}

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

/** The notes written on the checks of a saved draft. A note stands while the check says what it said, about the same figures, as when it was written. */
async function withNotes(q: Q, id: number, checks: CheckResult[]): Promise<CheckResult[]> {
  const notes = await many<{ check_id: string; said: string; note: string; how: "explained" | "passed"; day: Day; made_by: string; second_by: string | null; code: number | null }>(q, "select * from quarter_note where report = $1 order by id", [id]);
  return checks.map((c) => {
    const n = c.pass === false ? notes.findLast((x) => x.check_id === c.id && x.said === saidOf(c)) : undefined;
    return n ? { ...c, hand: { how: n.how, note: n.note, by: n.made_by, second_by: n.second_by, day: n.day, ...(n.code === null ? {} : { code: n.code }) } } : c;
  });
}

const saidOf = (c: CheckResult): string => c.basis ?? c.text;

/** A written explanation of a failed warning, or a failed check passed by hand by a second officer. */
export async function noteCheck(c: Ctx, id: number, check: string, note: string, how: "explained" | "passed", code: number | null = null): Promise<{ report: number; check: string }> {
  const r = await one<QuarterRow>(c.q, "select * from quarter_report where id = $1 for update", [id]);
  if (!r) throw new RuleError("There is no such quarterly report.");
  if (r.signed_by !== null) throw new RuleError("This report is signed already. Make an amended report to change it.");
  const x = r.checks.find((k) => k.id === check && k.pass === false && k.kind !== "summary" && (k.kind === "warning") === (how === "explained"));
  if (!x) throw new RuleError(how === "explained" ? "Only a warning that did not pass takes an explanation." : "Only a check that did not pass can be passed by hand. A warning takes an explanation.");
  const allowed = r.form === "051" ? loadExplanations().codes[check] : undefined;
  if (code !== null && allowed !== undefined && !allowed.includes(String(code))) throw new RuleError(`The reason codes of this check are ${[...allowed].join(", ")}.`);
  const second = await one<{ decided_by: string | null }>(c.q, "select decided_by from command where key = $1", [c.command]);
  await c.q.query("insert into quarter_note (report, check_id, said, note, how, day, made_by, second_by, code) values ($1,$2,$3,$4,$5,$6,$7,$8,$9)", [id, check, saidOf(x), note, how, c.day, c.staff, second?.decided_by ?? null, code]);
  return { report: id, check };
}

export async function signReport(c: Ctx, id: number, fingerprint: string): Promise<{ report: number; signed_by: string; second_by: string | null }> {
  const r = await one<QuarterRow>(c.q, "select * from quarter_report where id = $1 for update", [id]);
  if (!r) throw new RuleError("There is no such quarterly report.");
  if (r.signed_by !== null) throw new RuleError("This report is signed already. Make an amended report to change it.");
  const newer = await one(c.q, "select 1 from quarter_report where period = $1 and form = $2 and version > $3", [r.period, r.form, r.version]);
  if (newer) throw new RuleError("A newer version of this report exists. Sign that one.");
  if (fingerprint !== fingerprintOf(r.period, r.form, r.lines, r.checks)) throw new RuleError("This report changed after you looked at it. Ask to sign the new content.");
  // Work the draft out again. What gets signed must be what the books and the typed lines say now.
  const changed = changedCodes(r, await buildReport(c.q, c.bank, c.day, r.form, r.period));
  if (changed.length) throw new RuleError(`This draft is out of date. These changed: ${changed.slice(0, 8).join(", ")}${changed.length > 8 ? ` and ${changed.length - 8} more` : ""}. Refresh the draft, look at it, then sign.`);
  // On the first request this runs before the question waits, and is rolled back. On the second person's yes, decided_by is set.
  const second = await one<{ decided_by: string | null }>(c.q, "select decided_by from command where key = $1", [c.command]);
  const by = second?.decided_by ?? null;
  // A check that did not pass stops the signing: an error until an officer passes it by hand, a warning until it is explained.
  const checks = await withNotes(c.q, id, r.checks);
  const open = checks.filter((k) => k.pass === false && k.kind !== "summary" && !(k.hand && (k.kind === "warning" || k.hand.how === "passed")));
  const named = (warning: boolean): string => { const x = open.filter((k) => (k.kind === "warning") === warning).map((k) => k.id); return x.slice(0, 8).join(", ") + (x.length > 8 ? ` and ${x.length - 8} more` : ""); };
  if (open.some((k) => k.kind !== "warning")) throw new RuleError(`These checks did not pass: ${named(false)}. Correct the report, or have an officer pass a check by hand with a reason.`);
  if (open.length) throw new RuleError(`These warnings need a written explanation before signing: ${named(true)}.`);
  await c.q.query("update quarter_report set signed_by = $2, signed_day = $3, second_by = $4, second_day = $3, checks = $5 where id = $1", [id, c.staff, c.day, by, JSON.stringify(checks)]);
  await finishTask(c, "returns", about(r.form, r.period));
  return { report: id, signed_by: c.staff, second_by: by };
}

export async function quarterRead(q: Q, bank: Bank, day: Day, want?: Day): Promise<{
  period: Day; form: FormId; title: string; preview: boolean; lastEnded: Day; due: Day; unit: string; officialChecks: number; officialHeld: number; officialTotal: number; notHeld: Record<string, number>; reasons: Record<string, string>; charter: Charter | null; isCu: boolean; xbrl: boolean; sendFormat: { accepted: string; public: string; missing: string } | null;
  periods: { period: Day; ended: boolean; saved: boolean; signed: boolean; version: number | null }[];
  versions: Omit<QuarterRow, "lines" | "checks">[]; view: QuarterView | null; report: ReportData;
  saved: boolean; id: number | null; signed_by: string | null; signed_day: Day | null; second_by: string | null; amends: number | null; fingerprint: string; changed: string[];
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
  let report: ReportData, saved = false, changed: string[] = [];
  if (preview || !latest) {
    report = await buildReport(q, bank, day, form, period);
  } else if (latest.signed_by === null) {
    // An open draft is shown as it would be worked out now, with what differs from the saved copy.
    report = await buildReport(q, bank, day, form, period);
    changed = changedCodes(latest, report);
    report = { ...report, checks: await withNotes(q, latest.id, report.checks) };
    saved = true;
  } else {
    // A signed report never changes.
    const lines = latest.lines;
    report = { form, title: `${def.title}: ${bank.cfg.name}`, source: def.source, period, day: latest.made_day, schedules: def.schedules.map((s) => ({ id: s.id, name: s.name })), lines, checks: latest.checks, unplaced: [], counts: { filled: lines.filter((l) => l.state === "filled").length, zero: lines.filter((l) => l.state === "zero").length, unknown: lines.filter((l) => l.state === "unknown").length } };
    saved = true;
  }
  const view: QuarterView | null = latest && !preview ? { ...latest, report, saved: true } : null;
  const fingerprint = latest && !preview ? fingerprintOf(period, form, latest.lines, latest.checks) : fingerprintOf(period, form, report.lines, report.checks);
  return { period, form, title: def.title, preview, lastEnded, due, unit, officialChecks: (def.validityChecks ?? []).length + loadEdits(form).edits.length, officialHeld: loadEdits(form).edits.length, officialTotal: loadEdits(form).total ?? loadEdits(form).edits.length, notHeld: loadEdits(form).notHeld ?? {}, reasons: form === "051" ? loadExplanations().labels : {}, charter: await charterOf(q), isCu: bank.cfg.kind === "cu", xbrl: hasTaxonomy(form, period), sendFormat: def.sendFormat ?? null, periods, versions, view, report, saved, id: view?.id ?? null, signed_by: view?.signed_by ?? null, signed_day: view?.signed_day ?? null, second_by: view?.second_by ?? null, amends: view?.amends ?? null, fingerprint, changed };
}

export async function draftOf(q: Q, id: number): Promise<string | null> {
  const r = await one<{ form: FormId; lines: LineResult[] }>(q, "select form, lines from quarter_report where id = $1", [id]);
  return r ? draftCsv({ form: r.form, lines: r.lines }) : null;
}
/** The XBRL file of a saved 051 draft, when the program has the taxonomy of its quarter. */
export async function xbrlOf(q: Q, id: number): Promise<string | null> {
  const r = await one<QuarterRow>(q, "select * from quarter_report where id = $1 and form = '051'", [id]);
  return r ? draftXbrl(r.period, r.lines, r.signed_by === null ? await withNotes(q, r.id, r.checks) : r.checks) : null;
}

/** Saves a value that staff type for one line of a quarterly report and one quarter. An empty value clears it. Older values stay. */
export async function setTyped(c: Ctx, period: Day, code: string, raw: number | string): Promise<{ form: FormId; period: Day; code: string; value: number | string | null; day: Day; made_by: string }> {
  const form = formFor(c.bank.cfg.kind), def = loadDefs(form);
  if (!isQuarterEnd(period)) throw new RuleError("A quarterly report date is March 31, June 30, September 30 or December 31.");
  if (period >= c.day) throw new RuleError(`A typed line is for a quarter that ended. The last ended quarter is ${lastEndedOf(c.day)}.`);
  const line = def.schedules.flatMap((s) => s.lines).find((l) => l.code === code);
  if (!line) throw new RuleError(`${code} is not a line of the ${form} form.`);
  if (line.how !== "typed") throw new RuleError("This line is worked out from the books and is not typed. Choose a line that says a person types it.");
  const latest = await one<{ signed_by: string | null }>(c.q, "select signed_by from quarter_report where period = $1 and form = $2 order by version desc limit 1", [period, form]);
  if (latest && latest.signed_by !== null) throw new RuleError("This report is signed and cannot change. Make an amended draft first, then type the line there.");
  const unit = line.unit ?? "cents", value = valueOf(unit, String(raw).trim());
  await c.q.query("insert into quarter_typed (form, period, code, value, day, made_by) values ($1,$2,$3,$4,$5,$6)", [form, period, code, value === null ? "" : String(value), c.day, c.staff]);
  return { form, period, code, value, day: c.day, made_by: c.staff };
}
/** Reads what a person typed as the kind of the line. Money is kept in cents, yes as 1 and no as 0. */
function valueOf(unit: Unit, raw: string): number | string | null {
  if (raw === "") return null;
  if (unit === "text") return raw;
  if (unit === "date") {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(raw) || Number.isNaN(Date.parse(raw)) || new Date(raw).toISOString().slice(0, 10) !== raw) throw new RuleError("Write the date like 2026-12-31.");
    return raw;
  }
  if (unit === "yesno") {
    const w = raw.toLowerCase();
    if (w === "yes" || w === "1") return 1;
    if (w === "no" || w === "0") return 0;
    throw new RuleError("Answer yes or no.");
  }
  const clean = raw.replace(unit === "cents" ? /[$,\s]/g : /[,%\s]/g, ""), n = Number(clean);
  if (clean === "" || !Number.isFinite(n)) throw new RuleError("The value is not a number.");
  if (unit === "count" && !Number.isInteger(n)) throw new RuleError("A count is a whole number, like 3.");
  return unit === "cents" ? Math.round(n * 100) : n;
}
