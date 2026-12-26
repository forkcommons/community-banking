// The public form lines, how each one is worked out from our books, and the edit checks.
// No line and no code is written here: codes come from data/call-report-051.json and data/ncua-5300.json.
import { readFileSync } from "node:fs";
import { add, addDays, daysLate, dec, groupOf, parts, replay, split, usd } from "@cb/engine";
import type { Cents, Day, LoanEvent, LoanState, LoanTerms, Part } from "@cb/engine";
import { many, one } from "../../db.ts";
import type { Bank, Q } from "../../db.ts";
import { overdrawn, totals, trial } from "../../ledger.ts";
import type { Totals } from "../../ledger.ts";

export type FormId = "051" | "5300";
export type Unit = "cents" | "percent" | "count";
export interface LineDef { code: string; line: string; name: string; how: string | null; report?: "zero"; why?: string; unit?: Unit; note?: string }
export interface ScheduleDef { id: string; name: string; lines: LineDef[] }
export interface FormDef { form: FormId; title: string; source: string; note: string; schedules: ScheduleDef[] }
export interface LineResult { code: string; schedule: string; line: string; name: string; how: string | null; why: string | null; unit: Unit; state: "filled" | "zero" | "unknown"; value: number | null; note?: string }
export interface CheckResult { id: string; name: string; pass: boolean | null; text: string }
export interface Unplaced { code: string; name: string; balance: Cents }
export interface ReportData { form: FormId; title: string; source: string; period: Day; day: Day; schedules: { id: string; name: string }[]; lines: LineResult[]; checks: CheckResult[]; unplaced: Unplaced[]; counts: { filled: number; zero: number; unknown: number } }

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
interface DepositRow { balance: Cents; type: string; product: string; kind: string; customer: string; rate: string }

