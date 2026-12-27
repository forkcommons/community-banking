// The public form lines, how each one is worked out from our books, and the edit checks.
// No line and no code is written here: codes come from data/call-report-051.json and data/ncua-5300.json.
import { hmdaSetup, type HmdaSetup } from "../origination/hmda.ts";
import { readFileSync } from "node:fs";
import { officialChecks } from "./edits.ts";
import { add, addDays, BANK_WEIGHTS, bondQuote, bondValue, capitalRatios, CHART, curveYield, daysBetween, daysLate, dec, exposureClass, groupOf, lineDaysLate, MADE_UP_CURVE, parts, replay, replayLine, riskWeightedAssets, ruleOn, split, usd } from "@cb/engine";
import type { Cents, CurvePoint, Day, ExposureClass, LineEvent, LineState, LineTerms, LoanEvent, LoanState, LoanTerms, Part } from "@cb/engine";
import { csvRow } from "../../cells.ts";
import { loadRules, many, one } from "../../db.ts";
import type { Bank, Q } from "../../db.ts";
import { overdrawn, totals, trial } from "../../ledger.ts";
import type { Totals } from "../../ledger.ts";

export type FormId = "051" | "5300";
export type Unit = "cents" | "percent" | "count" | "yesno" | "text" | "date";
export interface LineDef { code: string; line: string; name: string; how: string | null; report?: "zero"; why?: string; zeroRule?: string; unit?: Unit; note?: string; /** Lines a person types that this worked line must not count again. */ less?: string[]; /** A typed line that is 0 by itself while the books have none of the money it splits. */ zeroIf?: string }
export interface ScheduleDef { id: string; name: string; lines: LineDef[] }
export interface ValidityCheck { id: string; kind: "sum" | "formula" | "equal" | "lte"; schedule: string; total?: string; left?: string; right?: string; parts?: string[]; expression?: string; text: string; source: string }
export interface FormDef { form: FormId; title: string; source: string; note: string; schedules: ScheduleDef[]; validityChecks?: ValidityCheck[]; sendFormat?: { accepted: string; public: string; missing: string } }
export interface LineResult { code: string; schedule: string; line: string; name: string; how: string | null; why: string | null; unit: Unit; state: "filled" | "zero" | "unknown"; value: number | null; /** What a line of words or a date says. */ text?: string | null; note?: string; zeroRule?: string; typed_by?: string | null; typed_day?: Day | null; history?: Earlier[] }
export interface Earlier { value: number | null; text: string | null; day: Day; made_by: string | null }
const numberOf = (x: number | null | undefined): number | null => x ?? null;
/** pass: true passed, false failed, null not checked. A failed warning needs a written explanation; `hand` is what an officer wrote. */
export interface CheckResult { id: string; name: string; pass: boolean | null; text: string; kind?: "warning" | "summary"; basis?: string; result?: string; hand?: { how: "explained" | "passed"; note: string; by: string; second_by: string | null; day: Day; code?: number } }
export interface Unplaced { code: string; name: string; balance: Cents }
export interface NoPlace { id: string; purpose: string }
export interface ReportData { noPlace?: NoPlace[]; form: FormId; title: string; source: string; period: Day; day: Day; schedules: { id: string; name: string }[]; lines: LineResult[]; checks: CheckResult[]; unplaced: Unplaced[]; counts: { filled: number; zero: number; unknown: number } }

const cache = new Map<FormId, FormDef>();
export function loadDefs(form: FormId): FormDef {
  const old = cache.get(form);
  if (old) return old;
  const file = form === "051" ? "../../../../../data/call-report-051.json" : "../../../../../data/ncua-5300.json";
  const def = JSON.parse(readFileSync(new URL(file, import.meta.url), "utf8")) as FormDef;
  cache.set(form, def);
  return def;
}
export const formFor = (kind: string): FormId => (kind === "cu" ? "5300" : "051");

export function quarterStart(period: Day): Day { const m = Math.floor((Number(period.slice(5, 7)) - 1) / 3) * 3 + 1; return `${period.slice(0, 4)}-${String(m).padStart(2, "0")}-01`; }
/** The last day of the quarter that holds this bank day. */
export function quarterEndOf(day: Day): Day { const m = Math.floor((Number(day.slice(5, 7)) - 1) / 3) * 3 + 3, y = Number(day.slice(0, 4)); const last = new Date(Date.UTC(y, m, 0)).getUTCDate(); return `${y}-${String(m).padStart(2, "0")}-${String(last).padStart(2, "0")}`; }
export const isQuarterEnd = (d: Day): boolean => ["03-31", "06-30", "09-30", "12-31"].includes(d.slice(5)) && quarterEndOf(d) === d;
/** The quarter end just before this quarter end. */
export function priorQuarterEnd(period: Day): Day { return addDays(quarterStart(period), -1); }
/** The last quarter end that is strictly before this bank day. */
export function lastEndedOf(day: Day): Day { const end = quarterEndOf(day); return end >= day ? priorQuarterEnd(end) : end; }

interface LoanRow { id: string; customer: string; purpose: string; status: string; state: LoanState | null; weights: number[]; insider: boolean }
interface BoughtRow { id: string; borrower: string; purpose: string; part: Part; whole: Cents; amount: Cents; days_late: number; insider: boolean }
interface DepositRow { balance: Cents; type: string; product: string; template: string; kind: string; customer: string; rate: string }

/** The rough group of a free-text loan purpose. A split that we cannot know stays unknown below. */
type LoanGroup = "vehicle" | "home" | "farm" | "commercial" | "personal" | "otherRE" | "other";
export function loanGroup(purpose: string): LoanGroup {
  const p = purpose.toLowerCase();
  if (/car|auto|vehicle/.test(p)) return "vehicle";
  if (/home|house|mortgage|housing/.test(p)) return "home";
  if (/farm|barn|agricultur/.test(p)) return "farm";
  if (/business|commercial|clean energy|shop/.test(p)) return "commercial";
  if (/personal|consumer/.test(p)) return "personal";
  if (/building|real estate|property/.test(p)) return "otherRE";
  return "other";
}

class Calc {
  readonly q: Q; readonly bank: Bank; readonly day: Day; readonly period: Day; readonly start: Day; readonly priorDay: Day;
  readonly t: Map<string, Cents>; readonly fl: Map<string, Cents>; readonly tot: Totals; readonly loans: LoanRow[]; readonly bought: BoughtRow[]; readonly deposits: DepositRow[];
  readonly days: Map<Day, Map<string, Cents>>; readonly unplaced: Unplaced[]; readonly glNames: Map<string, string>;
  readonly over: Cents; readonly overGov: Cents; readonly overOther: Cents; readonly overdrawnCount: number;
  afsFair: Cents | null = 0; afsCost: Cents = 0; afsUnamort: Cents = 0; cecl = false;
  get afsGain(): Cents | null { return this.afsFair === null ? null : this.afsFair - this.afsCost - this.afsUnamort; }
  /** Credit lines in use on the report day. */
  lines: LineOn[] = [];
  /** What is late on credit lines of one kind (or all kinds): between a and b days, and stopped or not. */
  lateLines(a: number, b: number, stopped?: boolean, kind?: string): LineOn[] { return this.lines.filter((l) => l.principal > 0 && l.days >= a && l.days <= b && (stopped === undefined || l.stopped === stopped) && (kind === undefined || l.kind === kind)); }
  /** Home loans and lines that stand behind another mortgage. */
  junior = new Set<string>();
  drawn(kind: string, junior?: boolean): Cents { return add(this.lines.filter((l) => l.kind === kind && (junior === undefined || this.junior.has(l.id) === junior)).map((l) => l.principal)); }
  /** Home loans whose place is known to be first. */
  first = new Set<string>();
  /** Our home loans and our parts of partners' home loans. */
  homeItems(): { id: string; purpose: string; principal: Cents }[] {
    return [...this.active().filter((l) => loanGroup(l.purpose) === "home").map((l) => ({ id: l.id, purpose: l.purpose, principal: this.own(l) })),
      ...this.bought.filter((b) => loanGroup(b.purpose) === "home").map((b) => ({ id: b.id, purpose: b.purpose, principal: b.part.principal }))];
  }
  /** Those of them that still need a place written down. */
  noPlace(): NoPlace[] { return this.homeItems().filter((l) => l.principal > 0 && !this.first.has(l.id) && !this.junior.has(l.id)).map(({ id, purpose }) => ({ id, purpose })); }
  /** Late or stopped home loans of one place, or null when one of those that count has no place written down. A part of a partner's loan never counts as stopped. */
  homeLate(junior: boolean, a: number, b: number, stopped?: boolean, lines = false): { cents: Cents; count: number } | null {
    const own = this.active().filter((l) => { const n = daysLate(l.state!); return loanGroup(l.purpose) === "home" && n >= a && n <= b && (stopped === undefined || l.state!.stopped === stopped); }).map((l) => ({ id: l.id, principal: this.own(l) }));
    const all = [...own, ...(stopped === true ? [] : this.bought.filter((x) => loanGroup(x.purpose) === "home" && x.days_late >= a && x.days_late <= b).map((x) => ({ id: x.id, principal: x.part.principal }))), ...(lines ? this.lateLines(a, b, stopped, "home") : [])].filter((l) => l.principal > 0);
    if (all.some((l) => !this.first.has(l.id) && !this.junior.has(l.id))) return null;
    const ours = all.filter((l) => this.junior.has(l.id) === junior);
    return { cents: add(ours.map((l) => l.principal)), count: ours.length };
  }
  /** Home loans by their place on the house, or null when a place is not known. */
  homeLoans(junior: boolean): Cents | null { return this.noPlace().length ? null : add(this.homeItems().filter((l) => this.junior.has(l.id) === junior).map((l) => l.principal)); }
  memberCount = 0; chargeOffs: Cents = 0; recoveries: Cents = 0; chargeOffsGroup = new Map<LoanGroup, Cents>();

