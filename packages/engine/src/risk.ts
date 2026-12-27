// Risk math with no database and no clock. Every rule here has a hand-worked test.
import { add, dec, toCents } from "./money.ts";
import type { Cents, Decimal } from "./money.ts";
import { addDays, dayOfMonth, daysBetween, daysInMonth, isMonthEnd } from "./dates.ts";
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
/** Price for $100 of face value: annual coupons of `couponPct` for the years left, discounted at `yieldPct`. A part of a year counts as a part. */
export function bondPrice(couponPct: string, yieldPct: string, years: number): string {
  if (years <= 0) return "100.0000";
  const c = dec(couponPct), q = dec(1).plus(dec(yieldPct).div(100));
  const n = Math.floor(years - 1e-12), f = years - n;
  let pv = dec(0);
  for (let k = 0; k <= n; k++) pv = pv.plus(c.div(q.pow(f + k)));
  pv = pv.plus(dec(100).div(q.pow(years)));
  const accrued = c.times(dec(1).minus(f));
  return pv.minus(accrued).toDecimalPlaces(4).toFixed(4);
}
/** The value of `face` cents at a price for each $100. */
export const bondValue = (face: Cents, price4: string): Cents => toCents(dec(face).times(price4).div(100));

const endOfMonth = (d: Day): Day => `${d.slice(0, 7)}-${String(daysInMonth(Number(d.slice(0, 4)), Number(d.slice(5, 7)))).padStart(2, "0")}`;
const nextCoupon = (d: Day): Day => (isMonthEnd(d) ? endOfMonth(addDays(d, 1)) : endOfMonth(d));
const prevMonthEnd = (d: Day): Day => (isMonthEnd(d) ? d : addDays(`${d.slice(0, 8)}01`, -1));
/** Time from `day` to `target` in monthly coupon periods. A part of a period counts as a part. */
function periodTime(day: Day, target: Day): number {
  let t = 0, cur = day;
  while (cur < target) {
    const prev = prevMonthEnd(cur), next = nextCoupon(cur), stop = target < next ? target : next;
    t += daysBetween(cur, stop) / daysBetween(prev, next);
    cur = stop;
  }
  return t;
}
/** Coupon dates from `day` to `matures`: each month end, and the end date. close.ts pays at each month end. */
function couponDates(day: Day, matures: Day): Day[] {
  const out: Day[] = [];
  if (matures <= day) return out;
  let p = endOfMonth(day);
  while (p < matures) { out.push(p); p = nextCoupon(p); }
  if (out[out.length - 1] !== matures) out.push(matures);
  return out;
}
export interface BondQuote { clean: string; accrued: string }
/**
 * Clean price and interest earned so far, for $100 of face value. Coupons are monthly, as close.ts pays them.
 * The coming coupons and the face are discounted by their real time to payment. Interest earned is counted from
 * the first day of the month, because close.ts pays the month's interest at each month end.
 */
export function bondQuote(couponPct: string, yieldPct: string, day: Day, matures: Day): BondQuote {
  const c = dec(couponPct);
  if (matures <= day) return { clean: "100.0000", accrued: "0.000000" };
  const q = dec(1).plus(dec(yieldPct).div(1200));
  const pays = couponDates(day, matures);
  let pv = dec(0);
  for (const p of pays) {
    let coupon = c.div(12);
    if (!isMonthEnd(p)) {
      // A final part of a month: part of a coupon period.
      const prev = prevMonthEnd(p), next = nextCoupon(prev);
      coupon = c.div(12).times(daysBetween(prev, p)).div(daysBetween(prev, next));
    }
    const flow = coupon.plus(p === matures ? 100 : 0);
    pv = pv.plus(flow.div(q.pow(periodTime(day, p))));
  }
  const accrued = c.times(dayOfMonth(day) - 1).div(365);
  return { clean: pv.minus(accrued).toDecimalPlaces(4).toFixed(4), accrued: accrued.toFixed(6) };
}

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

