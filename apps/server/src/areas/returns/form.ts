// The public form lines, how each one is worked out from our books, and the edit checks.
// No line and no code is written here: codes come from data/call-report-051.json and data/ncua-5300.json.
import { readFileSync } from "node:fs";
import { add, daysLate, parts, usd } from "@cb/engine";
import type { Cents, Day, LoanState } from "@cb/engine";
import { many, one } from "../../db.ts";
import type { Bank, Q } from "../../db.ts";
import { totals, trial } from "../../ledger.ts";
import type { Totals } from "../../ledger.ts";

export type FormId = "051" | "5300";
export type Unit = "cents" | "percent" | "count";
export interface LineDef { code: string; line: string; name: string; how: string | null; report?: "zero"; why?: string; unit?: Unit; note?: string }
export interface ScheduleDef { id: string; name: string; lines: LineDef[] }
export interface FormDef { form: FormId; title: string; source: string; note: string; schedules: ScheduleDef[] }
export interface LineResult { code: string; schedule: string; line: string; name: string; how: string | null; why: string | null; unit: Unit; state: "filled" | "zero" | "unknown"; value: number | null; note?: string }
export interface CheckResult { id: string; name: string; pass: boolean | null; text: string }
export interface ReportData { form: FormId; title: string; source: string; period: Day; day: Day; schedules: { id: string; name: string }[]; lines: LineResult[]; checks: CheckResult[]; counts: { filled: number; zero: number; unknown: number } }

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

interface LoanRow { id: string; customer: string; purpose: string; status: string; state: LoanState | null; weights: number[]; insider: boolean }
interface DepositRow { balance: Cents; type: string; product: string; kind: string; customer: string }

class Calc {
  readonly q: Q; readonly bank: Bank; readonly day: Day; readonly period: Day; readonly start: Day; readonly priorDay: Day;
  readonly t: Map<string, Cents>; readonly tot: Totals; readonly loans: LoanRow[]; readonly deposits: DepositRow[];
  readonly days: Map<Day, Map<string, Cents>>;
  memberCount = 0;