  constructor(q: Q, bank: Bank, day: Day, period: Day, t: Map<string, Cents>, fl: Map<string, Cents>, loans: LoanRow[], bought: BoughtRow[], deposits: DepositRow[], days: Map<Day, Map<string, Cents>>, unplaced: Unplaced[], glNames: Map<string, string>, over: Cents, overGov: Cents, overdrawnCount: number) {
    this.q = q; this.bank = bank; this.day = day; this.period = period; this.start = quarterStart(period); this.priorDay = `${Number(period.slice(0, 4)) - 1}-12-31`;
    this.t = t; this.fl = fl; this.tot = totals(t, over); this.loans = loans; this.bought = bought; this.deposits = deposits; this.days = days; this.unplaced = unplaced; this.glNames = glNames;
    this.over = over; this.overGov = overGov; this.overOther = over - overGov; this.overdrawnCount = overdrawnCount;
  }
  sum(codes: string[]): Cents { return add(codes.map((c) => this.t.get(c) ?? 0)); }
  flow(codes: string[]): Cents { return add(codes.map((c) => this.fl.get(c) ?? 0)); }
  gls(prefix: string): Cents { return add([...this.t].filter(([c]) => c.startsWith(prefix)).map(([, v]) => v)); }
  flowGls(prefix: string): Cents { return add([...this.fl].filter(([c]) => c.startsWith(prefix)).map(([, v]) => v)); }
  active(): LoanRow[] { return this.loans.filter((l) => l.status === "active" && l.state !== null); }
  own(l: LoanRow): Cents { return l.state ? parts(l.state, l.weights)[0]?.principal ?? 0 : 0; }
  /** Our part of active loans plus our parts of loans that a partner runs. */
  ownGroup(g: LoanGroup): Cents { return add(this.active().filter((l) => loanGroup(l.purpose) === g).map((l) => this.own(l))); }
  boughtGroup(g: LoanGroup): Cents { return add(this.bought.filter((b) => loanGroup(b.purpose) === g).map((b) => b.part.principal)); }
  group(g: LoanGroup): Cents { return this.ownGroup(g) + this.boughtGroup(g); }
  listTotal(): Cents { return add(this.active().map((l) => this.own(l))) + add(this.bought.map((b) => b.part.principal)); }
  late(a: number, b: number, stopped?: boolean): Cents {
    const own = this.active().filter((l) => { const n = daysLate(l.state!); return n >= a && n <= b && (stopped === undefined || l.state!.stopped === stopped); });
    // A bought part carries the number of days late from the partner's notice.
    return add(own.map((l) => this.own(l))) + (stopped !== true ? add(this.bought.filter((x) => x.days_late >= a && x.days_late <= b).map((x) => x.part.principal)) : 0) + add(this.lateLines(a, b, stopped).map((l) => l.principal));
  }
  lateGroup(g: LoanGroup, a: number, b: number, stopped?: boolean): Cents {
    const own = this.active().filter((l) => { const n = daysLate(l.state!); return loanGroup(l.purpose) === g && n >= a && n <= b && (stopped === undefined || l.state!.stopped === stopped); });
    // A business line is a commercial loan and an overdraft line a consumer loan. Home equity lines have their own lines on the form.
    const kind = g === "commercial" ? "business" : g === "personal" ? "overdraft" : null;
    return add(own.map((l) => this.own(l))) + (stopped !== true ? add(this.bought.filter((x) => loanGroup(x.purpose) === g && x.days_late >= a && x.days_late <= b).map((x) => x.part.principal)) : 0) + (kind ? add(this.lateLines(a, b, stopped, kind).map((l) => l.principal)) : 0);
  }
  depositWhere(f: (d: DepositRow) => boolean): Cents { return add(this.deposits.filter(f).map((d) => d.balance)); }
  avg(codes: string[], neg = false): Cents | null {
    const list = [...this.days].filter(([d]) => d >= this.start && d <= this.period);
    if (!list.length) return null;
    const total = add(list.map(([, m]) => add(codes.map((c) => m.get(c) ?? 0))));
    return Math.round((neg ? -total : total) / list.length);
  }
  avgTotal(): Cents | null {
    const list = [...this.days].filter(([d]) => d >= this.start && d <= this.period);
    if (!list.length) return null;
    return Math.round(add(list.map(([, m]) => add([...m].filter(([c]) => c.startsWith("1")).map(([, v]) => v)))) / list.length);
  }
  avgEquity(): Cents | null {
    const list = [...this.days].filter(([d]) => d >= this.start && d <= this.period);
    if (!list.length) return null;
    const eq = (m: Map<string, Cents>): Cents => -add([...m].filter(([c]) => c.startsWith("3") || c.startsWith("4") || c.startsWith("5")).map(([, v]) => v));
    return Math.round(add(list.map(([, m]) => eq(m))) / list.length);
  }
  prior(codes: string[], neg = false): Cents | null {
    const m = this.days.get(this.priorDay); if (!m) return null;
    const v = add(codes.map((c) => m.get(c) ?? 0));
    return neg ? -v : v;
  }
  resultFlow(): Cents { return -this.flowGls("4") - this.flowGls("5"); }
}

