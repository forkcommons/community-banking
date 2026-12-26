// Risk math with no database and no clock. Every rule here has a hand-worked test.
import { add, dec, toCents } from "./money.ts";
import type { Cents, Decimal } from "./money.ts";
import { daysBetween } from "./dates.ts";
import type { Day } from "./dates.ts";

// ---- Bonds. Prices use annual coupons and a made-up yield curve (rate against years to the end). ----
export interface CurvePoint { years: number; yield: string }
export const MADE_UP_CURVE: readonly CurvePoint[] = [
  { years: 0.25, yield: "3.20" }, { years: 1, yield: "3.40" }, { years: 2, yield: "3.60" }, { years: 3, yield: "3.80" },
  { years: 5, yield: "4.10" }, { years: 7, yield: "4.30" }, { years: 10, yield: "4.50" }, { years: 20, yield: "4.80" },
];
/** The yield for a number of years, in a straight line between two points of the table. */
export function curveYield(curve: readonly CurvePoint[], years: number): string {
  if (!curve.length) return "0";
  const pts = [...curve].sort((a, b) => a.years - b.years);
  const first = pts[0]!, last = pts[pts.length - 1]!;
  if (years <= first.years) return dec(first.yield).toFixed(4);
  if (years >= last.years) return dec(last.yield).toFixed(4);
  const hi = pts.find((p) => p.years >= years)!, lo = pts[pts.indexOf(hi) - 1]!;
  const t = dec(years).minus(lo.years).div(dec(hi.years).minus(lo.years));
  return dec(lo.yield).plus(dec(hi.yield).minus(lo.yield).times(t)).toFixed(4);
}
/** Price for $100 of face value: annual coupons of `couponPct` for the years left, discounted at `yieldPct`. */
export function bondPrice(couponPct: string, yieldPct: string, years: number): string {
  if (years <= 0) return "100.0000";
  const n = Math.max(1, Math.ceil(years)), c = dec(couponPct), y = dec(yieldPct).div(100), one = dec(1).plus(y);
  let pv = dec(0);
  for (let k = 1; k <= n; k++) pv = pv.plus(c.div(one.pow(k)));
  pv = pv.plus(dec(100).div(one.pow(n)));
  return pv.toDecimalPlaces(4).toFixed(4);
}
/** The value of `face` cents at a price for each $100. */
export const bondValue = (face: Cents, price4: string): Cents => toCents(dec(face).times(price4).div(100));

// ---- Cash plan buckets. ----
export type CashBucket = "days" | "weeks" | "year" | "later";
/** Days is the next 7 days, weeks is the rest of 30 days, year is up to 12 months. */
export function cashBucket(from: Day, day: Day): CashBucket {
  const n = daysBetween(from, day);
  return n <= 7 ? "days" : n <= 30 ? "weeks" : n <= 365 ? "year" : "later";
}
/** Total money above the insured limit, added up for each customer. */
export const uninsured = (byCustomer: readonly Cents[], limit: Cents): Cents => add(byCustomer.map((x) => Math.max(0, x - limit)));

/** A colour for a number against a board limit. Max is a ceiling. Min is a floor. */
export type Status = "pass" | "watch" | "fail";
export function against(value: number, limit: number, kind: "max" | "min"): Status {
  if (kind === "max") return value > limit ? "fail" : value > limit * 0.9 ? "watch" : "pass";
  return value < limit ? "fail" : value < limit * 1.1 ? "watch" : "pass";
}