// ---- Money for bad loans (CECL), by group, with WARM: annual loss rate times the average years left of principal. ----
export interface CeclGroup { id: string; name: string; purposes: string[]; historyRate: string; forecast: string; reason: string }
export interface CeclLoan { id: string; group: string; principal: Cents; daysLate: number; matures: Day; warmYears?: number }
export interface CeclRow { loan: string; group: string; principal: Cents; years: number; annualRate: string; allowance: Cents; individual: boolean }
export interface CeclResult { rows: CeclRow[]; total: Cents; byGroup: { id: string; name: string; principal: Cents; allowance: Cents }[] }
/** Weighted average remaining maturity: each principal payment counts by the years until it is due. */
export function warmYears(day: Day, payments: readonly { due: Day; principal: Cents }[]): number {
  const total = add(payments.map((p) => p.principal));
  if (total <= 0) return 0;
  return payments.reduce((t, p) => t + (Math.max(0, daysBetween(day, p.due)) / 365) * p.principal, 0) / total;
}
/** A loan this many days late is tested by itself. Its rate comes from the assumptions, not the group. */
export function ceclCalc(loans: readonly CeclLoan[], groups: readonly CeclGroup[], day: Day, late: { lateDays: number; late30: string; late90: string }): CeclResult {
  const rows: CeclRow[] = [];
  for (const l of loans) {
    const g = groups.find((x) => x.id === l.group) ?? groups[groups.length - 1]!;
    const years = l.warmYears !== undefined ? Math.max(0, l.warmYears) : Math.max(0, daysBetween(day, l.matures) / 365);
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
const zeroFloor = (x: Decimal): Decimal => (x.isNegative() ? dec(0) : x);
const MONTHS = 24;
/** What the items earn or pay in each month, summed once, so that many rate changes can be tested fast. */
interface IncomeParts { fixed: Decimal[]; again: Record<"loan" | "bond", Decimal[]>; fed: Decimal; reset: Map<string, { beta: number; rate: Decimal; bal: Decimal[] }> }
const zeros = (): Decimal[] => Array.from({ length: MONTHS + 1 }, () => dec(0));
function incomeParts(items: readonly RateItem[], day: Day, a: RateAssumptions): IncomeParts {
  // fixed: balance times the old rate. again: money lent again at the new rate. reset: money whose own rate moves.
  const p: IncomeParts = { fixed: zeros(), again: { loan: zeros(), bond: zeros() }, fed: dec(0), reset: new Map() };
  for (const it of items) {
    const bal = dec(it.balance), rate = dec(it.rate);
    if (it.kind === "cash") continue;
    if (it.kind === "fed") { p.fed = p.fed.plus(bal); continue; }
    if (it.kind === "loan" || it.kind === "bond") {
      const n = monthsTo(day, it.matures), again = p.again[it.kind];
      for (let k = 1; k <= MONTHS; k++) {
        // Principal that is paid back is lent again at the new rate from that month on.
        const left = n === 0 || k > n ? dec(0) : it.kind === "loan" ? bal.times(n - k + 1).div(n) : bal;
        p.fixed[k] = p.fixed[k]!.plus(left.times(rate)); again[k] = again[k]!.plus(bal.minus(left));
      }
      continue;
    }
    const beta = it.kind === "checking" ? a.betaChecking : it.kind === "savings" ? a.betaSavings : 1, n = isNmd(it.kind) ? 0 : monthsTo(day, it.matures), key = `${beta} ${it.rate}`;
    const r = p.reset.get(key) ?? { beta, rate, bal: zeros() }; p.reset.set(key, r);
    for (let k = 1; k <= MONTHS; k++) if (n === 0 || k > n) r.bal[k] = r.bal[k]!.plus(bal); else p.fixed[k] = p.fixed[k]!.minus(bal.times(zeroFloor(rate)));
  }
  return p;
}
function projectedIncome(p: IncomeParts, base: number, a: RateAssumptions, shock: number, mode: "once" | "slow", months: number): Cents {
  let t = dec(0);
  for (let k = 1; k <= months; k++) {
    const move = dec(shockPath(shock, mode, k));
    t = t.plus(p.fixed[k]!).plus(p.fed.times(zeroFloor(move)));
    for (const kind of ["loan", "bond"] as const) t = t.plus(p.again[kind][k]!.times(zeroFloor(dec(base).plus(move.times(kind === "loan" ? a.loanBeta : a.bondBeta)))));
    for (const r of p.reset.values()) t = t.minus(r.bal[k]!.times(zeroFloor(r.rate.plus(move.times(r.beta)))));
  }
  return toCents(t.div(100).div(12));
}
interface Flow { year: number; amount: Cents }
function annualFlows(items: readonly RateItem[], day: Day, a: RateAssumptions, shock: number, shocked: boolean): { assets: Flow[]; liabilities: Flow[]; fed: Cents } {
  const assets: Flow[] = [], liabilities: Flow[] = [];
  let fed = 0;
  for (const it of items) {
    const bal = dec(it.balance), rate = dec(it.rate);
    if (it.kind === "fed" || it.kind === "cash") { fed += it.balance; continue; }
    const n = isNmd(it.kind) ? Math.max(1, Math.ceil(a.nmdLife)) : Math.max(1, Math.round(Math.max(0, daysBetween(day, it.matures ?? day)) / 365));
    const addFlow = (list: Flow[], year: number, amount: Decimal): void => { list.push({ year, amount: toCents(amount) }); };
    const beta = it.kind === "checking" ? a.betaChecking : it.kind === "savings" ? a.betaSavings : 0;
    const depRate = zeroFloor(shocked && isNmd(it.kind) ? rate.plus(dec(shock).times(beta)) : rate);
    for (let y = 1; y <= n; y++) {
      if (isNmd(it.kind)) {
        const start = bal.times(n - y + 1).div(n), principal = bal.div(n);
        const flow = principal.plus(start.times(depRate).div(100));
        addFlow(liabilities, y, flow);
      } else if (it.kind === "loan") {
        const start = bal.times(n - y + 1).div(n), principal = bal.div(n);
        const flow = principal.plus(start.times(rate).div(100));
        addFlow(assets, y, flow);
      } else {
        // Bonds, certificates and borrowings pay interest each year and all the principal at the end.
        const principal = y === n ? bal : dec(0);
        const flow = principal.plus(bal.times(rate).div(100));
        if (isAsset(it.kind)) addFlow(assets, y, flow); else addFlow(liabilities, y, flow);
      }
    }
  }
  return { assets, liabilities, fed };
}
/** The flows of one year are added first (whole cents), then one division for each year. */
function pv(flows: readonly Flow[], ratePct: number): Cents {
  const years = new Map<number, Cents>();
  for (const f of flows) years.set(f.year, (years.get(f.year) ?? 0) + f.amount);
  const growth = dec(1).plus(dec(ratePct).div(100));
  return toCents([...years].reduce((t, [year, amount]) => t.plus(dec(amount).div(growth.pow(year))), dec(0)));
}
/** Tests of many rate changes on the same items. The slow part is done one time. */
export function rateTests(input: Omit<ShockInput, "shock" | "mode" | "months">): (shock: number, mode: "once" | "slow", months: 12 | 24) => ShockResult {
  const { items, day, assumptions: a } = input, baseMarket = marketBase(input.curve), spread = a.discountSpread, parts = incomeParts(items, day, a);
  // Only the money without an end date pays another rate after a change, so the rest is worked out once.
  const open = items.filter((it) => isNmd(it.kind)), rest = annualFlows(items.filter((it) => !isNmd(it.kind)), day, a, 0, false);
  const value = (shock: number, shocked: boolean): { assets: Cents; liab: Cents } => {
    const rate = Math.max(0, baseMarket + shock + spread);
    return { assets: pv(rest.assets, rate) + rest.fed, liab: pv([...rest.liabilities, ...annualFlows(open, day, a, shock, shocked).liabilities], rate) };
  };
  const known = new Map<number, { assets: Cents; liab: Cents }>(), before = value(0, false);
  return (shock, mode, months) => {
    const after = known.get(shock) ?? value(shock, true); known.set(shock, after);
    const baseIncome = projectedIncome(parts, baseMarket, a, 0, mode, months), shockedIncome = projectedIncome(parts, baseMarket, a, shock, mode, months);
    const baseAssets = before.assets, baseLiab = before.liab, shockAssets = after.assets, shockLiab = after.liab;
    const eveBase = baseAssets - baseLiab, eveShock = shockAssets - shockLiab;
    const fall = (before: Cents, after: Cents): number => (before > 0 ? ((before - after) / before) * 100 : after < before ? 100 : 0);
    const eveDeltaPct = fall(eveBase, eveShock);
    return {
      incomeBase: baseIncome, incomeShock: shockedIncome, incomeDelta: shockedIncome - baseIncome,
      eveBase, eveShock, eveDelta: eveShock - eveBase, eveDeltaPct,
      nevRatio: shockAssets > 0 ? (eveShock / shockAssets) * 100 : 0,
      baseNevRatio: baseAssets > 0 ? (eveBase / baseAssets) * 100 : 0,
      nevSensitivity: fall(eveBase, eveShock),
    };
  };
}
export const rateWhatIf = (input: ShockInput): ShockResult => rateTests(input)(input.shock, input.mode, input.months);
// NCUA supervisory test in simple form: +300 points shock. NCUA SL 22-01: low is above 7% and below 40%; high is below 4% or above 65%.
export const NEV_TEST = { shock: 3, lowRatio: 7, lowSensitivity: 40, moderateRatio: 4, moderateSensitivity: 65 } as const;
export type NevClass = "low" | "moderate" | "high";
export function nevClass(ratio: number, sensitivity: number): NevClass {
  if (ratio < NEV_TEST.moderateRatio || sensitivity > NEV_TEST.moderateSensitivity) return "high";
  if (ratio <= NEV_TEST.lowRatio || sensitivity >= NEV_TEST.lowSensitivity) return "moderate";
  return "low";
}

// ---- Owners' money full test. Risk weights from 12 CFR 324.32 (banks) and 12 CFR 702.104 (credit unions). ----
export type ExposureClass = "cash" | "govt" | "depository" | "muni" | "loan_residential" | "loan_junior" | "loan_commercial" | "loan_construction" | "loan_consumer" | "past_due" | "other";
export const BANK_WEIGHTS: Record<ExposureClass, number> = { cash: 0, govt: 0, depository: 20, muni: 20, loan_residential: 50, loan_junior: 100, loan_commercial: 100, loan_construction: 100, loan_consumer: 100, past_due: 150, other: 100 };
export const CU_WEIGHTS: Record<ExposureClass, number> = { cash: 0, govt: 0, depository: 20, muni: 20, loan_residential: 50, loan_junior: 100, loan_commercial: 100, loan_construction: 100, loan_consumer: 100, past_due: 150, other: 100 };
export function riskWeightedAssets(exposures: readonly { cls: ExposureClass; amount: Cents }[], weights: Record<ExposureClass, number>): Cents {
  return toCents(exposures.reduce((t, e) => t.plus(dec(e.amount).times(weights[e.cls]).div(100)), dec(0)));
}
/** All three ratios, as percent. A simple bank has only common equity, so tier 1 and common equity are the same. Total capital adds the allowance, up to 1.25% of risk-weighted assets (12 CFR 324.20(d)(3)). */
export function capitalRatios(capital: Cents, rwa: Cents, allowance: Cents = 0): { cet1: number; tier1: number; total: number } {
  const p = rwa > 0 ? (capital / rwa) * 100 : 0;
  const tier2 = Math.min(Math.max(0, allowance), rwa * 0.0125);
  return { cet1: p, tier1: p, total: rwa > 0 ? ((capital + tier2) / rwa) * 100 : 0 };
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
/** 2006 interagency CRE guidance (71 FR 74580): building and land are construction. CRE is rental or investment real estate; owner-occupied and farm loans are not in it. */
export type CreClass = "none" | "construction" | "cre";
export function creClass(purpose: string): CreClass {
  const p = purpose.toLowerCase();
  if (/owner[- ]occupied/.test(p)) return "none";
  if (/building|construction|land/.test(p)) return "construction";
  if (/commercial real estate|rental|multifamily|nonfarm|nonresidential|investment property/.test(p)) return "cre";
  return "none";
}