const r4 = (x: number): number => Math.round(x * 10000) / 10000;
const F: Record<string, (c: Calc) => Promise<number | null> | number | null> = {
  governmentDeposits: (c) => c.depositWhere((d) => d.kind === "government"),
  // Balance sheet (the books at the end of the report day)
  cashAndCoin: (c) => c.sum(["1000", "1006"]),
  interestBearingAtBanks: (c) => c.sum(["1005", "1008"]),
  heldToMaturity: async (c) => c.sum(["1100", "1110"]) - c.afsCost,
  bondsHeldTotal: async (c) => add((await bondsOn(c, ["1100", "1110"], "hold")).map((x) => x.face)),
  // Bonds to sell: cost is what the books carry, fair value is the price on the report day.
  afsCost: (c) => c.afsCost + c.afsUnamort,
  afsFair: (c) => c.afsFair,
  afsGain: (c) => c.afsGain,
  afsUsCost: async (c) => { let n = 0; for (const b of await bondsOn(c, ["1100"], "sale")) n += b.face + await unamortized(c, b.id); return n; },
  afsUsFair: (c) => bondFair(c, ["1100"], "sale"),
  afsGains: async (c) => (await one<{ n: Cents }>(c.q, "select coalesce(sum(gain), 0)::bigint n from bond_trade where side = 'sell' and book = 'sale' and day >= $1 and day <= $2", [`${c.period.slice(0, 4)}-01-01`, at(c)]))!.n,
  investmentsTotal: (c) => (c.afsFair === null ? null : c.sum(["1100", "1110"]) - c.afsCost + c.afsFair),
  pledged: (c) => pledgedOn(c),
  overdraftDrawn: (c) => c.drawn("overdraft"),
  homeLinesDrawn: (c) => c.drawn("home"),
  late30HomeLines: (c) => add(c.lateLines(30, 89, false, "home").map((l) => l.principal)),
  late90HomeLines: (c) => add(c.lateLines(90, 99999, false, "home").map((l) => l.principal)),
  nonaccrualHomeLines: (c) => add(c.lateLines(0, 99999, true, "home").map((l) => l.principal)),
  ceclFlag: (c) => (c.cecl ? 1 : 0),
  allowanceCecl: (c) => (c.cecl ? -c.sum(["1290"]) : 0),
  allowanceOld: (c) => (c.cecl ? 0 : -c.sum(["1290"])),
  loansHeldForInvestment: (c) => c.tot.loans,
  loansListTotal: (c) => c.listTotal() + c.over + add(c.lines.map((l) => l.principal)),
  allowance: (c) => -c.sum(["1290"]),
  loansNet: (c) => c.tot.loans + c.sum(["1290"]),
  premises: (c) => c.sum(["1310", "1315"]),
  oreo: (c) => c.sum(["1300"]),
  otherAssets: (c) => c.tot.assets - (c.sum(["1000", "1006"]) + c.sum(["1005", "1008"]) + c.sum(["1100", "1110"]) + (c.tot.loans + c.sum(["1290"])) + c.sum(["1310", "1315"]) + c.sum(["1300"])) - c.afsUnamort,
  totalAssets: (c) => (c.afsGain === null ? null : c.tot.assets + c.afsGain),
  deposits: (c) => c.tot.deposits,
  borrowed: (c) => -c.sum(["2400"]),
  // RC-2 Other liabilities is everything in the debt group except deposits, accrued deposit interest and borrowings.
  otherLiabilities: (c) => { const total = -c.gls("2") + c.over; return total - c.tot.deposits + c.sum(["2100"]) + c.sum(["2400"]); },
  // FFIEC 051 has no separate line for accrued deposit interest, so it stays in Other liabilities (Schedule RC-G, item 1.a).
  otherLiabilitiesBank: (c) => { const total = -c.gls("2") + c.over; return total - c.tot.deposits + c.sum(["2400"]); },
  totalLiabilities: (c) => -c.gls("2") + c.over,
  commonStock: (c) => -c.sum(["3000"]),
  retainedEarnings: (c) => c.tot.ownersMoney - (-c.sum(["3000"])),
  totalEquity: (c) => (c.afsGain === null ? null : c.tot.ownersMoney + c.afsGain),
  totalLiabilitiesAndEquity: (c) => (c.afsGain === null ? null : -c.gls("2") + c.over + c.tot.ownersMoney + c.afsGain),
  // Income statement (year to date up to the report day)
  loanInterestIncome: (c) => -c.flow(["4000"]),
  usBondIncome: (c) => -c.flow(["4010"]),
  localBondIncome: (c) => -c.flow(["4020"]),
  totalInterestIncome: (c) => -c.flow(["4000", "4010", "4020"]),
  interestOnDeposits: (c) => c.flow(["5000"]),
  otherInterestExpense: (c) => c.flow(["5010"]),
  totalInterestExpense: (c) => c.flow(["5000", "5010"]),
  netInterestIncome: (c) => -c.flow(["4000", "4010", "4020"]) - c.flow(["5000", "5010"]),
  provisions: (c) => c.flow(["5200"]),
  realizedGains: async (c) => -c.flow(["4200"]) - (c.bank.cfg.kind === "cu" ? 0 : (await F["afsGains"]!(c)) as number),
  accountFees: (c) => -c.flow(["4110"]),
  totalNoninterestIncome: (c) => -add([...c.fl].filter(([k]) => /^4/.test(k) && !["4000", "4010", "4020", "4200"].includes(k)).map(([, v]) => v)),
  otherNoninterestIncome: (c) => -add([...c.fl].filter(([k]) => /^4/.test(k) && !["4000", "4010", "4020", "4200", "4110"].includes(k)).map(([, v]) => v)),
  salaries: (c) => c.flow(["5100"]),
  premisesExpense: (c) => c.flow(["5130"]),
  totalNoninterestExpense: (c) => add([...c.fl].filter(([k]) => /^5/.test(k) && !["5000", "5010", "5200", "5300"].includes(k)).map(([, v]) => v)),
  otherNoninterestExpense: (c) => add([...c.fl].filter(([k]) => /^5/.test(k) && !["5000", "5010", "5100", "5130", "5200", "5300"].includes(k)).map(([, v]) => v)),
  taxes: (c) => c.flow(["5300"]),
  netIncome: (c) => c.resultFlow(),
  pretaxIncome: (c) => c.resultFlow() + c.flow(["5300"]),
  equityPriorYearEnd: (c) => c.prior([...c.t.keys()].filter((k) => k.startsWith("3")), true),
  dividendsDeclared: (c) => c.flow(["3200"]),
  otherEquityChanges: (c) => { const p = c.prior([...c.t.keys()].filter((k) => k.startsWith("3")), true); return p === null ? null : c.tot.ownersMoney - p - c.resultFlow() + c.flow(["3200"]); },
  chargeOffs: (c) => c.chargeOffs,
  recoveries: (c) => c.recoveries,
  beginningAllowance: (c) => c.prior(["1290"], true),
  depositTransaction: (c) => c.depositWhere((d) => d.type === "checking" && ["person", "business", "nonprofit"].includes(d.kind)),
  depositNontransaction: (c) => c.depositWhere((d) => d.type !== "checking" && ["person", "business", "nonprofit"].includes(d.kind)),
  depositGovTransaction: (c) => c.depositWhere((d) => d.type === "checking" && d.kind === "government"),
  depositGovNontransaction: (c) => c.depositWhere((d) => d.type !== "checking" && d.kind === "government"),
  totalDepositTransaction: (c) => c.depositWhere((d) => d.type === "checking"),
  totalDepositNontransaction: (c) => c.depositWhere((d) => d.type !== "checking"),
  depositNonInterest: (c) => c.depositWhere((d) => Number(d.rate) === 0),
  depositInterestBearing: (c) => c.depositWhere((d) => Number(d.rate) > 0),
  timeDepositsSmall: (c) => c.depositWhere((d) => d.type === "certificate" && d.balance < 10_000_000),
  timeDepositsMid: (c) => c.depositWhere((d) => d.type === "certificate" && d.balance >= 10_000_000 && d.balance <= 25_000_000),
  timeDepositsLarge: (c) => c.depositWhere((d) => d.type === "certificate" && d.balance > 25_000_000),
  avgBanks: (c) => c.avg(["1005", "1008"]),
  avgUsBonds: (c) => c.avg(["1100"]),
  avgOtherBonds: (c) => c.avg(["1110"]),
  avgLoans: (c) => c.avg(["1200", "1205", "1210", "1240"]),
  avgTotalAssets: (c) => c.avgTotal(),
  avgBorrowed: (c) => c.avg(["2400"], true),
  avgTangibleEquity: (c) => c.avgEquity(),
  insiderLoans: (c) => add(c.active().filter((l) => l.insider).map((l) => c.own(l))) + add(c.bought.filter((b) => b.insider).map((b) => b.part.principal)),
  late30to89: (c) => c.late(30, 89, false),
  late90stillAccruing: (c) => c.late(90, 99999, false),
  nonaccrualLoans: (c) => add(c.active().filter((l) => l.state!.stopped).map((l) => c.own(l))),
  depositSmallAmount: (c) => c.depositWhere((d) => d.balance <= 25_000_000),
  depositSmallCount: (c) => c.deposits.filter((d) => d.balance <= 25_000_000).length,
  depositLargeAmount: (c) => c.depositWhere((d) => d.balance > 25_000_000),
  depositLargeCount: (c) => c.deposits.filter((d) => d.balance > 25_000_000).length,
  commonEquityTier1: (c) => c.tot.ownersMoney,
  tier1Capital: (c) => c.tot.ownersMoney,
  leverageRatio: (c) => { const a = inThousands(c.avgTotal() ?? 0); return a > 0 ? r4((inThousands(c.tot.ownersMoney) / a) * 100) : null; },
  // 051 RC-C loan groups
  rcFarmland: (c) => (c.group("farm") > 0 ? null : 0),
  rcHomeFirst: (c) => c.homeLoans(false),
  rcHomeJunior: (c) => c.homeLoans(true),
  rcCommercial: (c) => c.group("commercial") + c.drawn("business"),
  rcCar: (c) => c.group("vehicle"),
  rcOtherConsumer: (c) => c.group("personal"),
  rcOverdrawnGov: (c) => c.overGov,
  rcOverdrawnOther: (c) => c.overOther,
  // 5300
  cuCashOnHand: (c) => c.sum(["1000", "1006"]),
  cuCashOnDeposit: (c) => c.sum(["1005", "1008"]),
  cuCashAndDeposits: (c) => c.sum(["1000", "1006", "1005", "1008"]),
  accruedLoanInterest: (c) => c.sum(["1220", "1230", "1245"]),
  accruedInvestment: (c) => c.sum(["1120"]),
  cuOtherAssets: (c) => c.tot.assets - (c.sum(["1000", "1006", "1005", "1008"]) + c.sum(["1100", "1110"]) + (c.tot.loans + c.sum(["1290"])) + c.sum(["1300"]) + c.sum(["1310", "1315"]) + c.sum(["1220", "1230", "1245"]) + c.sum(["1120"])) - c.afsUnamort,
  cuTotalOtherAssets: (c) => c.tot.assets - (c.sum(["1000", "1006", "1005", "1008"]) + c.sum(["1100", "1110"]) + (c.tot.loans + c.sum(["1290"])) + c.sum(["1300"]) + c.sum(["1310", "1315"])) - c.afsUnamort,
  accruedDepositInterest: (c) => -c.sum(["2100"]),
  cuUndivided: (c) => c.tot.ownersMoney - -c.sum(["3000"]) - c.resultFlow(),
  cuOtherReserves: (c) => -c.sum(["3000"]),
  investmentIncome: (c) => -c.flow(["4010", "4020"]),
  cuFeeIncome: (c) => -add([...c.fl].filter(([k]) => /^4/.test(k) && !["4000", "4010", "4020", "4200", "4210"].includes(k)).map(([, v]) => v)),
  cuOtherIncome: (c) => -c.flow(["4210"]),
  cuTotalNoninterestIncome: (c) => -add([...c.fl].filter(([k]) => /^4/.test(k) && !["4000", "4010", "4020"].includes(k)).map(([, v]) => v)),
  cuOperations: (c) => c.flow(["5110", "5120"]),
  cuTotalNoninterestExpense: (c) => add([...c.fl].filter(([k]) => /^5/.test(k) && !["5000", "5010", "5200"].includes(k)).map(([, v]) => v)),
  cuMiscExpense: (c) => add([...c.fl].filter(([k]) => /^5/.test(k) && !["5000", "5010", "5100", "5110", "5120", "5130", "5200"].includes(k)).map(([, v]) => v)),
  cuNetIncome: (c) => c.resultFlow(),
  cuLoansPersonal: (c) => c.group("personal") + c.over + c.drawn("overdraft"),
  noVehicleLoans: (c) => c.group("vehicle"),
  noOtherLoans: (c) => c.group("other"),
  cuLoansNewVehicle: (c) => (c.group("vehicle") > 0 ? null : 0),
  cuLoansUsedVehicle: (c) => (c.group("vehicle") > 0 ? null : 0),
  cuLoansHomeFirst: (c) => { const v = c.homeLoans(false); return v === null ? null : v + c.drawn("home", false); },
  cuLoansHomeJunior: (c) => { const v = c.homeLoans(true); return v === null ? null : v + c.drawn("home", true); },
  cuLoansOtherRealEstate: (c) => c.group("otherRE"),
  noFarmLoans: (c) => c.group("farm"),
  // Farm loans are here until a person types the part that real estate secures on the line for that (718A5).
  cuLoansCommercial: (c) => c.group("commercial") + c.group("farm") + c.drawn("business"),
  cuLoansOtherSecured: (c) => (c.group("other") > 0 ? null : 0),
  cuMemberShares: (c) => add(c.deposits.map((d) => d.balance)),
  cuTotalSharesDeposits: (c) => add(c.deposits.map((d) => d.balance)),
  loanCount: (c) => c.active().length + c.bought.length + c.overdrawnCount + c.lines.filter((l) => l.principal > 0).length,
  // "Reportable" delinquency of the 5300 starts at 60 days. 30 to 59 days have their own column, and official check E92303 adds the two.
  lateTotalAmount: (c) => c.late(60, 99999),
  lateTotalCount: (c) => c.active().filter((l) => daysLate(l.state!) >= 60).length + c.bought.filter((b) => b.days_late >= 60).length + c.lateLines(60, 99999).length,
  depositTypeChecking: (c) => c.depositWhere((d) => d.type === "checking"),
  depositTypeSavings: (c) => c.depositWhere((d) => d.type === "savings" && !SPECIAL_SAVINGS.has(d.template) && d.template !== "money-market"),
  depositTypeCertificate: (c) => c.depositWhere((d) => d.type === "certificate"),
  cuMoneyMarketShares: (c) => c.depositWhere((d) => d.type === "savings" && d.template === "money-market"),
  cuOtherShares: (c) => c.depositWhere((d) => d.type === "savings" && SPECIAL_SAVINGS.has(d.template)),
  memberCount: (c) => c.memberCount,
  netWorthRatio: (c) => c.tot.assets > 0 ? r4((c.tot.ownersMoney / c.tot.assets) * 100) : null,
  // FFIEC 051 lines that the books and the account lists can fill now.
  usBondFair: (c) => bondFair(c, ["1100"], "hold"),
  localBondFair: (c) => bondFair(c, ["1110"], "hold"),
  bondsFairTotal: (c) => bondFair(c, ["1100", "1110"], "hold"),
  demandDeposits: (c) => c.depositWhere((d) => d.type === "checking" && Number(d.rate) === 0),
  depositMMDA: (c) => c.depositWhere((d) => d.type === "savings" && d.template === "money-market"),
  depositOtherSavings: (c) => c.depositWhere((d) => d.type === "savings" && d.template !== "money-market"),
  insidersLarge: (c) => insidersLarge(c),
  uninsuredDeposits: (c) => uninsuredDeposits(c),
  totalRwa: (c) => rwaOf(c),
  cet1Ratio: async (c) => ratiosOf(c).cet1,
  tier1Ratio: async (c) => ratiosOf(c).tier1,
  totalCapitalRatio: async (c) => ratiosOf(c).total,
  unusedHomeEquity: (c) => unusedLines(c, "home"),
  unusedBusinessLines: (c) => unusedLines(c, "business"),
  unusedDepositoryLines: () => 0,
  unusedNonDepositoryLines: () => 0,
  unusedOverdraftLines: (c) => unusedLines(c, "overdraft"),
  badBusinessLoans: (c) => c.chargeOffsGroup.get("commercial") ?? 0,
  fhlbShort: (c) => borrowMaturity(c.q, "FHLB", 0, 12, at(c)),
  fhlb1to3: (c) => borrowMaturity(c.q, "FHLB", 12, 36, at(c)),
  fhlb3to5: (c) => borrowMaturity(c.q, "FHLB", 36, 60, at(c)),
  fhlbLong: (c) => borrowMaturity(c.q, "FHLB", 60, 99999, at(c)),
  fhlbDueShort: (c) => borrowDueShort(c.q, "FHLB", at(c)),
  otherBorrowShort: (c) => borrowMaturity(c.q, "other", 0, 12, at(c)),
  otherBorrow1to3: (c) => borrowMaturity(c.q, "other", 12, 36, at(c)),
  otherBorrow3to5: (c) => borrowMaturity(c.q, "other", 36, 60, at(c)),
  otherBorrowLong: (c) => borrowMaturity(c.q, "other", 60, 99999, at(c)),
  otherBorrowDueShort: (c) => borrowDueShort(c.q, "other", at(c)),
};
const SPECIAL_SAVINGS = new Set(["club", "youth", "hsa", "ira-traditional", "ira-roth"]);
const GROUPS: [string, LoanGroup[]][] = [["Farm", ["farm"]], ["Commercial", ["commercial"]], ["Vehicle", ["vehicle"]], ["Consumer", ["personal"]], ["Other", ["other", "otherRE"]]];
for (const [name, gs] of GROUPS) {
  // The books do not keep which real estate line a building loan belongs on. A late one is not placed.
  const unplaced: LoanGroup | null = name === "Other" ? "otherRE" : null;
  const stoppedOf = (c: Calc, g: LoanGroup): Cents => add(c.active().filter((l) => loanGroup(l.purpose) === g && l.state!.stopped).map((l) => c.own(l)));
  const placed = (c: Calc, f: (g: LoanGroup) => Cents): Cents | null => (unplaced && f(unplaced) > 0 ? null : add(gs.map(f)));
  F[`late30${name}`] = (c) => placed(c, (g) => c.lateGroup(g, 30, 89, false));
  F[`late90${name}`] = (c) => placed(c, (g) => c.lateGroup(g, 90, 99999, false));
  F[`nonaccrual${name}`] = (c) => placed(c, (g) => stoppedOf(c, g));
}
// Home loans are split by their place on the house: still accruing and stopped on the 051, days late on the 5300.
for (const [place, junior] of [["First", false], ["Junior", true]] as const) {
  F[`late30Home${place}`] = (c) => c.homeLate(junior, 30, 89, false)?.cents ?? null;
  F[`late90Home${place}`] = (c) => c.homeLate(junior, 90, 99999, false)?.cents ?? null;
  F[`nonaccrualHome${place}`] = (c) => c.homeLate(junior, 0, 99999, true)?.cents ?? null;
  for (const [a, b] of [[30, 59], [60, 89], [90, 179], [180, 359], [360, 99999]] as const) F[`dlHome${place}${a}`] = (c) => c.homeLate(junior, a, b, undefined, true)?.cents ?? null;
  F[`dlHome${place}Amount`] = (c) => c.homeLate(junior, 60, 99999, undefined, true)?.cents ?? null;
  F[`dlHome${place}Count`] = (c) => c.homeLate(junior, 60, 99999, undefined, true)?.count ?? null;
}
const at = (c: Calc): Day => (c.period < c.day ? c.period : c.day);
async function curveOf(q: Q): Promise<CurvePoint[]> {
  const rows = await many<{ years: string; yield: string }>(q, "select years::text years, yield::text yield from risk_yield order by years");
  return rows.length ? rows.map((r) => ({ years: Number(r.years), yield: r.yield })) : [...MADE_UP_CURVE];
}
/** A quarter that is over is worked out from what was kept up to its last day, never from today's balances. */
const over = (c: Calc): boolean => c.period < c.day;
interface Held { id: string; face: Cents; rate: string; matures: Day }
/** The bonds held on the report day, at face. `book` is "hold" (kept to the end) or "sale" (may be sold). */
async function bondsOn(c: Calc, gls: string[], book: "hold" | "sale"): Promise<Held[]> {
  if (!over(c)) return many<Held>(c.q, "select id, amount face, rate::text rate, matures from bond where amount > 0 and gl = any($1) and book = $2", [gls, book]);
  return many<Held>(c.q, `select b.id, coalesce((select t.face from bond_trade t where t.bond = b.id and t.side = 'buy' order by t.id limit 1), nullif(b.amount, 0), b.cost)::bigint face, b.rate::text rate, b.matures
    from bond b where b.gl = any($1) and b.book = $3 and coalesce(b.bought, $2) <= $2 and b.matures > $2 and (b.sold is null or b.sold > $2)`, [gls, c.period, book]);
}
/** The premium or discount of one bond that is not counted yet on the report day. It is spread in equal parts by day. */
async function unamortized(c: Calc, bond: string): Promise<Cents> {
  const r = await one<{ premium: Cents; unamortized: Cents; bought: Day; matures: Day }>(c.q, "select premium, unamortized, bought, matures from bond_book where bond = $1", [bond]);
  if (!r) return 0;
  if (!over(c)) return r.unamortized;
  return Math.round(r.premium * Math.max(0, daysBetween(c.period, r.matures)) / Math.max(1, daysBetween(r.bought, r.matures)));
}
/** Fair values: today's curve for today, and for an ended quarter the price that was kept on its last day. Null when none was kept. */
async function bondFair(c: Calc, gls: string[], book: "hold" | "sale"): Promise<Cents | null> {
  const rows = await bondsOn(c, gls, book);
  let total = 0;
  if (over(c)) {
    for (const b of rows) {
      const p = await one<{ value: Cents }>(c.q, "select value from bond_price where bond = $1 and day = $2", [b.id, c.period]);
      if (!p) return null;
      total += p.value;
    }
    return total;
  }
  const curve = await curveOf(c.q);
  for (const b of rows) {
    if (b.matures <= c.day) continue;
    const years = Math.max(0, daysBetween(c.day, b.matures)) / 365, quote = bondQuote(b.rate, curveYield(curve, years), c.day, b.matures);
    total += bondValue(b.face, quote.clean);
  }
  return total;
}
/** Bonds that protect government money or a borrowing on the report day, worked out from what happened up to that day. */
async function pledgedOn(c: Calc): Promise<Cents | null> {
  const day = at(c);
  const ids = new Set((await many<{ bond: string }>(c.q, "select jsonb_array_elements_text(collateral->'bonds') bond from borrow where opened <= $1 and (closed is null or closed > $1) and jsonb_typeof(collateral->'bonds') = 'array'", [day])).map((r) => r.bond));
  const last = await many<{ bond: string; to: string }>(c.q, "select distinct on (input->>'bond') input->>'bond' bond, input->>'to' \"to\" from command where type = 'bond.pledge' and status = 'done' and day <= $1 order by input->>'bond', coalesce(decided_at, made_at) desc", [day]);
  for (const r of last) if (r.to !== "none") ids.add(r.bond);
  let total = 0;
  for (const book of ["hold", "sale"] as const) for (const b of await bondsOn(c, ["1100", "1110"], book)) {
    if (!ids.has(b.id)) continue;
    if (book === "hold") total += b.face;
    else {
      const p = over(c) ? (await one<{ value: Cents }>(c.q, "select value from bond_price where bond = $1 and day = $2", [b.id, c.period]))?.value : bondValue(b.face, bondQuote(b.rate, curveYield(await curveOf(c.q), Math.max(0, daysBetween(c.day, b.matures)) / 365), c.day, b.matures).clean);
      if (p === undefined) return null;
      total += p;
    }
  }
  return total;
}
interface LineOn { id: string; kind: string; principal: Cents; days: number; stopped: boolean }
/** What is in use on each credit line on the report day, how late it is and if its interest is still counted. */
async function linesOn(c: Calc): Promise<LineOn[]> {
  const on = (id: string, kind: string, s: LineState): LineOn => ({ id, kind, principal: s.principal ?? 0, days: s.owed ? lineDaysLate(s) : 0, stopped: !!s.stopped });
  if (!over(c)) return (await many<{ id: string; kind: string; state: LineState }>(c.q, "select id, kind, state from credit_line where status = 'open' and state is not null order by id")).map((r) => on(r.id, r.kind, r.state));
  const lines = await many<{ id: string; kind: string; terms: LineTerms }>(c.q, "select id, kind, terms from credit_line where status in ('open','closed','lost') and terms->>'start' <= $1 order by id", [c.period]);
  const out: LineOn[] = [];
  for (const l of lines) {
    const events = (await many<{ day: Day; type: string; data: object }>(c.q, "select day, type, data from line_event where line = $1 and day <= $2 order by n", [l.id, c.period])).map((e) => ({ type: e.type, day: e.day, ...e.data }) as LineEvent);
    const s = replayLine(l.terms, events, c.period);
    if (s.status === "open") out.push(on(l.id, l.kind, s));
  }
  return out;
}
async function unusedLines(c: Calc, kind: string): Promise<Cents> {
  if (!over(c)) {
    const rows = await many<{ state: { limit?: Cents; principal?: Cents } }>(c.q, "select state from credit_line where kind = $1 and status = 'open' and state is not null", [kind]);
    return add(rows.map((r) => Math.max(0, (r.state.limit ?? 0) - (r.state.principal ?? 0))));
  }
  // Each line as it stood on the report day, from its terms and what had happened by then.
  const lines = await many<{ id: string; terms: LineTerms }>(c.q, "select id, terms from credit_line where kind = $1 and status in ('open','closed','lost') and terms->>'start' <= $2 order by id", [kind, c.period]);
  let total = 0;
  for (const l of lines) {
    const events = (await many<{ day: Day; type: string; data: object }>(c.q, "select day, type, data from line_event where line = $1 and day <= $2 order by n", [l.id, c.period])).map((e) => ({ type: e.type, day: e.day, ...e.data }) as LineEvent);
    const s = replayLine(l.terms, events, c.period);
    if (s.status === "open") total += Math.max(0, s.limit - s.principal);
  }
  return total;
}
async function insidersLarge(c: Calc): Promise<number> {
  const rows = await many<{ id: string; root: string; insider: boolean }>(c.q, "select l.id, coalesce(k.linked_to, k.id) root, (k.insider or coalesce(r.insider, false)) insider from loan l join customer k on k.id = l.customer left join customer r on r.id = k.linked_to");
  const of = new Map(rows.map((r) => [r.id, r])), by = new Map<string, { amount: Cents; insider: boolean }>();
  for (const l of c.active()) { const r = of.get(l.id)!, x = by.get(r.root) ?? { amount: 0, insider: r.insider }; x.amount += split(l.state!.principal, l.weights)[0]!; x.insider ||= r.insider; by.set(r.root, x); }
  const least = Math.min(50_000_000, Math.floor((c.tot.ownersMoney * 5) / 100));
  return [...by.values()].filter((x) => x.insider && x.amount >= least).length;
}
async function uninsuredDeposits(c: Calc): Promise<Cents> {
  const rule = ruleOn(await loadRules(c.q, c.bank.cfg.kind), "insured-limit", c.bank.cfg.kind, over(c) ? c.period : c.day), limit = Number(rule?.value ?? 25_000_000);
  const retirement = new Set((await many<{ product: string }>(c.q, "select product from product_info where coalesce(ira, '') <> ''")).map((r) => r.product));
  const by = new Map<string, Cents>();
  for (const d of c.deposits) { const key = `${d.customer}/${retirement.has(d.product)}`; by.set(key, (by.get(key) ?? 0) + d.balance); }
  return add([...by.values()].map((x) => Math.max(0, x - limit)));
}
function exposuresOf(c: Calc): { cls: ExposureClass; amount: Cents }[] {
  const out: { cls: ExposureClass; amount: Cents }[] = [], bal = (code: string): Cents => c.t.get(code) ?? 0, push = (cls: ExposureClass, amount: Cents): void => { if (amount !== 0) out.push({ cls, amount }); };
  push("cash", bal("1000") + bal("1005")); push("depository", bal("1006") + bal("1008")); push("govt", bal("1100") + bal("1120")); push("muni", bal("1110"));
  push("other", bal("1010") + bal("1220") + bal("1230") + bal("1240") + bal("1245") + bal("1290") + bal("1300") + bal("1310") + bal("1315") + bal("1320") + bal("1330") + bal("1400"));
  for (const l of c.active()) { const own = c.own(l); if (own > 0) push(exposureClass(l.purpose, daysLate(l.state!)), own); }
  const total = add(out.map((e) => e.amount)), diff = c.tot.assets - total;
  if (diff !== 0) push("other", diff);
  return out;
}
function rwaOf(c: Calc): Cents { return riskWeightedAssets(exposuresOf(c), BANK_WEIGHTS); }
/** The 051 shows money in whole thousands, and its checks divide what it shows. So its ratios come from those amounts. */
const inThousands = (n: Cents): Cents => Math.round(n / 100_000) * 100_000;
function ratiosOf(c: Calc): { cet1: number; tier1: number; total: number } {
  const rwa = rwaOf(c), allowance = Math.max(0, -(c.t.get("1290") ?? 0));
  return capitalRatios(inThousands(c.tot.ownersMoney), inThousands(rwa), inThousands(allowance));
}
/** What was owed on each borrowing on that day, from its own account in the books. */
const borrowRows = async (q: Q, lens: string | "other", day: Day): Promise<{ drawn: Cents; matures: Day | null; opened: Day }[]> =>
  (await many<{ drawn: Cents; matures: Day | null; opened: Day }>(q, `select (-coalesce((select sum(l.amount) from line l join entry e on e.id = l.entry where l.acct = b.id and e.day <= $1), 0))::bigint drawn, matures, opened
    from borrow b where (closed is null or closed > $1) and opened <= $1 and ${lens === "other" ? "lender <> 'FHLB'" : "lender = 'FHLB'"}`, [day])).filter((r) => r.drawn > 0);