  constructor(q: Q, bank: Bank, day: Day, period: Day, t: Map<string, Cents>, loans: LoanRow[], deposits: DepositRow[], days: Map<Day, Map<string, Cents>>) {
    this.q = q; this.bank = bank; this.day = day; this.period = period; this.start = quarterStart(period); this.priorDay = `${Number(period.slice(0, 4)) - 1}-12-31`;
    this.t = t; this.tot = totals(t); this.loans = loans; this.deposits = deposits; this.days = days;
  }
  sum(codes: string[]): Cents { return add(codes.map((c) => this.t.get(c) ?? 0)); }
  gls(prefix: string): Cents { return add([...this.t].filter(([c]) => c.startsWith(prefix)).map(([, v]) => v)); }
  active(): LoanRow[] { return this.loans.filter((l) => l.status === "active" && l.state !== null); }
  own(l: LoanRow): Cents { return l.state ? parts(l.state, l.weights)[0]?.principal ?? 0 : 0; }
  byPurpose(names: string[]): Cents { return add(this.active().filter((l) => names.includes(l.purpose)).map((l) => this.own(l))); }
  late(a: number, b: number, stopped?: boolean): Cents {
    return add(this.active().filter((l) => { const n = daysLate(l.state!); return n >= a && n <= b && (stopped === undefined || l.state!.stopped === stopped); }).map((l) => this.own(l)));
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
}

const r4 = (x: number): number => Math.round(x * 10000) / 10000;
const F: Record<string, (c: Calc) => Promise<number | null> | number | null> = {
  cashAndCoin: (c) => c.sum(["1000", "1006"]),
  interestBearingAtBanks: (c) => c.sum(["1005", "1008"]),
  heldToMaturity: (c) => c.sum(["1100", "1110"]),
  loansHeldForInvestment: (c) => c.tot.loans,
  allowance: (c) => -c.sum(["1290"]),
  loansNet: (c) => c.tot.loans + c.sum(["1290"]),
  premises: (c) => c.sum(["1310", "1315"]),
  oreo: (c) => c.sum(["1300"]),
  otherAssets: (c) => c.sum(["1010", "1120", "1220", "1230", "1245", "1320", "1330", "1400"]),
  totalAssets: (c) => c.tot.assets,
  deposits: (c) => c.tot.deposits,
  borrowed: (c) => -c.sum(["2400"]),
  otherLiabilities: (c) => -c.sum(["2100", "2200", "2210", "2300", "2310", "2320", "2330", "2340", "2350", "2360", "2370", "2380", "2390", "2410"]),
  totalLiabilities: (c) => -c.gls("2"),
  commonStock: (c) => -c.sum(["3000"]),
  retainedEarnings: (c) => c.tot.ownersMoney - (-c.sum(["3000"])),
  totalEquity: (c) => c.tot.ownersMoney,
  totalLiabilitiesAndEquity: (c) => -c.gls("2") + c.tot.ownersMoney,
  loanInterestIncome: (c) => -c.sum(["4000"]),
  usBondIncome: (c) => -c.sum(["4010"]),
  localBondIncome: (c) => -c.sum(["4020"]),
  totalInterestIncome: (c) => -c.sum(["4000", "4010", "4020"]),
  interestOnDeposits: (c) => c.sum(["5000"]),
  otherInterestExpense: (c) => c.sum(["5010"]),
  totalInterestExpense: (c) => c.sum(["5000", "5010"]),
  netInterestIncome: (c) => -c.sum(["4000", "4010", "4020"]) - c.sum(["5000", "5010"]),
  provisions: (c) => c.sum(["5200"]),
  accountFees: (c) => -c.sum(["4110"]),
  otherNoninterestIncome: (c) => -c.sum(["4100", "4120", "4130", "4210"]),
  totalNoninterestIncome: (c) => -c.sum(["4100", "4110", "4120", "4130", "4210"]),
  realizedGains: (c) => -c.sum(["4200"]),
  salaries: (c) => c.sum(["5100"]),
  premisesExpense: (c) => c.sum(["5130"]),
  otherNoninterestExpense: (c) => c.sum(["5110", "5120", "5140", "5150", "5210"]),
  totalNoninterestExpense: (c) => c.sum(["5100", "5110", "5120", "5130", "5140", "5150", "5210"]),
  pretaxIncome: (c) => c.tot.result + c.sum(["5300"]),
  taxes: (c) => c.sum(["5300"]),
  netIncome: (c) => c.tot.result,
  equityPriorYearEnd: (c) => c.prior([...c.t.keys()].filter((k) => k.startsWith("3")), true),
  dividendsDeclared: (c) => c.sum(["3200"]),
  otherEquityChanges: (c) => { const p = c.prior([...c.t.keys()].filter((k) => k.startsWith("3")), true); return p === null ? null : c.tot.ownersMoney - p - c.tot.result + c.sum(["3200"]); },
  chargeOffs: (c) => add(c.loans.map((l) => l.state?.lost ?? 0)),
  recoveries: (c) => add(c.loans.map((l) => l.state?.recovered ?? 0)),
  beginningAllowance: (c) => c.prior(["1290"], true),
  depositTransaction: (c) => c.depositWhere((d) => d.type === "checking" && ["person", "business", "nonprofit"].includes(d.kind)),
  depositNontransaction: (c) => c.depositWhere((d) => d.type !== "checking" && ["person", "business", "nonprofit"].includes(d.kind)),
  depositGovTransaction: (c) => c.depositWhere((d) => d.type === "checking" && d.kind === "government"),
  depositGovNontransaction: (c) => c.depositWhere((d) => d.type !== "checking" && d.kind === "government"),
  totalDepositTransaction: (c) => c.depositWhere((d) => d.type === "checking"),
  totalDepositNontransaction: (c) => c.depositWhere((d) => d.type !== "checking"),
  avgBanks: (c) => c.avg(["1005", "1008"]),
  avgUsBonds: (c) => c.avg(["1100"]),
  avgOtherBonds: (c) => c.avg(["1110"]),
  avgLoans: (c) => c.avg(["1200", "1205", "1210", "1240"]),
  avgTotalAssets: (c) => c.avgTotal(),
  avgBorrowed: (c) => c.avg(["2400"], true),
  avgTangibleEquity: (c) => c.avgEquity(),
  insiderLoans: (c) => add(c.active().filter((l) => l.insider).map((l) => c.own(l))),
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
  // 5300
  cuCashOnHand: (c) => c.sum(["1000", "1006"]),
  cuCashOnDeposit: (c) => c.sum(["1005", "1008"]),
  cuCashAndDeposits: (c) => c.sum(["1000", "1006", "1005", "1008"]),
  accruedLoanInterest: (c) => c.sum(["1220", "1230", "1245"]),
  cuOtherAssets: (c) => c.sum(["1010", "1320", "1330", "1400"]),
  accruedDepositInterest: (c) => -c.sum(["2100"]),
  cuUndivided: (c) => -c.sum(["3100", "3200"]),
  cuOtherReserves: (c) => -c.sum(["3000"]),
  investmentIncome: (c) => -c.sum(["4010", "4020"]),
  cuFeeIncome: (c) => -c.sum(["4100", "4110", "4120", "4130"]),
  cuOtherIncome: (c) => -c.sum(["4210"]),
  cuTotalNoninterestIncome: (c) => -c.sum(["4100", "4110", "4120", "4130", "4200", "4210"]),
  cuOperations: (c) => c.sum(["5110", "5120"]),
  cuMiscExpense: (c) => c.sum(["5140", "5150", "5210", "5300"]),
  cuTotalNoninterestExpense: (c) => c.sum(["5100", "5110", "5120", "5130", "5140", "5150", "5210", "5300"]),
  cuNetIncome: (c) => (-c.sum(["4000", "4010", "4020"]) - c.sum(["5000", "5010"])) - c.sum(["5200"]) + (-c.sum(["4100", "4110", "4120", "4130", "4200", "4210"])) - c.sum(["5100", "5110", "5120", "5130", "5140", "5150", "5210", "5300"]),
  cuLoansPersonal: (c) => c.byPurpose(["Personal"]),
  cuLoansCar: (c) => c.byPurpose(["Car"]),
  cuLoansHome: (c) => c.byPurpose(["Home"]),
  cuLoansOtherRealEstate: (c) => c.byPurpose(["Housing", "Building"]),
  cuLoansCommercialRealEstate: (c) => c.byPurpose(["Farm"]),
  cuLoansCommercial: (c) => c.byPurpose(["Business", "Small business", "Clean energy"]),
  loanCount: (c) => c.active().length,
  lateTotalAmount: (c) => c.late(30, 99999),
  lateTotalCount: (c) => c.active().filter((l) => daysLate(l.state!) >= 30).length,
  depositTypeChecking: (c) => c.depositWhere((d) => d.type === "checking"),
  depositTypeSavings: (c) => c.depositWhere((d) => d.type === "savings"),
  depositTypeCertificate: (c) => c.depositWhere((d) => d.type === "certificate"),
  memberCount: (c) => c.memberCount,
  netWorthRatio: (c) => c.tot.assets > 0 ? r4((c.tot.ownersMoney / c.tot.assets) * 100) : null,
};

async function calc(q: Q, bank: Bank, day: Day, period: Day): Promise<Calc> {
  const t = await trial(q), from = quarterStart(period), priorDay = `${Number(period.slice(0, 4)) - 1}-12-31`;
  const loans = await many<LoanRow>(q, "select l.id, l.customer, l.purpose, l.status, l.state || jsonb_build_object('owed', l.owed) state, l.weights, c.insider from loan l join customer c on c.id = l.customer where l.status in ('active','lost') order by l.id");
  const deposits = await many<DepositRow>(q, "select (-a.balance)::bigint balance, p.type, p.id product, c.kind, d.customer from deposit d join acct a on a.id = d.id join product p on p.id = d.product join customer c on c.id = d.customer where d.status = 'open' order by d.id");
  const rows = await many<{ day: Day; gl: string; balance: Cents }>(q, "select day, gl, balance from day_balance where day >= $1 and day <= $2 order by day, gl", [priorDay, period]);
  const days = new Map<Day, Map<string, Cents>>();
  for (const r of rows) { let m = days.get(r.day); if (!m) { m = new Map(); days.set(r.day, m); } m.set(r.gl, r.balance); }
  const c = new Calc(q, bank, day, period, t, loans, deposits, days);
  c.memberCount = new Set(deposits.map((d) => d.customer)).size;
  return c;
}

export async function signedPrior(q: Q, form: FormId, period: Day): Promise<{ period: Day; lines: Record<string, LineResult> } | null> {
  const r = await one<{ period: Day; lines: LineResult[] }>(q, "select period, lines from quarter_report where form = $1 and signed_by is not null and period < $2 order by period desc, version desc limit 1", [form, period]);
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
    same("rc-c", "RC-C loan total equals RC 4.b", rc("2122"), rc("B528"), "RC-C total and RC 4.b");
    same("rc-b", "RC-B bond total equals RC 2.a", rc("1754"), rc("JJ34"), "RC-B total and RC 2.a");
    same("rc-e", "RC-E checking plus savings equals total deposits", (rc("2215") ?? 0) + (rc("2385") ?? 0), rc("2200"), "RC-E columns A + C and RC 13.a");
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
    if (!p) out.push({ id: "last-quarter", name: "Last quarter agrees", pass: null, text: "No signed report for the last quarter yet." });
    else {
      const priorEq = p["RCON 3210"]?.value ?? null, curEq = rc("3210"), pNi = p["RIAD 4340"]?.value ?? null, cNi = ri("4340"), pDiv = p["RIAD 4460"]?.value ?? null, cDiv = ri("4460"), pOth = p["RIAD 4415"]?.value ?? null, cOth = ri("4415");
      if (priorEq === null) out.push({ id: "last-quarter", name: "Last quarter agrees", pass: null, text: "The last signed report has no equity line." });
      else if (prior.period.slice(0, 4) < c.period.slice(0, 4)) {
        const curStart = ri("3217");
        same("last-quarter", "Last quarter agrees", curStart, priorEq, "start of year equity and the last signed December 31 report");
      } else if (curEq === null || pNi === null || cNi === null || pDiv === null || cDiv === null) out.push({ id: "last-quarter", name: "Last quarter agrees", pass: null, text: "A line is not known." });
      else { const exp = priorEq + (cNi - pNi) - (cDiv - pDiv) + ((cOth ?? 0) - (pOth ?? 0)); out.push({ id: "last-quarter", name: "Last quarter agrees", pass: curEq === exp, text: `Last signed equity ${money(priorEq)} plus this quarter's change = ${money(exp)}; this report ${money(curEq)}.${pOth === null || cOth === null ? " Other changes with owners are not known, so this check used zero for them." : ""}` }); }
    }
  } else {
    const assets = v("010"), liab = v("LI0069"), eq = (v("940") ?? 0) + (v("658") ?? 0) + (v("602") ?? 0);
    if (assets === null || liab === null) out.push({ id: "balance", name: "Assets equal liabilities plus equity", pass: null, text: "A line is not known." });
    else out.push({ id: "balance", name: "Assets equal liabilities plus equity", pass: assets === liab + eq, text: `${money(assets)} = ${money(liab)} + ${money(eq)}.` });
    const cat = ["396", "397A", "698A", "397", "385", "370", "002", "703A", "386A", "386B", "718A5", "400P"].map(v);
    const sum = cat.some((x) => x === null) ? null : add(cat.map((x) => x!));
    const total1 = v("025B1"), total2 = v("025B");
    out.push({ id: "loans", name: "Schedule A loan parts add to the total", pass: sum !== null && total1 !== null && total2 !== null && sum === total1 && total1 === total2, text: `Parts ${money(sum)}, 025B1 ${money(total1)}, 025B ${money(total2)}.` });
    const partsD = ["902", "657", "911", "908C", "630"].map(v), sumD = partsD.some((x) => x === null) ? null : add(partsD.map((x) => x!));
    same("shares", "Share parts add to total shares", sumD, v("SH0013"), "share parts and SH0013");
    same("shares-2", "Schedule D total shares equal page 3 shares", v("SH0013"), v("013"), "SH0013 and 013");
    same("shares-3", "Shares and deposits add up", (v("013") ?? 0) + (v("880") ?? 0), v("SH0018"), "013 + 880 and SH0018");
    const okInc = v("115") === (v("110") ?? 0) - (v("119") ?? 0) + (v("120") ?? 0) + (v("IS0005") ?? 0) && v("350") === (v("380") ?? 0) + (v("381") ?? 0) + (v("340") ?? 0) && v("117") === (v("131") ?? 0) + (v("IS0020") ?? 0) + (v("IS0047") ?? 0) + (v("440") ?? 0) && v("671") === (v("210") ?? 0) + (v("250") ?? 0) + (v("260") ?? 0) + (v("360") ?? 0);
    const okNet = v("661A") !== null && v("116") !== null && v("300") !== null && v("117") !== null && v("671") !== null && v("661A") === v("116")! - v("300")! + v("117")! - v("671")!;
    out.push({ id: "income", name: "Income statement adds up", pass: okInc && okNet, text: okInc && okNet ? "Interest, non-interest and net income add up." : "Check the income statement parts." });
    const p = prior?.lines;
    if (!p) out.push({ id: "last-quarter", name: "Last quarter agrees", pass: null, text: "No signed report for the last quarter yet." });
    else if (prior.period.slice(0, 4) === c.period.slice(0, 4) && p["997"]?.value != null && p["661A"]?.value != null && v("997") !== null && v("661A") !== null) {
      const exp = p["997"].value! + (v("661A")! - p["661A"].value!);
      out.push({ id: "last-quarter", name: "Last quarter agrees", pass: v("997") === exp, text: `Last signed net worth ${money(p["997"].value)} plus change in net income = ${money(exp)}; this report ${money(v("997"))}.` });
    } else out.push({ id: "last-quarter", name: "Last quarter agrees", pass: null, text: "No same-year signed report with net worth and net income." });
  }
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
    if (v === null) lines.push({ ...base, why: "we do not have this", state: "unknown", value: null });
    else {
      const val = unit === "percent" ? r4(v) : Math.round(v);
      const why = unit === "cents" && val === 0 ? "the answer is zero today" : null;
      lines.push({ ...base, why, state: "filled", value: val });
    }
  }
  const map = Object.fromEntries(lines.map((l) => [l.code, l]));
  return {
    form, title: `${def.title}: ${bank.cfg.name}`, source: def.source, period, day, schedules: def.schedules.map((s) => ({ id: s.id, name: s.name })), lines, checks: checksFor(form, map, c, prior),
    counts: { filled: lines.filter((l) => l.state === "filled").length, zero: lines.filter((l) => l.state === "zero").length, unknown: lines.filter((l) => l.state === "unknown").length },
  };
}

/** A plain CSV draft. Money goes in dollars with two decimals. */
export function draftCsv(r: Pick<ReportData, "lines">): string {
  const rows = [["code", "value"], ...r.lines.map((l) => [l.code, l.value === null ? "" : l.unit === "cents" ? (l.value / 100).toFixed(2) : String(l.value)])];
  return rows.map((row) => row.map((v) => (/[",\n\r]/.test(v) ? `"${v.replaceAll('"', '""')}"` : v)).join(",")).join("\r\n") + "\r\n";
}
