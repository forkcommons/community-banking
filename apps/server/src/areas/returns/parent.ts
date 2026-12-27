// Reports of the company that owns the bank: FR Y-6, FR Y-9SP and FR Y-10, with every form item, what we have and the clocks.
import { readFileSync } from "node:fs";
import { addDays, daysBetween, ruleOn } from "@cb/engine";
import type { Cents, Day } from "@cb/engine";
import { loadRules, many, one } from "../../db.ts";
import type { Bank, Q } from "../../db.ts";
import type { Ctx } from "../../ledger.ts";
import { booksOn } from "./form.ts";
import { RuleError } from "@cb/engine";

export const EVENT_KINDS: [string, string][] = [
  ["bank-interest", "Buy or sell control of a bank, or more than 5% of its voting stock"],
  ["slhc-interest", "Buy or sell control of a savings and loan holding company or savings association"],
  ["nonbank-interest", "Buy, sell or change a nonbanking company"],
  ["merger", "A merger with a company we already reported"],
  ["4k-activity", "Start a new activity under section 4(k)"],
  ["domestic-branch", "Open, close, move, rename or change the service type of a domestic branch"],
  ["foreign-branch", "Open, close or move a foreign branch"],
  ["fbo-office", "Open or close a U.S. branch, agency or representative office of a foreign bank"],
  ["reporter-status", "Become a reporter, or stop being one"],
  ["name-lei", "Change the name of a reported company or its LEI"],
  ["other", "Another change in the company structure"]
];
export const eventLabel = (kind: string): string => EVENT_KINDS.find(([k]) => k === kind)?.[1] ?? kind;
const fmt = (c: Cents): string => `$${(c / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
// FR Y-9SP says "Dollar Amounts in Thousands".
const thousands = (c: Cents): number => Math.round(c / 100_000);

export type ParentFormId = "Y-6" | "Y-9SP" | "Y-10";
export interface ParentItem { schedule: string; item: string; code: string; label: string; how: string; worked?: string | null; key: string }
export interface ParentCheck { id: string; kind: "formula" | "equal" | "lte"; target?: string; expression?: string; left?: string; right?: string; text: string; source: string }
interface ParentFormData { title: string; source: string; items: ParentItem[]; checks: ParentCheck[] }
const FORMS_DATA = JSON.parse(readFileSync(new URL("../../../../../data/parent-forms.json", import.meta.url), "utf8")) as { source: string; forms: Record<ParentFormId, ParentFormData> };
export const PARENT_SOURCE = FORMS_DATA.source;
export interface ParentField { name: string; label: string; item: string; schedule: string; code: string; how: string }
/** Every item of each form, in the order of the form. Staff type the items our books do not know. */
export const PARENT_FIELDS: Record<ParentFormId, ParentField[]> = {
  "Y-6": FORMS_DATA.forms["Y-6"].items.map((i) => ({ name: i.key, label: `${i.item}. ${i.label}`, item: i.item, schedule: i.schedule, code: i.code, how: i.how })),
  "Y-9SP": FORMS_DATA.forms["Y-9SP"].items.map((i) => ({ name: i.key, label: `${i.schedule} ${i.item}: ${i.label}`, item: i.item, schedule: i.schedule, code: i.code, how: i.how })),
  "Y-10": FORMS_DATA.forms["Y-10"].items.map((i) => ({ name: i.key, label: `${i.schedule} ${i.item}: ${i.label}`, item: i.item, schedule: i.schedule, code: i.code, how: i.how }))
};
/** The items that the program fills. Nobody types them. */
export const WORKED: Record<ParentFormId, Set<string>> = {
  "Y-6": new Set(PARENT_FIELDS["Y-6"].filter((f) => f.code === "RSSD 9999" || f.code === "RSSD 9017").map((f) => f.name)),
  "Y-9SP": new Set(PARENT_FIELDS["Y-9SP"].filter((f) => (f.schedule === "SC" && f.item === "4.a") || (f.schedule === "SC-M" && f.item === "1") || (f.schedule === "SI" && f.item === "13.a")).map((f) => f.name)),
  "Y-10": new Set(PARENT_FIELDS["Y-10"].filter((f) => f.code === "SCCP 9017").map((f) => f.name))
};
/** The parts of a form where one report has several entries: each shareholder, insider or company is its own row. */
export const repeats = (form: ParentFormId, schedule: string): boolean => (form === "Y-6" ? ["Report Item 3(1)", "Report Item 3(2)", "Report Item 4"].includes(schedule) : form === "Y-10" && schedule !== "Cover");
const ENTRY = /^(\d{1,3}|C-\d+)$/;
/** A city owns its bank directly. It has no holding company, so no owner company form. */
export function ownerCompanyOnly(bank: Bank): void {
  if (bank.cfg.kind === "city") throw new RuleError("A city-owned bank has no holding company forms (FR Y-6, FR Y-9SP or FR Y-10).");
}
const PERIOD: Record<ParentFormId, [RegExp, string]> = {
  "Y-6": [/^\d{4}-12-31$/, "FR Y-6 is for a fiscal year end, like 2026-12-31."],
  "Y-9SP": [/^\d{4}-(06-30|12-31)$/, "FR Y-9SP is for June 30 or December 31."],
  "Y-10": [/^(\d{4}|E\d{1,9})$/, "FR Y-10 is kept by year, like 2026, or by recorded event, like E3."]
};
interface Typed { value: string; day: Day; by: string | null }
async function typedOf(q: Q, form: ParentFormId, period: string): Promise<Map<string, Typed>> {
  const rows = await many<{ field: string; value: string; day: Day; made_by: string | null }>(q, "select field, value, day, made_by from parent_typed where form = $1 and period = $2 order by id", [form, period]);
  return new Map(rows.map((r) => [r.field, { value: r.value, day: r.day, by: r.made_by }]));
}
/** Saves what staff typed for one form and one period, with who and when for each field that changed. */
export async function parentFill(c: Ctx, form: ParentFormId, period: string, values: Record<string, string>): Promise<{ form: ParentFormId; period: string; changed: number }> {
  ownerCompanyOnly(c.bank);
  const [shape, say] = PERIOD[form];
  if (!shape.test(period) || (!period.startsWith("E") && Number(period.slice(0, 4)) > Number(c.day.slice(0, 4)) + 1)) throw new RuleError(say);
  if (period.startsWith("E") && !(await one(c.q, "select 1 from parent_event where id = $1", [period.slice(1)]))) throw new RuleError(`There is no recorded event ${period.slice(1)}.`);
  const known = new Map(PARENT_FIELDS[form].map((f) => [f.name, f])), named: [string, string][] = [];
  for (const [k, v] of Object.entries(values)) {
    const [key = "", entry, more] = k.split("#"), f = known.get(key);
    if (!f || more !== undefined || (entry !== undefined && (!repeats(form, f.schedule) || !ENTRY.test(entry)))) throw new RuleError(`${k} is not a field of form ${form}.`);
    // An item of a part that repeats, sent with no row, belongs to the first one.
    named.push([repeats(form, f.schedule) ? `${key}#${entry ?? "1"}` : key, v]);
  }
  if (named.some(([k]) => WORKED[form].has(k))) throw new RuleError("The program fills this item from the books. It cannot be typed.");
  if ((form !== "Y-10" || period.startsWith("E")) && (await one(c.q, "select 1 from parent_filed where form = $1 and period = $2", [form, period]))) throw new RuleError("This paper is marked as filed and does not change.");
  const old = await typedOf(c.q, form, period), who = c.staff === "system" ? null : c.staff;
  let changed = 0;
  for (const [field, raw] of named) {
    const value = raw.trim();
    if (value === (old.get(field)?.value ?? "")) continue;
    await c.q.query("insert into parent_typed (form, period, field, value, day, made_by) values ($1,$2,$3,$4,$5,$6)", [form, period, field, value, c.day, who]);
    changed++;
  }
  return { form, period, changed };
}
/** Keeps the FR Y-10 of one recorded event as it was sent. */
export async function parentSendEvent(c: Ctx, event: number): Promise<void> {
  const e = (await one<EventRow>(c.q, "select id, kind, name, day, due, note, filed, filed_by from parent_event where id = $1", [event]))!;
  const paper = await paperOf(c.q, c.bank, c.day, "Y-10", `E${event}`, [e]);
  await c.q.query("insert into parent_filed (form, period, day, made_by, paper) values ('Y-10',$1,$2,$3,$4)", [`E${event}`, c.day, c.staff, JSON.stringify(paper)]);
}
/** Marks the paper of a period as filed and keeps it as it is today. */
export async function parentSend(c: Ctx, form: "Y-6" | "Y-9SP", period: Day): Promise<{ form: string; period: Day }> {
  ownerCompanyOnly(c.bank);
  const [shape, say] = PERIOD[form];
  if (!shape.test(period)) throw new RuleError(say);
  if (period >= c.day) throw new RuleError("A paper is filed after its period ends.");
  if (await one(c.q, "select 1 from parent_filed where form = $1 and period = $2", [form, period])) throw new RuleError("This paper is marked as filed already.");
  if (!(await one(c.q, "select 1 from day_balance where day = $1 limit 1", [period]))) throw new RuleError(`The books for ${period} are not kept, so there is no paper to file.`);
  const paper = await paperOf(c.q, c.bank, c.day, form, period, []);
  // A paper with a sum that does not add up, or an item nobody filled, is not finished and is not kept as filed.
  const wrong = (paper.checks ?? []).filter((k) => k.pass === false).map((k) => k.id), empty = paper.rows.filter((r) => r.source === "not filled").map((r) => r.name ?? r.label);
  if (wrong.length) throw new RuleError(`These checks of the paper did not pass: ${wrong.slice(0, 8).join(", ")}. Correct it before it is marked as filed.`);
  if (empty.length) throw new RuleError(`These items are not filled: ${empty.slice(0, 6).join(", ")}${empty.length > 6 ? ` and ${empty.length - 6} more` : ""}. Fill them, or write 0 or none, before it is marked as filed.`);
  await c.q.query("insert into parent_filed (form, period, day, made_by, paper) values ($1,$2,$3,$4,$5)", [form, period, c.day, c.staff, JSON.stringify(paper)]);
  return { form, period };
}
export interface PaperRow { name?: string; label: string; value: string; source: "from the program" | "typed by staff" | "not filled"; by?: string | null; day?: Day | null; item?: string; code?: string; schedule?: string }
export interface Paper { title: string; period: string; draft: string; basis: string; rows: PaperRow[]; checks?: { id: string; text: string; pass: boolean | null; detail: string }[]; filed?: { day: Day; by: string | null } }
const ownerOf = (bank: Bank): string => bank.cfg.owner ?? `${bank.cfg.name} Holding Company (made-up example)`;
const DRAFT = "DRAFT - not filed. All names and numbers in this prototype are made up.";

