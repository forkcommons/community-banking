// Community lending proof: made-up places, loans and deposits by place and income of the place, small business loans, services, comments and the public file.
import { readFileSync } from "node:fs";
import { add, parts, ruleOn } from "@cb/engine";
import type { Cents, Day, LoanState, Part } from "@cb/engine";
import { loadRules, many } from "../../db.ts";
import type { Bank, Q } from "../../db.ts";
import { totals, trial } from "../../ledger.ts";

export type Income = "low" | "moderate" | "middle" | "upper" | "unknown";
export type Revenue = "under250k" | "250k_to_1m" | "over1m" | "unknown";
export interface Place { id: string; name: string; income: Income; streets: string[] }
interface PlaceFile { area: string; rule: string; places: Place[]; outside: Place }
const file = JSON.parse(readFileSync(new URL("../../../../../data/community-places.json", import.meta.url), "utf8")) as PlaceFile;
export const PLACES = file.places;
export const OUTSIDE = file.outside;
export const AREA = file.area;
export const PLACE_RULE = file.rule;
export const SMALL_BUSINESS_LIMIT: Cents = 100_000_000;

/** The place of an address by one fixed rule: the first street word that matches. */
export function placeOf(address: string | null | undefined): Place {
  if (address) for (const p of PLACES) for (const s of p.streets) if (new RegExp(`(^|[^a-z])${s.toLowerCase()}([^a-z]|$)`, "i").test(address)) return p;
  return OUTSIDE;
}
export const isPlace = (id: string): boolean => id === OUTSIDE.id || PLACES.some((p) => p.id === id);
export const placeName = (id: string): string => (id === OUTSIDE.id ? OUTSIDE.name : PLACES.find((p) => p.id === id)?.name ?? id);
export const INCOME_WORD: Record<Income, string> = { low: "Low income", moderate: "Moderate income", middle: "Middle income", upper: "Upper income", unknown: "Not known" };
export const REVENUE_WORD: Record<Revenue, string> = { under250k: "$250,000 or less", "250k_to_1m": "Over $250,000 to $1 million", over1m: "Over $1 million", unknown: "Not known" };

interface CustomerRow { id: string; name: string; kind: string; address: string | null }