// ---- Money for bad loans (CECL), by group, with WARM: annual loss rate times years left. ----
export interface CeclGroup { id: string; name: string; purposes: string[]; historyRate: string; forecast: string; reason: string }
export interface CeclLoan { id: string; group: string; principal: Cents; daysLate: number; matures: Day }
export interface CeclRow { loan: string; group: string; principal: Cents; years: number; annualRate: string; allowance: Cents; individual: boolean }
export interface CeclResult { rows: CeclRow[]; total: Cents; byGroup: { id: string; name: string; principal: Cents; allowance: Cents }[] }
/** A loan this many days late is tested by itself. Its rate comes from the assumptions, not the group. */
export function ceclCalc(loans: readonly CeclLoan[], groups: readonly CeclGroup[], day: Day, late: { lateDays: number; late30: string; late90: string }): CeclResult {
  const rows: CeclRow[] = [];
  for (const l of loans) {
    const g = groups.find((x) => x.id === l.group) ?? groups[groups.length - 1]!;
    const years = Math.max(0, daysBetween(day, l.matures) / 365);
    if (l.daysLate >= late.lateDays) {
      const rate = l.daysLate >= 90 ? late.late90 : late.late30;
      rows.push({ loan: l.id, group: "late", principal: l.principal, years, annualRate: rate, allowance: toCents(dec(l.principal).times(rate).div(100)), individual: true });
    } else {
      const rate = dec(g.historyRate).times(g.forecast);
      rows.push({ loan: l.id, group: g.id, principal: l.principal, years, annualRate: rate.toFixed(4), allowance: toCents(dec(l.principal).times(rate).div(100).times(years)), individual: false });
    }
  }
  const byGroup = groups.map((g) => ({
    id: g.id, name: g.name,
    principal: add(rows.filter((r) => r.group === g.id).map((r) => r.principal)),
    allowance: add(rows.filter((r) => r.group === g.id).map((r) => r.allowance)),
  }));
  const lateRows = rows.filter((r) => r.individual);
  if (lateRows.length) byGroup.push({ id: "late", name: "Late loans, tested by themselves", principal: add(lateRows.map((r) => r.principal)), allowance: add(lateRows.map((r) => r.allowance)) });
  return { rows, total: add(rows.map((r) => r.allowance)), byGroup };
}