interface EventRow { id: number; kind: string; name: string; day: Day; due: Day; note: string | null; filed: Day | null; filed_by: string | null }

interface Entry { id: string; values: Map<string, string> }
/** Holders of 5% or more (from the list of shares) and insiders (from the insider list), as FR Y-6 asks for them. */
async function prefill(q: Q, owner: string, period: string): Promise<Map<string, Entry[]>> {
  const moves = await many<{ day: Day; from_owner: string | null; to_owner: string; shares: number }>(q, "select day, from_owner, to_owner, shares from share_move where day <= $1 order by day, id", [period]);
  const total = (await one<{ total: number }>(q, "select total from share_total"))?.total ?? moves.filter((m) => m.from_owner === null).reduce((n, m) => n + m.shares, 0);
  const held = new Map<string, number>(), most = new Map<string, number>(), yearStart = `${period.slice(0, 4)}-01-01`;
  const note = (): void => { for (const [id, n] of held) most.set(id, Math.max(most.get(id) ?? 0, n)); };
  let started = false;
  for (const m of moves) {
    // What was held when the year began also counts for the year.
    if (!started && m.day >= yearStart) { note(); started = true; }
    held.set(m.to_owner, (held.get(m.to_owner) ?? 0) + m.shares);
    if (m.from_owner) held.set(m.from_owner, (held.get(m.from_owner) ?? 0) - m.shares);
    if (started) note();
  }
  note();
  const five = (n: number): boolean => total > 0 && n * 20 >= total, pct = (n: number): string => `${(total > 0 ? (n * 100) / total : 0).toFixed(2)}% (${n} shares)`;
  const people = await many<{ id: string; name: string; address: string | null; insider: boolean }>(q, "select id, name, address, insider from customer where insider or id in (select to_owner from share_move) order by id");
  const city = (a: string | null): string => a?.split(",")[1]?.trim() ?? "";
  const entry = (p: { id: string }, pairs: [string, string][]): Entry => ({ id: p.id, values: new Map(pairs.filter(([, v]) => v)) });
  return new Map([
    ["Report Item 3(1)", people.filter((p) => five(held.get(p.id) ?? 0)).map((p) => entry(p, [["PV71", owner], ["PV73", p.name], ["PV74", city(p.address)], ["PV81", pct(held.get(p.id)!)]]))],
    ["Report Item 3(2)", people.filter((p) => !five(held.get(p.id) ?? 0) && five(most.get(p.id) ?? 0)).map((p) => entry(p, [["PV85", owner], ["PV87", p.name], ["PV88", city(p.address)], ["PV95", pct(held.get(p.id) ?? 0)]]))],
    ["Report Item 4", people.filter((p) => p.insider).map((p) => entry(p, [["PV98", owner], ["PW00", p.name], ["PW01", city(p.address)], ["PW05", held.get(p.id) ? pct(held.get(p.id)!) : ""]]))]
  ]);
}