const remMonths = (r: { matures: Day | null; opened: Day }, day: Day): number => { const end = r.matures ?? addDays(day, 365); return Math.max(0, daysBetween(day, end)) / 30.44; };
async function borrowMaturity(q: Q, lens: string | "other", lo: number, hi: number, day: Day): Promise<Cents> {
  const rows = await borrowRows(q, lens, day);
  return add(rows.filter((r) => { const m = remMonths(r, day); return m > lo && m <= hi; }).map((r) => r.drawn));
}
async function borrowDueShort(q: Q, lens: string | "other", day: Day): Promise<Cents> {
  const rows = await borrowRows(q, lens, day);
  return add(rows.filter((r) => r.matures !== null && r.matures <= addDays(day, 365)).map((r) => r.drawn));
}

/** The one place that says if a home loan, our part of a partner's home loan or a home equity line is first (1) or junior (2) on the house.
 * What staff or the moving-in file wrote down comes first, then what the home loan file says. A home equity line stands behind a first mortgage unless somebody wrote otherwise. */
export async function homePlaces(q: Q): Promise<Map<string, 1 | 2>> {
  const rows = await many<{ id: string; place: number | null }>(q, `select x.id, coalesce(p.place, nullif(h.values->>'lien', '')::int, x.said) place from (
      select l.id, case f.use when 'home-equity' then 2 when 'buy-home' then 1 when 'refinance-home' then 1 end said from loan l left join app_file f on f.loan = l.id
      union all select id, null from bought union all select id, 2 from credit_line where kind = 'home') x
    left join home_place p on p.id = x.id left join hmda_data h on h.loan = x.id`);
  return new Map(rows.filter((r) => r.place !== null).map((r) => [r.id, r.place as 1 | 2]));
}

