// Risk: bonds, cash plan, what-if rates, borrowing, money for bad loans (CECL), concentration and the full owners' money test.
import { add, addBusinessDays, addDays, addMonths, against, BANK_WEIGHTS, bondPrice, bondValue, capitalRatios, ceclCalc, checkAll, creClass, CU_WEIGHTS, curveYield, daysBetween, daysLate, dec, exposureClass, GL, isBusinessDay, isMonthEnd, maturity, MADE_UP_CURVE, NEV_TEST, nevClass, nightInterest, RATE_DEFAULTS, rateWhatIf, riskWeightedAssets, RuleError, ruleOn, split, toCents, yearOf } from "@cb/engine";
import type { Cents, CeclGroup, CurvePoint, Day, ExposureClass, LoanState, LoanTerms, RateAssumptions, RateItem } from "@cb/engine";
import { z } from "zod";
import { BOSSES, date, def, id, longText, money, rate, text } from "../define.ts";
import type { Role } from "../define.ts";
import { loadRules, many, one } from "../db.ts";
import type { Bank, Q } from "../db.ts";
import { post, totals, trial } from "../ledger.ts";
import type { Ctx } from "../ledger.ts";
import { AREAS, area } from "../registry.ts";
import { addTask, finishTask } from "../shared.ts";
import { standing } from "../standing.ts";
import { usd } from "../work.ts";

const SEES: Role[] = ["teller", "lender", "manager", "operations", "compliance", "auditor"];
const bondId = z.string().regex(/^B-\d{3,6}$/, "Write a bond number like B-001.");
const next = async (c: Ctx, seq: string): Promise<number> => (await one<{ n: number }>(c.q, "select nextval($1::regclass) n", [seq]))!.n;

// ---- Assumptions and board limits. Defaults apply until a manager saves a value. ----
interface CashAssume { checking: number; savings: number; certAtMaturity: number; moderateMult: number; severeMult: number; moderateMiss: number; severeMiss: number; moderateLine: number; severeLine: number; moderateHaircut: number; severeHaircut: number }
const CASH_ASSUME: CashAssume = { checking: 3, savings: 2, certAtMaturity: 100, moderateMult: 2, severeMult: 4, moderateMiss: 10, severeMiss: 25, moderateLine: 50, severeLine: 0, moderateHaircut: 5, severeHaircut: 10 };
interface Limits { creConstruction: number; creTotal: number; purpose: number; borrowerKind: number; place: number; topDepositor: number; nii12: number; nii24: number; eve: number; nevRatio: number; nevSensitivity: number; uninsured: number }
const LIMITS: Limits = { creConstruction: 100, creTotal: 300, purpose: 30, borrowerKind: 60, place: 80, topDepositor: 25, nii12: 10, nii24: 10, eve: 20, nevRatio: NEV_TEST.lowRatio, nevSensitivity: NEV_TEST.lowSensitivity, uninsured: 30 };
interface CeclAssume { lateDays: number; late30: number; late90: number }
const CECL_ASSUME: CeclAssume = { lateDays: 30, late30: 20, late90: 50 };
const DEFAULT_CONTACTS: { role: string; name: string; phone: string; sort: number }[] = [
  { role: "Manager", name: "The manager on duty", phone: "303-555-0101", sort: 10 },
  { role: "Board chair", name: "The chair of the board", phone: "303-555-0102", sort: 20 },
  { role: "Fed contact (pretend)", name: "Our Federal Reserve contacts", phone: "303-555-0103", sort: 30 },
  { role: "FHLB contact (pretend)", name: "Our Federal Home Loan Bank contacts", phone: "303-555-0104", sort: 40 },
];
const STEPS: string[] = [
  "Call the manager and the chair of the board. Check the cash in the vault and the money at the Federal Reserve.",
  "Stop large cash withdrawals that were not planned. Keep enough cash for payroll and checks that are due.",
  "Do not buy bonds or pay out new loans today.",
  "Use the sources in order: cash, Fed account, other banks, bonds not pledged, credit lines.",
  "If money is still short, sell bonds not pledged and borrow on the lines. Call the regulator.",
  "Write down what happened and tell the board at the next meeting.",
];
interface Meta<T> { value: T; day: Day | null; by: string | null }
async function latest<T extends object>(q: Q, name: string, base: T): Promise<Meta<T>> {
  const r = await one<{ value: Partial<T>; day: Day; made_by: string }>(q, "select value, day, made_by from risk_assumption where name = $1 order by id desc limit 1", [name]);
  return r ? { value: { ...base, ...r.value } as T, day: r.day, by: r.made_by } : { value: base, day: null, by: null };
}
const saveAssume = async (c: Ctx, name: string, value: object): Promise<void> => { await c.q.query("insert into risk_assumption (name, value, day, made_by) values ($1,$2,$3,$4)", [name, JSON.stringify(value), c.day, c.staff]); };
const dbCurve = async (q: Q): Promise<CurvePoint[]> => {
  const rows = await many<{ years: string; yield: string }>(q, "select years::text years, yield::text yield from risk_yield order by years");
  return rows.length ? rows.map((r) => ({ years: Number(r.years), yield: r.yield })) : [...MADE_UP_CURVE];
};
const priceOf = (curve: readonly CurvePoint[], coupon: string, matures: Day, day: Day): string => {
  if (matures <= day) return "100.0000";
  const years = daysBetween(day, matures) / 365;
  return bondPrice(coupon, curveYield(curve, years), years);
};

// ---- Bonds. ----
interface BondRow { id: string; issuer: string; what: string; gl: string; amount: Cents; cost: Cents; rate: string; matures: Day; accrued: string; book: string; bought: Day | null; price: string | null; value: Cents | null; valued: Day | null; pledged: string | null; sold: Day | null }
const bondText = (b: BondRow, price: string): { value: Cents; gain: Cents } => { const value = bondValue(b.amount, price); return { value, gain: value - (b.cost > 0 ? b.cost : b.amount) }; };

// ---- Borrowing (the Federal Home Loan Bank and the Fed are pretend here). ----
interface LineRow { id: string; lender: string; name: string; limit_amount: Cents; rate: string; bond_cut: string; loan_cut: string; active: boolean; opened: Day; note: string }
interface BorrowRow { id: string; line: string; lender: string; name: string; drawn: Cents; rate: string; opened: Day; matures: Day | null; closed: Day | null; accrued: string; collateral: { bonds?: string[]; loans?: string[] } }
const capacityOfBond = (value: Cents, cutPct: string): Cents => toCents(dec(value).times(dec(100).minus(cutPct)).div(100));
async function borrowDetails(q: Q, b: BorrowRow, curve: readonly CurvePoint[], day: Day, line?: LineRow): Promise<object> {
  const l = line ?? (await one<LineRow>(q, "select * from risk_line where id = $1", [b.line]))!;
  let capacity = 0;
  const bonds: { id: string; issuer: string; value: Cents; cut: string; support: Cents }[] = [];
  for (const bid of b.collateral.bonds ?? []) {
    const x = await one<BondRow>(q, "select * from bond where id = $1", [bid]);
    if (!x || x.amount <= 0) continue;
    const value = bondValue(x.amount, priceOf(curve, x.rate, x.matures, day)), support = capacityOfBond(value, l.bond_cut);
    capacity += support; bonds.push({ id: x.id, issuer: x.issuer, value, cut: l.bond_cut, support });
  }
  const loans: { id: string; principal: Cents; cut: string; support: Cents }[] = [];
  for (const lid of b.collateral.loans ?? []) {
    const x = await one<{ state: LoanState | null; weights: number[] }>(q, "select l.state || jsonb_build_object('owed', l.owed) state, l.weights from loan l where l.id = $1 and l.status = 'active'", [lid]);
    if (!x?.state) continue;
    const own = split(x.state.principal, x.weights)[0]!, support = capacityOfBond(own, l.loan_cut);
    capacity += support; loans.push({ id: lid, principal: own, cut: l.loan_cut, support });
  }
  return { ...b, accrued: toCents(dec(b.accrued)), collateral: { bonds, loans }, capacity, lenderName: `${l.name} (pretend)` };
}

