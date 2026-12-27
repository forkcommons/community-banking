// The house: opening and closing, keys and visitors, shredding, plans, training, suppliers, keep times, concerns, signs, safety watch and attacks.
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { addDays, addMonths, RuleError, weekday, yearOf } from "@cb/engine";
import type { Day, Kind } from "@cb/engine";
import { z } from "zod";
import { BadRequest, date, def, longText, OFFICE, text } from "../define.ts";
import type { Role } from "../define.ts";
import { many, one, tx } from "../db.ts";
import type { Bank, Q } from "../db.ts";
import type { Ctx } from "../ledger.ts";
import { addDocument, addTask, finishTask } from "../shared.ts";
import { area } from "../registry.ts";
import { sha256 } from "../secrets.ts";

const TIME = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Write the time like 08:15.");
const STEPS = ["outside look", "all-clear sign", "alarm", "vault", "lights", "cameras"] as const;
const TEST_KINDS = ["alarm", "vault_light", "locks"] as const;
const COURSE_ROLES = ["teller", "lender", "manager", "operations", "compliance", "auditor", "board", "admin"] as const;
const AWAY_ROLES = ["teller", "lender", "manager", "operations", "compliance", "admin"];
const STAFF_OPEN: Role[] = ["teller", "lender", "manager", "operations"];
const STAFFFILE: Role[] = ["manager", "operations", "compliance", "auditor", "admin"];
const NAMED: Role[] = ["teller", "lender", "manager", "operations", "compliance", "auditor"];

const ROBBERY_BODY = [
  "1. Stay calm. Do what the robber says. Do not try to stop them.",
  "2. Look at the person. Note height, build, voice, clothes, marks and the car.",
  "3. When it is safe, lock the doors and call 911. Do not touch what the robber touched.",
  "4. Tell the manager. Keep the note and anything the robber left. Give it only to the police.",
  "5. Write what happened on this page while it is fresh. Use the back for more space.",
  "6. Give this page to the manager. The manager calls the people on the call list.",
  "7. Do not talk to reporters or the public. One person speaks for the bank.",
].join("\n");

// The keep times were read from the sources on December 26, 2026. Years and months are kept apart because ECOA counts months.
// The keep_date function in schema/70-house.sql chooses the kind for each paper by these names.
const DEFAULT_KEEP: { kind: string; years: number | null; months: number | null; from: string; source: string; url: string }[] = [
  { kind: "Bank Secrecy Act records", years: 5, months: null, from: "From the day the record was made", source: "31 CFR 1010.430(d)", url: "https://www.ecfr.gov/current/title-31/section-1010.430" },
  { kind: "Consumer loan applications (ECOA)", years: null, months: 25, from: "From the day the applicant is told the action", source: "12 CFR 1002.12(b)(1)", url: "https://www.ecfr.gov/current/title-12/section-1002.12" },
  { kind: "Business loan applications (ECOA)", years: null, months: 12, from: "From the day the applicant is told the action", source: "12 CFR 1002.12(b)(1)", url: "https://www.ecfr.gov/current/title-12/section-1002.12" },
  { kind: "Deposit disclosures (Truth in Savings)", years: 2, months: null, from: "From the day the disclosure is due or the action is taken", source: "12 CFR 1030.9(c)", url: "https://www.ecfr.gov/current/title-12/section-1030.9" },
  { kind: "Consumer loan disclosures (Truth in Lending)", years: 2, months: null, from: "From the day the disclosure is due or the action is taken", source: "12 CFR 1026.25(a)", url: "https://www.ecfr.gov/current/title-12/section-1026.25" },
  { kind: "Mortgage loan disclosures (TRID)", years: 3, months: null, from: "From the later of consummation, the disclosure, or the action", source: "12 CFR 1026.25(c)(1)(i)", url: "https://www.ecfr.gov/current/title-12/section-1026.25" },
  { kind: "Mortgage closing disclosures", years: 5, months: null, from: "From consummation", source: "12 CFR 1026.25(c)(1)(ii)(A)", url: "https://www.ecfr.gov/current/title-12/section-1026.25" },
  { kind: "Look log", years: 5, months: null, from: "From the day of the look", source: "Our setting, the same 5 years as 31 CFR 1010.430(d)", url: "https://www.ecfr.gov/current/title-31/section-1010.430" },
  { kind: "Copies of checks", years: 7, months: null, from: "From the day the bank has the check", source: "UCC 4-406(b)", url: "https://www.law.cornell.edu/ucc/4/4-406" },
  { kind: "Electronic payment records", years: 2, months: null, from: "From the day of the action, or the end of a permission", source: "12 CFR 1005.13(b)(1)", url: "https://www.law.cornell.edu/cfr/text/12/1005.13" },
  { kind: "Customer identification records", years: 5, months: null, from: "From the day the last account or loan is closed", source: "31 CFR 1020.220(a)(3)(ii)", url: "https://www.law.cornell.edu/cfr/text/31/1020.220" },
  { kind: "Loan files", years: 5, months: null, from: "From the day the loan ends", source: "Our setting, the same 5 years as 31 CFR 1010.430(d)", url: "https://www.ecfr.gov/current/title-31/section-1010.430" },
  { kind: "Board papers", years: 10, months: null, from: "From the day the paper was added", source: "Our setting", url: "https://www.ecfr.gov/current/title-31/section-1010.430" },
  { kind: "Other letters and papers", years: 5, months: null, from: "From the day it was made", source: "Our setting, the same 5 years as 31 CFR 1010.430(d)", url: "https://www.ecfr.gov/current/title-31/section-1010.430" },
  { kind: "Transfer files", years: 5, months: null, from: "From the day of the file", source: "Our setting, the same 5 years as 31 CFR 1010.430(d). 12 CFR 1005.13(b) asks 2 years", url: "https://www.ecfr.gov/current/title-31/section-1010.430" },
  { kind: "Check files", years: 7, months: null, from: "From the day of the file", source: "Our setting, as long as copies of checks (UCC 4-406(b)). 12 CFR 229.21(g) asks 2 years for proof of compliance", url: "https://www.law.cornell.edu/cfr/text/12/229.21" },
  { kind: "Credit bureau files", years: 5, months: null, from: "From the day of the file", source: "Our setting. 12 CFR 1022 appendix E III(c) asks for a reasonable time and gives no number", url: "https://www.law.cornell.edu/cfr/text/12/appendix-E_to_part_1022" },
  { kind: "Unclaimed property reports", years: 10, months: null, from: "From the day the money was paid over", source: "Our setting. The state law was not read", url: "https://www.ecfr.gov/current/title-31/section-1010.430" },
  { kind: "Report files", years: 5, months: null, from: "From the day of the report", source: "Our setting, the same 5 years as 31 CFR 1010.430(d)", url: "https://www.ecfr.gov/current/title-31/section-1010.430" },
  { kind: "Supplier safety reports (SOC)", years: 5, months: null, from: "From the later of the report day or the contract end", source: "Our setting, the same 5 years as 31 CFR 1010.430(d)", url: "https://www.ecfr.gov/current/title-31/section-1010.430" },
];
/** Each kind of stored file: how it is emptied, and how an empty one is known. */
const STORED: [table: string, empty: string, still: string][] = [
  ["ach_file", "content = 'deleted'", "content <> 'deleted'"], ["check_file", "content = 'deleted'", "content <> 'deleted'"],
  ["bureau_file", "content = 'deleted'", "content <> 'deleted' and status = 'sent'"], ["unclaimed_report", "content = 'deleted'", "content <> 'deleted' and paid is not null"],
  ["quarter_report", "lines = '[]', checks = '[]'", "lines <> '[]'"], ["cecl_paper", "text = 'deleted'", "text <> 'deleted'"],
  ["parent_filed", `paper = paper || '{"rows": [], "checks": [], "draft": "The words of this paper were deleted."}'`, "paper->'rows' <> '[]'"],
];
const DEFAULT_SET = [
  { key: "look_threshold", value: "20", what: "Looks by one person in 24 hours that raise a signal" },
  { key: "refused_threshold", value: "5", what: "Refused commands by one person in 7 days that raise a signal" },
  { key: "night_start", value: "22", what: "Hour (0 to 23) when strange sign-in hours begin" },
  { key: "night_end", value: "6", what: "Hour (0 to 23) when strange sign-in hours end" },
  { key: "backup_hours", value: "2", what: "Hours without a good backup that raise a signal" },
];

interface Part { name: string; version: string; license: string }
let partCache: Part[] | null = null;
function parts(): Part[] {
  if (!partCache) {
    try { partCache = JSON.parse(readFileSync(fileURLToPath(new URL("../parts.json", import.meta.url)), "utf8")) as Part[]; } catch { partCache = []; }
  }
  return partCache;
}

export function incidentHours(kind: Kind): number { return kind === "cu" ? 72 : 36; }

/** Each step was seen by two people: for each person who did steps, another person confirmed the list. */
const listSeen = (doers: string[], confirmers: string[]): boolean => doers.every((d) => confirmers.some((k) => k !== d));

/** Three digits or more, however they are spaced, can be a code. Such text is refused and is never written down. */
const hasCode = (s: string): boolean => (s.match(/\p{Nd}/gu)?.length ?? 0) >= 3;
const notStored = (s: string): string => (hasCode(s) ? "(not kept: it had numbers in it)" : s);

/** The look for attacks during the day: after a failed sign-in and each hour while the program runs. */
export async function lookForSignals(b: Bank): Promise<void> {
  await tx(b.pool, async (q) => {
    const day = (await one<{ day: Day }>(q, "select day from bank_day"))!.day, c: Ctx = { q, bank: b, day, staff: "system", command: null };
    await watchSignals(c);
    await watchBackups(c);
  });
}
/** Failed sign-ins come from people who are not signed in, so they cannot drive the look: at most one runs at a time and
 * at most one starts each minute, for each institution. A call in between leads to one more look when the minute is over. */