/** The rough group of a free-text loan purpose. A split that we cannot know stays unknown below. */
type LoanGroup = "vehicle" | "home" | "farm" | "commercial" | "personal" | "otherRE" | "other";
function loanGroup(purpose: string): LoanGroup {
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
  memberCount = 0; chargeOffs: Cents = 0; recoveries: Cents = 0;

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
    return add(own.map((l) => this.own(l))) + (stopped !== true ? add(this.bought.filter((x) => x.days_late >= a && x.days_late <= b).map((x) => x.part.principal)) : 0);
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
  // Balance sheet (the books at the end of the report day)
  cashAndCoin: (c) => c.sum(["1000", "1006"]),
  interestBearingAtBanks: (c) => c.sum(["1005", "1008"]),
  heldToMaturity: (c) => c.sum(["1100", "1110"]),
  bondsHeldTotal: async (c) => add((await many<{ amount: Cents }>(c.q, "select amount from bond where amount > 0 and gl in ('1100','1110')")).map((x) => x.amount)),
  loansHeldForInvestment: (c) => c.tot.loans,
  loansListTotal: (c) => c.listTotal() + c.over,
  allowance: (c) => -c.sum(["1290"]),
  loansNet: (c) => c.tot.loans + c.sum(["1290"]),
  premises: (c) => c.sum(["1310", "1315"]),
  oreo: (c) => c.sum(["1300"]),
  otherAssets: (c) => c.tot.assets - (c.sum(["1000", "1006"]) + c.sum(["1005", "1008"]) + c.sum(["1100", "1110"]) + (c.tot.loans + c.sum(["1290"])) + c.sum(["1310", "1315"]) + c.sum(["1300"])),
  totalAssets: (c) => c.tot.assets,
  deposits: (c) => c.tot.deposits,
  borrowed: (c) => -c.sum(["2400"]),
  // RC-2 Other liabilities is everything in the debt group except deposits, accrued deposit interest and borrowings.
  otherLiabilities: (c) => { const total = -c.gls("2") + c.over; return total - c.tot.deposits + c.sum(["2100"]) + c.sum(["2400"]); },
  // FFIEC 051 has no separate line for accrued deposit interest, so it stays in Other liabilities (Schedule RC-G, item 1.a).
  otherLiabilitiesBank: (c) => { const total = -c.gls("2") + c.over; return total - c.tot.deposits + c.sum(["2400"]); },
  totalLiabilities: (c) => -c.gls("2") + c.over,
  commonStock: (c) => -c.sum(["3000"]),
  retainedEarnings: (c) => c.tot.ownersMoney - (-c.sum(["3000"])),
  totalEquity: (c) => c.tot.ownersMoney,
  totalLiabilitiesAndEquity: (c) => -c.gls("2") + c.over + c.tot.ownersMoney,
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
  realizedGains: (c) => -c.flow(["4200"]),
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
  leverageRatio: (c) => { const a = c.avgTotal(); return a && a > 0 ? r4((c.tot.ownersMoney / a) * 100) : null; },
  // 051 RC-C loan groups
  rcFarmland: (c) => (c.group("farm") > 0 ? null : 0),
  rcHomeFirst: (c) => (c.group("home") > 0 ? null : 0),
  rcHomeJunior: (c) => (c.group("home") > 0 ? null : 0),
  rcCommercial: (c) => c.group("commercial"),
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
  cuOtherAssets: (c) => c.tot.assets - (c.sum(["1000", "1006", "1005", "1008"]) + c.sum(["1100", "1110"]) + (c.tot.loans + c.sum(["1290"])) + c.sum(["1300"]) + c.sum(["1310", "1315"]) + c.sum(["1220", "1230", "1245"]) + c.sum(["1120"])),
  cuTotalOtherAssets: (c) => c.tot.assets - (c.sum(["1000", "1006", "1005", "1008"]) + c.sum(["1100", "1110"]) + (c.tot.loans + c.sum(["1290"])) + c.sum(["1300"]) + c.sum(["1310", "1315"])),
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
  cuLoansPersonal: (c) => c.group("personal") + c.over,
  cuLoansNewVehicle: (c) => (c.group("vehicle") > 0 ? null : 0),
  cuLoansUsedVehicle: (c) => (c.group("vehicle") > 0 ? null : 0),
  cuLoansHomeFirst: (c) => (c.group("home") > 0 ? null : 0),
  cuLoansHomeJunior: (c) => (c.group("home") > 0 ? null : 0),
  cuLoansOtherRealEstate: (c) => c.group("otherRE"),
  cuLoansCommercialRealEstate: (c) => (c.group("farm") > 0 ? null : 0),
  cuLoansCommercial: (c) => c.group("commercial"),
  cuLoansOtherSecured: (c) => (c.group("other") > 0 ? null : 0),
  cuMemberShares: (c) => add(c.deposits.map((d) => d.balance)),
  cuTotalSharesDeposits: (c) => add(c.deposits.map((d) => d.balance)),
  loanCount: (c) => c.active().length + c.bought.length + c.overdrawnCount,
  lateTotalAmount: (c) => c.late(30, 99999),
  lateTotalCount: (c) => c.active().filter((l) => daysLate(l.state!) >= 30).length + c.bought.filter((b) => b.days_late >= 30).length,
  depositTypeChecking: (c) => c.depositWhere((d) => d.type === "checking"),
  depositTypeSavings: (c) => c.depositWhere((d) => d.type === "savings"),
  depositTypeCertificate: (c) => c.depositWhere((d) => d.type === "certificate"),
  memberCount: (c) => c.memberCount,
  netWorthRatio: (c) => c.tot.assets > 0 ? r4((c.tot.ownersMoney / c.tot.assets) * 100) : null,
};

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
        coalesce(d.rate, (select r.rate from product_rate r where r.product = d.product and r.from_day <= $1 order by r.from_day desc limit 1), 0)::text rate
        from deposit d join product p on p.id = d.product join customer c on c.id = d.customer
        left join lateral (select sum(l.amount)::bigint bal from line l join entry e on e.id = l.entry where l.acct = d.id and e.day <= $1) x on true
        where d.opened <= $1 and (d.closed is null or d.closed > $1) order by d.id`
    : `select (-a.balance)::bigint balance, p.type, p.id product, c.kind, d.customer,
        coalesce(d.rate, (select r.rate from product_rate r where r.product = d.product and r.from_day <= $1 order by r.from_day desc limit 1), 0)::text rate
        from deposit d join acct a on a.id = d.id join product p on p.id = d.product join customer c on c.id = d.customer where d.status = 'open' order by d.id`, [asOf]);
  // Overdrawn deposit accounts are loans, not deposits.
  const deposits = allDeposits.filter((d) => d.balance >= 0);
  const bought = (await many<{ id: string; borrower: string; purpose: string; part: Part; whole: Cents; amount: Cents; days_late: number; insider: boolean }>(q,
    "select b.id, b.borrower, b.purpose, b.part, b.whole, b.amount, b.days_late, coalesce(c.insider, false) insider from bought b left join customer c on lower(c.name) = lower(b.borrower) where b.status = 'active' and b.part is not null order by b.id")).map((b) => ({ ...b }));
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
  const evRows = await many<{ loan: string; n: number; day: Day; type: string; data: { amount?: Cents }; weights: number[]; lost: Cents | null }>(q,
    `select e.loan, e.n, e.day, e.type, e.data, l.weights, (l.state->>'lost')::bigint lost from loan_event e join loan l on l.id = e.loan
      where e.type in ('lose', 'pay') and not exists (select 1 from loan_event u where u.loan = e.loan and u.undoes = e.n) order by e.loan, e.n`);
  const byLoan = new Map<string, typeof evRows>();
  for (const e of evRows) { const list = byLoan.get(e.loan) ?? []; list.push(e); byLoan.set(e.loan, list); }
  for (const [, list] of byLoan) {
    const lose = list.find((e) => e.type === "lose");
    if (!lose) continue;
    const w = lose.weights;
    if (lose.day >= yearStart && lose.day <= asOf && lose.lost !== null) ownOff += split(lose.lost, w)[0]!;
    const recBefore = add(list.filter((e) => e.type === "pay" && e.n > lose.n && e.day < yearStart).map((e) => e.data.amount ?? 0));
    const recYear = add(list.filter((e) => e.type === "pay" && e.n > lose.n && e.day >= yearStart && e.day <= asOf).map((e) => e.data.amount ?? 0));
    ownRec += split(recBefore + recYear, w)[0]! - split(recBefore, w)[0]!;
  }
  const partLines = await many<{ amount: Cents }>(q, "select l.amount from line l join entry e on e.id = l.entry join acct a on a.id = l.acct where a.gl = '1290' and e.kind = 'part' and e.day >= $1 and e.day <= $2 and not exists (select 1 from entry u where u.undoes = e.id)", [yearStart, asOf]);
  c.chargeOffs = ownOff + add(partLines.filter((x) => x.amount > 0).map((x) => x.amount));
  c.recoveries = ownRec + add(partLines.filter((x) => x.amount < 0).map((x) => -x.amount));
  return c;
}

export async function signedPrior(q: Q, form: FormId, period: Day): Promise<{ period: Day; lines: Record<string, LineResult> } | null> {
  const want = priorQuarterEnd(period);
  const r = await one<{ period: Day; lines: LineResult[] }>(q, "select period, lines from quarter_report where form = $1 and signed_by is not null and period = $2 order by version desc limit 1", [form, want]);
  if (!r) return null;
  return { period: r.period, lines: Object.fromEntries(r.lines.map((l) => [l.code, l])) };
}

function checksFor(form: FormId, map: Record<string, LineResult>, c: Calc, prior: { period: Day; lines: Record<string, LineResult> } | null): CheckResult[] {
  const v = (code: string): number | null => map[code]?.value ?? null;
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
      const priorEq = p["RCON 3210"]?.value ?? null, curEq = rc("3210"), pNi = p["RIAD 4340"]?.value ?? null, cNi = ri("4340"), pDiv = p["RIAD 4460"]?.value ?? null, cDiv = ri("4460"), pOth = p["RIAD 4415"]?.value ?? null, cOth = ri("4415");
      if (priorEq === null) out.push({ id: "last-quarter", name: "Last quarter agrees", pass: null, text: "The last signed report has no equity line." });
      else if (prior.period.slice(0, 4) < c.period.slice(0, 4)) {
        const curStart = ri("3217");
        same("last-quarter", "Last quarter agrees", curStart, priorEq, "start of year equity and the signed December 31 report");
      } else if (curEq === null || pNi === null || cNi === null || pDiv === null || cDiv === null) out.push({ id: "last-quarter", name: "Last quarter agrees", pass: null, text: "A line is not known." });
      else { const exp = priorEq + (cNi - pNi) - (cDiv - pDiv) + ((cOth ?? 0) - (pOth ?? 0)); out.push({ id: "last-quarter", name: "Last quarter agrees", pass: curEq === exp, text: `Last signed equity ${money(priorEq)} plus this quarter's change = ${money(exp)}; this report ${money(curEq)}.${pOth === null || cOth === null ? " Other changes with owners are not known, so this check used zero for them." : ""}` }); }
    }
  } else {
    const assets = v("010"), liab = v("LI0069"), eq = (v("940") ?? 0) + (v("658") ?? 0) + (v("602") ?? 0);
    if (assets === null || liab === null) out.push({ id: "balance", name: "Assets equal liabilities plus equity", pass: null, text: "A line is not known." });
    else out.push({ id: "balance", name: "Assets equal liabilities plus equity", pass: assets === liab + eq, text: `${money(assets)} = ${money(liab)} + ${money(eq)}.` });
    // The page 3 liability lines must add to total liabilities.
    const liabParts = ["825", "820A", "LI0003", "860C", "018"].map(v);
    const liabSum = liabParts.some((x) => x === null) ? null : add(liabParts.map((x) => x!));
    same("liabilities", "Page 3 liability lines add to total liabilities", liabSum, v("LI0069"), "liability lines and LI0069");
    const cat = ["396", "397A", "698A", "397", "385", "370", "002", "703A", "386A", "386B", "718A5", "400P"].map(v);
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
      const exp = p["997"].value! + (v("661A")! - p["661A"].value!);
      out.push({ id: "last-quarter", name: "Last quarter agrees", pass: v("997") === exp, text: `Last signed net worth ${money(p["997"].value)} plus change in net income = ${money(exp)}; this report ${money(v("997"))}.` });
    } else out.push({ id: "last-quarter", name: "Last quarter agrees", pass: null, text: "No report to compare with for this year yet." });
  }
  if (c.unplaced.length) out.push({ id: "placed", name: "Every line of the books fits a form line", pass: false, text: `Not placed: ${c.unplaced.map((u) => `${u.code} ${u.name || "(no name)"} ${usd(u.balance)}`).join("; ")}.` });
  else out.push({ id: "placed", name: "Every line of the books fits a form line", pass: true, text: "Every line of the books is in a form line." });
  return out;
}