async function calc(q: Q, bank: Bank, day: Day, period: Day): Promise<Calc> {
  const priorDay = `${Number(period.slice(0, 4)) - 1}-12-31`, yearStart = `${period.slice(0, 4)}-01-01`;
  const snap = await one(q, "select 1 from day_balance where day = $1 limit 1", [period]);
  const ended = period < day && snap !== undefined, asOf = ended ? period : day;
  // Balance sheet from the books at the end of the report day (or today for a preview).
  const t = ended
    ? new Map((await many<{ gl: string; balance: Cents }>(q, "select gl, balance from day_balance where day = $1", [asOf])).map((r) => [r.gl, r.balance]))
    : await trial(q);
  // Income, costs and dividends are year to date up to the report day. A year-end closing entry is left out.
  const fl = new Map((await many<{ gl: string; total: Cents }>(q, "select g.code gl, sum(l.amount)::bigint total from line l join entry e on e.id = l.entry join acct a on a.id = l.acct join gl g on g.code = a.gl where e.day >= $1 and e.day <= $2 and e.kind <> 'year-end' group by g.code", [yearStart, asOf])).map((r) => [r.gl, r.total]));
  // Loans as they stood on the report day.
  let loans: LoanRow[];
  if (!ended) {
    loans = await many<LoanRow>(q, "select l.id, l.customer, l.purpose, l.status, l.state || jsonb_build_object('owed', l.owed) state, l.weights, c.insider from loan l join customer c on c.id = l.customer where l.status in ('active','lost') order by l.id");
  } else {
    const rows = await many<{ id: string; customer: string; purpose: string; terms: LoanTerms; weights: number[]; insider: boolean; state: LoanState }>(q, "select l.id, l.customer, l.purpose, l.terms, l.weights, c.insider, l.state || jsonb_build_object('owed', l.owed) state from loan l join customer c on c.id = l.customer where l.state is not null and (l.terms->>'start')::date <= $1 order by l.id", [asOf]);
    loans = [];
    for (const l of rows) {
      const evs = await many<{ n: number; day: Day; type: string; data: object; undoes: number | null }>(q, "select n, day, type, data, undoes from loan_event where loan = $1 order by n", [l.id]);
      const undone = new Set(evs.filter((e) => e.type === "undo" && e.day <= asOf && e.undoes !== null).map((e) => e.undoes!));
      const events = evs.filter((e) => e.type !== "undo" && e.day <= asOf && !undone.has(e.n)).map((e) => ({ type: e.type, day: e.day, ...e.data }) as LoanEvent);
      const terms = l.terms.firstDue <= l.terms.start ? { ...l.terms, start: addDays(l.terms.firstDue, -1) } : l.terms;
      let state: LoanState;
      try { state = replay(terms, events, asOf); } catch { state = l.state; }
      loans.push({ id: l.id, customer: l.customer, purpose: l.purpose, status: state.status, state, weights: l.weights, insider: l.insider });
    }
  }
  const allDeposits = await many<DepositRow>(q, ended
    ? `select (-coalesce(x.bal, 0))::bigint balance, p.type, p.id product, c.kind, d.customer,
        coalesce(d.rate, (select r.rate from product_rate r where r.product = d.product and r.from_day <= $1 order by r.from_day desc limit 1), 0)::text rate,
        coalesce((select template from product_info i where i.product = d.product), '') template
        from deposit d join product p on p.id = d.product join customer c on c.id = d.customer
        left join lateral (select sum(l.amount)::bigint bal from line l join entry e on e.id = l.entry where l.acct = d.id and e.day <= $1) x on true
        where d.opened <= $1 and (d.closed is null or d.closed > $1) order by d.id`
    : `select (-a.balance)::bigint balance, p.type, p.id product, c.kind, d.customer,
        coalesce(d.rate, (select r.rate from product_rate r where r.product = d.product and r.from_day <= $1 order by r.from_day desc limit 1), 0)::text rate,
        coalesce((select template from product_info i where i.product = d.product), '') template
        from deposit d join acct a on a.id = d.id join product p on p.id = d.product join customer c on c.id = d.customer where d.status = 'open' order by d.id`, [asOf]);
  // Overdrawn deposit accounts are loans, not deposits.
  const deposits = allDeposits.filter((d) => d.balance >= 0);
  // Bought parts as they stood: today's row, or for a quarter that is over the last notice that had come by then.
  const bought = await many<BoughtRow>(q, ended
    ? `select b.id, b.borrower, b.purpose, h.part, b.whole, b.amount, h.days_late, coalesce(c.insider, false) insider from bought b
        join lateral (select part, status, days_late from bought_history where bought = b.id and day <= $1 order by id desc limit 1) h on h.status = 'active'
        left join customer c on lower(c.name) = lower(b.borrower) order by b.id`
    : "select b.id, b.borrower, b.purpose, b.part, b.whole, b.amount, b.days_late, coalesce(c.insider, false) insider from bought b left join customer c on lower(c.name) = lower(b.borrower) where b.status = 'active' and b.part is not null order by b.id", ended ? [asOf] : []);
  const rows = await many<{ day: Day; gl: string; balance: Cents }>(q, "select day, gl, balance from day_balance where day >= $1 and day <= $2 order by day, gl", [priorDay, asOf]);
  const days = new Map<Day, Map<string, Cents>>();
  for (const r of rows) { let m = days.get(r.day); if (!m) { m = new Map(); days.set(r.day, m); } m.set(r.gl, r.balance); }
  const glRows = await many<{ code: string; name: string; grp: string }>(q, "select code, name, grp from gl"), chart = new Map(glRows.map((g) => [g.code, g])), glNames = new Map(glRows.map((r) => [r.code, r.name]));
  const unplaced: Unplaced[] = [...t].filter(([code, v]) => { const info = chart.get(code); return v !== 0 && (!info || info.grp !== groupOf(code)); }).map(([code, balance]) => ({ code, name: glNames.get(code) ?? "", balance }));
  // Overdrafts. For a past quarter they come from the accounts as of that day, so that a later overdraft does not change the report.
  const below = ended ? allDeposits.filter((d) => d.balance < 0) : null;
  const over = below ? -add(below.map((d) => d.balance)) : await overdrawn(q);
  const overGov = below ? -add(below.filter((d) => d.kind === "government").map((d) => d.balance)) : add((await many<{ amount: Cents }>(q, "select coalesce(sum(a.balance), 0)::bigint amount from acct a join deposit d on d.id = a.id join customer c on c.id = d.customer where a.gl = '2000' and a.balance > 0 and c.kind = 'government'")).map((r) => r.amount));
  const overdrawnCount = below ? below.length : (await one<{ n: number }>(q, "select count(*)::int n from acct a join deposit d on d.id = a.id where a.gl = '2000' and a.balance > 0"))!.n;
  const c = new Calc(q, bank, day, period, t, fl, loans, bought, deposits, days, unplaced, glNames, over, overGov, overdrawnCount);
  c.memberCount = new Set(allDeposits.map((d) => d.customer)).size;
  // Charge-offs and recoveries this year, from loan events and from the ledger lines of bought parts.
  let ownOff = 0, ownRec = 0;
  const evRows = await many<{ loan: string; n: number; day: Day; type: string; data: { amount?: Cents }; weights: number[]; purpose: string; lost: Cents | null }>(q,
    `select e.loan, e.n, e.day, e.type, e.data, l.weights, l.purpose, (l.state->>'lost')::bigint lost from loan_event e join loan l on l.id = e.loan
      where e.type in ('lose', 'pay') and not exists (select 1 from loan_event u where u.loan = e.loan and u.undoes = e.n) order by e.loan, e.n`);
  const byLoan = new Map<string, typeof evRows>();
  for (const e of evRows) { const list = byLoan.get(e.loan) ?? []; list.push(e); byLoan.set(e.loan, list); }
  for (const [, list] of byLoan) {
    const lose = list.find((e) => e.type === "lose");
    if (!lose) continue;
    const w = lose.weights;
    if (lose.day >= yearStart && lose.day <= asOf && lose.lost !== null) { const part = split(lose.lost, w)[0]!; ownOff += part; const g = loanGroup(lose.purpose); c.chargeOffsGroup.set(g, (c.chargeOffsGroup.get(g) ?? 0) + part); }
    const recBefore = add(list.filter((e) => e.type === "pay" && e.n > lose.n && e.day < yearStart).map((e) => e.data.amount ?? 0));
    const recYear = add(list.filter((e) => e.type === "pay" && e.n > lose.n && e.day >= yearStart && e.day <= asOf).map((e) => e.data.amount ?? 0));
    ownRec += split(recBefore + recYear, w)[0]! - split(recBefore, w)[0]!;
  }
  const partLines = await many<{ amount: Cents }>(q, "select l.amount from line l join entry e on e.id = l.entry join acct a on a.id = l.acct where a.gl = '1290' and e.kind = 'part' and e.day >= $1 and e.day <= $2 and not exists (select 1 from entry u where u.undoes = e.id)", [yearStart, asOf]);
  c.chargeOffs = ownOff + add(partLines.filter((x) => x.amount > 0).map((x) => x.amount));
  c.recoveries = ownRec + add(partLines.filter((x) => x.amount < 0).map((x) => -x.amount));
  for (const b of await bondsOn(c, ["1100", "1110"], "sale")) { c.afsCost += b.face; c.afsUnamort += await unamortized(c, b.id); }
  c.afsFair = await bondFair(c, ["1100", "1110"], "sale");
  c.lines = await linesOn(c);
  for (const [id, place] of await homePlaces(q)) (place === 2 ? c.junior : c.first).add(id);
  // The method as it was on the report day: the last choice made by then.
  const method = (await one<{ m: string }>(q, "select input->>'method' m from command where type = 'cecl.method' and status = 'done' and day <= $1 order by coalesce(decided_at, made_at) desc limit 1", [asOf]))?.m
    ?? ((await one(q, "select 1 from command where type = 'cecl.method' and status = 'done' and day > $1 limit 1", [asOf])) ? "simple" : (await one<{ value: string }>(q, "select value from setting where key = 'reserve.method'"))?.value);
  c.cecl = method === "cecl";
  return c;
}
/** What the books said at the end of a day that has passed, for a paper of that period. Null when that day was not closed. */
export async function booksOn(q: Q, bank: Bank, day: Day, period: Day): Promise<{ assets: Cents; equity: Cents; income: Cents } | null> {
  if (period < day && !(await one(q, "select 1 from day_balance where day = $1 limit 1", [period]))) return null;
  const c = await calc(q, bank, day, period < day ? period : day), gain = c.afsGain;
  return gain === null ? null : { assets: c.tot.assets + gain, equity: c.tot.ownersMoney + gain, income: c.resultFlow() };
}