/** The paper of one form and period. A period that has ended uses the books of its last day. */
async function paperOf(q: Q, bank: Bank, day: Day, form: ParentFormId, period: string, events: EventRow[]): Promise<Paper> {
  const text = new Map<string, string>(), amounts = new Map<string, number>();
  const field = (f: (x: ParentField) => boolean): string | undefined => PARENT_FIELDS[form].find(f)?.name;
  const set = (name: string | undefined, value: string): void => { if (name) text.set(name, value); };
  let basis = `today's books, ${day}`;
  if (form === "Y-6") {
    set(field((x) => x.code === "RSSD 9999"), period);
    set(field((x) => x.code === "RSSD 9017"), ownerOf(bank));
  } else if (form === "Y-10") {
    set(field((x) => x.code === "SCCP 9017"), ownerOf(bank));
  } else {
    const books = await booksOn(q, bank, day, period);
    basis = period < day ? (books ? `the books at the end of ${period}` : `no books are kept for ${period}`) : basis;
    if (books) for (const [schedule, item, cents] of [["SC", "4.a", books.equity], ["SC-M", "1", books.assets], ["SI", "13.a", books.income]] as const) {
      const f = PARENT_FIELDS[form].find((x) => x.schedule === schedule && x.item === item);
      if (f) { text.set(f.name, thousands(cents).toLocaleString("en-US")); amounts.set(f.code, thousands(cents)); }
    }
  }
  // A recorded event of FR Y-10 has its own entries. The items of the cover page are kept by year.
  const own = await typedOf(q, form, period);
  let typed = own;
  if (form === "Y-10" && period.startsWith("E")) {
    // The newest year that has a value for a cover item counts, so an event sent in a later year keeps its cover.
    const years = await many<{ period: string }>(q, "select distinct period from parent_typed where form = $1 and period ~ '^[0-9]{4}$' and period <= $2 order by period", [form, day.slice(0, 4)]);
    let cover: typeof own = new Map();
    for (const y of years) cover = new Map([...cover, ...(await typedOf(q, form, y.period))]);
    typed = new Map([...cover, ...own]);
  }
  const program = form === "Y-6" ? await prefill(q, ownerOf(bank), period) : new Map<string, Entry[]>();
  const rows: PaperRow[] = [];
  const add = (f: ParentField, name: string, label: string, w: string | undefined): void => {
    const base = { name, label, item: f.item, code: f.code, schedule: f.schedule }, t = typed.get(name);
    if (t?.value) rows.push({ ...base, value: t.value, source: "typed by staff", by: t.by, day: t.day });
    else if (w !== undefined) rows.push({ ...base, value: w, source: "from the program" });
    else rows.push({ ...base, value: "not filled", source: "not filled" });
  };
  const done = new Set<string>();
  for (const f of PARENT_FIELDS[form]) {
    if (!repeats(form, f.schedule)) { add(f, f.name, f.label, text.get(f.name)); continue; }
    if (done.has(f.schedule)) continue;
    done.add(f.schedule);
    const part = PARENT_FIELDS[form].filter((x) => x.schedule === f.schedule), names = new Set(part.map((x) => x.name)), worked = program.get(f.schedule) ?? [];
    const byStaff = [...typed].filter(([k, t]) => t.value && names.has(k.split("#")[0]!)).map(([k]) => k.split("#")[1] ?? "1");
    const ids = [...new Set([...worked.map((e) => e.id), ...byStaff.sort((a, b) => a.localeCompare(b, "en", { numeric: true }))])];
    for (const [i, id] of (ids.length ? ids : ["1"]).entries()) {
      const w = worked.find((e) => e.id === id);
      for (const x of part) add(x, `${x.name}#${id}`, ids.length > 1 ? `${x.label} (entry ${i + 1})` : x.label, w?.values.get(x.code.split(" ").pop()!));
    }
  }
  if (form === "Y-10") for (const e of events) rows.push({ label: `Recorded event ${e.id}: ${eventLabel(e.kind)}`, value: `${e.name}, ${e.day}. Due ${e.due}. ${e.filed ? `Sent ${e.filed}.` : "Not sent yet."}`, source: "from the program" });
  return { title: FORMS_DATA.forms[form].title, period, draft: DRAFT, basis, rows, checks: runParentChecks(form, rows, amounts) };
}