export async function buildReport(q: Q, bank: Bank, day: Day, form: FormId, period: Day): Promise<ReportData> {
  const def = loadDefs(form), c = await calc(q, bank, day, period), prior = await signedPrior(q, form, period), lines: LineResult[] = [];
  for (const s of def.schedules) for (const l of s.lines) {
    const unit = l.unit ?? "cents", base = { code: l.code, schedule: s.id, line: l.line, name: l.name, how: l.how, unit, ...(l.note ? { note: l.note } : {}) };
    if (l.how === null) {
      if (l.report === "zero") lines.push({ ...base, why: l.why ?? "we do not do this", state: "zero", value: 0 });
      else lines.push({ ...base, why: l.why ?? "we do not have this", state: "unknown", value: null });
      continue;
    }
    let v: number | null;
    if (l.how.startsWith("gl:")) v = c.t.get(l.how.slice(3)) ?? 0;
    else { const fn = F[l.how.slice(3)]; if (!fn) throw new Error(`There is no way to work out ${l.code}: ${l.how}`); v = await fn(c); }
    if (v === null) lines.push({ ...base, why: l.why ?? "we do not have this", state: "unknown", value: null });
    else {
      const val = unit === "percent" ? r4(v) : Math.round(v);
      const why = unit === "cents" && val === 0 ? "the answer is zero today" : null;
      lines.push({ ...base, why, state: "filled", value: val });
    }
  }
  const map = Object.fromEntries(lines.map((l) => [l.code, l]));
  return {
    form, title: `${def.title}: ${bank.cfg.name}`, source: def.source, period, day: period < day ? period : day, schedules: def.schedules.map((s) => ({ id: s.id, name: s.name })), lines, checks: checksFor(form, map, c, prior), unplaced: c.unplaced,
    counts: { filled: lines.filter((l) => l.state === "filled").length, zero: lines.filter((l) => l.state === "zero").length, unknown: lines.filter((l) => l.state === "unknown").length },
  };
}

/** A plain CSV draft, with its unit written on every row. Money is in whole thousands for the 051 and whole dollars for the 5300. */
export function draftCsv(r: Pick<ReportData, "lines" | "form">): string {
  const rows = [["code", "value", "unit"], ...r.lines.map((l) => {
    const unit = l.unit === "cents" ? (r.form === "051" ? "thousands of dollars" : "whole dollars") : l.unit === "percent" ? "percent" : "count";
    const value = l.value === null ? "" : l.unit === "cents" ? String(r.form === "051" ? Math.round(l.value / 100_000) : Math.round(l.value / 100)) : String(l.value);
    return [l.code, value, unit];
  })];
  return rows.map((row) => row.map((v) => (/[",\n\r]/.test(v) ? `"${v.replaceAll('"', '""')}"` : v)).join(",")).join("\r\n") + "\r\n";
}