// ---- CECL (money for bad loans). ----
const DEFAULT_GROUPS: CeclGroup[] = [
  { id: "commercial", name: "Business and farm", purposes: ["Business", "Farm", "Small business", "Clean energy"], historyRate: "0.45", forecast: "1", reason: "Our own loss history is short. This start rate is an assumption: a three-year average loss rate for this kind of loan, using the idea of the NCUA Simplified CECL Tool." },
  { id: "residential", name: "Home and housing", purposes: ["Home", "Housing"], historyRate: "0.10", forecast: "1", reason: "Our own loss history is short. This start rate is an assumption: a low loss rate for first-lien home loans, using the idea of the NCUA Simplified CECL Tool." },
  { id: "consumer", name: "Car and personal", purposes: ["Car", "Personal"], historyRate: "0.80", forecast: "1", reason: "Our own loss history is short. This start rate is an assumption: a three-year average loss rate for consumer loans, using the idea of the NCUA Simplified CECL Tool." },
  { id: "construction", name: "Building and land", purposes: ["Building", "Construction", "Land"], historyRate: "0.60", forecast: "1", reason: "Our own loss history is short. This start rate is an assumption: a three-year average loss rate for building loans, using the idea of the NCUA Simplified CECL Tool." },
  { id: "other", name: "Other loans", purposes: [], historyRate: "1.00", forecast: "1", reason: "Our own loss history is short. This start rate is an assumption for loans that fit no group." },
];
interface GroupRow { id: string; name: string; purposes: string[]; history_rate: string; forecast: string; reason: string; day: Day; made_by: string }
async function groupsOf(q: Q): Promise<{ groups: CeclGroup[]; saved: Map<string, GroupRow> }> {
  const rows = await many<GroupRow>(q, "select * from cecl_group order by id"), saved = new Map(rows.map((r) => [r.id, r]));
  const groups: CeclGroup[] = DEFAULT_GROUPS.map((d) => { const x = saved.get(d.id); return x ? { id: x.id, name: x.name, purposes: x.purposes, historyRate: x.history_rate, forecast: x.forecast, reason: x.reason } : d; });
  for (const x of rows) if (!DEFAULT_GROUPS.some((d) => d.id === x.id)) { groups.push({ id: x.id, name: x.name, purposes: x.purposes, historyRate: x.history_rate, forecast: x.forecast, reason: x.reason }); saved.set(x.id, x); }
  return { groups, saved };
}
const groupFor = (purpose: string, groups: readonly CeclGroup[]): string => groups.find((g) => g.purposes.some((p) => p.toLowerCase() === purpose.toLowerCase()))?.id ?? "other";
export async function ceclNow(q: Q, bank: Bank, day: Day): Promise<{ total: Cents; simple: Cents; reserveNow: Cents; rows: ReturnType<typeof ceclCalc>["rows"]; byGroup: ReturnType<typeof ceclCalc>["byGroup"]; groups: CeclGroup[]; saved: Map<string, GroupRow>; assume: Meta<CeclAssume> }> {
  const { groups, saved } = await groupsOf(q), assume = await latest(q, "cecl", CECL_ASSUME);
  const loans: { id: string; group: string; principal: Cents; daysLate: number; matures: Day }[] = [];
  const own = await many<{ id: string; purpose: string; terms: LoanTerms; state: LoanState; weights: number[] }>(q, "select l.id, l.purpose, l.terms, l.state || jsonb_build_object('owed', l.owed) state, l.weights from loan l where l.status = 'active'");
  for (const l of own) {
    const principal = split(l.state.principal, l.weights)[0]!;
    if (principal > 0) loans.push({ id: l.id, group: groupFor(l.purpose, groups), principal, daysLate: daysLate(l.state), matures: maturity(l.terms) });
  }
  for (const b of await many<{ id: string; borrower: string; purpose: string; matures: Day; days_late: number; principal: Cents }>(q, "select id, borrower, purpose, matures, days_late, (part->>'principal')::bigint principal from bought where status = 'active' and part is not null")) {
    if (b.principal > 0) loans.push({ id: b.id, group: groupFor(b.purpose, groups), principal: b.principal, daysLate: b.days_late, matures: b.matures });
  }
  const r = ceclCalc(loans, groups, day, { lateDays: assume.value.lateDays, late30: String(assume.value.late30), late90: String(assume.value.late90) }), t = await trial(q), simple = toCents(dec(totals(t).loans).times(bank.cfg.reservePercent).div(100));
  return { total: r.total, simple, reserveNow: Math.max(0, -(t.get(GL.reserve) ?? 0)), rows: r.rows, byGroup: r.byGroup, groups, saved, assume };
}
const quarterOf = (day: Day): string => `${yearOf(day)} Q${Math.floor((Number(day.slice(5, 7)) - 1) / 3) + 1}`;

// ---- Cash plan (M3). ----
const cityOf = (address: string | null): string => { const x = address?.split(",").at(-1)?.trim(); return x || "Unknown place"; };
interface Flow { day: Day; what: string; amount: Cents; kind: string }
interface CtxCash { q: Q; bank: Bank; day: Day }
async function cashFlows(x: CtxCash, assume: CashAssume): Promise<{ base: Flow[]; nmd: { id: string; name: string; type: string; amount: Cents }[]; certs: Flow[]; loans: Flow[]; bonds: Flow[]; transfers: Flow[] }> {
  const { q, day } = x, end = addDays(day, 365), base: Flow[] = [], loans: Flow[] = [], bonds: Flow[] = [], transfers: Flow[] = [], certs: Flow[] = [];
  for (const l of await many<{ id: string; state: LoanState }>(q, "select l.id, l.state || jsonb_build_object('owed', l.owed) state from loan l where l.status = 'active'")) {
    for (const o of l.state.owed) { const due = o.amount - o.paid; if (due > 0 && o.due >= day && o.due <= end) loans.push({ day: o.due, what: `Loan ${l.id} payment`, amount: due, kind: "loan" }); }
  }
  for (const b of await many<{ id: string; issuer: string; what: string; amount: Cents; matures: Day }>(q, "select id, issuer, what, amount, matures from bond where amount > 0 and matures between $1 and $2 order by matures", [day, end])) bonds.push({ day: b.matures, what: `Bond ${b.id} ends: ${b.issuer}`, amount: b.amount, kind: "bond" });
  for (const t of await many<{ id: number; amount: Cents; status: string; effective: Day | null }>(q, "select id, amount, status, effective from transfer where status in ('waiting','sent') order by id")) transfers.push({ day: t.status === "sent" && t.effective ? t.effective : addBusinessDays(day, 1), what: `Transfer ${t.id} to another bank`, amount: t.amount, kind: "transfer" });
  for (const c of await many<{ id: string; amount: Cents; matures: Day }>(q, "select d.id, -a.balance::bigint amount, d.matures from deposit d join acct a on a.id = d.id join product p on p.id = d.product where d.status = 'open' and p.type = 'certificate' and d.matures between $1 and $2 order by d.matures", [day, end])) certs.push({ day: c.matures, what: `Certificate ${c.id} ends`, amount: c.amount, kind: "cert" });
  const nmd = await many<{ id: string; name: string; type: string; amount: Cents }>(q, "select p.id, p.name, p.type, sum(-a.balance)::bigint amount from deposit d join acct a on a.id = d.id join product p on p.id = d.product where d.status = 'open' and p.type <> 'certificate' group by p.id, p.name, p.type order by p.type, p.id");
  const rateOf = (type: string): number => (type === "checking" ? assume.checking : assume.savings);
  for (const n of nmd) {
    let bal = n.amount;
    for (let m = 1; m <= 12 && bal > 0; m++) {
      const r = Math.min(100, rateOf(n.type)) / 100, out = Math.min(bal, Math.round(bal * r));
      if (out > 0) base.push({ day: addMonths(day, m), what: `${n.name}: money that can leave`, amount: out, kind: "runoff" });
      bal -= out;
    }
  }
  return { base, nmd, certs, loans, bonds, transfers };
}

