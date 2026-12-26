// Reports of the company that owns the bank: FR Y-6, FR Y-9SP and FR Y-10, with what we have and the clocks.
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
export interface ParentField { name: string; label: string }
/** What each form asks for that the program cannot fill from its own books. Staff type it. */
export const PARENT_FIELDS: Record<ParentFormId, ParentField[]> = {
  "Y-6": [
    { name: "shareholdersReport", label: "Annual report to shareholders: is one made and sent?" },
    { name: "orgChart", label: "Organization chart: each company and what it owns" },
    { name: "branches", label: "List of domestic branches" },
    { name: "holders", label: "Each holder of 5% or more of the voting stock" },
    { name: "insiders", label: "Directors, officers and principal shareholders" },
    { name: "auditor", label: "Independent auditor, if the company needs an audit" },
  ],
  "Y-9SP": [
    { name: "cash", label: "Cash and balances due from banks (item 1)" },
    { name: "securities", label: "Securities (item 2)" },
    { name: "loans", label: "Loans and leases (item 3)" },
    { name: "deposits", label: "Deposits (item 6)" },
    { name: "otherLiab", label: "Other liabilities (item 7)" },
    { name: "dividendsFromBank", label: "Dividends received from the bank subsidiary" },
    { name: "dividendsPaid", label: "Dividends paid to the company's own owners" },
    { name: "nonbank", label: "Income from nonbank subsidiaries, if any" },
    { name: "otherNote", label: "Other items that the form asks for" },
  ],
  "Y-10": [
    { name: "company", label: "Company name and RSSD or LEI number" },
    { name: "address", label: "Business address" },
    { name: "contact", label: "Name and telephone of the person who answers" },
    { name: "schedule", label: "Schedules that changed: Banking, Savings and Loan, Nonbanking, Merger, 4(k), Domestic Branch, Foreign Branch, FBO office" },
    { name: "details", label: "What changed, with the dates" },
  ],
};
/** Saves what staff typed for one form and one period. */
export async function parentFill(c: Ctx, form: ParentFormId, period: string, values: Record<string, string>): Promise<{ form: ParentFormId; period: string }> {
  const known = PARENT_FIELDS[form].map((f) => f.name), bad = Object.keys(values).find((k) => !known.includes(k));
  if (bad) throw new RuleError(`${bad} is not a field of form ${form}.`);
  const clean = Object.fromEntries(Object.entries(values).map(([k, v]) => [k, v.trim()]));
  await c.q.query("insert into parent_form (form, period, values, day, made_by) values ($1,$2,$3,$4,$5) on conflict (form, period) do update set values = parent_form.values || excluded.values, day = excluded.day, made_by = excluded.made_by", [form, period, JSON.stringify(clean), c.day, c.staff === "system" ? null : c.staff]);
  return { form, period };
}
export interface PaperRow { label: string; value: string; source: "from the program" | "typed by staff" | "not filled" }
export interface Paper { title: string; period: string; draft: string; rows: PaperRow[] }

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

  // A paper of each form, filled with what the program knows and what staff typed. It is a draft and is not filed.
  const saved = await many<{ form: ParentFormId; period: string; values: Record<string, string>; day: Day; made_by: string | null }>(q, "select form, period, values, day, made_by from parent_form");
  const draft = "DRAFT - not filed. All names and numbers in this prototype are made up.";
  const typed = (form: ParentFormId, period: string): PaperRow[] => {
    const v = saved.find((x) => x.form === form && x.period === period)?.values ?? {};
    return PARENT_FIELDS[form].map((f) => { const text = (v[f.name] ?? "").trim(); return { label: f.label, value: text || "not filled", source: text ? "typed by staff" : "not filled" }; });
  };
  const y10p = day.slice(0, 4), y6p = y6?.asOf ?? `${day.slice(0, 4)}-12-31`, y9p = y9?.asOf ?? `${day.slice(0, 4)}-12-31`;
  const papers: Record<ParentFormId, Paper> = {
    "Y-6": { title: "Form FR Y-6: Annual Report of Holding Companies", period: y6p, draft, rows: [
      { label: "Top-tier holding company", value: owner, source: "from the program" },
      { label: "As of", value: y6p, source: "from the program" },
      { label: "Bank total assets", value: fmt(assets), source: "from the program" },
      { label: "Bank owners' money", value: fmt(equity), source: "from the program" },
      { label: "Bank result this year", value: fmt(income), source: "from the program" },
      ...typed("Y-6", y6p),
    ] },
    "Y-9SP": { title: "Form FR Y-9SP: Parent Company Only Financial Statements for Small Holding Companies", period: y9p, draft, rows: [
      { label: "Reporting company", value: owner, source: "from the program" },
      { label: "As of", value: y9p, source: "from the program" },
      ...numbers.filter((n) => n.form.startsWith("Y-9SP")).map((n): PaperRow => ({ label: n.item, value: fmt(n.value), source: "from the program" })),
      ...typed("Y-9SP", y9p),
    ] },
    "Y-10": { title: "Form FR Y-10: Report of Changes in Organizational Structure", period: y10p, draft, rows: [
      { label: "Reporting company", value: owner, source: "from the program" },
      ...typed("Y-10", y10p),
      ...events.map((e): PaperRow => ({ label: `Event ${e.id}: ${eventLabel(e.kind)}`, value: `${e.name}, ${e.day}. Due ${e.due}. ${e.filed ? `Sent ${e.filed}.` : "Not sent yet."}`, source: "from the program" })),
    ] },
  };
  return {
    day, owner, example, ownerKind: bank.cfg.owner ? "The nonprofit named in the bank's setting owns this bank." : "This bank has no owner company in the prototype. This page shows how it would look if a holding company owned it.",
    assets, equity, income, underLimit, limit, needsAudit, audit, overdue: overdue?.n ?? 0,
    forms: [
      { id: "Y-6", name: "FR Y-6 Annual Report of Holding Companies", who: "Top-tier bank holding companies, savings and loan holding companies, U.S. intermediate holding companies organized under U.S. law, and foreign banking organizations that are not qualifying foreign banking organizations.", frequency: "Once a year, as of the fiscal year end.", clock: y6d === null ? "See the form." : `${y6d} calendar days after the fiscal year end.`, next: y6, items: ["Annual report to shareholders, if one is made", "Organization chart", "Domestic branch listing", "Securities holders of 5% or more", "Directors, officers and principal shareholders (insiders)"], have: ["Organization chart: " + owner + " owns the bank", "Bank total assets " + fmt(assets), "Bank owners' money " + fmt(equity), "Bank result this year " + fmt(income)] },
      { id: "Y-9SP", name: "FR Y-9SP Parent Company Only Financial Statements for Small Holding Companies", who: "Small bank holding companies, savings and loan holding companies and securities holding companies with total consolidated assets below $3 billion, except those told to file FR Y-9C. In a tiered group each holding company files its own report.", frequency: "Twice a year, as of June 30 and December 31.", clock: y9d === null ? "See the form." : `${y9d} calendar days after June 30 and December 31.`, next: y9, items: ["Schedule SI: income statement", "Schedule SC: balance sheet", "Schedule SC-M: memoranda"], have: numbers.filter((n) => n.form.startsWith("Y-9SP")).map((n) => `${n.item}: ${fmt(n.value)}`) },
      { id: "Y-10", name: "FR Y-10 Report of Changes in Organizational Structure", who: "Top-tier bank holding companies, savings and loan holding companies, securities holding companies, foreign banking organizations, state member banks not controlled by a holding company, Edge and agreement corporations, and national banks for their foreign investments.", frequency: "As needed, after a reportable change.", clock: y10d === null ? "See the form." : `${y10d} calendar days after the event.`, next: null, items: EVENT_KINDS.map(([, label]) => label), have: ["The form has eight schedules: Banking, Savings and Loan, Nonbanking, Merger, 4(k), Domestic Branch, Foreign Branch, and Branch/Agency/Representative Office."] }
    ],
    numbers, notHeld, papers, parentFields: PARENT_FIELDS, saved: saved.map((s) => ({ form: s.form, period: s.period, day: s.day, made_by: s.made_by })),
    events: events.map((e) => ({ ...e, label: eventLabel(e.kind), daysLeft: daysBetween(day, e.due), state: e.filed ? "filed" : e.due < day ? "overdue" : "open" })),
    eventKinds: EVENT_KINDS
  };
}