export async function signedPrior(q: Q, form: FormId, period: Day): Promise<{ period: Day; lines: Record<string, LineResult> } | null> {
  const want = priorQuarterEnd(period);
  const r = await one<{ period: Day; lines: LineResult[] }>(q, "select period, lines from quarter_report where form = $1 and signed_by is not null and period = $2 order by version desc limit 1", [form, want]);
  if (!r) return null;
  return { period: r.period, lines: Object.fromEntries(r.lines.map((l) => [l.code, l])) };
}

export function checksFor(form: FormId, map: Record<string, LineResult>, c: Pick<Calc, "unplaced" | "t" | "period">, prior: { period: Day; lines: Record<string, LineResult> } | null): CheckResult[] {
  const v = (code: string): number | null => numberOf(map[code]?.value);
  const out: CheckResult[] = [];
  const money = (x: number | null): string => (x === null ? "not known" : usd(x));
  const same = (id: string, name: string, left: number | null, right: number | null, word: string): void => {
    if (left === null || right === null) out.push({ id, name, pass: null, text: "This check cannot run because a line is not known." });
    else out.push({ id, name, pass: left === right, text: left === right ? `It matches: ${word}.` : `It does not match: ${word}.` });
  };
  if (form === "051") {
    const rc = (code: string): number | null => v(`RCON ${code}`), ri = (code: string): number | null => v(`RIAD ${code}`);
    const liab = rc("2948"), eq = rc("3210"), assets = rc("2170");
    if (assets === null || liab === null || eq === null) out.push({ id: "balance", name: "Assets equal liabilities plus equity", pass: null, text: "A line is not known." });
    else out.push({ id: "balance", name: "Assets equal liabilities plus equity", pass: assets === liab + eq, text: `${money(assets)} = ${money(liab)} + ${money(eq)}.` });
    // RC-C total comes from the list of loans and bought parts; RC 4.b comes from the books.
    same("rc-c", "RC-C loan total equals RC 4.b", rc("2122"), rc("B528"), "the loan list and the books");
    // RC-B total comes from the list of bonds; RC 2.a comes from the books.
    same("rc-b", "RC-B bond total equals RC 2.a", rc("1754"), rc("JJ34"), "the bond list and the books");
    same("rc-e", "RC-E checking plus savings equals total deposits", (rc("2215") ?? 0) + (rc("2385") ?? 0), rc("2200"), "the deposit list and the books");
    const ti = ri("4107"), ii = ri("4010"), ub = ri("B488"), lb = ri("4060"), te = ri("4073"), ni = ri("4074");
    const expTi = ii !== null && ub !== null && lb !== null ? ii + ub + lb : null;
    const ok1 = ti !== null && expTi !== null && ti === expTi && ni !== null && te !== null && ni === ti - te;
    out.push({ id: "ri", name: "RI sums add up", pass: ok1, text: ok1 ? "Interest income, expense and net interest add up." : `Check RI: income ${money(ti)} (lines add to ${money(expTi)}), net ${money(ni)} (income less expense ${money(ti !== null && te !== null ? ti - te : null)}).` });
    const pretax = ri("4301"), ninc = ri("4340"), tax = ri("4302"), prov = ri("JJ33"), nonint = ri("4079"), gains = ri("3521"), noncost = ri("4093");
    const ok2 = pretax !== null && ni !== null && prov !== null && nonint !== null && gains !== null && noncost !== null && ninc !== null && tax !== null && pretax === ni - prov + nonint + gains - noncost && ninc === pretax - tax;
    out.push({ id: "ri-bottom", name: "RI reaches net income", pass: ok2, text: ok2 ? "Pre-tax and net income add up." : `Check RI bottom: pre-tax ${money(pretax)}, net ${money(ninc)}.` });
    const beg = ri("B522"), end = ri("3123"), prov2 = ri("4230"), rec = ri("4605"), co = ri("C079");
    if (beg === null) out.push({ id: "rbi", name: "Allowance rolls forward", pass: null, text: "No balance at December 31 of last year in day_balance." });
    else { const exp = beg + (prov2 ?? 0) + (rec ?? 0) - (co ?? 0); out.push({ id: "rbi", name: "Allowance rolls forward", pass: end !== null && end === exp, text: `Start ${money(beg)} + provisions ${money(prov2)} + recoveries ${money(rec)} - charge-offs ${money(co)} = ${money(exp)}; end ${money(end)}.` }); }
    const p = prior?.lines;
    if (!p) out.push({ id: "last-quarter", name: "Last quarter agrees", pass: null, text: "No report to compare with." });
    else {
      const priorEq = numberOf(p["RCON 3210"]?.value), curEq = rc("3210"), pNi = numberOf(p["RIAD 4340"]?.value), cNi = ri("4340"), pDiv = numberOf(p["RIAD 4460"]?.value), cDiv = ri("4460"), pOth = numberOf(p["RIAD 4415"]?.value), cOth = ri("4415");
      if (priorEq === null) out.push({ id: "last-quarter", name: "Last quarter agrees", pass: null, text: "The last signed report has no equity line." });
      else if (prior.period.slice(0, 4) < c.period.slice(0, 4)) {
        const curStart = ri("3217");
        same("last-quarter", "Last quarter agrees", curStart, priorEq, "start of year equity and the signed December 31 report");
      } else if (curEq === null || pNi === null || cNi === null || pDiv === null || cDiv === null) out.push({ id: "last-quarter", name: "Last quarter agrees", pass: null, text: "A line is not known." });
      else { const exp = priorEq + (cNi - pNi) - (cDiv - pDiv) + ((cOth ?? 0) - (pOth ?? 0)); out.push({ id: "last-quarter", name: "Last quarter agrees", pass: curEq === exp, text: `Last signed equity ${money(priorEq)} plus this quarter's change = ${money(exp)}; this report ${money(curEq)}.${pOth === null || cOth === null ? " Other changes with owners are not known, so this check used zero for them." : ""}` }); }
    }
    const sumRc = (codes: string[]): number | null => { const xs = codes.map(rc); return xs.some((x) => x === null) ? null : xs.reduce<number>((t, x) => t + x!, 0); };
    same("rc-assets", "RC-1 parts add to total assets", sumRc(["0081","0071","JJ34","1773","JA22","B987","B989","5369","B529","3545","2145","2150","2130","3656","2143","2160"]), rc("2170"), "the parts of RC-1 and total assets");
    same("rc-liab-eq", "Total liabilities and equity equal total assets", rc("3300"), rc("2170"), "RC 29 and RC 12");
    same("rc-b-fair", "RC-B fair values add to the total", (rc("0213") ?? 0) + (rc("8497") ?? 0), rc("1771"), "RC-3 fair values and RC-4 total");
    same("rc-e-checking", "RC-13 checking parts add to total checking", sumRc(["B549","2202","2203"]), rc("2215"), "the checking parts and RC-13 7 column A");
    same("rc-e-savings", "RC-13 savings parts add to total savings and time", sumRc(["B550","2520","2530"]), rc("2385"), "the savings parts and RC-13 7 column C");
    const sumNs = (codes: string[]): number | null => { const xs = codes.map(rc); return xs.some((x) => x === null) ? null : xs.reduce<number>((t, x) => t + x!, 0); };
    const s30 = sumNs(["3493","5398","C236","C238","1606","K213","K216","5459"]), s90 = sumNs(["3494","5399","C237","C239","1607","K214","K217","5460"]), sNa = sumNs(["3495","5400","C229","C230","1608","K215","K218","5461"]), t30 = rc("1406"), t90 = rc("1407"), tNa = rc("1403");
    out.push({ id: "rc-n", name: "RC-N past due parts fit inside the total loans line", pass: s30 === null || s90 === null || sNa === null || t30 === null || t90 === null || tNa === null ? null : s30 <= t30 && s90 <= t90 && sNa <= tNa, text: `30 to 89 days ${money(s30)} of ${money(t30)}; 90 days or more ${money(s90)} of ${money(t90)}; nonaccrual ${money(sNa)} of ${money(tNa)}.` });
    const oDep = rc("F236"), oUn = rc("5597");
    out.push({ id: "rc-o", name: "Estimated uninsured deposits are not more than total deposits", pass: oDep === null || oUn === null ? null : oUn <= oDep, text: `Uninsured ${money(oUn)} of ${money(oDep)} deposits.` });
    same("rc-r-parts", "RC-R common equity tier 1 before adjustments adds up", v("RCOA P840"), (v("RCOA P742") ?? 0) + (v("RCOA KW00") ?? 0), "common stock and surplus plus retained earnings");
    same("rc-r-cet1", "RC-R tier 1 equals common equity tier 1", v("RCOA 8274"), v("RCOA P859"), "RC-28 26 and RC-27 19");
    const rwa = v("RCOA A223"), kw03 = v("RCOA KW03"), p859 = v("RCOA P859"), p8274 = v("RCOA 8274"), lev = v("RCOA 7204"), p793 = v("RCOA P793"), t1r = v("RCOA 7206"), tcr = v("RCOA 7205");
    if (rwa === null || kw03 === null || p859 === null || p8274 === null || lev === null || p793 === null || t1r === null || tcr === null) out.push({ id: "rc-r-ratios", name: "RC-R ratios come from the capital lines", pass: null, text: "A capital line is not known." });
    else {
      const allow = inThousands(Math.max(0, -(c.t.get("1290") ?? 0))), [k, p, r, t] = [kw03, p859, rwa, p8274].map(inThousands) as [number, number, number, number], expLev = k > 0 ? r4((p / k) * 100) : 0, expCet = r > 0 ? r4((p / r) * 100) : 0, expT1 = r > 0 ? r4((t / r) * 100) : 0, expTot = r > 0 ? r4(((t + Math.min(allow, r * 0.0125)) / r) * 100) : 0;
      const close = (a: number, b: number): boolean => Math.abs(a - b) < 0.01;
      out.push({ id: "rc-r-ratios", name: "RC-R ratios come from the capital lines", pass: close(lev, expLev) && close(p793, expCet) && close(t1r, expT1) && close(tcr, expTot), text: `Leverage ${lev}% (${expLev}%), CET1 ${p793}% (${expCet}%), Tier 1 ${t1r}% (${expT1}%), total ${tcr}% (${expTot}%).` });
    }
  } else {
    const assets = v("010"), liab = v("LI0069"), eq = (v("940") ?? 0) + (v("658") ?? 0) + (v("602") ?? 0);
    if (assets === null || liab === null) out.push({ id: "balance", name: "Assets equal liabilities plus equity", pass: null, text: "A line is not known." });
    else out.push({ id: "balance", name: "Assets equal liabilities plus equity", pass: assets === liab + eq, text: `${money(assets)} = ${money(liab)} + ${money(eq)}.` });
    // The page 3 liability lines must add to total liabilities.
    const liabParts = ["825", "820A", "LI0003", "860C", "018"].map(v);
    const liabSum = liabParts.some((x) => x === null) ? null : add(liabParts.map((x) => x!));
    same("liabilities", "Page 3 liability lines add to total liabilities", liabSum, v("LI0069"), "liability lines and LI0069");
    const cat = ["396", "397A", "698A", "397", "385", "370", "002", "698C", "703A", "386A", "386B", "718A5", "400P"].map(v);
    const sum = cat.some((x) => x === null) ? null : add(cat.map((x) => x!));
    const total1 = v("025B1"), total2 = v("025B");
    out.push({ id: "loans", name: "Schedule A loan parts add to the total", pass: sum === null || total1 === null || total2 === null ? null : sum === total1 && total1 === total2, text: sum === null ? "This check cannot run because a loan split is not known." : `Parts ${money(sum)}, 025B1 ${money(total1)}, 025B ${money(total2)}.` });
    same("loans-list", "Loan list agrees with the books", total1, total2, "the loan list and the books");
    const partsD = ["902", "657", "911", "908C", "630"].map(v), sumD = partsD.some((x) => x === null) ? null : add(partsD.map((x) => x!));
    same("shares", "Share parts add to total shares", sumD, v("SH0013"), "the deposit list and the books");
    same("shares-2", "Schedule D total shares equal page 3 shares", v("SH0013"), v("013"), "the books and the deposit list");
    same("shares-3", "Shares and deposits add up", (v("013") ?? 0) + (v("880") ?? 0), v("SH0018"), "page 3 shares and Schedule D total");
    const okInc = v("115") === (v("110") ?? 0) - (v("119") ?? 0) + (v("120") ?? 0) + (v("IS0005") ?? 0) && v("350") === (v("380") ?? 0) + (v("381") ?? 0) + (v("340") ?? 0) && v("117") === (v("131") ?? 0) + (v("IS0020") ?? 0) + (v("IS0047") ?? 0) + (v("440") ?? 0) && v("671") === (v("210") ?? 0) + (v("250") ?? 0) + (v("260") ?? 0) + (v("360") ?? 0);
    const okNet = v("661A") !== null && v("116") !== null && v("300") !== null && v("117") !== null && v("671") !== null && v("661A") === v("116")! - v("300")! + v("117")! - v("671")!;
    out.push({ id: "income", name: "Income statement adds up", pass: okInc && okNet, text: okInc && okNet ? "Interest, non-interest and net income add up." : "Check the income statement parts." });
    const p = prior?.lines;
    if (!p) out.push({ id: "last-quarter", name: "Last quarter agrees", pass: null, text: "No report to compare with." });
    else if (prior.period.slice(0, 4) === c.period.slice(0, 4) && p["997"]?.value != null && p["661A"]?.value != null && v("997") !== null && v("661A") !== null) {
      const was = numberOf(p["997"].value)!, exp = was + (v("661A")! - numberOf(p["661A"].value)!);
      out.push({ id: "last-quarter", name: "Last quarter agrees", pass: v("997") === exp, text: `Last signed net worth ${money(was)} plus change in net income = ${money(exp)}; this report ${money(v("997"))}.` });
    } else out.push({ id: "last-quarter", name: "Last quarter agrees", pass: null, text: "No report to compare with for this year yet." });
    const sumV = (codes: string[]): number | null => { const xs = codes.map(v); return xs.some((x) => x === null) ? null : xs.reduce<number>((t, x) => t + x!, 0); };
    const lns = v("025B"), old = v("719"), cecl = v("AS0048"), alw = old === null || cecl === null ? null : old + cecl, rest = sumV(["730A","730B","AS0013","798A","007","009A","009B","009C"]);
    same("assets", "Page 2 asset parts add to total assets", rest !== null && lns !== null && alw !== null ? rest + lns - alw : null, v("010"), "the asset parts and total assets");
    same("equity-parts", "Equity parts add to total liabilities and equity", sumV(["LI0069","940","658","668","996","945A","945C","EQ0009","945B","602"]), v("014"), "the page 3 parts and total liabilities and equity");
    const nw = v("997"), avgA = v("010A"), nwr = v("998");
    if (nw === null || avgA === null || nwr === null || avgA === 0) out.push({ id: "net-worth", name: "Net worth ratio comes from net worth and average assets", pass: null, text: "A line is not known." });
    else { const exp = r4((nw / avgA) * 100); out.push({ id: "net-worth", name: "Net worth ratio comes from net worth and average assets", pass: Math.abs(nwr - exp) < 0.01, text: `Net worth ${money(nw)} over average assets ${money(avgA)} is ${exp}%; the form says ${nwr}%.` }); }
    const dlAmt = v("041B"), dlCnt = v("041A"), allAmt = v("025B"), allCnt = v("025A");
    out.push({ id: "delinquent", name: "Delinquent loans are not more than all loans", pass: dlAmt === null || dlCnt === null || allAmt === null || allCnt === null ? null : dlAmt <= allAmt && dlCnt <= allCnt, text: `Delinquent ${money(dlAmt)} of ${money(allAmt)} and ${String(dlCnt)} of ${String(allCnt)} loans.` });
    same("income-net", "Net interest income is interest income less interest expense", (v("115") ?? 0) - (v("350") ?? 0), v("116"), "total interest income less total interest expense");
  }
  if (c.unplaced.length) out.push({ id: "placed", name: "Every line of the books fits a form line", pass: false, text: `Not placed: ${c.unplaced.map((u) => `${u.code} ${u.name || "(no name)"} ${usd(u.balance)}`).join("; ")}.` });
  else out.push({ id: "placed", name: "Every line of the books fits a form line", pass: true, text: "Every line of the books is in a form line." });
  out.push(...dataChecks(form, map));
  return out;
}