// ---- Owners' money full test (M1) and concentration (M7). ----
interface LoanFact { id: string; borrower: string; root: string; rootName: string; kind: string; place: string; purpose: string; amount: Cents; daysLate: number }
async function loanFacts(q: Q): Promise<{ loans: LoanFact[]; cust: Map<string, { id: string; name: string; kind: string; linked_to: string | null; root: string; address: string | null }>; byName: Map<string, string> }> {
  const custRows = await many<{ id: string; name: string; kind: string; linked_to: string | null; root: string; address: string | null }>(q, "select c.id, c.name, c.kind, c.linked_to, coalesce(c.linked_to, c.id) root, c.address from customer c"), cust = new Map(custRows.map((c) => [c.id, c])), byName = new Map(custRows.map((c) => [c.name.toLowerCase(), c.id]));
  const loans: LoanFact[] = [];
  for (const l of await many<{ id: string; customer: string; purpose: string; state: LoanState; weights: number[] }>(q, "select l.id, l.customer, l.purpose, l.state || jsonb_build_object('owed', l.owed) state, l.weights from loan l where l.status = 'active'")) {
    const amount = split(l.state.principal, l.weights)[0]!, c = cust.get(l.customer);
    if (amount > 0 && c) { const root = cust.get(c.root) ?? c; loans.push({ id: l.id, borrower: c.name, root: root.id, rootName: root.name, kind: c.kind, place: cityOf(c.address), purpose: l.purpose, amount, daysLate: daysLate(l.state) }); }
  }
  for (const b of await many<{ id: string; borrower: string; purpose: string; days_late: number; principal: Cents }>(q, "select id, borrower, purpose, days_late, (part->>'principal')::bigint principal from bought where status = 'active' and part is not null")) {
    if (b.principal <= 0) continue;
    const cid = byName.get(b.borrower.toLowerCase()), c = cid ? cust.get(cid) : undefined, root = c ? cust.get(c.root) ?? c : undefined;
    loans.push({ id: b.id, borrower: b.borrower, root: root?.id ?? `name:${b.borrower.toLowerCase()}`, rootName: root?.name ?? b.borrower, kind: root?.kind ?? "shared", place: root ? cityOf(root.address) : "Unknown place", purpose: b.purpose, amount: b.principal, daysLate: b.days_late });
  }
  return { loans, cust, byName };
}
async function exposuresOf(q: Q, t: Map<string, Cents>, loans: readonly LoanFact[]): Promise<{ cls: ExposureClass; amount: Cents }[]> {
  const out: { cls: ExposureClass; amount: Cents }[] = [], bal = (code: string): Cents => t.get(code) ?? 0, push = (cls: ExposureClass, amount: Cents): void => { if (amount !== 0) out.push({ cls, amount }); };
  push("cash", bal("1000") + bal("1005"));
  push("depository", bal("1006") + bal("1008"));
  push("govt", bal("1100") + bal("1120"));
  push("muni", bal("1110"));
  push("other", bal("1010") + bal("1220") + bal("1230") + bal("1240") + bal("1245") + bal("1290") + bal("1300") + bal("1310") + bal("1315") + bal("1320") + bal("1330") + bal("1400"));
  for (const l of loans) push(exposureClass(l.purpose, l.daysLate), l.amount);
  const total = add(out.map((e) => e.amount)), diff = totals(t).assets - total;
  if (diff !== 0) push("other", diff);
  return out;
}
async function spreadCalc(q: Q, bank: Bank, day: Day): Promise<object> {
  const rules = await loadRules(q, bank.cfg.kind), lim = (await latest(q, "limits", LIMITS)).value, t = await trial(q), s = totals(t);
  const { loans } = await loanFacts(q), totalLoans = add(loans.map((l) => l.amount)), capital = s.ownersMoney;
  const group = (key: (l: LoanFact) => string, limit: number, limitName: string): { name: string; amount: Cents; share: number; status: string; limit: number }[] => {
    const m = new Map<string, Cents>(); for (const l of loans) m.set(key(l), (m.get(key(l)) ?? 0) + l.amount);
    return [...m].map(([name, amount]) => { const share = totalLoans > 0 ? (amount / totalLoans) * 100 : 0; return { name, amount, share, status: against(share, limit, "max"), limit }; }).sort((a, b) => b.amount - a.amount);
  };
  const purposes = group((l) => l.purpose, lim.purpose, "purpose"), KINDS: Record<string, string> = { person: "People", business: "Businesses", nonprofit: "Nonprofits", government: "Government", shared: "Shared loans (other leads)" };
  const kinds = group((l) => KINDS[l.kind] ?? l.kind, lim.borrowerKind, "borrower kind"), places = group((l) => l.place, lim.place, "place");
  const construction = add(loans.filter((l) => creClass(l.purpose) === "construction").map((l) => l.amount)), creTotal = construction + add(loans.filter((l) => creClass(l.purpose) === "cre").map((l) => l.amount));
  const cRule = ruleOn(rules, "cre-construction", bank.cfg.kind, day), tRule = ruleOn(rules, "cre-total", bank.cfg.kind, day), crePct = (v: Cents): number => (capital > 0 ? (v / capital) * 100 : 0);
  const cre = { applicable: !!cRule && !!tRule, construction, creTotal, capital, constructionPct: crePct(construction), crePct: crePct(creTotal), constructionLimit: lim.creConstruction, totalLimit: lim.creTotal, constructionGuidance: cRule ? Number(cRule.value) : lim.creConstruction, totalGuidance: tRule ? Number(tRule.value) : lim.creTotal, constructionStatus: cRule ? against(crePct(construction), lim.creConstruction, "max") : null, totalStatus: tRule ? against(crePct(creTotal), lim.creTotal, "max") : null };
  const oneRule = ruleOn(rules, "one-borrower", bank.cfg.kind, day), onePct = Number(oneRule?.value ?? 15), bMap = new Map<string, { name: string; amount: Cents }>();
  for (const l of loans) { const x = bMap.get(l.root) ?? { name: l.rootName, amount: 0 }; x.amount += l.amount; bMap.set(l.root, x); }
  const largestBorrowers = [...bMap.values()].sort((a, b) => b.amount - a.amount).slice(0, 10).map((x) => { const pct = capital > 0 ? (x.amount / capital) * 100 : 0; return { ...x, pct, limitPct: onePct, limitCents: Math.floor((capital * onePct) / 100), status: against(pct, onePct, "max") }; });
  const dep = await many<{ root: string; name: string; amount: Cents }>(q, "select coalesce(c.linked_to, c.id) root, coalesce(r.name, c.name) name, sum(-a.balance)::bigint amount from deposit d join acct a on a.id = d.id join customer c on c.id = d.customer left join customer r on r.id = c.linked_to where d.status = 'open' group by 1, 2 order by 3 desc limit 10");
  const largestDepositors = dep.map((d) => { const share = s.deposits > 0 ? (d.amount / s.deposits) * 100 : 0; return { ...d, share, limit: lim.topDepositor, status: against(share, lim.topDepositor, "max") }; });
  // Full owners' money test.
  const rulesSimple = checkAll(rules, bank.cfg.kind, day, await standing(q)).find((f) => f.id === "capital") ?? null, expo = await exposuresOf(q, t, loans);
  let full: object;
  if (bank.cfg.kind === "bank" || bank.cfg.kind === "npo") {
    const kind = bank.cfg.kind, rwa = riskWeightedAssets(expo, BANK_WEIGHTS), ratios = capitalRatios(capital, rwa);
    const val = (rid: string, fallback: string): number => Number(ruleOn(rules, rid, kind, day)?.value ?? fallback);
    const minCet1 = val("min-cet1", "4.5"), minT1 = val("min-tier1", "6"), minTot = val("min-total", "8"), buf = val("capital-buffer", "2.5");
    full = { applies: "full", rwa, capital, exposures: expo, ratios, mins: { cet1: minCet1, tier1: minT1, total: minTot }, withBuffer: { cet1: minCet1 + buf, tier1: minT1 + buf, total: minTot + buf }, status: { cet1: against(ratios.cet1, minCet1 + buf, "min"), tier1: against(ratios.tier1, minT1 + buf, "min"), total: against(ratios.total, minTot + buf, "min") } };
  } else if (bank.cfg.kind === "cu") {
    const nwRule = ruleOn(rules, "capital", "cu", day), nwLimit = Number(nwRule?.value ?? 7), nw = s.assets > 0 ? (capital / s.assets) * 100 : 100;
    const complex = Number(ruleOn(rules, "cu-complex", "cu", day)?.value ?? 50000000000), applies = s.assets > complex;
    let risk: object | null = null;
    if (applies) {
      const rwa = riskWeightedAssets(expo, CU_WEIGHTS), num = capital + Math.max(0, -(t.get(GL.reserve) ?? 0)), rbc = rwa > 0 ? (num / rwa) * 100 : 0;
      const well = Number(ruleOn(rules, "cu-rbc-well", "cu", day)?.value ?? 10), ok = Number(ruleOn(rules, "cu-rbc-adequate", "cu", day)?.value ?? 8);
      risk = { rwa, numerator: num, ratio: rbc, well, adequate: ok, wellStatus: against(rbc, well, "min"), adequateStatus: against(rbc, ok, "min") };
    }
    full = { applies: "cu", netWorth: nw, netWorthLimit: nwLimit, netWorthStatus: against(nw, nwLimit, "min"), complexLimit: complex, assets: s.assets, riskBasedApplies: applies, risk };
  } else full = { applies: "none", note: "The full risk test is built for banks, nonprofit-owned banks and credit unions. The city bank is an extra." };
  return { totalLoans, capital, purposes, kinds, places, cre, largestBorrowers, largestDepositors, deposits: s.deposits, simple: rulesSimple, full, limits: lim };
}

