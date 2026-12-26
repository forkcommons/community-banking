// Reports of the company that owns the bank: FR Y-6, FR Y-9SP and FR Y-10, with every form item, what we have and the clocks.
import { readFileSync } from "node:fs";
import { addDays, daysBetween, ruleOn } from "@cb/engine";
import type { Cents, Day } from "@cb/engine";
import { loadRules, many, one } from "../../db.ts";
import type { Bank, Q } from "../../db.ts";
import { totals, trial } from "../../ledger.ts";
import type { Ctx } from "../../ledger.ts";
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
/** Saves what staff typed for one form and one period, with who and when for each field. */
export async function parentFill(c: Ctx, form: ParentFormId, period: string, values: Record<string, string>): Promise<{ form: ParentFormId; period: string }> {
  const known = PARENT_FIELDS[form].map((f) => f.name), bad = Object.keys(values).find((k) => !known.includes(k));
  if (bad) throw new RuleError(`${bad} is not a field of form ${form}.`);
  const clean = Object.fromEntries(Object.entries(values).map(([k, v]) => [k, v.trim()]));
  const who = c.staff === "system" ? null : c.staff;
  const meta = Object.fromEntries(Object.keys(clean).map((k) => [k, { day: c.day, by: who }]));
  await c.q.query("insert into parent_form (form, period, values, meta, day, made_by) values ($1,$2,$3,$4,$5,$6) on conflict (form, period) do update set values = parent_form.values || excluded.values, meta = parent_form.meta || excluded.meta, day = excluded.day, made_by = excluded.made_by", [form, period, JSON.stringify(clean), JSON.stringify(meta), c.day, who]);
  return { form, period };
}
export interface PaperRow { label: string; value: string; source: "from the program" | "typed by staff" | "not filled"; by?: string | null; day?: Day | null; item?: string; code?: string; schedule?: string }
export interface Paper { title: string; period: string; draft: string; rows: PaperRow[]; checks?: { id: string; text: string; pass: boolean | null; detail: string }[] }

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