function nextY6(day: Day, days: number): { asOf: Day; due: Day; daysLeft: number } {
  for (let y = Number(day.slice(0, 4)); ; y++) {
    const asOf = `${y}-12-31`, due = addDays(asOf, days), left = daysBetween(day, due);
    if (left >= 0) return { asOf, due, daysLeft: left };
  }
}
function nextY9sp(day: Day, days: number): { asOf: Day; due: Day; daysLeft: number } {
  const y = Number(day.slice(0, 4));
  for (const asOf of [`${y - 1}-12-31`, `${y}-06-30`, `${y}-12-31`, `${y + 1}-06-30`]) {
    const due = addDays(asOf, days), left = daysBetween(day, due);
    if (left >= 0) return { asOf, due, daysLeft: left };
  }
  const asOf = `${y + 1}-12-31`, due = addDays(asOf, days);
  return { asOf, due, daysLeft: daysBetween(day, due) };
}

export function runParentChecks(form: ParentFormId, rows: PaperRow[], worked: Map<string, number>): { id: string; text: string; pass: boolean | null; detail: string }[] {
  const checks = FORMS_DATA.forms[form].checks ?? [];
  const val = new Map<string, number>();
  for (const r of rows) {
    if (!r.code) continue;
    const w = worked.get(r.code);
    if (w !== undefined) val.set(r.code, w);
    else if (r.source === "typed by staff") { const n = Number(r.value.replace(/[$,]/g, "")); if (Number.isFinite(n)) val.set(r.code, n); }
  }
  const get = (code: string): number | null => val.has(code) ? val.get(code)! : null;
  const calc = (expr: string): number | null => {
    let total = 0, sign = 1;
    for (const p of expr.split(/\s+([+-])\s+/)) {
      const t = p.trim();
      if (t === "+") { sign = 1; continue; }
      if (t === "-") { sign = -1; continue; }
      const v = get(t); if (v === null) return null;
      total += sign * v; sign = 1;
    }
    return total;
  };
  return checks.map((c) => {
    if (c.kind === "formula") {
      const a = get(c.target!), b = calc(c.expression ?? "");
      if (a === null || b === null) return { id: c.id, text: c.text, pass: null, detail: "Not checked: a line it uses is not filled yet." };
      return { id: c.id, text: c.text, pass: Math.abs(a - b) < 0.01, detail: a === b ? "It matches." : `It says ${a}; the parts add to ${b}.` };
    }
    if (c.kind === "equal") {
      const a = get(c.left!), b = get(c.right!);
      if (a === null || b === null) return { id: c.id, text: c.text, pass: null, detail: "Not checked: a line it uses is not filled yet." };
      return { id: c.id, text: c.text, pass: a === b, detail: a === b ? "It matches." : `It says ${a} and ${b}.` };
    }
    const a = get(c.left!), b = calc(c.right ?? "");
    if (a === null || b === null) return { id: c.id, text: c.text, pass: null, detail: "Not checked: a line it uses is not filled yet." };
    return { id: c.id, text: c.text, pass: a <= b, detail: `${a} must not be more than ${b}.` };
  });
}