export async function communityRead(q: Q, bank: Bank, day: Day): Promise<object> {
  const t = await trial(q), tot = totals(t);
  const customers = await many<CustomerRow>(q, "select id, name, kind, address from customer order by id");
  const deposits = await many<{ customer: string; balance: Cents }>(q, "select d.customer, sum(-a.balance)::bigint balance from deposit d join acct a on a.id = d.id where d.status = 'open' group by d.customer");
  const loans = await many<{ id: string; customer: string; purpose: string; state: LoanState; weights: number[]; original: Cents }>(q, "select l.id, l.customer, l.purpose, l.state || jsonb_build_object('owed', l.owed) state, l.weights, (l.terms->>'principal')::bigint original from loan l where l.status = 'active' order by l.id");
  const bought = await many<{ id: string; borrower: string; purpose: string; whole: Cents; part: Part | null; status: string }>(q, "select b.id, b.borrower, b.purpose, b.whole, b.part, b.status from bought b where b.status = 'active' and b.part is not null order by b.id");
  const settings = new Map((await many<{ customer: string; income: Income; revenue: Revenue }>(q, "select customer, income, revenue from community_income")).map((r) => [r.customer, r]));
  const byName = new Map(customers.map((c) => [c.name.toLowerCase(), c.id]));

  const byCustomer = new Map<string, { deposits: Cents; loans: Cents; count: number; smallCount: number; small: Cents }>();
  for (const d of deposits) { const x = byCustomer.get(d.customer) ?? { deposits: 0, loans: 0, count: 0, smallCount: 0, small: 0 }; x.deposits += d.balance; byCustomer.set(d.customer, x); }
  for (const l of loans) {
    const x = byCustomer.get(l.customer) ?? { deposits: 0, loans: 0, count: 0, smallCount: 0, small: 0 }, own = parts(l.state, l.weights)[0]?.principal ?? 0;
    x.loans += own; x.count++;
    if (l.original <= SMALL_BUSINESS_LIMIT) { x.smallCount++; x.small += own; }
    byCustomer.set(l.customer, x);
  }
  const unmatchedBought: { id: string; borrower: string; purpose: string; whole: Cents; own: Cents }[] = [];
  const boughtSmall: { id: string; customer: string; kind: string; place: string; purpose: string; original: Cents; owed: Cents; revenue: Revenue }[] = [];
  for (const b of bought) {
    const own = b.part?.principal ?? 0, id = byName.get(b.borrower.toLowerCase()), c = id ? customers.find((x) => x.id === id) : undefined;
    if (c?.kind === "government") continue;
    if (!id || !c) unmatchedBought.push({ id: b.id, borrower: b.borrower, purpose: b.purpose, whole: b.whole, own });
    else {
      const x = byCustomer.get(id) ?? { deposits: 0, loans: 0, count: 0, smallCount: 0, small: 0 };
      x.loans += own; x.count++;
      if (b.whole <= SMALL_BUSINESS_LIMIT) { x.smallCount++; x.small += own; }
      byCustomer.set(id, x);
    }
    const biz = !c || c.kind === "business" || c.kind === "nonprofit";
    if (biz && b.whole <= SMALL_BUSINESS_LIMIT) {
      const p = c ? placeOf(c.address) : OUTSIDE, set = c ? settings.get(c.id) : undefined;
      boughtSmall.push({ id: b.id, customer: c ? c.id : b.borrower, kind: c?.kind ?? "business", place: p.name, purpose: b.purpose, original: b.whole, owed: own, revenue: set?.revenue ?? "unknown" });
    }
  }

  interface Row { place: string; placeName: string; income: Income; revenue: Revenue; customers: number; deposits: Cents; loans: Cents; smallCount: number; small: Cents }
  const peopleMap = new Map<string, Row>(), bizMap = new Map<string, Row>();
  let govDeposits: Cents = 0;
  const smallList: { id: string; customer: string; kind: string; place: string; purpose: string; original: Cents; owed: Cents; revenue: Revenue }[] = [];
  for (const c of customers) {
    const x = byCustomer.get(c.id) ?? { deposits: 0, loans: 0, count: 0, smallCount: 0, small: 0 }, p = placeOf(c.address), set = settings.get(c.id);
    if (c.kind === "government") { govDeposits += x.deposits; continue; }
    const biz = c.kind === "business" || c.kind === "nonprofit", income: Income = set?.income ?? p.income, revenue: Revenue = set?.revenue ?? "unknown";
    const map = biz ? bizMap : peopleMap, key = biz ? `${p.id}|${revenue}` : `${p.id}|${income}`;
    const row = map.get(key) ?? { place: p.id, placeName: p.name, income, revenue, customers: 0, deposits: 0, loans: 0, smallCount: 0, small: 0 };
    row.customers++; row.deposits += x.deposits; row.loans += x.loans; row.smallCount += biz ? x.smallCount : 0; row.small += biz ? x.small : 0;
    map.set(key, row);
  }
  for (const l of loans) {
    const c = customers.find((x) => x.id === l.customer); if (!c || c.kind === "government") continue;
    if (l.original > SMALL_BUSINESS_LIMIT) continue;
    const biz = c.kind === "business" || c.kind === "nonprofit"; if (!biz) continue;
    const p = placeOf(c.address), set = settings.get(c.id);
    smallList.push({ id: l.id, customer: l.customer, kind: c.kind, place: p.name, purpose: l.purpose, original: l.original, owed: parts(l.state, l.weights)[0]?.principal ?? 0, revenue: set?.revenue ?? "unknown" });
  }
  for (const b of boughtSmall) smallList.push(b);
  const sortRows = (m: Map<string, Row>): Row[] => [...m.values()].sort((a, b) => a.placeName.localeCompare(b.placeName) || (a.income + a.revenue).localeCompare(b.income + b.revenue));

  const incomeOrder: Income[] = ["low", "moderate", "middle", "upper", "unknown"], revOrder: Revenue[] = ["under250k", "250k_to_1m", "over1m", "unknown"];
  const people = sortRows(peopleMap), businesses = sortRows(bizMap).sort((a, b) => a.placeName.localeCompare(b.placeName) || revOrder.indexOf(a.revenue) - revOrder.indexOf(b.revenue));
  const byIncome = incomeOrder.map((inc) => { const rows = people.filter((r) => r.income === inc); return { income: inc, label: INCOME_WORD[inc], customers: add(rows.map((r) => r.customers)), deposits: add(rows.map((r) => r.deposits)), loans: add(rows.map((r) => r.loans)) }; }).filter((r) => r.customers > 0);
  const unmatchedAll = add(unmatchedBought.map((b) => b.own));
  const byPlace = [...PLACES, OUTSIDE].map((p) => { const pr = people.filter((r) => r.place === p.id), br = businesses.filter((r) => r.place === p.id); return { place: p.id, name: p.name, income: p.income, customers: add([...pr, ...br].map((r) => r.customers)), deposits: add([...pr, ...br].map((r) => r.deposits)), loans: add([...pr, ...br].map((r) => r.loans)) + (p.id === OUTSIDE.id ? unmatchedAll : 0), smallCount: add(br.map((r) => r.smallCount)) + (p.id === OUTSIDE.id ? unmatchedBought.filter((b) => b.whole <= SMALL_BUSINESS_LIMIT).length : 0), small: add(br.map((r) => r.small)) + (p.id === OUTSIDE.id ? add(unmatchedBought.filter((b) => b.whole <= SMALL_BUSINESS_LIMIT).map((b) => b.own)) : 0) }; });
  const smallByRevenue = revOrder.map((rev) => { const xs = smallList.filter((s) => s.revenue === rev); return { revenue: rev, label: REVENUE_WORD[rev], count: xs.length, amount: add(xs.map((s) => s.owed)) }; });

  const services = await many(q, "select id, kind, name, place, day, note from community_service order by day desc, id desc");
  const comments = await many<{ id: number; day: Day; who: string; text: string; about: string | null; answer: string | null; answered: Day | null }>(q, "select id, day, who, text, about, answer, answered from community_comment order by day desc, id desc");
  const y = Number(day.slice(0, 4)), recent = comments.filter((c) => Number(c.day.slice(0, 4)) >= y - 2);

  // Loan-to-deposit ratio at each quarter end of last year, from day_balance, for the small bank public file.
  const qEnds = [`${y - 1}-03-31`, `${y - 1}-06-30`, `${y - 1}-09-30`, `${y - 1}-12-31`];
  const dbRows = await many<{ day: Day; gl: string; balance: Cents }>(q, "select day, gl, balance from day_balance where day = any($1::date[]) order by day", [qEnds]);
  const ltd = qEnds.map((d) => {
    const rows = dbRows.filter((r) => r.day === d); if (!rows.length) return { day: d, ratio: null as number | null };
    const loansAt = add(rows.filter((r) => ["1200", "1205", "1210", "1240"].includes(r.gl)).map((r) => r.balance)), depAt = -add(rows.filter((r) => r.gl === "2000").map((r) => r.balance));
    return { day: d, ratio: depAt > 0 ? Math.round((loansAt / depAt) * 10000) / 100 : null };
  });
  const products = await many<{ name: string }>(q, "select name from product where active order by id");
  const nonGovDeposits = add(byPlace.map((p) => p.deposits)), nonGovLoans = add(byPlace.map((p) => p.loans));
  const rules = await loadRules(q, bank.cfg.kind), smallRule = ruleOn(rules, "cra-small", bank.cfg.kind, day), midRule = ruleOn(rules, "cra-intermediate", bank.cfg.kind, day);
  const priorEnds = [`${y - 2}-12-31`, `${y - 1}-12-31`];
  const dbEnds = await many<{ day: Day; total: Cents }>(q, "select day, coalesce(sum(case when left(gl, 1) = '1' then balance else 0 end), 0)::bigint total from day_balance where day = any($1::date[]) group by day", [priorEnds]);
  const assetsAt = priorEnds.map((d) => dbEnds.find((r) => r.day === d)?.total ?? null);
  let size: { small: number; intermediate: number; cite: string; url: string; assets: (Cents | null)[]; class: "small" | "intermediate" | "large" | "unknown"; note: string } | null = null;
  if (smallRule && midRule) {
    const S = Number(smallRule.value), M = Number(midRule.value);
    let cls: "small" | "intermediate" | "large" | "unknown" = "unknown";
    if (assetsAt[0] !== null && assetsAt[1] !== null) {
      const a0 = assetsAt[0]!, a1 = assetsAt[1]!;
      cls = a0 < S || a1 < S ? (a0 >= M && a1 >= M ? "intermediate" : "small") : "large";
    }
    size = { small: S, intermediate: M, cite: smallRule.cite, url: smallRule.url, assets: assetsAt, class: cls, note: "We read 12 CFR 25 and 345 at eCFR and the Federal Register on December 26, 2026. The 2023 community lending rule is enjoined, so the rule in effect on March 29, 2024 applies. The size class uses total assets at December 31 of the prior two calendar years. A proposed rule of August 12, 2026 (91 FR 52114) is not final." };
  }

  const publicFile = [
    { item: "Written comments from the public for this year and the two years before", status: recent.length ? "here" : "empty", detail: `${recent.length} comments in the last three years; ${recent.filter((c) => c.answer).length} have an answer.` },
    { item: "Public part of the latest community lending evaluation", status: "missing", detail: "We have no examination report yet." },
    { item: "List of branches, street addresses and census tracts", status: "here", detail: `Main office: ${bank.cfg.name}, ${AREA}. One office in this prototype.` },
    { item: "Branches opened or closed this year and the two years before", status: "here", detail: "No branch opened or closed in the records." },
    { item: "Retail banking services, products and fees", status: "here", detail: `${products.length} account products; ${services.length} community services are listed on this page.` },
    { item: "Map of the assessment area and its places", status: "here", detail: `${PLACES.length} made-up places with income levels, and the outside area.` },
    { item: "Loan-to-deposit ratio for each quarter of last year (small banks)", status: ltd.some((x) => x.ratio !== null) ? "here" : "not known", detail: ltd.some((x) => x.ratio !== null) ? ltd.map((x) => `${x.day}: ${x.ratio === null ? "not known" : `${x.ratio.toFixed(2)}%`}`).join("; ") : "We have no closed days at the end of last year." }
  ];

  return {
    area: AREA, rule: PLACE_RULE, day, places: [...PLACES, OUTSIDE].map((p) => ({ id: p.id, name: p.name, income: p.income, incomeLabel: INCOME_WORD[p.income] })),
    people, businesses, byIncome, byPlace, small: { count: smallList.length, amount: add(smallList.map((s) => s.owed)), limit: SMALL_BUSINESS_LIMIT, byRevenue: smallByRevenue, rows: smallList.slice(0, 50) },
    totals: { assets: tot.assets, deposits: nonGovDeposits, loans: nonGovLoans, govDeposits, loanToDeposit: nonGovDeposits > 0 ? Math.round((nonGovLoans / nonGovDeposits) * 10000) / 100 : null },
    size, services, comments, publicFile, products: products.map((p) => p.name)
  };
}

export const INCOME_OPTIONS = Object.entries(INCOME_WORD) as [Income, string][];
export const REVENUE_OPTIONS = Object.entries(REVENUE_WORD) as [Revenue, string][];