function runParentChecks(form: ParentFormId, rows: PaperRow[], workedCents: Map<string, Cents>): { id: string; text: string; pass: boolean | null; detail: string }[] {
  const checks = FORMS_DATA.forms[form].checks ?? [];
  const val = new Map<string, number>();
  for (const r of rows) {
    if (!r.code) continue;
    const w = workedCents.get(r.code);
    if (w !== undefined) val.set(r.code, Number((w / 100).toFixed(2)));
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

export async function parentRead(q: Q, bank: Bank, day: Day): Promise<object> {
  const t = await trial(q), tot = totals(t), rules = await loadRules(q, bank.cfg.kind);
  const val = (id: string): number | null => { const r = ruleOn(rules, id, bank.cfg.kind, day); return r ? Number(r.value) : null; };
  const assets = tot.assets, equity = tot.ownersMoney, income = tot.result;
  const y6d = val("y6-days"), y9d = val("y9sp-days"), y10d = val("y10-days"), limit = val("y9sp-assets"), audit = val("y6-audit");
  const owner = bank.cfg.owner ?? `${bank.cfg.name} Holding Company (made-up example)`;
  const example = !bank.cfg.owner;
  const y6 = y6d === null ? null : nextY6(day, y6d);
  const y9 = y9d === null ? null : nextY9sp(day, y9d);
  const events = await many<{ id: number; kind: string; name: string; day: Day; due: Day; note: string | null; filed: Day | null; filed_by: string | null }>(q, "select id, kind, name, day, due, note, filed, filed_by from parent_event order by due, id");
  const overdue = await one<{ n: number }>(q, "select count(*) n from task where area = 'returns' and about like 'parent-event-%' and done is null and due < $1", [day]);
  const underLimit = limit === null ? null : assets < limit;
  const needsAudit = audit === null ? null : assets >= audit;

  const numbers = [
    { form: "Y-9SP SC", item: "Investment in bank subsidiary (equity investment, item 4.a)", value: equity, cents: true, note: "The parent owns the bank. Its investment is the bank's owners' money." },
    { form: "Y-9SP SC", item: "Total assets (item 9)", value: equity, cents: true, note: "In this prototype the parent holds only the bank subsidiary." },
    { form: "Y-9SP SC", item: "Total equity capital (item 16.f)", value: equity, cents: true, note: "The bank's owners' money is the parent's equity." },
    { form: "Y-9SP SI", item: "Income from bank subsidiary, equity in undistributed income (item 13.a)", value: income, cents: true, note: "The bank's result this year. We do not record dividends from the bank to the parent." },
    { form: "Y-9SP SI", item: "Total operating income (item 5)", value: income, cents: true, note: "Only the bank subsidiary in this prototype." },
    { form: "Y-9SP SI", item: "Net income (item 14)", value: income, cents: true, note: "Same as the bank's result this year." },
    { form: "Y-9SP SC-M", item: "Total consolidated assets of the holding company (item 1)", value: assets, cents: true, note: "The bank's total assets, used for the $3 billion limit." }
  ];
  const notHeld = [
    "Income from nonbank subsidiaries: none in this prototype.",
    "Dividends the holding company paid to its own owners: not recorded here.",
    "Insiders and principal shareholders of the holding company: a person must write these on FR Y-6.",
    "The annual report to shareholders of the holding company: not made here."
  ];

  const saved = await many<{ form: ParentFormId; period: string; values: Record<string, string>; meta: Record<string, { day?: string; by?: string | null }> | null; day: Day; made_by: string | null }>(q, "select form, period, values, meta, day, made_by from parent_form");
  const draft = "DRAFT - not filed. All names and numbers in this prototype are made up.";
  const y10p = day.slice(0, 4), y6p = y6?.asOf ?? `${day.slice(0, 4)}-12-31`, y9p = y9?.asOf ?? `${day.slice(0, 4)}-12-31`;

  // A city owns its bank directly. There is no holding company, so there is no FR Y-6, FR Y-9SP or FR Y-10.
  const cityBank = bank.cfg.kind === "city";
  if (cityBank) {
    const emptyPaper = (id: ParentFormId): Paper => ({ title: FORMS_DATA.forms[id].title, period: id === "Y-6" ? y6p : id === "Y-9SP" ? y9p : y10p, draft, rows: [], checks: [] });
    return {
      day, owner, example, cityBank, ownerKind: "This bank is owned by the city directly. It has no holding company, so it has neither FR Y-6 nor FR Y-9SP and no FR Y-10 structure reports.",
      assets, equity, income, underLimit, limit, needsAudit, audit, overdue: 0,
      forms: [], numbers, notHeld: ["A city-owned bank has no holding company forms (FR Y-6, FR Y-9SP or FR Y-10)."],
      papers: { "Y-6": emptyPaper("Y-6"), "Y-9SP": emptyPaper("Y-9SP"), "Y-10": emptyPaper("Y-10") },
      parentFields: PARENT_FIELDS, saved: [], events: [], eventKinds: EVENT_KINDS, source: PARENT_SOURCE, checks: { "Y-6": [], "Y-9SP": [], "Y-10": [] }
    };
  }

  const workedFor = (form: ParentFormId, period: string): { cents: Map<string, Cents>; text: Map<string, string>; source: Map<string, string> } => {
    const cents = new Map<string, Cents>(), text = new Map<string, string>(), source = new Map<string, string>();
    const set = (key: string, value: Cents, why: string): void => { cents.set(key, value); text.set(key, fmt(value)); source.set(key, why); };
    if (form === "Y-6") {
      const dateItem = PARENT_FIELDS["Y-6"].find((f) => f.code === "RSSD 9999"), ownerItem = PARENT_FIELDS["Y-6"].find((f) => f.code === "RSSD 9017");
      if (dateItem) { text.set(dateItem.name, period); source.set(dateItem.name, "from the program: the fiscal year-end report date"); }
      if (ownerItem) { text.set(ownerItem.name, owner); source.set(ownerItem.name, "from the program: the owner company in the bank setting"); }
    } else if (form === "Y-9SP") {
      const find = (sched: string, item: string): string | undefined => PARENT_FIELDS["Y-9SP"].find((f) => f.schedule === sched && f.item === item)?.name;
      for (const [sched, item, value, why] of [
        ["SC", "4.a", equity, "the parent owns the bank; its investment is the bank's owners' money"],
        ["SC", "9", equity, "in this prototype the parent holds only the bank subsidiary"],
        ["SC", "16.f", equity, "the bank's owners' money is the parent's equity"],
        ["SC-M", "1", assets, "the bank's total assets"],
        ["SI", "5", income, "only the bank subsidiary in this prototype"],
        ["SI", "13.a", income, "the bank's result this year"],
        ["SI", "14", income, "same as the bank's result this year"]
      ] as [string, string, Cents, string][]) {
        const k = find(sched, item); if (k) set(k, value, `from the program: ${why}`);
      }
    } else {
      const ownerItem = PARENT_FIELDS["Y-10"].find((f) => f.code === "SCCP 9017");
      if (ownerItem) { text.set(ownerItem.name, owner); source.set(ownerItem.name, "from the program: the owner company in the bank setting"); }
    }
    return { cents, text, source };
  };

  const itemRows = (form: ParentFormId, period: string): { rows: PaperRow[]; workedCents: Map<string, Cents> } => {
    const v = saved.find((x) => x.form === form && x.period === period)?.values ?? {};
    const meta = saved.find((x) => x.form === form && x.period === period)?.meta ?? {};
    const worked = workedFor(form, period);
    const rows: PaperRow[] = PARENT_FIELDS[form].map((f) => {
      const w = worked.text.get(f.name);
      if (w !== undefined) return { label: f.label, value: w, source: "from the program", item: f.item, code: f.code, schedule: f.schedule };
      const typed = (v[f.name] ?? "").trim();
      if (typed) { const m = meta[f.name]; return { label: f.label, value: typed, source: "typed by staff", by: m?.by ?? null, day: (m?.day ?? null) as Day | null, item: f.item, code: f.code, schedule: f.schedule }; }
      return { label: f.label, value: "not filled", source: "not filled", item: f.item, code: f.code, schedule: f.schedule };
    });
    if (form === "Y-10") for (const e of events) rows.push({ label: `Recorded event ${e.id}: ${eventLabel(e.kind)}`, value: `${e.name}, ${e.day}. Due ${e.due}. ${e.filed ? `Sent ${e.filed}.` : "Not sent yet."}`, source: "from the program" });
    return { rows, workedCents: worked.cents };
  };
  const built = (form: ParentFormId, period: string): Paper => {
    const { rows, workedCents } = itemRows(form, period);
    return { title: FORMS_DATA.forms[form].title, period, draft, rows, checks: runParentChecks(form, rows, workedCents) };
  };
  const papers: Record<ParentFormId, Paper> = {
    "Y-6": built("Y-6", y6p),
    "Y-9SP": built("Y-9SP", y9p),
    "Y-10": built("Y-10", y10p)
  };
  const checks = { "Y-6": papers["Y-6"].checks ?? [], "Y-9SP": papers["Y-9SP"].checks ?? [], "Y-10": papers["Y-10"].checks ?? [] };
  return {
    day, owner, example, cityBank, ownerKind: bank.cfg.owner ? "The nonprofit named in the bank's setting owns this bank." : "This bank has no owner company in the prototype. This page shows how it would look if a holding company owned it.",
    assets, equity, income, underLimit, limit, needsAudit, audit, overdue: overdue?.n ?? 0,
    forms: [
      { id: "Y-6", name: "FR Y-6 Annual Report of Holding Companies", who: "Top-tier bank holding companies, savings and loan holding companies, U.S. intermediate holding companies organized under U.S. law, and foreign banking organizations that are not qualifying foreign banking organizations.", frequency: "Once a year, as of the fiscal year end.", clock: y6d === null ? "See the form." : `${y6d} calendar days after the fiscal year end.`, next: y6, items: PARENT_FIELDS["Y-6"].map((f) => f.label), have: ["Organization chart: " + owner + " owns the bank", "Bank total assets " + fmt(assets), "Bank owners' money " + fmt(equity), "Bank result this year " + fmt(income)], itemCount: PARENT_FIELDS["Y-6"].length },
      { id: "Y-9SP", name: "FR Y-9SP Parent Company Only Financial Statements for Small Holding Companies", who: "Small bank holding companies, savings and loan holding companies and securities holding companies with total consolidated assets below $3 billion, except those told to file FR Y-9C. In a tiered group each holding company files its own report.", frequency: "Twice a year, as of June 30 and December 31.", clock: y9d === null ? "See the form." : `${y9d} calendar days after June 30 and December 31.`, next: y9, items: PARENT_FIELDS["Y-9SP"].map((f) => f.label), have: numbers.filter((n) => n.form.startsWith("Y-9SP")).map((n) => `${n.item}: ${fmt(n.value)}`), itemCount: PARENT_FIELDS["Y-9SP"].length },
      { id: "Y-10", name: "FR Y-10 Report of Changes in Organizational Structure", who: "Top-tier bank holding companies, savings and loan holding companies, securities holding companies, foreign banking organizations, state member banks not controlled by a holding company, Edge and agreement corporations, and national banks for their foreign investments.", frequency: "As needed, after a reportable change.", clock: y10d === null ? "See the form." : `${y10d} calendar days after the event.`, next: null, items: EVENT_KINDS.map(([, label]) => label), have: [`The form has ${PARENT_FIELDS["Y-10"].length} items across its schedules: Banking, Savings and Loan, Nonbanking, Merger, 4(k), Domestic Branch, Foreign Branch of U.S. Banking Organizations, and BARO.`], itemCount: PARENT_FIELDS["Y-10"].length }
    ],
    numbers, notHeld, papers, parentFields: PARENT_FIELDS, saved: saved.map((s) => ({ form: s.form, period: s.period, day: s.day, made_by: s.made_by })),
    events: events.map((e) => ({ ...e, label: eventLabel(e.kind), daysLeft: daysBetween(day, e.due), state: e.filed ? "filed" : e.due < day ? "overdue" : "open" })),
    eventKinds: EVENT_KINDS, checks, source: PARENT_SOURCE
  };
}