// ---- What if rates change. ----
export type RateKind = "loan" | "bond" | "fed" | "cash" | "checking" | "savings" | "certificate" | "borrow";
export interface RateItem { kind: RateKind; balance: Cents; rate: string; matures?: Day; name?: string; group?: string }
export interface RateAssumptions { betaChecking: number; betaSavings: number; loanBeta: number; bondBeta: number; discountSpread: number; nmdLife: number }
export const RATE_DEFAULTS: RateAssumptions = { betaChecking: 0.5, betaSavings: 0.6, loanBeta: 1, bondBeta: 1, discountSpread: 0, nmdLife: 5 };
export interface ShockInput { day: Day; shock: number; mode: "once" | "slow"; months: 12 | 24; curve: readonly CurvePoint[]; assumptions: RateAssumptions; items: readonly RateItem[] }
export interface ShockResult { incomeBase: Cents; incomeShock: Cents; incomeDelta: Cents; eveBase: Cents; eveShock: Cents; eveDelta: Cents; eveDeltaPct: number; nevRatio: number; baseNevRatio: number; nevSensitivity: number }
const isAsset = (k: RateKind): boolean => k === "loan" || k === "bond" || k === "fed" || k === "cash";
const isNmd = (k: RateKind): boolean => k === "checking" || k === "savings";
/** How many whole months from `day` to `matures`, at least one. Missing means one year. */
function monthsTo(day: Day, matures?: Day): number {
  if (!matures) return 12;
  if (matures <= day) return 0;
  return Math.max(1, Math.round(daysBetween(day, matures) / (365 / 12)));
}
function shockPath(shock: number, mode: "once" | "slow", month: number): number {
  return mode === "once" ? shock : shock * Math.min(1, month / 12);
}
const marketBase = (curve: readonly CurvePoint[]): number => Number(curveYield(curve, 1));
function projectedIncome(items: readonly RateItem[], input: ShockInput, shock: number): Cents {
  const base = marketBase(input.curve), a = input.assumptions;
  let income = dec(0);
  for (const it of items) {
    const bal = dec(it.balance), rate = dec(it.rate);
    if (it.kind === "cash") continue;
    if (it.kind === "loan" || it.kind === "bond") {
      const n = monthsTo(input.day, it.matures), beta = it.kind === "loan" ? a.loanBeta : a.bondBeta;
      for (let k = 1; k <= input.months; k++) {
        if (n === 0 || k > n) {
          const r = dec(base).plus(dec(shockPath(shock, input.mode, k)).times(beta));
          income = income.plus(bal.times(r).div(100).div(12));
        } else {
          const left = it.kind === "loan" ? bal.times(n - k + 1).div(n) : bal;
          income = income.plus(left.times(rate).div(100).div(12));
        }
      }
    } else if (it.kind === "fed") {
      for (let k = 1; k <= input.months; k++) income = income.plus(bal.times(shockPath(shock, input.mode, k)).div(100).div(12));
    } else {
      const beta = it.kind === "checking" ? a.betaChecking : it.kind === "savings" ? a.betaSavings : 1;
      const n = isNmd(it.kind) ? 0 : monthsTo(input.day, it.matures);
      for (let k = 1; k <= input.months; k++) {
        const r = n === 0 || k > n ? rate.plus(dec(shockPath(shock, input.mode, k)).times(beta)) : rate;
        income = income.minus(bal.times(r).div(100).div(12));
      }
    }
  }
  return toCents(income);
}
interface Flow { year: number; amount: Cents }
function annualFlows(items: readonly RateItem[], input: ShockInput, shock: number, shocked: boolean): { assets: Flow[]; liabilities: Flow[]; fed: Cents } {
  const assets: Flow[] = [], liabilities: Flow[] = [];
  let fed = 0;
  const a = input.assumptions;
  for (const it of items) {
    const bal = dec(it.balance), rate = dec(it.rate);
    if (it.kind === "fed" || it.kind === "cash") { fed += it.balance; continue; }
    const n = isNmd(it.kind) ? Math.max(1, Math.ceil(a.nmdLife)) : Math.max(1, Math.ceil(Math.max(0, daysBetween(input.day, it.matures ?? input.day)) / 365));
    const addFlow = (list: Flow[], year: number, amount: Decimal): void => { list.push({ year, amount: toCents(amount) }); };
    const beta = it.kind === "checking" ? a.betaChecking : it.kind === "savings" ? a.betaSavings : 0;
    const depRate = shocked && isNmd(it.kind) ? rate.plus(dec(shock).times(beta)) : rate;
    for (let y = 1; y <= n; y++) {
      const start = bal.times(n - y + 1).div(n), principal = bal.div(n);
      const interest = isNmd(it.kind) ? start.times(depRate).div(100) : start.times(rate).div(100);
      const flow = principal.plus(interest);
      if (isAsset(it.kind)) addFlow(assets, y, flow); else addFlow(liabilities, y, flow);
    }
  }
  return { assets, liabilities, fed };
}
const pv = (flows: readonly Flow[], ratePct: number): Cents => toCents(flows.reduce((t, f) => t.plus(dec(f.amount).div(dec(1).plus(dec(ratePct).div(100)).pow(f.year))), dec(0)));
export function rateWhatIf(input: ShockInput): ShockResult {
  const baseIncome = projectedIncome(input.items, input, 0), shockedIncome = projectedIncome(input.items, input, input.shock);
  const baseMarket = marketBase(input.curve), spread = input.assumptions.discountSpread;
  const base = annualFlows(input.items, input, 0, false), shock = annualFlows(input.items, input, input.shock, true);
  const baseAssets = pv(base.assets, baseMarket + spread) + base.fed, baseLiab = pv(base.liabilities, baseMarket + spread);
  const shockAssets = pv(shock.assets, baseMarket + input.shock + spread) + shock.fed, shockLiab = pv(shock.liabilities, baseMarket + input.shock + spread);
  const eveBase = baseAssets - baseLiab, eveShock = shockAssets - shockLiab;
  const eveDeltaPct = eveBase > 0 ? ((eveBase - eveShock) / eveBase) * 100 : 0;
  return {
    incomeBase: baseIncome, incomeShock: shockedIncome, incomeDelta: shockedIncome - baseIncome,
    eveBase, eveShock, eveDelta: eveShock - eveBase, eveDeltaPct,
    nevRatio: shockAssets > 0 ? (eveShock / shockAssets) * 100 : 0,
    baseNevRatio: baseAssets > 0 ? (eveBase / baseAssets) * 100 : 0,
    nevSensitivity: eveBase > 0 ? ((eveBase - eveShock) / eveBase) * 100 : 0,
  };
}
// NCUA supervisory test in simple form: +300 points shock. NCUA SL 22-01: low is above 7% and below 40%; high is below 4% or above 65%.
export const NEV_TEST = { shock: 3, lowRatio: 7, lowSensitivity: 40, moderateRatio: 4, moderateSensitivity: 65 } as const;
export type NevClass = "low" | "moderate" | "high";
export function nevClass(ratio: number, sensitivity: number): NevClass {
  if (ratio < NEV_TEST.moderateRatio || sensitivity > NEV_TEST.moderateSensitivity) return "high";
  if (ratio <= NEV_TEST.lowRatio || sensitivity >= NEV_TEST.lowSensitivity) return "moderate";
  return "low";
}