export const LOOK_EVERY = { ms: 60_000, hour: 3_600_000 };
const looks = new WeakMap<Bank, { busy: boolean; again: boolean; next: number }>();
export function lookSoon(b: Bank): void {
  const s = looks.get(b) ?? { busy: false, again: false, next: 0 };
  looks.set(b, s);
  if (s.again) return;
  const wait = s.next - Date.now();
  if (s.busy || wait > 0) {
    s.again = true;
    setTimeout(() => { s.again = false; lookSoon(b); }, s.busy ? Math.max(wait, 100) : wait).unref();
    return;
  }
  s.busy = true;
  s.next = Date.now() + LOOK_EVERY.ms;
  lookForSignals(b).catch((e: unknown) => { if (!b.pool.ended) console.error("The look for attack signals failed.", e); }).finally(() => { s.busy = false; });
}
/** Attacks and backups are looked at when the program starts and each hour, not only when the day is closed. */
export function watchHourly(banks: Iterable<Bank>): NodeJS.Timeout {
  const all = [...banks], look = (): void => { for (const b of all) lookSoon(b); };
  look();
  return setInterval(look, LOOK_EVERY.hour).unref();
}
/** One task for each thing to look at: a new one only when the last is done, and on a later day. */
async function signalTask(c: Ctx, who: "admin" | "compliance", about: string, say: string): Promise<void> {
  if (await one(c.q, "select 1 from task where area = 'house' and starts_with(about, $1) and (done is null or made = $2)", [`signal:${about}:`, c.day])) return;
  await addTask(c, { area: "house", text: `Look at the safety page: ${say}`, due: c.day, who, page: "safety", about: `signal:${about}:${c.day}` });
}
/** What is wrong with the backups and the load tests, from the lines that the scripts write. Nothing is asked of a program that has never seen a backup, unless CB_BACKUP_CHECK=1 says that there must be one. */
export async function backupState(q: Q): Promise<{ lastGood: string | null; lastTest: string | null; problems: { about: string; say: string }[] }> {
  const rows = await many<{ kind: string; ok: boolean; what: string; last_ok: boolean }>(q, "select distinct on (kind) kind, ok, what, ok last_ok from house_backup order by kind, id desc");
  // verify.sh loads one database a day, each in its turn, so each is tested once in as many days as there are databases.
  const dbs = process.env["CB_BACKUP_DBS"]?.trim().split(/\s+/) ?? (process.env["CB_BANKS"] ?? "bank,cu,npo,city").split(","), testDays = dbs.length + 1;
  const good = await one<{ backup: string | null; test: string | null; late: boolean; test_late: boolean }>(q, `select max(at) filter (where ok and kind = 'backup') backup, max(at) filter (where ok and kind = 'load test') test,
    coalesce(max(at) filter (where ok and kind = 'backup') < now() - make_interval(hours => coalesce((select value::int from house_set where key = 'backup_hours'), 2)), true) late,
    coalesce(coalesce(max(at) filter (where ok and kind = 'load test'), min(at) filter (where kind = 'backup')) < now() - make_interval(days => $1), true) test_late from house_backup`, [testDays]);
  const problems: { about: string; say: string }[] = [], expected = rows.length > 0 || process.env["CB_BACKUP_CHECK"] === "1";
  for (const r of rows) if (!r.ok) problems.push({ about: `failed:${r.kind}`, say: `the last ${r.kind} failed: ${r.what}` });
  if (expected && good!.late) problems.push({ about: "missing:backup", say: "there is no good backup of the last hours" });
  if (expected && good!.test_late) problems.push({ about: "missing:load test", say: `no backup was loaded and checked in the last ${testDays} days` });
  return { lastGood: good!.backup, lastTest: good!.test, problems };
}
async function watchBackups(c: Ctx): Promise<void> {
  for (const p of (await backupState(c.q)).problems) await signalTask(c, "admin", `backup-${p.about}`, p.say);
}
async function watchSignals(c: Ctx): Promise<void> {
  // The day close and the look during the day must not both make the same task.
  await c.q.query("select pg_advisory_xact_lock(hashtext('signals'))");
  const set = async (key: string, d: number): Promise<number> => Number((await one<{ value: string }>(c.q, "select value from house_set where key = $1", [key]))?.value ?? d);
  const task = (who: "admin" | "compliance", about: string, say: string): Promise<void> => signalTask(c, who, about, say);
  for (const f of await many<{ staff: string | null; who: string; n: number }>(c.q, `select l.staff, coalesce(s.name, 'a name that nobody has') who, count(*)::int n from log l left join staff s on s.id = l.staff
      where l.what = 'sign-in failed' and l.at > now() - interval '24 hours' group by l.staff, s.name having count(*) >= case when l.staff is null then 10 else 5 end order by l.staff`))
    await task("admin", `failed:${f.staff ?? "unknown"}`, `${f.n} failed sign-ins for ${f.who} in one day`);
  for (const f of await many<{ staff: string; who: string; n: number }>(c.q, `select l.staff, s.name who, count(*)::int n from log l join staff s on s.id = l.staff
      where l.what in ('looked at a customer','looked at an account','looked at a loan') and l.at > now() - interval '24 hours' group by l.staff, s.name having count(*) >= $1 order by l.staff`, [await set("look_threshold", 20)]))
    await task("compliance", `looks:${f.staff}`, `${f.who} looked at ${f.n} records in one day`);
  for (const f of await many<{ made_by: string; who: string; n: number }>(c.q, `select c.made_by, s.name who, count(*)::int n from command c join staff s on s.id = c.made_by
      where c.status = 'refused' and c.made_at > now() - interval '7 days' group by c.made_by, s.name having count(*) >= $1 and max(c.made_at) > now() - interval '24 hours' order by c.made_by`, [await set("refused_threshold", 5)]))
    await task("compliance", `refused:${f.made_by}`, `${f.who} had ${f.n} requests refused in seven days`);
}

interface CourseRow { id: number; name: string; roles: string[]; every_months: number }
interface TrainingRow { staff: string; staffName: string; role: string; course: number; courseName: string; last: Day | null; due: Day | null; late: boolean }
/** Who must take each course by job, when they did it last, and who is late. */
async function trainingStatus(q: Q, day: Day): Promise<TrainingRow[]> {
  const staff = await many<{ id: string; name: string; role: string }>(q, "select id, name, role from staff where active and role <> 'system' order by id");
  const courses = await many<CourseRow>(q, "select id, name, roles, every_months from house_course order by id");
  const done = await many<{ course: number; staff: string; day: Day }>(q, "select distinct on (course, staff) course, staff, day from house_training order by course, staff, day desc");
  const out: TrainingRow[] = [];
  for (const s of staff) for (const c of courses) {
    if (!c.roles.includes(s.role)) continue;
    const last = done.find((d) => d.course === c.id && d.staff === s.id)?.day ?? null;
    const due = last ? addMonths(last, c.every_months) : null;
    out.push({ staff: s.id, staffName: s.name, role: s.role, course: c.id, courseName: c.name, last, due, late: !last || due! < day });
  }
  return out;
}
async function checkStaff(c: { q: Q }, id: string, active = false): Promise<{ id: string; name: string; role: string; active: boolean }> {
  const s = await one<{ id: string; name: string; role: string; active: boolean }>(c.q, "select id, name, role, active from staff where id = $1", [id]);
  if (!s) throw new RuleError(`There is no staff member ${id}.`);
  if (active && !s.active) throw new RuleError(`${s.name} does not work here now.`);
  return s;
}
// 16 letters and digits, each from 32 possible values: 80 bits. Only the hash is kept.
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const makeCode = (): string => { const s = [...randomBytes(16)].map((x) => CODE_ALPHABET[x & 31]).join(""); return `${s.slice(0, 4)}-${s.slice(4, 8)}-${s.slice(8, 12)}-${s.slice(12)}`; };
const normCode = (s: string): string => s.trim().toUpperCase();
const POST_LIMIT = 10, WRONG_LIMIT = 20;
interface Bucket { minute: number; n: number }
const postTries = new Map<string, Bucket>(), wrongTries = new Map<string, Bucket>();
const thisMinute = (): number => Math.floor(Date.now() / 60_000);
function countTry(map: Map<string, Bucket>, key: string, max: number): boolean {
  const m = thisMinute(), b = map.get(key);
  if (!b || b.minute !== m) { map.set(key, { minute: m, n: 1 }); return true; }
  if (b.n >= max) return false;
  b.n++; return true;
}
function wrongAllowed(key: string): boolean { const m = thisMinute(), b = wrongTries.get(key); return !b || b.minute !== m || b.n < WRONG_LIMIT; }
function addWrong(key: string): void { const m = thisMinute(), b = wrongTries.get(key); if (!b || b.minute !== m) wrongTries.set(key, { minute: m, n: 1 }); else b.n++; }