export default area({
  id: "risk",
  tables: [["risk_yield", "years"], ["bond_trade", "id"], ["bond_price", "bond, day"], ["risk_line", "id"], ["borrow", "id"], ["risk_assumption", "id"], ["risk_contact", "id"], ["cecl_group", "id"], ["cecl_paper", "id"]],
  sequences: ["bond_no", "bond_trade_no", "risk_line_no", "borrow_no", "risk_assumption_id_seq", "risk_contact_id_seq", "cecl_paper_no"],
  commands: {
    "bond.buy": def({
      title: "Buy a bond", who: BOSSES,
      input: z.strictObject({ issuer: text, what: text, safe: z.boolean().default(true), amount: money, rate, matures: date, book: z.enum(["hold", "sale"]).default("hold") }),
      second: () => "Buying a bond needs a second person.",
      run: async (c, x) => {
        if (x.matures <= c.day) throw new RuleError("The end date of the bond must be after today.");
        await c.q.query("select pg_advisory_xact_lock(3)");
        const gl = x.safe ? GL.safeBonds : GL.localBonds, n = (await one<{ n: number }>(c.q, "select greatest(99, coalesce(max(substring(id from 3)::int), 0)) + 1 n from bond where id ~ '^B-[0-9]+$'"))!.n, idv = `B-${String(n).padStart(3, "0")}`;
        await c.q.query("insert into bond (id, issuer, what, gl, amount, cost, rate, matures, book, bought) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)", [idv, x.issuer, x.what, gl, x.amount, x.amount, x.rate, x.matures, x.book, c.day]);
        const entry = await post(c, { kind: "bonds", memo: `Bought: ${x.issuer}, ${x.what}` }, [[gl, x.amount], [GL.fed, -x.amount]]);
        const tid = `BT-${String(await next(c, "bond_trade_no")).padStart(4, "0")}`;
        await c.q.query("insert into bond_trade (id, bond, day, side, issuer, what, rate, matures, gl, face, price, value, accrued, gain, cost, book, made_by, entry) values ($1,$2,$3,'buy',$4,$5,$6,$7,$8,$9,'100.0000',$10,0,0,$9,$11,$12,$13)", [tid, idv, c.day, x.issuer, x.what, x.rate, x.matures, gl, x.amount, x.amount, x.book, c.staff, entry]);
        return { bond: idv };
      },
    }),
    "bond.sell": def({
      title: "Sell a bond", who: BOSSES, input: z.strictObject({ bond: bondId }),
      second: () => "Selling a bond needs a second person.",
      run: async (c, x) => {
        const b = await one<BondRow>(c.q, "select * from bond where id = $1 for update", [x.bond]);
        if (!b || b.amount <= 0) throw new RuleError(`There is no bond ${x.bond} to sell. It was sold or ended.`);
        if (b.pledged) throw new RuleError(b.pledged === "public" ? "This bond protects government money. It cannot be sold while it is pledged." : `This bond protects borrowing ${b.pledged}. Pay that borrowing back first.`);
        const price = priceOf(await dbCurve(c.q), b.rate, b.matures, c.day), value = bondValue(b.amount, price), accrued = toCents(dec(b.accrued)), cost = b.cost > 0 ? b.cost : b.amount, gain = value - cost;
        const lines: [string, Cents][] = [[GL.fed, value + accrued], [b.gl, -cost], [GL.bondInterest, -accrued]];
        if (gain > 0) lines.push([GL.inGains, -gain]); else if (gain < 0) lines.push([GL.coLosses, cost - value]);
        const entry = await post(c, { kind: "bonds", memo: `Sold: ${b.issuer}, ${b.what}` }, lines);
        await c.q.query("update bond set amount = 0, accrued = 0, sold = $2, price = $3, value = 0, pledged = null where id = $1", [b.id, c.day, price]);
        const tid = `BT-${String(await next(c, "bond_trade_no")).padStart(4, "0")}`;
        await c.q.query("insert into bond_trade (id, bond, day, side, issuer, what, rate, matures, gl, face, price, value, accrued, gain, cost, book, made_by, entry) values ($1,$2,$3,'sell',$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)", [tid, b.id, c.day, b.issuer, b.what, b.rate, b.matures, b.gl, b.amount, price, value, accrued, gain, cost, b.book, c.staff, entry]);
        return { bond: b.id, price, value, accrued, gain };
      },
    }),
    "bond.pledge": def({
      title: "Pledge a bond to government money", who: BOSSES, input: z.strictObject({ bond: bondId, to: z.enum(["none", "public"]) }),
      second: () => "Pledging a bond needs a second person.",
      run: async (c, x) => {
        const b = await one<BondRow>(c.q, "select * from bond where id = $1 for update", [x.bond]);
        if (!b || b.amount <= 0) throw new RuleError(`There is no active bond ${x.bond}.`);
        if (b.pledged && b.pledged !== "public" && (x.to === "public" || x.to === "none")) throw new RuleError(`This bond protects borrowing ${b.pledged}. Pay that borrowing back first.`);
        await c.q.query("update bond set pledged = $2 where id = $1", [b.id, x.to === "none" ? null : "public"]);
        return { bond: b.id, pledged: x.to === "none" ? null : "public" };
      },
    }),
    "borrow.line": def({
      title: "Open a credit line (pretend)", who: BOSSES,
      input: z.strictObject({ lender: z.enum(["FHLB", "Fed"]), limit: money, rate, bondCut: z.number().min(0).max(99).default(2), loanCut: z.number().min(0).max(99).default(20), name: text.optional(), note: text.optional() }),
      run: async (c, x) => {
        const n = await next(c, "risk_line_no"), idv = `FAC-${String(n).padStart(3, "0")}`, name = x.name ?? `${x.lender === "FHLB" ? "Federal Home Loan Bank" : "Federal Reserve"} line (pretend)`;
        await c.q.query("insert into risk_line (id, lender, name, limit_amount, rate, bond_cut, loan_cut, opened, note) values ($1,$2,$3,$4,$5,$6,$7,$8,$9)", [idv, x.lender, name, x.limit, x.rate, x.bondCut, x.loanCut, c.day, x.note ?? ""]);
        return { line: idv };
      },
    }),
    "borrow.take": def({
      title: "Borrow on a credit line (pretend)", who: BOSSES,
      input: z.strictObject({ line: text, amount: money, bonds: z.array(bondId).max(20).default([]), loans: z.array(id).max(20).default([]), matures: date.optional() }),
      second: () => "Borrowing money needs a second person.",
      run: async (c, x) => {
        const l = await one<LineRow>(c.q, "select * from risk_line where id = $1 and active", [x.line]);
        if (!l) throw new RuleError("There is no open credit line with that number.");
        if (x.matures && x.matures <= c.day) throw new RuleError("The payback date must be after today.");
        const used = (await one<{ n: Cents }>(c.q, "select coalesce(sum(drawn), 0)::bigint n from borrow where line = $1 and closed is null", [l.id]))!.n, avail = l.limit_amount - used;
        if (x.amount > avail) throw new RuleError(`This line has ${usd(Math.max(0, avail))} left.`);
        const bids = [...new Set(x.bonds)], lids = [...new Set(x.loans)], curve = await dbCurve(c.q);
        let capacity = 0;
        const bRows = bids.length ? await many<BondRow>(c.q, "select * from bond where id = any($1::text[]) for update", [bids]) : [];
        if (bRows.length !== bids.length) throw new RuleError("One of those bonds is not there.");
        for (const b of bRows) {
          if (b.amount <= 0) throw new RuleError(`Bond ${b.id} is sold or ended.`);
          if (b.pledged) throw new RuleError(`Bond ${b.id} already protects ${b.pledged === "public" ? "government money" : `borrowing ${b.pledged}`}.`);
          capacity += capacityOfBond(bondValue(b.amount, priceOf(curve, b.rate, b.matures, c.day)), l.bond_cut);
        }
        for (const lid of lids) {
          const loan = await one<{ state: LoanState | null; weights: number[] }>(c.q, "select l.state || jsonb_build_object('owed', l.owed) state, l.weights from loan l where l.id = $1 and l.status = 'active' for update of l", [lid]);
          if (!loan?.state) throw new RuleError(`Loan ${lid} is not active, so it cannot be pledged.`);
          if (await one(c.q, "select 1 from borrow where closed is null and collateral->'loans' ? $1", [lid])) throw new RuleError(`Loan ${lid} is already pledged for a borrowing.`);
          capacity += capacityOfBond(split(loan.state.principal, loan.weights)[0]!, l.loan_cut);
        }
        if (x.amount > capacity) throw new RuleError(`The pledged loans and bonds support ${usd(capacity)} after the cut. Add more collateral or borrow less.`);
        await c.q.query("select pg_advisory_xact_lock(4)");
        const bn = (await one<{ n: number }>(c.q, "select coalesce(max(substring(id from 3)::int), 0) + 1 n from borrow where id ~ '^B-[0-9]+$'"))!.n, idv = `B-${String(bn).padStart(5, "0")}`;
        await c.q.query("insert into acct (id, gl) values ($1, $2)", [idv, GL.borrowed]);
        await c.q.query("insert into borrow (id, line, lender, name, drawn, rate, opened, matures, collateral) values ($1,$2,$3,$4,$5,$6,$7,$8,$9)", [idv, l.id, l.lender, l.name, x.amount, l.rate, c.day, x.matures ?? null, JSON.stringify({ bonds: bids, loans: lids })]);
        if (bids.length) await c.q.query("update bond set pledged = $2 where id = any($1::text[])", [bids, idv]);
        await post(c, { kind: "borrow", memo: `Borrowed from ${l.name}, ${l.lender} (pretend)` }, [[GL.fed, x.amount], [idv, -x.amount]]);
        return { borrow: idv, capacity };
      },
    }),
    "borrow.pay": def({
      title: "Pay back borrowed money", who: BOSSES, input: z.strictObject({ borrow: id, amount: money }),
      second: () => "Paying back borrowed money needs a second person.",
      run: async (c, x) => {
        const b = await one<BorrowRow>(c.q, "select * from borrow where id = $1 and closed is null for update", [x.borrow]);
        if (!b) throw new RuleError("There is no open borrowing with that number.");
        if (x.amount > b.drawn) throw new RuleError(`Only ${usd(b.drawn)} is owed on ${b.id}.`);
        const interest = toCents(dec(b.accrued)), left = b.drawn - x.amount;
        const lines: [string, Cents][] = [[b.id, x.amount], [GL.borrowedInterest, interest], [GL.fed, -(x.amount + interest)]];
        await post(c, { kind: "borrow-pay", memo: `Paid back ${usd(x.amount)} of ${b.id}${interest ? ` and ${usd(interest)} interest` : ""}` }, lines);
        await c.q.query("update borrow set drawn = $2, accrued = 0, closed = $3 where id = $1", [b.id, left, left === 0 ? c.day : null]);
        if (left === 0) await c.q.query("update bond set pledged = null where pledged = $1", [b.id]);
        return { borrow: b.id, paid: x.amount, interest, closed: left === 0 };
      },
    }),
    "rate.assume": def({
      title: "Set the rate what-if assumptions", who: BOSSES,
      input: z.strictObject({ betaChecking: z.number().min(0).max(2), betaSavings: z.number().min(0).max(2), loanBeta: z.number().min(0).max(2), bondBeta: z.number().min(0).max(2), nmdLife: z.number().min(0.1).max(50), discountSpread: z.number().min(-10).max(20) }),
      run: async (c, x) => { await saveAssume(c, "rate", { betaChecking: x.betaChecking, betaSavings: x.betaSavings, loanBeta: x.loanBeta, bondBeta: x.bondBeta, nmdLife: x.nmdLife, discountSpread: x.discountSpread }); return { saved: true }; },
    }),
    "cash.assume": def({
      title: "Set the cash plan assumptions", who: BOSSES,
      input: z.strictObject({ checking: z.number().min(0).max(100), savings: z.number().min(0).max(100), certAtMaturity: z.number().min(0).max(100), moderateMult: z.number().min(0).max(10), severeMult: z.number().min(0).max(20), moderateMiss: z.number().min(0).max(100), severeMiss: z.number().min(0).max(100), moderateLine: z.number().min(0).max(100), severeLine: z.number().min(0).max(100), moderateHaircut: z.number().min(0).max(100), severeHaircut: z.number().min(0).max(100) }),
      run: async (c, x) => { await saveAssume(c, "cash", x); return { saved: true }; },
    }),
    "risk.limits": def({
      title: "Set the board limits for risk", who: BOSSES,
      input: z.strictObject({ creConstruction: z.number().min(0).max(1000), creTotal: z.number().min(0).max(1000), purpose: z.number().min(0).max(100), borrowerKind: z.number().min(0).max(100), place: z.number().min(0).max(100), topDepositor: z.number().min(0).max(100), nii12: z.number().min(0).max(100), nii24: z.number().min(0).max(100), eve: z.number().min(0).max(100), nevRatio: z.number().min(0).max(100), nevSensitivity: z.number().min(0).max(100), uninsured: z.number().min(0).max(100) }),
      second: () => "Board limits need a second person.",
      run: async (c, x) => { await saveAssume(c, "limits", x); return { saved: true }; },
    }),
    "plan.contact": def({
      title: "Set a phone role for a bad time", who: BOSSES,
      input: z.strictObject({ role: text, name: text, phone: text, sort: z.number().int().min(1).max(100).default(50) }),
      run: async (c, x) => {
        const r = await c.q.query("update risk_contact set name = $2, phone = $3, sort = $4, day = $5, made_by = $6 where role = $1 returning id", [x.role, x.name, x.phone, x.sort, c.day, c.staff]);
        if (r.rowCount) return { contact: r.rows[0].id };
        const ins = await one<{ id: number }>(c.q, "insert into risk_contact (role, name, phone, sort, day, made_by) values ($1,$2,$3,$4,$5,$6) returning id", [x.role, x.name, x.phone, x.sort, c.day, c.staff]);
        return { contact: ins!.id };
      },
    }),
    "cecl.group": def({
      title: "Set a bad-loan group", who: BOSSES,
      input: z.strictObject({ id: text, name: text, purposes: z.array(text).max(20).default([]), historyRate: z.number().min(0).max(100), forecast: z.number().min(0.01).max(20), reason: longText }),
      run: async (c, x) => {
        await c.q.query("insert into cecl_group (id, name, purposes, history_rate, forecast, reason, day, made_by) values ($1,$2,$3,$4,$5,$6,$7,$8) on conflict (id) do update set name = excluded.name, purposes = excluded.purposes, history_rate = excluded.history_rate, forecast = excluded.forecast, reason = excluded.reason, day = excluded.day, made_by = excluded.made_by", [x.id, x.name, x.purposes, String(x.historyRate), String(x.forecast), x.reason, c.day, c.staff]);
        return { group: x.id };
      },
    }),
    "cecl.assume": def({
      title: "Set the late-loan rules for bad loans", who: BOSSES,
      input: z.strictObject({ lateDays: z.number().int().min(1).max(360), late30: z.number().min(0).max(100), late90: z.number().min(0).max(100) }),
      run: async (c, x) => { await saveAssume(c, "cecl", { lateDays: x.lateDays, late30: x.late30, late90: x.late90 }); return { saved: true }; },
    }),
    "cecl.method": def({
      title: "Choose the method for money for bad loans", who: BOSSES,
      input: z.strictObject({ method: z.enum(["simple", "cecl"]) }),
      second: () => "Changing the method for bad loan money needs a second person.",
      run: async (c, x) => {
        await c.q.query("insert into setting (key, value) values ('reserve.method', $1) on conflict (key) do update set value = excluded.value", [JSON.stringify(x.method)]);
        return { method: x.method };
      },
    }),
    "cecl.paper": def({
      title: "Write the quarterly bad-loan paper", who: ["manager", "lender"], input: z.strictObject({}),
      run: async (c) => {
        const r = await ceclNow(c.q, c.bank, c.day), quarter = quarterOf(c.day), n = await next(c, "cecl_paper_no"), pid = `CP-${String(n).padStart(4, "0")}`;
        const text_ = [
          `Money set aside for bad loans (allowance for credit losses), ${quarter}. Made on ${c.day}.`,
          `Method: WARM. Each group's yearly loss rate is its history rate times the forecast factor, for the years left on each loan. Loans ${r.assume.value.lateDays} days late or more are tested by themselves.`,
          `Total to set aside: ${usd(r.total)}. The simple percent method gives ${usd(r.simple)}. The books hold ${usd(r.reserveNow)} now.`,
          ...r.byGroup.map((g) => `${g.name}: ${usd(g.allowance)} on ${usd(g.principal)} of loans.`),
          "The start rates are assumptions while our own history is short. Each group has a written reason on the loss-money page.",
          "A manager signs this paper. Signature: ____________________    Date: __________",
        ].join("\n\n");
        await c.q.query("insert into cecl_paper (id, quarter, day, text, total, simple_total, reserve_now, made_by) values ($1,$2,$3,$4,$5,$6,$7,$8)", [pid, quarter, c.day, text_, r.total, r.simple, r.reserveNow, c.staff]);
        await finishTask(c, "risk", quarter);
        return { paper: pid, total: r.total };
      },
    }),
    "cecl.sign": def({
      title: "Sign the quarterly bad-loan paper", who: BOSSES,
      input: z.strictObject({ paper: z.string().regex(/^CP-\d{4,6}$/) }),
      run: async (c, x) => {
        const p = await one<{ quarter: string }>(c.q, "update cecl_paper set signed = $2, signed_by = $3 where id = $1 and signed is null returning quarter", [x.paper, c.day, c.staff]);
        if (!p) throw new RuleError("That paper is not there, or a manager signed it already.");
        await finishTask(c, "risk", p.quarter);
        return { paper: x.paper, signed: c.day };
      },
    }),
  },
  reads: (t) => {
    t.read("bonds", SEES, async (b) => {
      const q = b.pool, day = await t.today(b), curve = await dbCurve(q), rows = await many<BondRow>(q, "select * from bond where amount > 0 order by matures, id");
      const bonds = rows.map((x) => { const price = priceOf(curve, x.rate, x.matures, day), v = bondText(x, price); return { id: x.id, issuer: x.issuer, what: x.what, gl: x.gl, amount: x.amount, cost: x.cost > 0 ? x.cost : x.amount, rate: x.rate, matures: x.matures, book: x.book, pledged: x.pledged, bought: x.bought, valued: x.valued, storedPrice: x.price, price, value: v.value, gain: v.gain }; });
      const prices = await many(q, "select bp.bond, bp.day, bp.price, bp.value, bp.gain, b.issuer, b.what from bond_price bp join bond b on b.id = bp.bond order by bp.day desc, bp.bond limit 60");
      const trades = await many(q, "select id, bond, day, side, issuer, what, rate, matures, face, price, value, accrued, gain, cost, book, made_by, entry from bond_trade order by day desc, id desc limit 50");
      const lines = await many<LineRow & { used: Cents }>(q, "select l.*, coalesce((select sum(drawn) from borrow x where x.line = l.id and x.closed is null), 0)::bigint used from risk_line l order by l.id");
      const borrowRows = await many<BorrowRow>(q, "select * from borrow order by closed nulls first, id desc limit 30"), borrows = await Promise.all(borrowRows.map((x) => borrowDetails(q, x, curve, day)));
      const loans = (await many<{ id: string; borrower: string; weights: number[]; state: LoanState }>(q, "select l.id, c.name borrower, l.weights, l.state || jsonb_build_object('owed', l.owed) state from loan l join customer c on c.id = l.customer where l.status = 'active' order by l.id")).map((l) => ({ id: l.id, borrower: l.borrower, principal: split(l.state.principal, l.weights)[0]! })).filter((l) => l.principal > 0);
      const rules = await loadRules(q, b.cfg.kind), s = await standing(q), cover = ruleOn(rules, "public-cover", b.cfg.kind, day), insured = ruleOn(rules, "public-insured", b.cfg.kind, day);
      const need = cover && insured ? Math.ceil((add(s.publicMoney.map((c) => Math.max(0, c - Number(insured.value)))) * Number(cover.value)) / 100) : 0;
      const pledgedPublic = bonds.filter((x) => x.pledged === "public").reduce((n, x) => n + x.value, 0);
      return { day, curve, bonds, prices, trades, lines: lines.map((l) => ({ ...l, available: Math.max(0, l.limit_amount - l.used) })), borrows, loans, public: { need, pledged: pledgedPublic, safeTotal: s.safeBonds, rule: cover ? { cite: cover.cite, url: cover.url, value: cover.value } : null }, pretend: "The Federal Home Loan Bank and the Federal Reserve are pretend. No message goes to them." };
    });
    t.read("cash-plan", SEES, async (b) => {
      const q = b.pool, day = await t.today(b), rules = await loadRules(q, b.cfg.kind), trial_ = await trial(q), s = totals(trial_), curve = await dbCurve(q);
      const cashMeta = await latest(q, "cash", CASH_ASSUME), cash = cashMeta.value, lim = (await latest(q, "limits", LIMITS)).value;
      const insLimit = Number(ruleOn(rules, "insured-limit", b.cfg.kind, day)?.value ?? 25000000);
      const custRows = await many<{ id: string; name: string; kind: string; amount: Cents }>(q, "select c.id, c.name, c.kind, sum(-a.balance)::bigint amount from deposit d join acct a on a.id = d.id join customer c on c.id = d.customer where d.status = 'open' group by c.id, c.name, c.kind order by amount desc");
      const customersArea = AREAS.find((a) => a.id === "customers") as { insured?: (q: Q, customer: string) => Promise<Cents> } | undefined;
      const depos: { id: string; name: string; kind: string; amount: Cents; insured: Cents; uninsured: Cents }[] = [];
      for (const r of custRows) { const insured = customersArea?.insured ? await customersArea.insured(q, r.id) : Math.min(r.amount, insLimit); depos.push({ ...r, insured, uninsured: Math.max(0, r.amount - insured) }); }
      const uninsuredSum = add(depos.map((d) => d.uninsured));
      const flows = await cashFlows({ q, bank: b, day }, cash);
      const scenarios: object[] = [];
      const bal = (code: string): Cents => Math.max(0, trial_.get(code) ?? 0);
      const unpledged = await many<BondRow>(q, "select * from bond where amount > 0 and pledged is null order by id");
      const bondValueTotal = unpledged.reduce((n, x) => n + bondValue(x.amount, priceOf(curve, x.rate, x.matures, day)), 0);
      const lineAvailable = (await one<{ n: Cents }>(q, "select coalesce(sum(greatest(0, l.limit_amount - coalesce((select sum(drawn) from borrow x where x.line = l.id and x.closed is null), 0))), 0)::bigint n from risk_line l where l.active"))!.n;
      const SC = [
        { name: "Base", note: "Normal days: deposits leave at the base rate, every loan pays, lines work in full.", mult: 1, miss: 0, linePct: 100, haircut: 0 },
        { name: "Moderate bad time", note: `Deposits leave ${cash.moderateMult} times faster, ${cash.moderateMiss}% of loan payments do not come, ${100 - cash.moderateLine}% of the credit lines are shut, bonds sell ${cash.moderateHaircut}% lower.`, mult: cash.moderateMult, miss: cash.moderateMiss, linePct: cash.moderateLine, haircut: cash.moderateHaircut },
        { name: "Severe bad time", note: `Deposits leave ${cash.severeMult} times faster, ${cash.severeMiss}% of loan payments do not come, ${100 - cash.severeLine}% of the credit lines are shut, bonds sell ${cash.severeHaircut}% lower.`, mult: cash.severeMult, miss: cash.severeMiss, linePct: cash.severeLine, haircut: cash.severeHaircut },
      ];
      const buckets = (fl: readonly Flow[]): { days: { in: Cents; out: Cents }; weeks: { in: Cents; out: Cents }; year: { in: Cents; out: Cents } } => {
        const out = { days: { in: 0, out: 0 }, weeks: { in: 0, out: 0 }, year: { in: 0, out: 0 } };
        for (const f of fl) { const k = daysBetween(day, f.day) <= 7 ? "days" : daysBetween(day, f.day) <= 30 ? "weeks" : "year"; out[k][f.kind === "loan" || f.kind === "bond" ? "in" : "out"] += f.amount; }
        return out;
      };
      let baseBuckets: ReturnType<typeof buckets> | null = null;
      for (const sc of SC) {
        const inflow: Flow[] = [...flows.loans.map((f) => ({ ...f, amount: Math.round(f.amount * (1 - sc.miss / 100)) })), ...flows.bonds];
        const outflows: Flow[] = [...flows.transfers, ...flows.certs.map((f) => ({ ...f, amount: Math.round(f.amount * Math.min(100, cash.certAtMaturity * sc.mult) / 100) }))];
        for (const n of flows.nmd) {
          let b2 = n.amount;
          for (let m = 1; m <= 12 && b2 > 0; m++) { const r = Math.min(100, (n.type === "checking" ? cash.checking : cash.savings) * sc.mult) / 100, o = Math.min(b2, Math.round(b2 * r)); if (o > 0) outflows.push({ day: addMonths(day, m), what: `${n.name}: money that can leave`, amount: o, kind: "runoff" }); b2 -= o; }
        }
        const all = [...inflow, ...outflows], bk = buckets(all);
        if (sc.name === "Base") baseBuckets = bk;
        const totalIn = add(inflow.map((f) => f.amount)), totalOut = add(outflows.map((f) => f.amount)), netNeed = Math.max(0, totalOut - totalIn);
        const sources = [
          { name: "Cash in the vault and drawers", amount: bal("1000") },
          { name: "Money at the Federal Reserve", amount: bal("1005") },
          { name: "Money at other banks", amount: bal("1008") },
          { name: `Bonds not pledged (after ${sc.haircut}% cut in a sale)`, amount: Math.round(bondValueTotal * (1 - sc.haircut / 100)) },
          { name: `Credit lines (${sc.linePct}% can be used)`, amount: Math.round(lineAvailable * (sc.linePct / 100)) },
        ];
        let left = netNeed;
        const used = sources.map((x) => { const u = Math.min(left, x.amount); left -= u; return { ...x, used: u }; });
        const totalSources = add(sources.map((x) => x.amount)), shortfall = Math.max(0, netNeed - totalSources);
        const out30 = bk.days.out + bk.weeks.out, in30 = bk.days.in + bk.weeks.in, net30 = Math.max(0, out30 - in30);
        scenarios.push({ name: sc.name, note: sc.note, buckets: bk, totalIn, totalOut, netNeed, sources: used, totalSources, coverage: netNeed > 0 ? totalSources / netNeed : 0, net30, shortfall });
      }
      const liq = bal("1000") + bal("1005") + bal("1008") + bondValueTotal, baseNet30 = (baseBuckets?.days.out ?? 0) + (baseBuckets?.weeks.out ?? 0) - (baseBuckets?.days.in ?? 0) - (baseBuckets?.weeks.in ?? 0);
      const contacts = await many(q, "select id, role, name, phone, sort from risk_contact order by sort, id");
      const upcoming = [...flows.loans, ...flows.bonds, ...flows.transfers, ...flows.certs.map((f) => ({ ...f, amount: Math.round((f.amount * cash.certAtMaturity) / 100) })), ...flows.base].sort((x, y) => (x.day < y.day ? -1 : x.day > y.day ? 1 : 0)).slice(0, 30);
      return {
        day, assumptions: cashMeta, limits: lim, uninsured: { total: uninsuredSum, limit: insLimit, customers: depos.filter((d) => d.uninsured > 0).length },
        customers: depos.slice(0, 10).map((d) => ({ id: d.id, name: d.name, kind: d.kind, amount: d.amount, insured: d.insured, uninsured: d.uninsured, share: s.deposits > 0 ? (d.amount / s.deposits) * 100 : 0 })),
        scenarios, upcoming,
        ratios: { liquid: liq, totalAssets: s.assets, liquidPct: s.assets > 0 ? (liq / s.assets) * 100 : 0, deposits: s.deposits, loans: s.loans, loanToDeposit: s.deposits > 0 ? (s.loans / s.deposits) * 100 : 0, uninsuredPct: s.deposits > 0 ? (uninsuredSum / s.deposits) * 100 : 0, uninsuredStatus: against(s.deposits > 0 ? (uninsuredSum / s.deposits) * 100 : 0, lim.uninsured, "max"), coverage30: baseNet30 > 0 ? liq / baseNet30 : 0 },
        contacts: contacts.length ? contacts : DEFAULT_CONTACTS.map((c, i) => ({ id: i + 1, ...c })), steps: STEPS, pretend: "The Federal Home Loan Bank is pretend. No message goes to it.",
      };
    });
    t.read("rates-what-if", SEES, async (b) => {
      const q = b.pool, day = await t.today(b), curve = await dbCurve(q), trial_ = await trial(q), assume = await latest(q, "rate", RATE_DEFAULTS as RateAssumptions), lim = await latest(q, "limits", LIMITS);
      const items: RateItem[] = [];
      for (const l of await many<{ id: string; purpose: string; terms: LoanTerms; state: LoanState; weights: number[] }>(q, "select l.id, l.purpose, l.terms, l.state || jsonb_build_object('owed', l.owed) state, l.weights from loan l where l.status = 'active'")) {
        const own = split(l.state.principal, l.weights)[0]!; if (own > 0) items.push({ kind: "loan", balance: own, rate: l.state.rate, matures: maturity(l.terms), name: l.id, group: l.purpose });
      }
      for (const x of await many<BondRow>(q, "select * from bond where amount > 0 order by id")) items.push({ kind: "bond", balance: x.amount, rate: x.rate, matures: x.matures, name: x.id, group: x.issuer });
      for (const d of await many<{ id: string; rate: string; matures: Day; amount: Cents }>(q, "select d.id, coalesce(d.rate, 0)::text rate, d.matures, -a.balance::bigint amount from deposit d join acct a on a.id = d.id join product p on p.id = d.product where d.status = 'open' and p.type = 'certificate' and d.matures is not null order by d.matures")) items.push({ kind: "certificate", balance: d.amount, rate: d.rate, matures: d.matures, name: d.id, group: "Certificate" });
      for (const p of await many<{ id: string; name: string; type: string; rate: string; amount: Cents }>(q, "select p.id, p.name, p.type, coalesce((select r.rate from product_rate r where r.product = p.id and r.from_day <= $1 order by r.from_day desc limit 1), 0)::text rate, sum(-a.balance)::bigint amount from deposit d join acct a on a.id = d.id join product p on p.id = d.product where d.status = 'open' and p.type <> 'certificate' group by p.id, p.name, p.type order by p.type, p.id", [day])) items.push({ kind: p.type === "checking" ? "checking" : "savings", balance: p.amount, rate: p.rate, name: p.id, group: p.name });
      for (const x of await many<BorrowRow>(q, "select * from borrow where closed is null and drawn > 0 order by id")) items.push({ kind: "borrow", balance: x.drawn, rate: x.rate, matures: x.matures ?? addMonths(x.opened, 12), name: x.id, group: x.lender });
      const fed = Math.max(0, trial_.get(GL.fed) ?? 0), cash = Math.max(0, trial_.get(GL.cash) ?? 0);
      if (fed > 0) items.push({ kind: "fed", balance: fed, rate: "0", name: "Money at the Federal Reserve", group: "Federal Reserve" });
      if (cash > 0) items.push({ kind: "cash", balance: cash, rate: "0", name: "Cash in the vault and drawers", group: "Vault" });
      const run = (shock: number, mode: "once" | "slow", months: 12 | 24) => rateWhatIf({ day, shock, mode, months, curve, assumptions: assume.value, items });
      const base12 = run(0, "once", 12), base24 = run(0, "once", 24);
      const rows = [-4, -3, -2, -1, 1, 2, 3, 4].map((shock) => {
        const r12 = run(shock, "once", 12), r24 = run(shock, "once", 24), s12 = run(shock, "slow", 12), s24 = run(shock, "slow", 24);
        const fall = (delta: Cents, base: Cents): number => (base > 0 ? Math.max(0, -delta) / base * 100 : 0);
        const f12 = fall(r12.incomeDelta, base12.incomeBase), f24 = fall(r24.incomeDelta, base24.incomeBase), fe = r12.eveDeltaPct;
        return { shock, once12: r12.incomeDelta, once24: r24.incomeDelta, slow12: s12.incomeDelta, slow24: s24.incomeDelta, evePct: fe, status: { nii12: against(f12, lim.value.nii12, "max"), nii24: against(f24, lim.value.nii24, "max"), eve: against(fe, lim.value.eve, "max") } };
      });
      const nevRaw = run(NEV_TEST.shock, "once", 12), nev = b.cfg.kind === "cu" ? { ratio: nevRaw.nevRatio, baseRatio: nevRaw.baseNevRatio, sensitivity: nevRaw.nevSensitivity, classification: nevClass(nevRaw.nevRatio, nevRaw.nevSensitivity), shock: NEV_TEST.shock, limits: NEV_TEST, ratioStatus: against(nevRaw.nevRatio, lim.value.nevRatio, "min"), sensitivityStatus: against(nevRaw.nevSensitivity, lim.value.nevSensitivity, "max") } : null;
      const repricing = items.filter((x) => x.kind !== "fed" && x.kind !== "cash").map((x) => ({ kind: x.kind, name: x.name ?? "", group: x.group ?? "", balance: x.balance, rate: x.rate, matures: x.matures ?? null, when: x.matures ?? null })).sort((a, bb) => (a.matures === bb.matures ? 0 : a.matures === null ? 1 : bb.matures === null ? -1 : a.matures < bb.matures ? -1 : 1));
      return { day, curve, assumptions: assume, limits: lim, items: items.length, base: { income12: base12.incomeBase, income24: base24.incomeBase, eve: base12.eveBase }, rows, nev, repricing };
    });
    t.read("loss-money", SEES, async (b) => {
      const q = b.pool, day = await t.today(b), r = await ceclNow(q, b, day), method = (await one<{ value: string }>(q, "select value from setting where key = 'reserve.method'"))?.value ?? "simple";
      const papers = await many<{ id: string; quarter: string; day: Day; text: string; total: Cents; simple_total: Cents; reserve_now: Cents; made_by: string | null; signed: Day | null; signed_by: string | null }>(q, "select * from cecl_paper order by day desc, id desc limit 20");
      return { day, quarter: quarterOf(day), method, total: r.total, simple: r.simple, reserveNow: r.reserveNow, rows: r.rows, byGroup: r.byGroup, groups: r.groups.map((g) => ({ ...g, saved: r.saved.get(g.id) ?? null })), assume: r.assume, papers };
    });
    t.read("spread", SEES, async (b) => {
      const q = b.pool, day = await t.today(b), lim = await latest(q, "limits", LIMITS), data = await spreadCalc(q, b, day);
      return { day, ...data, limits: lim };
    });
  },
  reports: {
    "bond-valuation": { title: "Bonds: cost and value", who: SEES, run: async (q, _bank, _from, to) => {
      const curve = await dbCurve(q), rows = await many<BondRow>(q, "select * from bond where amount > 0 order by id");
      return { title: "Bonds: cost and value", note: "A bond held to the end keeps its cost in the books. A change in the value of a bond for sale is shown here and is not in the books. When a bond is sold, the gain or loss goes into the books.", heads: ["Bond", "Issuer", "What", "Kind", "Matures", "$Face", "$Cost", ">Price", "$Value", "$Change in value"], rows: rows.map((x) => { const price = priceOf(curve, x.rate, x.matures, to), v = bondText(x, price); return [x.id, x.issuer, x.what, x.book === "sale" ? "For sale" : "Hold to end", x.matures, x.amount, x.cost > 0 ? x.cost : x.amount, Number(price), v.value, v.gain]; }) };
    } },
    "concentration": { title: "Too much of one thing", who: SEES, run: async (q, bank, _from, to) => {
      const d = await spreadCalc(q, bank, to) as unknown as { purposes: { name: string; amount: Cents; share: number; status: string }[]; kinds: { name: string; amount: Cents; share: number; status: string }[]; places: { name: string; amount: Cents; share: number; status: string }[]; cre: { applicable: boolean; construction: Cents; creTotal: Cents; constructionPct: number; crePct: number; constructionLimit: number; totalLimit: number; constructionStatus: string | null; totalStatus: string | null }; largestBorrowers: { name: string; amount: Cents; pct: number; limitPct: number; status: string }[]; largestDepositors: { name: string; amount: Cents; share: number; limit: number; status: string }[] };
      const word = (s: string | null): string => (s === "fail" ? "Over" : s === "watch" ? "Look" : s === "pass" ? "OK" : "Not for this kind");
      const rows: (string | number)[][] = [];
      for (const x of d.purposes) rows.push(["By purpose", x.name, x.amount, `${x.share.toFixed(1)}%`, word(x.status)]);
      for (const x of d.kinds) rows.push(["By kind of borrower", x.name, x.amount, `${x.share.toFixed(1)}%`, word(x.status)]);
      for (const x of d.places) rows.push(["By place", x.name, x.amount, `${x.share.toFixed(1)}%`, word(x.status)]);
      rows.push(["Building and land loans", "Against owners' money", d.cre.construction, `${d.cre.constructionPct.toFixed(1)}%`, word(d.cre.constructionStatus)]);
      rows.push(["All CRE loans", "Against owners' money", d.cre.creTotal, `${d.cre.crePct.toFixed(1)}%`, word(d.cre.totalStatus)]);
      for (const x of d.largestBorrowers) rows.push(["Largest borrower (with linked)", x.name, x.amount, `${x.pct.toFixed(1)}%`, word(x.status)]);
      for (const x of d.largestDepositors) rows.push(["Largest depositor", x.name, x.amount, `${x.share.toFixed(1)}%`, word(x.status)]);
      return { title: "Too much of one thing", note: "Colours come from the board limits and from the 2006 interagency guidance on commercial real estate: building loans 100% of capital, all CRE loans 300%. The guidance also asks about 50% growth in 36 months; our data does not go back that far.", heads: ["What", "Name", "$Amount", "Share", "Limit test"], rows };
    } },
  },
  night: async (c, n) => {
    const rows = await many<{ id: string; drawn: Cents; rate: string; accrued: string }>(c.q, "select id, drawn, rate, accrued from borrow where closed is null and drawn > 0 order by id for update");
    let total = 0;
    const ids: string[] = [], acc: string[] = [];
    for (const r of rows) { const i = toCents(nightInterest(r.drawn, r.rate)); if (i > 0) { total += i; ids.push(r.id); acc.push(dec(r.accrued).plus(i).toString()); } }
    if (total > 0) {
      await post(c, { kind: "borrow-interest", memo: "One night of interest on borrowed money" }, [[GL.coBorrowed, total], [GL.borrowedInterest, -total]]);
      await c.q.query("update borrow set accrued = x.a from unnest($1::text[], $2::numeric[]) x(id, a) where borrow.id = x.id", [ids, acc]);
    }
    if (n.monthEnd) {
      const curve = await dbCurve(c.q);
      for (const b of await many<BondRow>(c.q, "select * from bond where amount > 0 order by id")) {
        const price = priceOf(curve, b.rate, b.matures, c.day), value = bondValue(b.amount, price), gain = value - (b.cost > 0 ? b.cost : b.amount), y = curveYield(curve, Math.max(0, daysBetween(c.day, b.matures) / 365));
        await c.q.query("update bond set price = $2, value = $3, valued = $4 where id = $1", [b.id, price, value, c.day]);
        await c.q.query("insert into bond_price (bond, day, price, value, yield, gain) values ($1,$2,$3,$4,$5,$6) on conflict (bond, day) do update set price = excluded.price, value = excluded.value, yield = excluded.yield, gain = excluded.gain", [b.id, c.day, price, value, y, gain]);
      }
      const m = Number(c.day.slice(5, 7));
      if ([3, 6, 9, 12].includes(m)) await addTask(c, { area: "risk", text: "Write the quarterly paper on money for bad loans", due: addDays(c.day, 30), who: "manager", page: "loss-money", about: quarterOf(addMonths(c.day, 1)) });
    }
  },
  reserve: async (c) => {
    const method = (await one<{ value: string }>(c.q, "select value from setting where key = 'reserve.method'"))?.value;
    if (method !== "cecl") return null;
    return (await ceclNow(c.q, c.bank, c.day)).total;
  },
  proof: async (q) => {
    const bad: string[] = [], t = await trial(q), borrows = await many<BorrowRow>(q, "select * from borrow");
    let drawnTotal = 0, accruedTotal = 0;
    for (const b of borrows) {
      drawnTotal += b.drawn; accruedTotal += toCents(dec(b.accrued));
      const a = await one<{ balance: Cents; gl: string }>(q, "select balance, gl from acct where id = $1", [b.id]);
      if (!a) bad.push(`Borrowing ${b.id} has no account in the books.`);
      else { if (a.gl !== GL.borrowed) bad.push(`Borrowing ${b.id} is not on the borrowed money line.`); if (a.balance !== -b.drawn) bad.push(`Borrowing ${b.id}: the books say ${a.balance}, but the borrowing says ${-b.drawn}.`); }
    }
    const glBorrowed = t.get(GL.borrowed) ?? 0, glInterest = t.get(GL.borrowedInterest) ?? 0;
    if (glBorrowed !== -drawnTotal) bad.push(`Borrowed money: the books say ${glBorrowed}, but the borrowings say ${-drawnTotal}.`);
    if (glInterest !== -accruedTotal) bad.push(`Interest owed on borrowed money: the books say ${glInterest}, but the borrowings say ${-accruedTotal}.`);
    for (const b of await many<{ id: string; pledged: string }>(q, "select id, pledged from bond where pledged is not null and pledged <> 'public' and not exists (select 1 from borrow where id = bond.pledged and closed is null)")) bad.push(`Bond ${b.id} says it protects ${b.pledged}, but that borrowing is closed or missing.`);
    return bad;
  },
  todo: async (q, day) => (await many<{ id: string; quarter: string; day: Day }>(q, "select id, quarter, day from cecl_paper where signed is null order by day desc limit 5")).map((p) => ({ text: `The bad-loan paper for ${p.quarter} waits for a manager to sign.`, page: "loss-money", id: p.id, bad: daysBetween(p.day, day) > 30, who: ["manager"] as Role[] })),
  practice: {
    start: async (k) => {
      for (const c of MADE_UP_CURVE) await k.b.pool.query("insert into risk_yield (years, yield) values ($1, $2) on conflict (years) do nothing", [String(c.years), c.yield]);
      const r = await ceclNow(k.b.pool, k.b, k.day), sane = r.simple > 0 && r.total > 0 && r.total >= r.simple * 0.2 && r.total <= r.simple * 4;
      if (sane) await k.act("demo-manager", "cecl.method", { method: "cecl" }, false);
      await k.act("demo-manager", "borrow.line", { lender: "FHLB", name: "FHLB line (pretend)", limit: 2_500_000_000, rate: "4.2", bondCut: 2, loanCut: 20, note: "Made up line for practice" }, false);
      await k.act("demo-manager", "borrow.line", { lender: "Fed", name: "Fed line (pretend)", limit: 1_000_000_000, rate: "4.5", bondCut: 3, loanCut: 25, note: "Made up line for practice" }, false);
    },
    day: async (k) => {
      const { b, day, dice } = k, q = b.pool;
      if (day.endsWith("-15") && dice.next() < 0.45) {
        const open = await one<{ id: string; drawn: Cents }>(q, "select id, drawn from borrow where closed is null order by id limit 1");
        if (open) await k.act("demo-manager", "borrow.pay", { borrow: open.id, amount: Math.min(open.drawn, 1_000_000) }, false);
        else {
          const line = await one<{ id: string }>(q, "select id from risk_line where active order by id limit 1"), bond = await one<{ id: string }>(q, "select id from bond where amount > 0 and pledged is null order by amount desc limit 1");
          if (line && bond) await k.act("demo-manager", "borrow.take", { line: line.id, amount: 1_000_000, bonds: [bond.id], matures: addMonths(day, 12) }, false);
        }
      }
      if (isBusinessDay(day) && dice.next() < 0.06) await k.act("demo-manager", "bond.buy", { issuer: "Prairie Water District", what: "Pipe repair bond (practice)", safe: false, amount: 5_000_000, rate: "4.25", matures: `${yearOf(day) + 5}-06-30`, book: dice.next() < 0.5 ? "hold" : "sale" }, false);
      if (isMonthEnd(day) && [3, 6, 9, 12].includes(Number(day.slice(5, 7)))) {
        await k.act("demo-manager", "cecl.paper", {}, false);
        const p = await one<{ id: string }>(q, "select id from cecl_paper where signed is null order by day desc, id desc limit 1");
        if (p) await k.act("demo-manager", "cecl.sign", { paper: p.id }, false);
      }
    },
    end: async (k) => {
      const p = await one<{ id: string }>(k.b.pool, "select id from cecl_paper where signed is null limit 1");
      if (!p) await k.act("demo-manager", "cecl.paper", {}, false);
    },
  },
});