// ---- Owners' money full test. Risk weights from 12 CFR 324.32 (banks) and 12 CFR 702.104 (credit unions). ----
export type ExposureClass = "cash" | "govt" | "depository" | "muni" | "loan_residential" | "loan_commercial" | "loan_construction" | "loan_consumer" | "past_due" | "other";
export const BANK_WEIGHTS: Record<ExposureClass, number> = { cash: 0, govt: 0, depository: 20, muni: 20, loan_residential: 50, loan_commercial: 100, loan_construction: 100, loan_consumer: 100, past_due: 150, other: 100 };
export const CU_WEIGHTS: Record<ExposureClass, number> = { cash: 0, govt: 0, depository: 20, muni: 20, loan_residential: 50, loan_commercial: 100, loan_construction: 100, loan_consumer: 100, past_due: 150, other: 100 };
export function riskWeightedAssets(exposures: readonly { cls: ExposureClass; amount: Cents }[], weights: Record<ExposureClass, number>): Cents {
  return toCents(exposures.reduce((t, e) => t.plus(dec(e.amount).times(weights[e.cls]).div(100)), dec(0)));
}
/** All three ratios, as percent. A simple bank has only common equity, so all three numbers are the same. */
export function capitalRatios(capital: Cents, rwa: Cents): { cet1: number; tier1: number; total: number } {
  const p = rwa > 0 ? (capital / rwa) * 100 : 0;
  return { cet1: p, tier1: p, total: p };
}
export type PurposeClass = "residential" | "commercial" | "construction" | "consumer";
export function loanPurpose(purpose: string): PurposeClass {
  const p = purpose.toLowerCase();
  if (/building|construction|land/.test(p)) return "construction";
  if (/home|housing|residential|mortgage/.test(p)) return "residential";
  if (/business|farm|commercial|clean energy/.test(p)) return "commercial";
  return "consumer";
}
/** The risk class of a loan, from its purpose and how late it is. A past due home loan gets 100%, not 150%. */
export function exposureClass(purpose: string, daysLate: number): ExposureClass {
  const c = loanPurpose(purpose);
  if (daysLate >= 90) return c === "residential" ? "other" : "past_due";
  return c === "residential" ? "loan_residential" : c === "construction" ? "loan_construction" : c === "commercial" ? "loan_commercial" : "loan_consumer";
}
/** 2006 interagency CRE guidance: building and land loans count as construction. Business, farm and small business count as CRE. */
export type CreClass = "none" | "construction" | "cre";
export function creClass(purpose: string): CreClass {
  const p = purpose.toLowerCase();
  if (/building|construction|land/.test(p)) return "construction";
  if (/business|farm|commercial/.test(p)) return "cre";
  return "none";
}