/** The published checks are data in the form file. This one small runner reads all of them. */
export function dataChecks(form: FormId, map: Record<string, Pick<LineResult, "value" | "state">>): CheckResult[] {
  const defs = loadDefs(form).validityChecks ?? [];
  const val = (code: string): number | null => {
    const l = map[code];
    if (!l || l.state === "unknown") return null;
    return numberOf(l.value);
  };
  const calcExpr = (expr: string): number | null => {
    const parts = expr.split(/\s+([+-])\s+/);
    const out: { sign: number; code: string }[] = [];
    let sign = 1;
    for (const p of parts) {
      const t = p.trim();
      if (t === "+") { sign = 1; continue; }
      if (t === "-") { sign = -1; continue; }
      out.push({ sign, code: t });
      sign = 1;
    }
    let total = 0;
    for (const x of out) { const v = val(x.code); if (v === null) return null; total += x.sign * v; }
    return total;
  };
  return defs.map((d): CheckResult => {
    const name = d.text;
    if (d.kind === "sum") {
      const total = val(d.total!), parts = (d.parts ?? []).map(val);
      if (total === null || parts.some((x) => x === null)) return { id: d.id, name, pass: null, text: "Not checked: a line it uses is not known yet." };
      const sum = parts.reduce<number>((a, b) => a + b!, 0);
      return { id: d.id, name, pass: total === sum, text: total === sum ? `It matches: ${usd(total)} = the parts.` : `It does not match: ${usd(total)} does not equal the parts ${usd(sum)}.` };
    }
    if (d.kind === "formula") {
      const total = val(d.total!), got = calcExpr(d.expression ?? "");
      if (total === null || got === null) return { id: d.id, name, pass: null, text: "Not checked: a line it uses is not known yet." };
      return { id: d.id, name, pass: total === got, text: total === got ? `It matches: ${usd(total)}.` : `It does not match: ${usd(total)} and the formula gives ${usd(got)}.` };
    }
    if (d.kind === "equal") {
      const a = val(d.left!), b = val(d.right!);
      if (a === null || b === null) return { id: d.id, name, pass: null, text: "Not checked: a line it uses is not known yet." };
      return { id: d.id, name, pass: a === b, text: a === b ? `It matches: ${usd(a)}.` : `It does not match: ${usd(a)} and ${usd(b)}.` };
    }
    const a = val(d.left!), b = val(d.right!);
    if (a === null || b === null) return { id: d.id, name, pass: null, text: "Not checked: a line it uses is not known yet." };
    return { id: d.id, name, pass: a <= b, text: `${usd(a)} must not be more than ${usd(b)}.` };
  });
}