export async function parentRead(q: Q, bank: Bank, day: Day, want?: string): Promise<object> {
  const tot = (await booksOn(q, bank, day, day))!, rules = await loadRules(q, bank.cfg.kind);
  const val = (id: string): number | null => { const r = ruleOn(rules, id, bank.cfg.kind, day); return r ? Number(r.value) : null; };
  const assets = tot.assets, equity = tot.equity, income = tot.income;
  const y6d = val("y6-days"), y9d = val("y9sp-days"), y10d = val("y10-days"), limit = val("y9sp-assets"), audit = val("y6-audit");
  const owner = ownerOf(bank);
  const example = !bank.cfg.owner;
  const y6 = y6d === null ? null : nextY6(day, y6d);
  const y9 = y9d === null ? null : nextY9sp(day, y9d);
  const events = await many<EventRow>(q, "select id, kind, name, day, due, note, filed, filed_by from parent_event order by due, id");
  const overdue = await one<{ n: number }>(q, "select count(*) n from task where area = 'returns' and about like 'parent-event-%' and done is null and due < $1", [day]);
  const underLimit = limit === null ? null : assets < limit;
  const needsAudit = audit === null ? null : assets >= audit;

  const numbers = [
    { form: "Y-9SP SC", item: "Investment in bank subsidiary (equity investment, item 4.a)", value: equity, cents: true, note: "The parent owns the bank. Its investment is the bank's owners' money." },
    { form: "Y-9SP SI", item: "Income from bank subsidiary, equity in undistributed income (item 13.a)", value: income, cents: true, note: "The bank's result this year. We do not record dividends from the bank to the parent." },
    { form: "Y-9SP SC-M", item: "Total consolidated assets of the holding company (item 1)", value: assets, cents: true, note: "The bank's total assets, used for the $3 billion limit." }
  ];
  const notHeld = [
    "Income from nonbank subsidiaries: none in this prototype.",
    "Dividends the holding company paid to its own owners: not recorded here.",
    "Insiders and principal shareholders of the holding company: a person must write these on FR Y-6.",
    "The annual report to shareholders of the holding company: not made here."
  ];

  // A city owns its bank directly. There is no holding company, so there is no FR Y-6, FR Y-9SP or FR Y-10.
  const cityBank = bank.cfg.kind === "city";
  if (cityBank) return {
    day, owner, example, cityBank, ownerKind: "This bank is owned by the city directly. It has no holding company, so it has neither FR Y-6 nor FR Y-9SP and no FR Y-10 structure reports.",
    assets, equity, income, underLimit, limit, needsAudit, audit, overdue: 0, forms: [], numbers: [], notHeld: ["A city-owned bank has no holding company forms (FR Y-6, FR Y-9SP or FR Y-10)."],
    papers: Object.fromEntries((["Y-6", "Y-9SP", "Y-10"] as const).map((f) => [f, { title: FORMS_DATA.forms[f].title, period: "", draft: DRAFT, basis: "", rows: [], checks: [] }])), parentFields: null, periods: [], events: [], eventKinds: EVENT_KINDS, source: PARENT_SOURCE
  };
  // Period ends that have passed since the books began, and the next one that is due.
  const first = (await one<{ d: Day | null }>(q, "select min(day) d from day_balance"))?.d ?? null;
  const next = [y6?.asOf, y9?.asOf].filter((x): x is Day => !!x);
  const ends = first ? Array.from({ length: Number(day.slice(0, 4)) - Number(first.slice(0, 4)) + 1 }, (_, i) => Number(first.slice(0, 4)) + i).flatMap((y) => [`${y}-06-30`, `${y}-12-31`]).filter((p) => p >= first && p < day) : [];
  const filed = (await many<{ p: Day }>(q, "select distinct period p from parent_filed")).map((x) => x.p);
  const periods = [...new Set([...filed, ...ends, ...next])].sort();
  const picked = want && periods.includes(want) ? want : null;
  const y6p = picked?.endsWith("-12-31") ? picked : y6?.asOf ?? `${day.slice(0, 4)}-12-31`, y9p = picked ?? y9?.asOf ?? `${day.slice(0, 4)}-12-31`, y10e = events.find((e) => `E${e.id}` === want), y10p = y10e ? `E${y10e.id}` : day.slice(0, 4);
  const paper = async (form: ParentFormId, period: string): Promise<Paper> => {
    const kept = form === "Y-10" && !period.startsWith("E") ? undefined : await one<{ day: Day; made_by: string | null; emptied: Day | null; paper: Paper }>(q, "select day, made_by, emptied, paper from parent_filed where form = $1 and period = $2", [form, period]);
    return kept ? { ...kept.paper, draft: kept.emptied ? `Marked as filed on ${kept.day}. Its words were deleted on ${kept.emptied}, after its keep time.` : `Marked as filed on ${kept.day}. It does not change. All names and numbers in this prototype are made up.`, filed: { day: kept.day, by: kept.made_by } } : paperOf(q, bank, day, form, period, y10e && form === "Y-10" ? [y10e] : events);
  };
  const papers: Record<ParentFormId, Paper> = { "Y-6": await paper("Y-6", y6p), "Y-9SP": await paper("Y-9SP", y9p), "Y-10": await paper("Y-10", y10p) };
  const checks = { "Y-6": papers["Y-6"].checks ?? [], "Y-9SP": papers["Y-9SP"].checks ?? [], "Y-10": papers["Y-10"].checks ?? [] };
  const fields = Object.fromEntries((Object.keys(PARENT_FIELDS) as ParentFormId[]).map((f) => [f, PARENT_FIELDS[f].map((x) => ({ ...x, worked: WORKED[f].has(x.name), repeats: repeats(f, x.schedule) }))]));
  return {
    day, owner, example, cityBank, ownerKind: bank.cfg.owner ? "The nonprofit named in the bank's setting owns this bank." : "This bank has no owner company in the prototype. This page shows how it would look if a holding company owned it.",
    assets, equity, income, underLimit, limit, needsAudit, audit, overdue: overdue?.n ?? 0,
    forms: [
      { id: "Y-6", name: "FR Y-6 Annual Report of Holding Companies", who: "Top-tier bank holding companies, savings and loan holding companies, U.S. intermediate holding companies organized under U.S. law, and foreign banking organizations that are not qualifying foreign banking organizations.", frequency: "Once a year, as of the fiscal year end.", clock: y6d === null ? "See the form." : `${y6d} calendar days after the fiscal year end.`, next: y6, items: PARENT_FIELDS["Y-6"].map((f) => f.label), have: ["Organization chart: " + owner + " owns the bank", "Bank total assets " + fmt(assets), "Bank owners' money " + fmt(equity), "Bank result this year " + fmt(income)], itemCount: PARENT_FIELDS["Y-6"].length },
      { id: "Y-9SP", name: "FR Y-9SP Parent Company Only Financial Statements for Small Holding Companies", who: "Small bank holding companies, savings and loan holding companies and securities holding companies with total consolidated assets below $3 billion, except those told to file FR Y-9C. In a tiered group each holding company files its own report.", frequency: "Twice a year, as of June 30 and December 31.", clock: y9d === null ? "See the form." : `${y9d} calendar days after June 30 and December 31.`, next: y9, items: PARENT_FIELDS["Y-9SP"].map((f) => f.label), have: numbers.map((n) => `${n.item}: ${fmt(n.value)}`), itemCount: PARENT_FIELDS["Y-9SP"].length },
      { id: "Y-10", name: "FR Y-10 Report of Changes in Organizational Structure", who: "Top-tier bank holding companies, savings and loan holding companies, securities holding companies, foreign banking organizations, state member banks not controlled by a holding company, Edge and agreement corporations, and national banks for their foreign investments.", frequency: "As needed, after a reportable change.", clock: y10d === null ? "See the form." : `${y10d} calendar days after the event.`, next: null, items: EVENT_KINDS.map(([, label]) => label), have: [`The form has ${PARENT_FIELDS["Y-10"].length} items across its schedules: Banking, Savings and Loan, Nonbanking, Merger, 4(k), Domestic Branch, Foreign Branch of U.S. Banking Organizations, and BARO.`], itemCount: PARENT_FIELDS["Y-10"].length }
    ],
    numbers, notHeld, papers, parentFields: fields, periods,
    events: events.map((e) => ({ ...e, label: eventLabel(e.kind), daysLeft: daysBetween(day, e.due), state: e.filed ? "filed" : e.due < day ? "overdue" : "open" })),
    eventKinds: EVENT_KINDS, checks, source: PARENT_SOURCE
  };
}