export default area({
  id: "house",
  // A copy brings the keep-until days with it, so the triggers that set them stay off while it comes in.
  fixed: ["document", "letter"],
  tables: [
    ["house_place", "name"], ["house_check", "id"], ["house_confirm", "day, place, kind, by_staff"], ["house_test", "id"], ["house_key", "id"], ["house_visit", "id"],
    ["house_shred", "id"], ["house_desk", "id"], ["house_plan", "id"], ["house_plan_yes", "name, year"], ["house_drill", "id"],
    ["house_call", "id"], ["house_robbery", "teller"], ["house_course", "id"], ["house_training", "id"], ["house_away", "id"],
    ["house_file", "staff"], ["house_supplier", "id"], ["house_keep", "kind"], ["house_backup", "id"], ["house_hold", "id"], ["house_purge", "id"], ["house_purge_letter", "purge, letter"],
    ["house_concern", "id"], ["house_window", "id"], ["house_code", "id"], ["house_set", "key"], ["house_update", "id"], ["house_outside", "id"], ["house_incident", "id"],
  ],
  sequences: [
    "house_check_id_seq", "house_test_id_seq", "house_key_id_seq", "house_visit_id_seq", "house_shred_id_seq", "house_desk_id_seq",
    "house_plan_id_seq", "house_drill_id_seq", "house_backup_id_seq", "house_call_id_seq", "house_course_id_seq", "house_training_id_seq", "house_away_id_seq",
    "house_supplier_id_seq", "house_hold_id_seq", "house_purge_id_seq", "house_concern_id_seq", "house_window_id_seq",
    "house_update_id_seq", "house_outside_id_seq", "house_incident_id_seq", "house_code_id_seq",
  ],
  seed: async (q) => {
    for (const r of DEFAULT_KEEP) await q.query("insert into house_keep (kind, years, months, from_event, source, url) values ($1,$2,$3,$4,$5,$6) on conflict do nothing", [r.kind, r.years, r.months, r.from, r.source, r.url]);
    for (const s of DEFAULT_SET) await q.query("insert into house_set (key, value, what) values ($1,$2,$3) on conflict do nothing", [s.key, s.value, s.what]);
  },
  commands: {
    "building.place": def({
      title: "Add a place to open and close", who: OFFICE, input: z.strictObject({ name: text }),
      run: async (c, x) => {
        const r = await c.q.query("insert into house_place (name, since) values ($1, $2) on conflict (name) do nothing", [x.name, c.day]);
        if (!r.rowCount) throw new RuleError("That place is in the list already.");
        return { place: x.name };
      },
    }),
    "building.check": def({
      title: "Do a step to open or close a place", who: STAFF_OPEN,
      input: z.strictObject({ place: text, kind: z.enum(["open", "close"]), steps: z.array(z.enum(STEPS)).min(1).max(STEPS.length), atTime: TIME, day: date.optional() }),
      run: async (c, x) => {
        const day = x.day ?? c.day;
        if (day > c.day) throw new RuleError("A checklist cannot be done on a future day.");
        if (new Set(x.steps).size !== x.steps.length) throw new RuleError("Use each step once.");
        if (!(await one(c.q, "select 1 from house_place where name = $1", [x.place]))) throw new RuleError("There is no such place. Add it to the list first.");
        if (x.kind === "close") {
          const opened = await many<{ by_staff: string }>(c.q, "select distinct by_staff from house_check where day = $1 and place = $2 and kind = 'open'", [day, x.place]);
          if (!opened.length) throw new RuleError("Start the opening checklist first. A different person must open the place.");
          if (opened.some((o) => o.by_staff === c.staff)) throw new RuleError("The person who opened cannot also close. A different person must close the place.");
        }
        const already = await many<{ step: string }>(c.q, "select step from house_check where day = $1 and place = $2 and kind = $3 and step = any($4::text[])", [day, x.place, x.kind, x.steps]);
        if (already.length) throw new RuleError(`The step "${already[0]!.step}" is done already.`);
        await c.q.query("insert into house_check (day, place, kind, step, by_staff, at_time) select $1,$2,$3,s,$4,$5 from unnest($6::text[]) s", [day, x.place, x.kind, c.staff, x.atTime, x.steps]);
        // A second person adds no steps to a list that was confirmed, and the list is finished only when it is confirmed.
        if (await one(c.q, "select 1 from house_confirm where day = $1 and place = $2 and kind = $3", [day, x.place, x.kind])) throw new RuleError("That list was confirmed already.");
        return { place: x.place, kind: x.kind, steps: x.steps.length };
      },
    }),
    "building.confirm": def({
      title: "Confirm a finished opening or closing list", who: STAFF_OPEN,
      input: z.strictObject({ place: text, kind: z.enum(["open", "close"]), day: date.optional() }),
      run: async (c, x) => {
        const day = x.day ?? c.day;
        const by = await many<{ by_staff: string; step: string }>(c.q, "select by_staff, step from house_check where day = $1 and place = $2 and kind = $3", [day, x.place, x.kind]);
        if (new Set(by.map((r) => r.step)).size < STEPS.length) throw new RuleError("The list is not finished yet.");
        const doers = [...new Set(by.map((r) => r.by_staff))];
        if (doers.length === 1 && doers[0] === c.staff) throw new RuleError("A second person must confirm. You did all steps on this list.");
        const had = (await many<{ by_staff: string }>(c.q, "select by_staff from house_confirm where day = $1 and place = $2 and kind = $3", [day, x.place, x.kind])).map((r) => r.by_staff);
        if (had.includes(c.staff) || listSeen(doers, had)) throw new RuleError("That list was confirmed already.");
        await c.q.query("insert into house_confirm (day, place, kind, by_staff) values ($1,$2,$3,$4)", [day, x.place, x.kind, c.staff]);
        const done = listSeen(doers, [...had, c.staff]);
        if (done) await finishTask(c, "house", `check:${x.place}:${day}:${x.kind}`);
        return { place: x.place, kind: x.kind, done };
      },
    }),
    "building.test": def({
      title: "Record a monthly safety test", who: OFFICE,
      input: z.strictObject({ place: text, kind: z.enum(TEST_KINDS), ok: z.boolean(), note: text.optional() }),
      run: async (c, x) => {
        if (!(await one(c.q, "select 1 from house_place where name = $1", [x.place]))) throw new RuleError("There is no such place. Add it to the list first.");
        await c.q.query("insert into house_test (day, place, kind, ok, note, by_staff) values ($1,$2,$3,$4,$5,$6)", [c.day, x.place, x.kind, x.ok, x.note ?? null, c.staff]);
        const about = `test:${x.place}:${x.kind}`;
        if (x.ok) await finishTask(c, "house", about);
        else await addTask(c, { area: "house", text: `Fix the ${x.kind === "vault_light" ? "vault light" : x.kind} test for ${x.place}`, due: c.day, who: "manager", page: "building", about });
        return { place: x.place, kind: x.kind };
      },
    }),
    "key.give": def({
      title: "Give out a key or a code", who: OFFICE,
      input: z.strictObject({ kind: z.enum(["key", "code"]), name: text, holder: text }),
      hide: (x) => ({ ...x, name: notStored(x.name) }),
      run: async (c, x) => {
        if (hasCode(x.name)) throw new RuleError("Do not write the code itself. Say what it opens.");
        const s = await checkStaff(c, x.holder, true);
        const id = (await one<{ id: number }>(c.q, "insert into house_key (kind, name, holder, given, made_by) values ($1,$2,$3,$4,$5) returning id", [x.kind, x.name, x.holder, c.day, c.staff]))!.id;
        return { key: id };
      },
    }),
    "key.back": def({
      title: "Take back a key or a code", who: OFFICE, input: z.strictObject({ id: z.number().int().positive() }),
      run: async (c, x) => {
        const row = await one<{ holder: string }>(c.q, "update house_key set returned = $2, returned_by = $3 where id = $1 and returned is null returning holder", [x.id, c.day, c.staff]);
        if (!row) throw new RuleError("There is no such key or code, or it came back already.");
        const left = await one<{ n: number }>(c.q, "select count(*)::int n from house_key where holder = $1 and returned is null", [row.holder]);
        if (!left?.n) await finishTask(c, "house", `keys:${row.holder}`);
        return { holder: row.holder };
      },
    }),
    "code.changed": def({
      title: "Write down a changed code or combination", who: OFFICE,
      input: z.strictObject({ kind: z.enum(["door", "alarm", "safe"]), name: text, why: text }),
      second: () => "A change of a code or combination needs a second person who saw it done.",
      hide: (x) => ({ ...x, name: notStored(x.name), why: notStored(x.why) }),
      run: async (c, x) => {
        if (hasCode(x.name) || hasCode(x.why)) throw new RuleError("Do not write the code itself. Say what it opens and why it changed.");
        const second = (await one<{ decided_by: string | null }>(c.q, "select decided_by from command where key = $1", [c.command]))?.decided_by ?? null;
        const id = (await one<{ id: number }>(c.q, "insert into house_code (day, kind, name, why, by_staff, second) values ($1,$2,$3,$4,$5,$6) returning id", [c.day, x.kind, x.name, x.why, c.staff, second]))!.id;
        for (const s of await many<{ id: string }>(c.q, "select id from staff where off is not null")) await finishTask(c, "house", `code:${s.id}:${x.name.toLowerCase()}`);
        return { change: id };
      },
    }),
    "visitor.in": def({
      title: "Sign a visitor in", who: ["teller", "lender", "manager", "operations", "admin"],
      input: z.strictObject({ name: text, company: text.optional(), what: text, place: text, inTime: TIME }),
      run: async (c, x) => {
        const id = (await one<{ id: number }>(c.q, "insert into house_visit (day, place, name, company, what, in_time, by_staff) values ($1,$2,$3,$4,$5,$6,$7) returning id", [c.day, x.place, x.name, x.company ?? null, x.what, x.inTime, c.staff]))!.id;
        return { visit: id };
      },
    }),
    "visitor.out": def({
      title: "Sign a visitor out", who: ["teller", "lender", "manager", "operations", "admin"],
      input: z.strictObject({ id: z.number().int().positive(), outTime: TIME }),
      run: async (c, x) => {
        const r = await c.q.query("update house_visit set out_time = $2 where id = $1 and out_time is null", [x.id, x.outTime]);
        if (!r.rowCount) throw new RuleError("There is no such visitor, or the visitor went out already.");
        await finishTask(c, "house", `visit:${x.id}`);
        return { visit: x.id };
      },
    }),
    "shred.log": def({
      title: "Write in the shredding log", who: STAFF_OPEN,
      input: z.strictObject({ what: text, with: text, atTime: TIME }),
      run: async (c, x) => {
        if (x.with === c.staff) throw new RuleError("Shredding needs two people. Put another person in the log.");
        await checkStaff(c, x.with, true);
        const id = (await one<{ id: number }>(c.q, "insert into house_shred (day, what, by_staff, with_staff, at_time) values ($1,$2,$3,$4,$5) returning id", [c.day, x.what, c.staff, x.with, x.atTime]))!.id;
        return { shred: id };
      },
    }),
    "desk.check": def({
      title: "Do the weekly clean desk check", who: STAFF_OPEN,
      input: z.strictObject({ place: text, ok: z.boolean(), note: text.optional() }),
      run: async (c, x) => {
        const id = (await one<{ id: number }>(c.q, "insert into house_desk (day, place, ok, note, by_staff) values ($1,$2,$3,$4,$5) returning id", [c.day, x.place, x.ok, x.note ?? null, c.staff]))!.id;
        if (x.ok) await finishTask(c, "house", "desk");
        else await addTask(c, { area: "house", text: `Fix the clean desk check for ${x.place}`, due: c.day, who: "manager", page: "building", about: "desk" });
        return { desk: id };
      },
    }),
    "plan.write": def({
      title: "Write a new version of a safety plan", who: ["manager", "compliance", "operations"],
      input: z.strictObject({ name: z.string().regex(/^[a-z][a-z0-9-]{1,30}$/, "Use small letters, numbers and dashes, like robbery."), title: text, body: longText }),
      run: async (c, x) => {
        const version = (await one<{ v: number }>(c.q, "select coalesce(max(version), 0)::int + 1 v from house_plan where name = $1", [x.name]))!.v;
        await c.q.query("insert into house_plan (name, title, body, version, day, made_by) values ($1,$2,$3,$4,$5,$6)", [x.name, x.title, x.body, version, c.day, c.staff]);
        if (version === 1) await finishTask(c, "house", `plan:${x.name}`);
        return { name: x.name, version };
      },
    }),
    "plan.yes": def({
      title: "Say yes to a safety plan this year", who: ["manager", "board"], input: z.strictObject({ name: text }),
      run: async (c, x) => {
        const row = await one<{ version: number }>(c.q, "select version from house_plan where name = $1 order by version desc limit 1", [x.name]);
        if (!row) throw new RuleError(`There is no safety plan called "${x.name}".`);
        const year = yearOf(c.day);
        await c.q.query("insert into house_plan_yes (name, year, version, by_staff, day) values ($1,$2,$3,$4,$5) on conflict (name, year) do update set version = excluded.version, by_staff = excluded.by_staff, day = excluded.day", [x.name, year, row.version, c.staff, c.day]);
        await finishTask(c, "house", `plan:${x.name}`);
        return { name: x.name, version: row.version, year };
      },
    }),
    "drill.log": def({
      title: "Record a robbery or disaster drill", who: ["manager", "operations", "compliance"],
      input: z.strictObject({ kind: text, people: text, note: text.optional() }),
      run: async (c, x) => {
        const id = (await one<{ id: number }>(c.q, "insert into house_drill (day, kind, people, note, by_staff) values ($1,$2,$3,$4,$5) returning id", [c.day, x.kind, x.people, x.note ?? null, c.staff]))!.id;
        return { drill: id };
      },
    }),
    "call.add": def({
      title: "Add a person to the call list", who: OFFICE,
      input: z.strictObject({ name: text, what: text, phone: z.string().regex(/^[0-9+()\- .]{3,20}$/, "Write a phone number."), position: z.number().int().min(0).max(99).default(0) }),
      run: async (c, x) => {
        const id = (await one<{ id: number }>(c.q, "insert into house_call (name, what, phone, position, made_by) values ($1,$2,$3,$4,$5) returning id", [x.name, x.what, x.phone, x.position, c.staff]))!.id;
        return { call: id };
      },
    }),
    "call.drop": def({
      title: "Take a person off the call list", who: OFFICE, input: z.strictObject({ id: z.number().int().positive() }),
      run: async (c, x) => {
        const r = await c.q.query("delete from house_call where id = $1", [x.id]);
        if (!r.rowCount) throw new RuleError("There is no such entry on the call list.");
        return { call: x.id };
      },
    }),
    "robbery.form": def({
      title: "Give a teller a robbery form", who: OFFICE, input: z.strictObject({ teller: text }),
      run: async (c, x) => {
        const s = await checkStaff(c, x.teller);
        if (s.role !== "teller") throw new RuleError("Robbery forms are for tellers.");
        await c.q.query("insert into house_robbery (teller, day, body, made_by) values ($1,$2,$3,$4) on conflict (teller) do update set day = excluded.day, body = excluded.body, made_by = excluded.made_by", [x.teller, c.day, ROBBERY_BODY, c.staff]);
        await finishTask(c, "house", `robbery:${x.teller}`);
        return { teller: x.teller };
      },
    }),
    "course.add": def({
      title: "Add a training course", who: ["manager", "compliance", "operations"],
      input: z.strictObject({ name: text, roles: z.array(z.enum(COURSE_ROLES)).min(1), everyMonths: z.number().int().min(1).max(120) }),
      run: async (c, x) => {
        if (new Set(x.roles).size !== x.roles.length) throw new RuleError("Use each job once.");
        const r = await c.q.query("insert into house_course (name, roles, every_months, made, made_by) values ($1,$2,$3,$4,$5) on conflict (name) do nothing returning id", [x.name, x.roles, x.everyMonths, c.day, c.staff]);
        const row = (r.rows[0] as { id: number } | undefined) ?? await one<{ id: number }>(c.q, "select id from house_course where name = $1", [x.name]);
        if (!row) throw new RuleError("The course was not saved.");
        if (!r.rowCount) throw new RuleError("A course with that name is there already.");
        return { course: row.id };
      },
    }),
    "course.done": def({
      title: "Record a course that a person did", who: ["manager", "compliance", "operations", "admin"],
      input: z.strictObject({ course: z.number().int().positive(), staff: text, on: date.optional(), note: text.optional() }),
      run: async (c, x) => {
        const course = await one<{ id: number }>(c.q, "select id from house_course where id = $1", [x.course]);
        if (!course) throw new RuleError("There is no such course.");
        await checkStaff(c, x.staff);
        const day = x.on ?? c.day;
        if (day > c.day) throw new RuleError("A course cannot be done in the future.");
        await c.q.query("insert into house_training (course, staff, day, made_by, note) values ($1,$2,$3,$4,$5)", [x.course, x.staff, day, c.staff, x.note ?? null]);
        const still = (await trainingStatus(c.q, c.day)).filter((r) => r.staff === x.staff && r.late);
        if (!still.length) await finishTask(c, "house", `training:${x.staff}`);
        return { course: x.course, staff: x.staff, day };
      },
    }),
    "away.add": def({
      title: "Book two weeks away in one block", who: ["manager", "operations", "admin"],
      input: z.strictObject({ staff: text, start: date, end: date }),
      run: async (c, x) => {
        await checkStaff(c, x.staff, true);
        if (x.end !== addDays(x.start, 13)) throw new RuleError("Two weeks away is one block of 14 days. The end is 13 days after the start.");
        if (yearOf(x.start) !== yearOf(x.end)) throw new RuleError("Keep the two weeks in one year.");
        if (await one(c.q, "select 1 from house_away where staff = $1 and year = $2", [x.staff, yearOf(x.start)])) throw new RuleError("This person has two weeks booked this year already.");
        await c.q.query("insert into house_away (staff, year, start_day, end_day, made, made_by) values ($1,$2,$3,$4,$5,$6)", [x.staff, yearOf(x.start), x.start, x.end, c.day, c.staff]);
        await finishTask(c, "house", `away:${x.staff}`);
        return { staff: x.staff, year: yearOf(x.start) };
      },
    }),
    "stafffile.set": def({
      title: "Record a background check date", who: ["manager", "operations", "compliance", "admin"],
      input: z.strictObject({ staff: text, checked: date, result: z.enum(["clear", "needs consent", "waiting"]), note: text.optional() }),
      run: async (c, x) => {
        await checkStaff(c, x.staff);
        if (x.checked > c.day) throw new RuleError("That check date is in the future.");
        if (x.note && /\d{4,}/.test(x.note)) throw new RuleError("Do not keep ID numbers or other private details. Write only that it was checked.");
        await c.q.query("insert into house_file (staff, checked, result, note, day, made_by) values ($1,$2,$3,$4,$5,$6) on conflict (staff) do update set checked = excluded.checked, result = excluded.result, note = excluded.note, day = excluded.day, made_by = excluded.made_by", [x.staff, x.checked, x.result, x.note ?? null, c.day, c.staff]);
        return { staff: x.staff };
      },
    }),
    "supplier.add": def({
      title: "Add a supplier", who: ["manager", "operations", "compliance"],
      input: z.strictObject({ name: text, what: text, risk: z.enum(["low", "medium", "high", "critical"]), contractEnd: date, noticeDays: z.number().int().min(0).max(365), exitPlan: longText }),
      run: async (c, x) => {
        const r = await c.q.query("insert into house_supplier (name, what, risk, contract_end, notice_days, exit_plan, made, made_by) values ($1,$2,$3,$4,$5,$6,$7,$8) on conflict (name) do nothing returning id", [x.name, x.what, x.risk, x.contractEnd, x.noticeDays, x.exitPlan, c.day, c.staff]);
        if (!r.rowCount) throw new RuleError("A supplier with that name is there already.");
        return { supplier: (r.rows[0] as { id: number }).id };
      },
    }),
    "supplier.exit": def({
      title: "Change a supplier's exit plan", who: ["manager", "operations", "compliance"],
      input: z.strictObject({ id: z.number().int().positive(), exitPlan: longText }),
      run: async (c, x) => {
        const r = await c.q.query("update house_supplier set exit_plan = $2 where id = $1", [x.id, x.exitPlan]);
        if (!r.rowCount) throw new RuleError("There is no such supplier.");
        return { supplier: x.id };
      },
    }),
    "supplier.check": def({
      title: "Record the yearly supplier check", who: ["manager", "operations", "compliance"],
      input: z.strictObject({ id: z.number().int().positive() }),
      run: async (c, x) => {
        const r = await c.q.query("update house_supplier set yearly_check = $2, checked_by = $3 where id = $1", [x.id, c.day, c.staff]);
        if (!r.rowCount) throw new RuleError("There is no such supplier.");
        await finishTask(c, "house", `supplier:${x.id}`);
        await finishTask(c, "house", `supplier-notice:${x.id}`);
        return { supplier: x.id };
      },
    }),
    "supplier.soc": def({
      title: "Keep a supplier's safety report (SOC)", who: ["manager", "operations", "compliance"],
      input: z.strictObject({ id: z.number().int().positive(), name: text, type: z.enum(["application/pdf", "image/png", "image/jpeg", "text/plain"]), data: z.string().min(1) }),
      hide: (x) => ({ id: x.id, name: x.name, type: x.type, data: "(hidden)" }),
      run: async (c, x) => {
        const s = await one<{ id: number; contract_end: Day }>(c.q, "select id, contract_end from house_supplier where id = $1", [x.id]);
        if (!s) throw new RuleError("There is no such supplier.");
        const keep = await one<{ years: number | null; months: number | null }>(c.q, "select years, months from house_keep where kind = 'Supplier safety reports (SOC)'");
        const keepMonths = keep ? (keep.years ?? 0) * 12 + (keep.months ?? 0) : 60;
        const startDay = s.contract_end > c.day ? s.contract_end : c.day;
        const keepUntil = keepMonths > 0 ? addMonths(startDay, keepMonths) : null;
        const doc = await addDocument(c, { customer: null, about: `supplier:${s.id}`, name: x.name, type: x.type, data: x.data, keepUntil });
        await c.q.query("update house_supplier set soc_doc = $2, soc_day = $3 where id = $1", [s.id, doc, c.day]);
        return { supplier: s.id, document: doc };
      },
    }),
    "hold.start": def({
      title: "Start a legal hold on records", who: ["manager", "compliance"],
      input: z.strictObject({ why: text, scope: z.enum(["all", "documents", "log"]).default("all") }),
      run: async (c, x) => {
        const id = (await one<{ id: number }>(c.q, "insert into house_hold (why, scope, from_day, made_by) values ($1,$2,$3,$4) returning id", [x.why, x.scope, c.day, c.staff]))!.id;
        return { hold: id };
      },
    }),
    "hold.end": def({
      title: "Lift a legal hold", who: ["manager", "compliance"], input: z.strictObject({ id: z.number().int().positive() }),
      second: () => "Lifting a legal hold needs a second person.",
      run: async (c, x) => {
        const r = await c.q.query("update house_hold set released = $2, released_by = $3 where id = $1 and released is null", [x.id, c.day, c.staff]);
        if (!r.rowCount) throw new RuleError("There is no such hold, or it is lifted already.");
        return { hold: x.id };
      },
    }),
    "records.purge": def({
      title: "Delete papers, letters and old look logs past their date", who: ["manager", "compliance", "admin"],
      input: z.strictObject({}), second: () => "Deleting records needs a second person.",
      run: async (c) => {
        const hold = await one<{ id: number; why: string }>(c.q, "select id, why from house_hold where released is null order by id limit 1");
        if (hold) throw new RuleError(`A legal hold stops deletion: ${hold.why}. Lift the hold first.`);
        // An identity paper of a person who is still a customer stays, whatever day it carries.
        const papers = await many<{ id: number; day: Day }>(c.q, "select id, day from document where keep_until is not null and keep_until < $1 and name <> 'deleted' and not (identity_paper(about, customer) and still_customer(customer) and not form_over(about)) order by id for update", [c.day]);
        if (papers.length) await c.q.query("update document set name = 'deleted', data = '\\x00'::bytea, size = 1 where id = any($1::bigint[])", [papers.map((p) => p.id)]);
        const paperDays = papers.map((p) => p.day).sort();
        // Forms from online banking past their time lose the personal data and the pictures. The row stays, with its kind, day and answer.
        const forms = (await many<{ id: number }>(c.q, "select id from online_apply a where emptied is null and apply_keep(a) < $1 order by id for update", [c.day])).map((f) => f.id);
        if (forms.length) {
          await c.q.query("delete from online_apply_paper where apply = any($1::bigint[])", [forms]);
          await c.q.query(`update online_apply set name = 'deleted', born = null, address = null, phone = null, email = null, tax_secret = null, tax_last4 = null, purpose = null, from_account = null,
            sign_name = 'deleted', sign_text = 'deleted', sign_text_en = null, note = null, ticket_hash = null, from_hash = null, emptied = $2,
            state = case when state in ('sent','more','identity') then 'declined' else state end where id = any($1::bigint[])`, [forms, c.day]);
          for (const f of forms) await finishTask(c, "online", `apply-${f}`);
          // Finished tasks are kept, so their words lose the name too.
          await c.q.query(`update task set text = case when about = 'apply-' || f then 'Look at online application ' || f when about = 'apply-' || f || '-open' then 'Open the account of online application ' || f || ' when the first money comes in'
              else 'Check who this person is (online application ' || f || ')' end from unnest($1::bigint[]) f where about in ('apply-' || f, 'apply-' || f || '-open') or (about like 'id-%' and text like '%(online application ' || f || ')')`, [forms]);
        }
        // A missing or empty keep rule deletes nothing. The log time is the real clock, and only look lines go.
        const keep = await one<{ years: number | null; months: number | null }>(c.q, "select years, months from house_keep where kind = 'Look log'");
        const years = keep?.years ?? 0, months = keep?.months ?? 0;
        let logs = { n: 0, from_day: null as Day | null, to_day: null as Day | null };
        if (years > 0 || months > 0) {
          logs = (await one<{ n: number; from_day: Day | null; to_day: Day | null }>(c.q,
            "select n, from_day, to_day from purge_looks(make_interval(years => $1::int, months => $2::int))",
            [years, months]))!;
        }
        // A letter that went out keeps its row, with its kind and dates, and loses its words. A letter that still waits stays.
        // Money is never in these rows: the books are not touched.
        const letters = await many<{ id: number; kind: string; customer: string | null; day: Day; sent: Day; keep_until: Day }>(c.q,
          "select id, kind, customer, day, sent, keep_until from letter where sent is not null and keep_until < $1 and title <> 'deleted' and letter_due(about, customer, kind, keep_until) < $1 order by id for update", [c.day]);
        // Stored files and reports past their day are emptied. The row stays.
        let files = 0;
        for (const [table, empty, still] of STORED) files += (await c.q.query(`update ${table} set ${empty} where keep_until < $1 and ${still}`, [c.day])).rowCount ?? 0;
        const purge = (await one<{ id: number }>(c.q, "insert into house_purge (day, papers, paper_from, paper_to, logs, log_from, log_to, made_by, letters, forms, files) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) returning id",
          [c.day, papers.length, paperDays[0] ?? null, paperDays.at(-1) ?? null, logs.n, logs.from_day, logs.to_day, c.staff, letters.length, forms.length, files]))!.id;
        for (const l of letters) await c.q.query("insert into house_purge_letter (purge, letter, kind, customer, day, sent, keep_until) values ($1,$2,$3,$4,$5,$6,$7)", [purge, l.id, l.kind, l.customer, l.day, l.sent, l.keep_until]);
        const gone = letters.map((l) => l.id);
        if (gone.length) {
          await c.q.query("update letter set title = 'deleted', body = 'deleted' where id = any($1::bigint[])", [gone]);
          await c.q.query("update letter_info set en_title = null, en_body = null where letter = any($1::bigint[])", [gone]);
          await c.q.query("delete from letter_proof where letter = any($1::bigint[])", [gone]);
          // The command that wrote a letter holds the same words. Who, when and which kind stay.
          await c.q.query(`update command set input = input || '{"title": "deleted", "text": "deleted"}' where type = 'letter.write' and status = 'done' and (result->>'letter')::bigint = any($1::bigint[])`, [gone]);
        }
        return { papers: papers.length, letters: letters.length, logs: logs.n, forms: forms.length, files };
      },
    }),
    "concern.answer": def({
      title: "Answer a report from the code word", who: ["auditor", "board"],
      input: z.strictObject({ id: z.number().int().positive(), reply: longText }),
      hide: (x) => ({ id: x.id, reply: "(hidden)" }),
      run: async (c, x) => {
        const r = await c.q.query("update house_concern set reply = $2, answered = $3 where id = $1 and reply is null", [x.id, x.reply, c.day]);
        if (!r.rowCount) throw new RuleError("There is no such report, or it has an answer already.");
        return { concern: x.id };
      },
    }),
    "sign.check": def({
      title: "Check an insurance sign at a window", who: ["teller", "lender", "manager", "operations"],
      input: z.strictObject({ place: text, name: text, ok: z.boolean(), note: text.optional() }),
      run: async (c, x) => {
        const row = await one<{ id: number }>(c.q, "insert into house_window (place, name, checked, ok, note, by_staff) values ($1,$2,$3,$4,$5,$6) on conflict (place, name) do update set checked = excluded.checked, ok = excluded.ok, note = excluded.note, by_staff = excluded.by_staff returning id", [x.place, x.name, c.day, x.ok, x.note ?? null, c.staff]);
        const about = `window:${x.place}:${x.name}`;
        if (x.ok) await finishTask(c, "house", about);
        else await addTask(c, { area: "house", text: `Fix the insurance sign at ${x.place}, ${x.name}`, due: c.day, who: "manager", page: "building", about });
        return { window: row!.id };
      },
    }),
    "safety.set": def({
      title: "Change a safety watch setting", who: ["admin", "compliance"],
      input: z.strictObject({ key: z.enum(["look_threshold", "refused_threshold", "night_start", "night_end", "backup_hours"]), value: z.string().regex(/^\d{1,4}$/, "Write a whole number.") }),
      run: async (c, x) => {
        const n = Number(x.value), hour = x.key === "night_start" || x.key === "night_end";
        if (hour ? n > 23 : n < 1 || n > 10_000) throw new RuleError(hour ? "An hour is from 0 to 23." : "Write a number from 1 to 10000.");
        const r = await c.q.query("update house_set set value = $2 where key = $1", [x.key, x.value]);
        if (!r.rowCount) throw new RuleError("There is no such setting.");
        return { key: x.key, value: x.value };
      },
    }),
    "update.add": def({
      title: "Add a line to the update log", who: ["admin"],
      input: z.strictObject({ version: text, what: longText }),
      run: async (c, x) => {
        const id = (await one<{ id: number }>(c.q, "insert into house_update (day, version, what, made_by) values ($1,$2,$3,$4) returning id", [c.day, x.version, x.what, c.staff]))!.id;
        return { update: id };
      },
    }),
    "house.outside.add": def({
      title: "Record an outside security test", who: ["admin", "compliance"],
      input: z.strictObject({ who: text, what: longText, result: text }),
      run: async (c, x) => {
        const id = (await one<{ id: number }>(c.q, "insert into house_outside (day, who, what, result, made_by) values ($1,$2,$3,$4,$5) returning id", [c.day, x.who, x.what, x.result, c.staff]))!.id;
        return { outside: id };
      },
    }),
    "incident.open": def({
      title: "Open a computer incident", who: ["teller", "lender", "manager", "operations", "compliance", "admin"],
      input: z.strictObject({ what: longText }),
      run: async (c, x) => {
        const id = (await one<{ id: number }>(c.q, "insert into house_incident (what, found_by) values ($1,$2) returning id", [x.what, c.staff]))!.id;
        return { incident: id };
      },
    }),
    "incident.decide": def({
      title: "Decide if a computer incident must be reported", who: ["manager", "compliance", "admin"],
      input: z.strictObject({ incident: z.number().int().positive(), decision: z.enum(["report", "not reportable"]), why: text }),
      run: async (c, x) => {
        const row = await one<{ decision: string | null }>(c.q, "select decision from house_incident where id = $1 for update", [x.incident]);
        if (!row) throw new RuleError("There is no such incident.");
        if (row.decision) throw new RuleError("This incident has a decision already.");
        await c.q.query("update house_incident set decision = $2, decision_why = $3, decided_by = $4, decided_at = now() where id = $1", [x.incident, x.decision, x.why, c.staff]);
        if (x.decision === "not reportable") await finishTask(c, "house", `incident:${x.incident}`);
        return { incident: x.incident, decision: x.decision };
      },
    }),
    "incident.tell": def({
      title: "Tell the regulator about a computer incident", who: ["manager", "compliance", "admin"],
      input: z.strictObject({ incident: z.number().int().positive(), toldTo: text, how: z.enum(["email", "phone", "other"]), notice: longText }),
      run: async (c, x) => {
        const row = await one<{ decision: string | null; told_at: Date | null; closed_at: Date | null }>(c.q, "select decision, told_at, closed_at from house_incident where id = $1 for update", [x.incident]);
        if (!row) throw new RuleError("There is no such incident.");
        if (row.decision !== "report") throw new RuleError("Decide first that this incident must be reported.");
        if (row.told_at) throw new RuleError("The regulator was told already. A second notice does not change the first.");
        if (row.closed_at) throw new RuleError("This incident is closed already.");
        await c.q.query("update house_incident set told_to = $2, told_how = $3, notice = $4, told_at = now() where id = $1", [x.incident, x.toldTo, x.how, x.notice]);
        await finishTask(c, "house", `incident:${x.incident}`);
        return { incident: x.incident };
      },
    }),
    "incident.close": def({
      title: "Close a computer incident", who: ["manager", "compliance", "admin"],
      input: z.strictObject({ incident: z.number().int().positive(), note: text.optional() }),
      run: async (c, x) => {
        const row = await one<{ decision: string | null; told_at: Date | null; closed_at: Date | null }>(c.q, "select decision, told_at, closed_at from house_incident where id = $1 for update", [x.incident]);
        if (!row) throw new RuleError("There is no such incident, or it is closed already.");
        if (row.closed_at) throw new RuleError("There is no such incident, or it is closed already.");
        if (!row.decision) throw new RuleError("Decide first if this incident must be reported.");
        if (row.decision === "report" && !row.told_at) throw new RuleError("Tell the regulator first. A reportable incident cannot be closed before the notice.");
        await c.q.query("update house_incident set closed_at = now(), close_note = $2 where id = $1 and closed_at is null", [x.incident, x.note ?? null]);
        await finishTask(c, "house", `incident:${x.incident}`);
        return { incident: x.incident };
      },
    }),
  },
  reads: (t) => {
    t.read("house/building", "all", async (b) => {
      const day = await t.today(b), year = yearOf(day);
      const places = await many<{ name: string }>(b.pool, "select name from house_place order by name");
      const staff = await many<{ id: string; name: string; role: string }>(b.pool, "select id, name, role from staff where active and role <> 'system' order by id");
      const checks = await many<{ place: string; kind: string; step: string; by_staff: string; by_name: string; at_time: string }>(b.pool, "select c.place, c.kind, c.step, c.by_staff, s.name by_name, c.at_time from house_check c join staff s on s.id = c.by_staff where c.day = $1 order by c.place, c.kind, c.id", [day]);
      const tests = await many<{ id: number; day: Day; place: string; kind: string; ok: boolean; note: string | null; by_staff: string; by_name: string }>(b.pool, "select x.id, x.day, x.place, x.kind, x.ok, x.note, x.by_staff, s.name by_name from house_test x join staff s on s.id = x.by_staff order by x.day desc, x.id desc limit 20");
      const codes = await many(b.pool, "select h.id, h.day, h.kind, h.name, h.why, s.name by_name, w.name second_name from house_code h join staff s on s.id = h.by_staff left join staff w on w.id = h.second order by h.id desc limit 50");
      const keys = await many<{ id: number; kind: string; name: string; holder: string; holder_name: string; given: Day; returned: Day | null; holder_active: boolean }>(b.pool, "select k.id, k.kind, k.name, k.holder, s.name holder_name, k.given, k.returned, s.active holder_active from house_key k join staff s on s.id = k.holder order by (k.returned is not null), k.id desc limit 100");
      const visits = await many<{ id: number; day: Day; place: string; name: string; company: string | null; what: string; in_time: string; out_time: string | null; by_name: string }>(b.pool, "select v.id, v.day, v.place, v.name, v.company, v.what, v.in_time, v.out_time, s.name by_name from house_visit v join staff s on s.id = v.by_staff order by v.day desc, v.id desc limit 50");
      const shred = await many<{ id: number; day: Day; what: string; by_name: string; with_name: string; at_time: string }>(b.pool, "select x.id, x.day, x.what, a.name by_name, w.name with_name, x.at_time from house_shred x join staff a on a.id = x.by_staff join staff w on w.id = x.with_staff order by x.day desc, x.id desc limit 50");
      const desk = await many<{ id: number; day: Day; place: string; ok: boolean; note: string | null; by_name: string }>(b.pool, "select x.id, x.day, x.place, x.ok, x.note, s.name by_name from house_desk x join staff s on s.id = x.by_staff order by x.day desc, x.id desc limit 20");
      const planRows = await many<{ name: string; title: string; body: string; version: number; day: Day; made_by: string }>(b.pool, "select distinct on (name) name, title, body, version, day, made_by from house_plan order by name, version desc");
      const yes = await many<{ name: string; version: number; by_staff: string; by_name: string; day: Day }>(b.pool, "select y.name, y.version, y.by_staff, s.name by_name, y.day from house_plan_yes y join staff s on s.id = y.by_staff where y.year = $1", [year]);
      const drills = await many<{ id: number; day: Day; kind: string; people: string; note: string | null; by_name: string }>(b.pool, "select x.id, x.day, x.kind, x.people, x.note, s.name by_name from house_drill x join staff s on s.id = x.by_staff order by x.day desc, x.id desc limit 20");
      const calls = await many<{ id: number; name: string; what: string; phone: string; position: number }>(b.pool, "select id, name, what, phone, position from house_call order by position, id");
      const robbery = await many<{ teller: string; teller_name: string; day: Day; body: string }>(b.pool, "select r.teller, s.name teller_name, r.day, r.body from house_robbery r join staff s on s.id = r.teller order by r.teller");
      const tellers = await many<{ id: string; name: string; form: boolean }>(b.pool, "select s.id, s.name, exists (select 1 from house_robbery r where r.teller = s.id) form from staff s where s.role = 'teller' and s.active order by s.id");
      const windows = await many<{ id: number; place: string; name: string; checked: Day; ok: boolean; note: string | null; by_name: string }>(b.pool, "select w.id, w.place, w.name, w.checked, w.ok, w.note, s.name by_name from house_window w join staff s on s.id = w.by_staff order by w.place, w.name");
      const confirms = await many<{ place: string; kind: string; by_name: string }>(b.pool, "select c.place, c.kind, s.name by_name from house_confirm c join staff s on s.id = c.by_staff where c.day = $1", [day]);
      return { day, steps: STEPS, testKinds: TEST_KINDS, places, staff, checks, confirms, tests, keys, codes, visits, shred, desk, plans: planRows.map((p) => ({ ...p, yes: yes.find((y) => y.name === p.name) ?? null })), drills, calls, robbery, tellers, windows };
    });
    t.read("house/training", "all", async (b, w) => {
      const day = await t.today(b), year = yearOf(day);
      const courses = await many<CourseRow & { made: Day }>(b.pool, "select id, name, roles, every_months, made from house_course order by id");
      const staff = await many<{ id: string; name: string; role: string; active: boolean }>(b.pool, "select id, name, role, active from staff where role <> 'system' order by id");
      const training = await trainingStatus(b.pool, day);
      const away = await many<{ id: number; staff: string; staff_name: string; year: number; start_day: Day; end_day: Day; made_by: string }>(b.pool, "select a.id, a.staff, s.name staff_name, a.year, a.start_day, a.end_day, a.made_by from house_away a join staff s on s.id = a.staff order by a.start_day desc");
      const awayMissing = staff.filter((s) => s.active && AWAY_ROLES.includes(s.role) && !away.some((a) => a.staff === s.id && a.year === year));
      const files = STAFFFILE.includes(w.role) ? await many<{ staff: string; staff_name: string; checked: Day; result: string; note: string | null; day: Day; made_by: string }>(b.pool, "select f.staff, s.name staff_name, f.checked, f.result, f.note, f.day, f.made_by from house_file f join staff s on s.id = f.staff order by f.staff") : [];
      return { day, year, courses, staff, training, away, awayMissing, files };
    });
    t.read("house/suppliers", "all", async (b) => {
      const day = await t.today(b);
      const rows = await many<{ id: number; name: string; what: string; risk: string; contract_end: Day; notice_days: number; exit_plan: string; yearly_check: Day | null; checked_by: string | null; soc_doc: number | null; soc_day: Day | null; doc_name: string | null; doc_type: string | null; doc_size: number | null; doc_day: Day | null; doc_sha: string | null; doc_keep: Day | null; doc_deleted: boolean | null }>(b.pool, "select s.*, d.name doc_name, d.type doc_type, d.size doc_size, d.day doc_day, d.sha256 doc_sha, d.keep_until doc_keep, (d.name = 'deleted') doc_deleted from house_supplier s left join document d on d.id = s.soc_doc order by s.id");
      return { day, suppliers: rows.map((s) => ({ ...s, noticeBy: addDays(s.contract_end, -s.notice_days), checkDue: s.yearly_check ? addDays(s.yearly_check, 365) : day, socDeleted: !!s.doc_deleted })) };
    });
    t.read("house/records", ["manager", "compliance", "auditor", "admin", "board"], async (b, w) => {
      const day = await t.today(b);
      const keep = await many<{ kind: string; years: number | null; months: number | null; from_event: string; source: string; url: string }>(b.pool, "select kind, years, months, from_event, source, url from house_keep order by kind");
      const holds = await many<{ id: number; why: string; scope: string; from_day: Day; released: Day | null; made_by: string; made_by_name: string }>(b.pool, "select h.id, h.why, h.scope, h.from_day, h.released, h.made_by, s.name made_by_name from house_hold h join staff s on s.id = h.made_by order by h.id desc");
      const purges = await many<{ id: number; day: Day; papers: number; paper_from: Day | null; paper_to: Day | null; logs: number; log_from: Day | null; log_to: Day | null; made_by: string; made_by_name: string; letters: number; forms: number; files: number }>(b.pool, "select p.id, p.day, p.papers, p.letters, p.forms, p.files, p.paper_from, p.paper_to, p.logs, p.log_from, p.log_to, p.made_by, s.name made_by_name from house_purge p join staff s on s.id = p.made_by order by p.id desc limit 50");
      const docs = await many<{ id: number; customer: string | null; about: string | null; name: string; day: Day; type: string; size: number; sha256: string; keep_until: Day | null; made_by: string | null; deleted: boolean }>(b.pool, "select id, customer, about, name, day, type, size, sha256, keep_until, made_by, (name = 'deleted') deleted from document order by id desc limit 200");
      const documents = NAMED.includes(w.role) ? docs : docs.map((d) => ({ ...d, customer: null, about: null, name: d.deleted ? "deleted" : "a paper" }));
      const counts = await one<{ entries: number; lines: number; days: number }>(b.pool, "select (select count(*) from entry)::int entries, (select count(*) from line)::int lines, (select count(*) from day_balance)::int days");
      const lines = await many<{ purge: number; letter: number; kind: string; customer: string | null; day: Day; sent: Day; keep_until: Day }>(b.pool, "select purge, letter, kind, customer, day, sent, keep_until from house_purge_letter order by purge desc, letter desc limit 200");
      const deleted = NAMED.includes(w.role) ? lines : lines.map((l) => ({ ...l, customer: null }));
      return { day, keep, holds, purges, documents, counts, deleted };
    });
    t.read("house/safety", ["manager", "compliance", "auditor", "admin", "board"], async (b) => {
      const day = await t.today(b);
      const sets = await many<{ key: string; value: string; what: string }>(b.pool, "select key, value, what from house_set order by key");
      const val = (k: string, d: number): number => Number(sets.find((s) => s.key === k)?.value ?? d);
      const lookThreshold = val("look_threshold", 20), refusedThreshold = val("refused_threshold", 5), nightStart = val("night_start", 22), nightEnd = val("night_end", 6);
      const failed = await many<{ id: number; at: string; staff: string | null; who: string }>(b.pool, "select l.id, l.at, l.staff, coalesce(s.name, '(unknown name)') who from log l left join staff s on s.id = l.staff where l.what = 'sign-in failed' and l.at > now() - interval '7 days' order by l.at desc limit 50");
      const failedBy = await many<{ staff: string | null; who: string; n: number; last: string }>(b.pool, "select l.staff, coalesce(s.name, '(unknown name)') who, count(*)::int n, max(l.at) last from log l left join staff s on s.id = l.staff where l.what = 'sign-in failed' and l.at > now() - interval '7 days' group by l.staff, s.name order by n desc limit 20");
      const locks = await many<{ id: string; name: string; failed: number; locked_until: string | null }>(b.pool, "select id, name, failed, locked_until from staff where role <> 'system' and (locked_until > now() or failed >= 4) order by id");
      const strange = await many<{ at: string; staff: string | null; who: string | null; hour: number }>(b.pool, "select l.at, l.staff, s.name who, extract(hour from l.at at time zone 'America/Denver')::int as \"hour\" from log l left join staff s on s.id = l.staff where l.what in ('signed in','signed in to the demo') and l.at > now() - interval '30 days' and (case when $1::int <= $2::int then extract(hour from l.at at time zone 'America/Denver')::int >= $1::int and extract(hour from l.at at time zone 'America/Denver')::int < $2::int else extract(hour from l.at at time zone 'America/Denver')::int >= $1::int or extract(hour from l.at at time zone 'America/Denver')::int < $2::int end) order by l.at desc limit 30", [nightStart, nightEnd]);
      const looks = await many<{ staff: string | null; who: string; n: number; last: string }>(b.pool, "select l.staff, coalesce(s.name, '(unknown)') who, count(*)::int n, max(l.at) last from log l left join staff s on s.id = l.staff where l.what in ('looked at a customer','looked at an account','looked at a loan') and l.at > now() - interval '24 hours' group by l.staff, s.name having count(*) >= $1 order by n desc", [lookThreshold]);
      const refused = await many<{ made_by: string; who: string; n: number; last: string }>(b.pool, "select c.made_by, coalesce(s.name, c.made_by) who, count(*)::int n, max(c.made_at) last from command c left join staff s on s.id = c.made_by where c.status = 'refused' and c.made_at > now() - interval '7 days' group by c.made_by, s.name having count(*) >= $1 order by n desc", [refusedThreshold]);
      const copies = await many<{ made_by: string; who: string; decided_by: string | null; decider: string | null; made_at: string; decided_at: string | null; why: string | null }>(b.pool, "select c.made_by, coalesce(s.name, c.made_by) who, c.decided_by, d.name decider, c.made_at, c.decided_at, c.input->>'why' why from command c left join staff s on s.id = c.made_by left join staff d on d.id = c.decided_by where c.type = 'export.make' and c.status = 'done' order by c.made_at desc limit 20");
      const updates = await many<{ id: number; day: Day; version: string; what: string; made_by: string; made_by_name: string }>(b.pool, "select u.id, u.day, u.version, u.what, u.made_by, s.name made_by_name from house_update u join staff s on s.id = u.made_by order by u.day desc, u.id desc limit 50");
      const outside = await many<{ id: number; day: Day; who: string; what: string; result: string; made_by: string; made_by_name: string }>(b.pool, "select o.id, o.day, o.who, o.what, o.result, o.made_by, s.name made_by_name from house_outside o join staff s on s.id = o.made_by order by o.day desc, o.id desc limit 50");
      const hours = incidentHours(b.cfg.kind);
      const incidents = await many<{ id: number; what: string; found_at: string; found_by: string; found_by_name: string; decision: string | null; decision_why: string | null; decided_by: string | null; decided_by_name: string | null; decided_at: string | null; told_to: string | null; told_how: string | null; notice: string | null; told_at: string | null; closed_at: string | null; close_note: string | null; elapsed_hours: number | null; late: boolean }>(b.pool, `select i.id, i.what, i.found_at, i.found_by, fs.name found_by_name, i.decision, i.decision_why, i.decided_by, ds.name decided_by_name, i.decided_at, i.told_to, i.told_how, i.notice, i.told_at, i.closed_at, i.close_note,
        case when i.decision = 'report' and i.decided_at is not null then floor(extract(epoch from (coalesce(i.told_at, now()) - i.decided_at)) / 3600)::int end elapsed_hours,
        case when i.decision = 'report' and i.decided_at is not null then (coalesce(i.told_at, now()) - i.decided_at) > ($1 * interval '1 hour') else false end late
        from house_incident i join staff fs on fs.id = i.found_by left join staff ds on ds.id = i.decided_by order by i.id desc limit 50`, [hours]);
      const backups = await backupState(b.pool);
      return { day, backups, settings: sets, thresholds: { look: lookThreshold, refused: refusedThreshold, nightStart, nightEnd }, failed, failedBy, locks, strange, looks, refused, copies, parts: parts(), updates, outside, incidents, incidentHours: hours, incidentCite: hours === 72 ? "12 CFR 748.1(c) for credit unions: 72 hours" : "12 CFR 53.3 and 12 CFR 304.23 for banks: 36 hours" };
    });
    t.read("house/concerns", ["auditor", "board"], async (b, _w, { query }) => {
      const rows = await many<{ id: number; what: string; about: string | null; made_day: Day; reply: string | null; answered: Day | null }>(b.pool, "select id, what, about, made_day, reply, answered from house_concern order by id desc limit 50 offset $1", [t.skip(query["skip"])]);
      const total = (await one<{ n: number }>(b.pool, "select count(*)::int n from house_concern"))!.n;
      return { rows, total };
    });
  },
  // The report route takes no sign-in name and writes no log line, so nobody can learn who sent it.
  routes: (app, banks) => {
    app.post("/api/:bank/speak-up", async (r) => {
      const b = banks.get((r.params as { bank: string }).bank);
      if (!b) throw new BadRequest("There is no such bank.", 404);
      if (!countTry(postTries, b.id, POST_LIMIT)) throw new BadRequest("Too many reports in a short time. Wait a minute.", 429);
      const x = z.strictObject({ what: longText, about: text.optional() }).safeParse(r.body);
      if (!x.success) throw new BadRequest(x.error.issues.map((i) => i.message).join(" "));
      const day = (await one<{ day: Day }>(b.pool, "select day from bank_day"))!.day;
      for (let i = 0; i < 8; i++) {
        const code = makeCode();
        const row = await one<{ id: number }>(b.pool, "insert into house_concern (code_hash, what, about, made_day) values ($1,$2,$3,$4) on conflict (code_hash) do nothing returning id", [sha256(code), x.data.what, x.data.about ?? null, day]);
        if (row) return { code };
      }
      throw new BadRequest("The code word did not save. Try again.", 500);
    });
    app.get("/api/:bank/speak-up/:code", async (r) => {
      const b = banks.get((r.params as { bank: string }).bank);
      if (!b) throw new BadRequest("There is no such bank.", 404);
      if (!wrongAllowed(b.id)) throw new BadRequest("Too many wrong code words. Wait a minute.", 429);
      const row = await one<{ what: string; about: string | null; made_day: Day; reply: string | null; answered: Day | null }>(b.pool, "select what, about, made_day, reply, answered from house_concern where code_hash = $1", [sha256(normCode((r.params as { code: string }).code))]);
      if (!row) { addWrong(b.id); throw new BadRequest("There is no report with that code word.", 404); }
      return { what: row.what, about: row.about, made_day: row.made_day, answered: row.reply !== null, reply: row.reply, answered_day: row.answered };
    });
  },
  night: async (c, n) => {
    const places = await many<{ name: string }>(c.q, "select name from house_place order by name"), year = yearOf(c.day);
    for (const { name: place } of places) {
      if (n.businessDay) for (const kind of ["open", "close"] as const) {
        const done = await one<{ n: number }>(c.q, "select count(distinct step)::int n from house_check where day = $1 and place = $2 and kind = $3", [c.day, place, kind]);
        const full = (done?.n ?? 0) === STEPS.length;
        const names = async (table: "house_check" | "house_confirm"): Promise<string[]> => (await many<{ by_staff: string }>(c.q, `select distinct by_staff from ${table} where day = $1 and place = $2 and kind = $3`, [c.day, place, kind])).map((r) => r.by_staff);
        if (full && listSeen(await names("house_check"), await names("house_confirm"))) continue;
        await addTask(c, { area: "house", text: `${full ? "A second person must confirm" : "Finish"} the ${kind} checklist for ${place} on ${c.day}`, due: c.day, who: "manager", page: "building", about: `check:${place}:${c.day}:${kind}` });
      }
      for (const kind of TEST_KINDS) {
        const last = await one<{ day: Day }>(c.q, "select day from house_test where place = $1 and kind = $2 and ok order by day desc limit 1", [place, kind]);
        if (!last || last.day <= addDays(c.day, -30)) await addTask(c, { area: "house", text: `Do the monthly ${kind === "vault_light" ? "vault light" : kind} test for ${place}`, due: c.day, who: "manager", page: "building", about: `test:${place}:${kind}` });
      }
    }
    for (const h of await many<{ holder: string; name: string }>(c.q, "select distinct k.holder, s.name from house_key k join staff s on s.id = k.holder where k.returned is null and not s.active")) await addTask(c, { area: "house", text: `Take back keys and change codes: ${h.name} no longer works here`, due: c.day, who: "manager", page: "building", about: `keys:${h.holder}` });
    // A person who left knew a code if they were given it, or saw it changed, and it has not changed since.
    for (const k of await many<{ holder: string; who: string; name: string }>(c.q, `select distinct s.id holder, s.name who, k.name from staff s join (
        select holder, name, returned until from house_key where kind = 'code'
        union all select h.by_staff, h.name, null from house_code h where not exists (select 1 from house_code n where lower(n.name) = lower(h.name) and n.id > h.id)
        union all select h.second, h.name, null from house_code h where h.second is not null and not exists (select 1 from house_code n where lower(n.name) = lower(h.name) and n.id > h.id)
      ) k on k.holder = s.id
      where s.off is not null and not exists (select 1 from house_code n where lower(n.name) = lower(k.name) and n.day >= coalesce(k.until, s.off))
      order by s.id, k.name`)) await addTask(c, { area: "house", text: `Change the code for ${k.name}: ${k.who} knew it and no longer works here`, due: c.day, who: "manager", page: "building", about: `code:${k.holder}:${k.name.toLowerCase()}` });
    await watchSignals(c);
    // Papers and letters whose keep time starts at an event get their day after the event.
    // An online form that became a loan gets its day when the loan ends or is refused.
    await c.q.query("update online_apply set state = state where emptied is null");
    // A person who came back: the day that was set when they left no longer counts.
    await c.q.query("update document set keep_until = null, keep_auto = false where keep_auto and identity_paper(about, customer) and still_customer(customer) and not form_over(about)");
    await c.q.query("update document set keep_auto = true, keep_until = keep_date(about, customer, null, day) where keep_until is null and keep_date(about, customer, null, day) is not null");
    await c.q.query("update letter set keep_until = keep_date(about, customer, kind, day) where keep_until is null and keep_date(about, customer, kind, day) is not null");
    for (const v of await many<{ id: number; name: string }>(c.q, "select id, name from house_visit where out_time is null and day <= $1", [c.day])) await addTask(c, { area: "house", text: `Visitor ${v.name} has no out time`, due: c.day, who: "manager", page: "building", about: `visit:${v.id}` });
    const desk = await one<{ day: Day }>(c.q, "select day from house_desk where ok order by day desc limit 1");
    if (places.length && (!desk || desk.day <= addDays(c.day, -7))) await addTask(c, { area: "house", text: "Do the weekly desk check", due: c.day, who: "manager", page: "building", about: "desk" });
    const plans = await many<{ name: string; version: number }>(c.q, "select distinct on (name) name, version from house_plan order by name, version desc");
    for (const p of plans) if (!(await one(c.q, "select 1 from house_plan_yes where name = $1 and year = $2 and version = $3", [p.name, year, p.version]))) await addTask(c, { area: "house", text: `Confirm the safety plan "${p.name}" for ${year}`, due: `${year}-12-31`, who: "manager", page: "building", about: `plan:${p.name}` });
    if (!plans.some((p) => p.name === "no-computers")) await addTask(c, { area: "house", text: "Write the plan for a day without computers", due: c.day, who: "manager", page: "building", about: "plan:no-computers" });
    if (places.length) for (const tl of await many<{ id: string; name: string }>(c.q, "select s.id, s.name from staff s where s.role = 'teller' and s.active and not exists (select 1 from house_robbery r where r.teller = s.id)")) await addTask(c, { area: "house", text: `Give ${tl.name} a robbery form`, due: c.day, who: "manager", page: "building", about: `robbery:${tl.id}` });
    const late = new Map<string, string>();
    for (const r of await trainingStatus(c.q, c.day)) if (r.late) late.set(r.staff, r.staffName);
    for (const [id, name] of late) await addTask(c, { area: "house", text: `Training is late for ${name}`, due: c.day, who: "manager", page: "training", about: `training:${id}` });
    for (const s of await many<{ id: string; name: string }>(c.q, "select id, name from staff where active and role = any($1::text[]) order by id", [AWAY_ROLES])) if (!(await one(c.q, "select 1 from house_away where staff = $1 and year = $2", [s.id, year]))) await addTask(c, { area: "house", text: `Book two weeks away for ${s.name}`, due: `${year}-12-31`, who: "manager", page: "training", about: `away:${s.id}` });
    for (const s of await many<{ id: number; name: string; yearly_check: Day | null; contract_end: Day; notice_days: number }>(c.q, "select id, name, yearly_check, contract_end, notice_days from house_supplier order by id")) {
      if (!s.yearly_check || s.yearly_check <= addDays(c.day, -365)) await addTask(c, { area: "house", text: `Do the yearly check for ${s.name}`, due: s.yearly_check ? addDays(s.yearly_check, 365) : c.day, who: "operations", page: "suppliers", about: `supplier:${s.id}` });
      const noticeBy = addDays(s.contract_end, -s.notice_days);
      if (noticeBy <= addDays(c.day, 30)) await addTask(c, { area: "house", text: `Give notice to ${s.name} or renew by ${noticeBy}`, due: noticeBy, who: "operations", page: "suppliers", about: `supplier-notice:${s.id}` });
    }
    for (const i of await many<{ id: number }>(c.q, "select id from house_incident where decision = 'report' and told_at is null and closed_at is null order by id")) await addTask(c, { area: "house", text: `Tell the regulator about computer incident ${i.id}`, due: c.day, who: "manager", page: "safety", about: `incident:${i.id}` });
  },
  practice: {
    start: async (k) => {
      const day = k.day, hasBranch = k.b.cfg.kind !== "city";
      const res = async <T>(who: string, type: string, input: object): Promise<T> => (await k.act(who, type, input)) as unknown as T;
      const demo = await many<{ id: string; role: string }>(k.b.pool, "select id, role from staff where id like 'demo-%' order by id");
      const c1 = (await res<{ course: number }>("demo-operations", "course.add", { name: "Robbery and security", roles: ["teller", "lender", "manager", "operations"], everyMonths: 12 })).course;
      const c2 = (await res<{ course: number }>("demo-operations", "course.add", { name: "Bank Secrecy Act", roles: ["teller", "lender", "manager", "operations", "compliance", "admin"], everyMonths: 12 })).course;
      const c3 = (await res<{ course: number }>("demo-operations", "course.add", { name: "Clean desk and privacy", roles: ["teller", "lender", "manager", "operations", "compliance"], everyMonths: 24 })).course;
      const courses: [number, string[]][] = [[c1, ["teller", "lender", "manager", "operations"]], [c2, ["teller", "lender", "manager", "operations", "compliance", "admin"]], [c3, ["teller", "lender", "manager", "operations", "compliance"]]];
      for (const s of demo) for (const [course, roles] of courses) if (roles.includes(s.role)) {
        const old = s.id === "demo-lender" && course === c1;
        await k.act("demo-operations", "course.done", { course, staff: s.id, ...(old ? { on: addMonths(day, -14) } : {}) });
      }
      let i = 0;
      for (const s of demo) if (AWAY_ROLES.includes(s.role) && s.id !== "demo-lender") { const start = addDays(day, 5 + i * 4); await k.act("demo-operations", "away.add", { staff: s.id, start, end: addDays(start, 13) }); i++; }
      for (const [j, s] of demo.entries()) await k.act("demo-operations", "stafffile.set", { staff: s.id, checked: addDays(day, -(60 + j * 17)), result: s.id === "demo-lender" ? "waiting" : "clear", note: "Checked through the state record service." });
      const suppliers: { name: string; what: string; risk: string; end: Day; notice: number; exit: string; soc: boolean }[] = [
        { name: "Prairie Cloud Hosting", what: "Runs our computer servers", risk: "critical", end: "2027-12-31", notice: 90, exit: "Take a full copy every day. Move to another host in 30 days with the copy.", soc: true },
        { name: "Alder Check Printing", what: "Prints checks for customers", risk: "medium", end: "2027-06-30", notice: 60, exit: "Move the check files to another printer. Tell customers about the new check.", soc: true },
        { name: "Front Range Alarm Company", what: "Watches the alarm at the bank at night", risk: "high", end: "2028-03-31", notice: 30, exit: "Use the alarm panel on site and a second alarm company.", soc: true },
        { name: "Vista Verde Shredding", what: "Takes away papers to shred", risk: "medium", end: "2027-09-30", notice: 30, exit: "Rent a shredder and keep it here until a new company starts.", soc: false },
        { name: "Main Street Cleaning", what: "Cleans the office after hours", risk: "low", end: "2027-01-31", notice: 14, exit: "Use staff or a new cleaner. Change the door codes.", soc: false },
      ];
      for (const s of suppliers) {
        const id = (await res<{ supplier: number }>("demo-operations", "supplier.add", { name: s.name, what: s.what, risk: s.risk, contractEnd: s.end, noticeDays: s.notice, exitPlan: s.exit })).supplier;
        await k.act("demo-operations", "supplier.check", { id });
        if (s.soc) await k.act("demo-operations", "supplier.soc", { id, name: "soc-report.txt", type: "text/plain", data: Buffer.from(`Pretend safety report (SOC) for ${s.name}. No real company, no real data.`).toString("base64") });
      }
      const inc = (await res<{ incident: number }>("demo-teller", "incident.open", { what: "A phishing email reached the loan mailbox. It was deleted. No one clicked the link." })).incident;
      await k.act("demo-compliance", "incident.decide", { incident: inc, decision: "not reportable", why: "One mailbox. No click. No data left the bank." });
      await k.act("demo-admin", "update.add", { version: "0.1.0", what: "Prototype started with the house area." });
      if (!hasBranch) return;
      await k.act("demo-operations", "building.place", { name: "Main office" });
      for (const kind of TEST_KINDS) await k.act("demo-operations", "building.test", { place: "Main office", kind, ok: true, note: "Works." });
      await k.act("demo-operations", "key.give", { kind: "key", name: "Front door key", holder: "demo-teller" });
      await k.act("demo-operations", "key.give", { kind: "code", name: "Alarm code", holder: "demo-manager" });
      const visit = (await res<{ visit: number }>("demo-teller", "visitor.in", { name: "Pat Cleanwell", company: "Main Street Cleaning", what: "Cleaning after hours", place: "Main office", inTime: "18:30" })).visit;
      await k.act("demo-teller", "visitor.out", { id: visit, outTime: "20:15" });
      await k.act("demo-teller", "shred.log", { what: "Old teller slips", with: "demo-manager", atTime: "16:00" });
      await k.act("demo-operations", "desk.check", { place: "Main office", ok: true, note: "All desks clean." });
      await k.act("demo-teller", "sign.check", { place: "Main office", name: "Teller window 1", ok: true });
      await k.act("demo-teller", "sign.check", { place: "Main office", name: "Teller window 2", ok: true });
      const plans: [string, string, string][] = [
        ["robbery", "Robbery steps", "Stay calm. Do what the robber says. When it is safe, lock the doors and call 911. Write what happened on the robbery form."],
        ["disaster", "Disaster steps", "Get everyone out. Call 911 if someone is hurt. Call the manager and the alarm company. Take the full copy of the data to the other place."],
        ["no-computers", "A day without computers", "Use the paper slips for each money move. Keep them in the safe. Write down every call to the Fed and other banks. Put it all in the books the next day."],
      ];
      for (const [name, title, body] of plans) { await k.act("demo-manager", "plan.write", { name, title, body }); await k.act("demo-board", "plan.yes", { name }); }
      await k.act("demo-manager", "drill.log", { kind: "Robbery drill", people: "Tess Marchetti, Mina Okonjo, Omar Pellworth", note: "Practice with a note passed at the window." });
      const calls: [string, string, string][] = [["Police and fire", "Emergency", "911"], ["Front Range Alarm Company", "Alarm at night", "555-0142"], ["Opening manager", "First call", "555-0110"], ["Locksmith", "Door locks", "555-0177"]];
      for (const [position, [name, what, phone]] of calls.entries()) await k.act("demo-operations", "call.add", { name, what, phone, position });
      await k.act("demo-operations", "robbery.form", { teller: "demo-teller" });
    },
    day: async (k) => {
      if (k.b.cfg.kind === "city") return;
      await k.act("demo-teller", "building.check", { place: "Main office", kind: "open", steps: [...STEPS], atTime: "08:15" });
      await k.act("demo-manager", "building.check", { place: "Main office", kind: "close", steps: [...STEPS], atTime: "17:30" });
      await k.act("demo-operations", "building.confirm", { place: "Main office", kind: "open" });
      await k.act("demo-operations", "building.confirm", { place: "Main office", kind: "close" });
      if (weekday(k.day) === 5) await k.act("demo-operations", "desk.check", { place: "Main office", ok: true, note: "All desks clean." });
    },
  },
});