export interface TypedRow extends Earlier { history: Earlier[] }
const stored = (unit: Unit, v: string): { value: number | null; text: string | null } => (v === "" ? { value: null, text: null } : unit === "text" || unit === "date" ? { value: null, text: v } : { value: Number(v), text: null });
/** The newest value of each typed line, with the older ones. A cleared value is null. */
export async function loadTyped(q: Q, form: FormId, period: Day): Promise<Map<string, TypedRow>> {
  const units = new Map(loadDefs(form).schedules.flatMap((s) => s.lines).map((l) => [l.code, l.unit ?? "cents"]));
  const out = new Map<string, TypedRow>();
  for (const r of await many<{ code: string; value: string; day: Day; made_by: string | null }>(q, "select code, value, day, made_by from quarter_typed where form = $1 and period = $2 order by id", [form, period])) {
    const old = out.get(r.code);
    out.set(r.code, { ...stored(units.get(r.code) ?? "cents", r.value), day: r.day, made_by: r.made_by, history: old ? [{ value: old.value, text: old.text, day: old.day, made_by: old.made_by }, ...old.history] : [] });
  }
  return out;
}
/** One line that a person types, as the newest value says. */
function typedLine<T extends object>(base: T, t: TypedRow | undefined): T & Pick<LineResult, "state" | "value" | "text" | "why" | "typed_by" | "typed_day" | "history"> {
  const who = t ? { typed_by: t.made_by, typed_day: t.day, history: t.history } : { typed_by: null, typed_day: null, history: [] };
  return t && (t.value !== null || t.text !== null) ? { ...base, ...who, why: null, state: "filled", value: t.value, text: t.text } : { ...base, ...who, why: "a person types it", state: "unknown", value: null, text: null };
}
/** A saved draft shows the typed values that were saved after it was made. A signed report never changes. */
export function applyTyped(lines: LineResult[], typed: Map<string, TypedRow>): LineResult[] {
  return lines.map((l) => (l.how === "typed" ? typedLine(l, typed.get(l.code)) : l));
}

/** The loan totals on a report day that a person splits by hand on the 5300: vehicle loans (new or used) and other secured loans. */
export async function typedLoanTotals(q: Q, bank: Bank, day: Day, period: Day): Promise<{ vehicle: Cents; other: Cents }> {
  const c = await calc(q, bank, day, period);
  return { vehicle: c.group("vehicle"), other: c.group("other") };
}
export async function buildReport(q: Q, bank: Bank, day: Day, form: FormId, period: Day): Promise<ReportData> {
  const def = loadDefs(form), c = await calc(q, bank, day, period), prior = await signedPrior(q, form, period), lines: LineResult[] = [];
  const typed = await loadTyped(q, form, period);
  let about: HmdaSetup | undefined;
  for (const s of def.schedules) for (const l of s.lines) {
    const unit = l.unit ?? "cents", base = { code: l.code, schedule: s.id, line: l.line, name: l.name, how: l.how, unit, ...(l.note ? { note: l.note } : {}), ...(l.zeroRule ? { zeroRule: l.zeroRule } : {}) };
    if (l.how === "typed") {
      if (l.zeroIf && !typed.get(l.code) && (await F[l.zeroIf]!(c)) === 0) lines.push({ ...base, why: "the books have none of this today", state: "filled", value: 0 });
      else lines.push(typedLine(base, typed.get(l.code)));
      continue;
    }
    if (l.how === null) {
      if (l.report === "zero") lines.push({ ...base, why: l.why ?? "we do not do this", state: "zero", value: 0 });
      else lines.push({ ...base, why: l.why ?? "we do not have this", state: "unknown", value: null });
      continue;
    }
    // Facts about the bank and the report itself, as words.
    if (l.how.startsWith("bank:")) {
      if (l.how === "bank:cert") {
        lines.push({ ...base, why: "a made-up stand-in, not a real FDIC certificate number", state: "filled", value: await certOf(q), text: null });
        continue;
      }
      about ??= await hmdaSetup(q, bank);
      const text = ({ form: `FFIEC${form}`, period, name: bank.cfg.name, city: about.city, state: about.state, zip: about.zip, lei: about.lei.toUpperCase() } as Record<string, string>)[l.how.slice(5)]!;
      lines.push({ ...base, why: null, state: "filled", value: null, text });
      continue;
    }
    let v: number | null;
    if (l.how.startsWith("gl:")) v = c.t.get(l.how.slice(3)) ?? 0;
    else if (l.how.startsWith("fn:")) { const fn = F[l.how.slice(3)]; if (!fn) throw new Error(`There is no way to work out ${l.code}: ${l.how}`); v = await fn(c); }
    else throw new Error(`There is no way to work out ${l.code}: ${l.how}`);
    const ask = v === null && /^fn:(rcHome|cuLoansHome|dlHome|late30Home|late90Home|nonaccrualHome)/.test(l.how) ? c.noPlace() : [];
    if (ask.length) lines.push({ ...base, why: `write down the place for these loans: ${ask.slice(0, 8).map((x) => x.id).join(", ")}${ask.length > 8 ? ` and ${ask.length - 8} more` : ""}`, state: "unknown", value: null });
    else if (v === null) lines.push({ ...base, why: l.why ?? "we do not have this", state: "unknown", value: null });
    else {
      // What a person typed on a line of its own is not counted a second time.
      const val = unit === "percent" ? r4(v) : Math.round(v) - add((l.less ?? []).map((x) => numberOf(typed.get(x)?.value) ?? 0));
      const why = unit === "cents" && val === 0 ? "the answer is zero today" : null;
      lines.push({ ...base, why, state: "filled", value: val });
    }
  }
  const map = Object.fromEntries(lines.map((l) => [l.code, l]));
  return {
    form, title: `${def.title}: ${bank.cfg.name}`, source: def.source, period, day: period < day ? period : day, schedules: def.schedules.map((s) => ({ id: s.id, name: s.name })), lines, checks: [...checksFor(form, map, c, prior), ...officialChecks(form, period, map, await signedEarlier(q, form, period), (await charterOf(q))?.charter ?? null)], unplaced: c.unplaced, noPlace: c.noPlace(),
    counts: { filled: lines.filter((l) => l.state === "filled").length, zero: lines.filter((l) => l.state === "zero").length, unknown: lines.filter((l) => l.state === "unknown").length },
  };
}

export interface Charter { charter: "FCU" | "FISCU" | "NFICU"; lowIncome: boolean }
/** The FDIC certificate number on the cover. Every bank here is made up, so until one is recorded the draft carries a stand-in, and says so. */
export const STAND_IN_CERT = 999999;
export async function certOf(q: Q): Promise<number> {
  return (await one<{ value: number }>(q, "select value from setting where key = 'fdic.cert'"))?.value ?? STAND_IN_CERT;
}
/** The kind of charter of a credit union, as a person recorded it. */
export async function charterOf(q: Q): Promise<Charter | null> {
  return (await one<{ value: Charter }>(q, "select value from setting where key = 'cu.charter'"))?.value ?? null;
}

/** The lines of the newest signed report of each earlier quarter, for the checks that compare quarters. */
async function signedEarlier(q: Q, form: FormId, period: Day): Promise<Map<Day, Record<string, LineResult>>> {
  const rows = await many<{ period: Day; lines: LineResult[] }>(q, "select distinct on (period) period, lines from quarter_report where form = $1 and period < $2 and signed_by is not null order by period, version desc", [form, period]);
  return new Map(rows.map((r) => [r.period, Object.fromEntries(r.lines.map((l) => [l.code, l]))]));
}

/** A plain CSV draft, with its unit written on every row. Money is in whole thousands for the 051 and whole dollars for the 5300. */
export function draftCsv(r: Pick<ReportData, "lines" | "form">): string {
  const rows = [["code", "value", "unit"], ...r.lines.map((l) => {
    const unit = l.unit === "cents" ? (r.form === "051" ? "thousands of dollars" : "whole dollars") : l.unit === "yesno" ? "yes/no (1 = yes, 0 = no)" : l.unit;
    const value = l.text ?? (l.value === null ? "" : l.unit === "cents" ? String(Math.round(l.value / (r.form === "051" ? 100_000 : 100))) : String(l.value));
    return [l.code, value, unit];
  })];
  return rows.map(csvRow).join("\r\n") + "\r\n";
}
