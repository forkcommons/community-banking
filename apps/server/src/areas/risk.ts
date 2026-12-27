// Risk: bonds, cash plan, what-if rates, borrowing, money for bad loans (CECL), concentration and the full owners' money test.
import { add, addBusinessDays, addDays, addMonths, against, BANK_WEIGHTS, bondQuote, bondValue, capitalRatios, ceclCalc, checkAll, creClass, loanPurpose, CU_WEIGHTS, curveYield, daysBetween, daysLate, dec, exposureClass, GL, isBusinessDay, isMonthEnd, maturity, MADE_UP_CURVE, NEV_TEST, nevClass, nightInterest, RATE_DEFAULTS, rateTests, riskWeightedAssets, RuleError, ruleOn, schedule, split, toCents, warmYears, yearOf } from "@cb/engine";
import type { Cents, CeclGroup, CurvePoint, Day, ExposureClass, LoanState, LoanTerms, RateAssumptions, RateItem } from "@cb/engine";
import { z } from "zod";
import { BOSSES, date, def, id, longText, money, rate, text } from "../define.ts";
import type { Role } from "../define.ts";
import { loadRules, many, one } from "../db.ts";
import type { Bank, Q } from "../db.ts";
import { balance, post, taxHeld, totals, trial } from "../ledger.ts";
import type { Ctx } from "../ledger.ts";
import { AREAS, area } from "../registry.ts";
import { addTask, finishTask } from "../shared.ts";
import { sectorName } from "../naics.ts";
import { standing } from "../standing.ts";
import { guaranteed } from "../loans.ts";
import { usd } from "../work.ts";
import { approvedNotPaid, credits, isLine, lateDays, linePlan, ownPrincipal, promised, riskPurpose } from "../credits.ts";
import { homePlaces } from "./returns/form.ts";
import type { Promised } from "../credits.ts";

const SEES: Role[] = ["teller", "lender", "manager", "operations", "compliance", "auditor"];
const bondId = z.string().regex(/^B-\d{3,6}$/, "Write a bond number like B-001.");
const next = async (c: Ctx, seq: string): Promise<number> => (await one<{ n: number }>(c.q, "select nextval($1::regclass) n", [seq]))!.n;

async function publicCover(q: Q, bank: Bank, day: Day): Promise<{ cite: string; url: string; value: string; need: Cents; safeBonds: Cents } | null> {
  const rules = await loadRules(q, bank.cfg.kind), cover = ruleOn(rules, "public-cover", bank.cfg.kind, day), insured = ruleOn(rules, "public-insured", bank.cfg.kind, day);
  if (!cover || !insured) return null;
  const s = await standing(q), need = Math.ceil((add(s.publicMoney.map((c) => Math.max(0, c - Number(insured.value)))) * Number(cover.value)) / 100);
  return { cite: cover.cite, url: cover.url, value: cover.value, need, safeBonds: s.safeBonds };
}

// ---- Assumptions and board limits. Defaults apply until a manager saves a value. ----
// severeDraw: the bank's own guess of the unused promises taken in a severe time. Until it is typed, the public rates of the moderate time are used.
interface CashAssume { checking: number; savings: number; certAtMaturity: number; moderateMult: number; severeMult: number; moderateMiss: number; severeMiss: number; moderateLine: number; severeLine: number; moderateHaircut: number; severeHaircut: number; severeDraw: number | null }
const CASH_ASSUME: CashAssume = { checking: 3, savings: 2, certAtMaturity: 100, moderateMult: 2, severeMult: 4, moderateMiss: 10, severeMiss: 25, moderateLine: 50, severeLine: 0, moderateHaircut: 5, severeHaircut: 10, severeDraw: null };
/** The part of unused promises that the bank expects to be taken, for the money for bad loans. Typed by the bank, with a reason. */
interface DrawAssume { lines: number | null; building: number | null; reason: string }
const DRAW_ASSUME: DrawAssume = { lines: null, building: null, reason: "" };
interface Limits { creConstruction: number; creTotal: number; purpose: number; borrowerKind: number; industry: number; place: number; topDepositor: number; nii12: number; nii24: number; eve: number; nevRatio: number; nevSensitivity: number; uninsured: number }
const LIMITS: Limits = { creConstruction: 100, creTotal: 300, purpose: 30, borrowerKind: 60, industry: 30, place: 80, topDepositor: 25, nii12: 10, nii24: 10, eve: 20, nevRatio: NEV_TEST.lowRatio, nevSensitivity: NEV_TEST.lowSensitivity, uninsured: 30 };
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
/** How the money for bad loans counts money not yet taken. It goes on the screen and in the quarterly paper. */
const drawNote = (d: DrawAssume): string => d.lines === null || d.building === null
  ? "Money not yet taken: the conversion factors of the capital test (12 CFR 324.33; 12 CFR 702.104 for a credit union) stand in until the bank types what it expects."
  : `Money not yet taken: the bank expects ${d.lines}% of unused lines and ${d.building}% of unpaid building money to be taken. Its reason: ${d.reason}`;
const dbCurve = async (q: Q): Promise<CurvePoint[]> => {
  const rows = await many<{ years: string; yield: string }>(q, "select years::text years, yield::text yield from risk_yield order by years");
  return rows.length ? rows.map((r) => ({ years: Number(r.years), yield: r.yield })) : [...MADE_UP_CURVE];
};
const quoteOf = (curve: readonly CurvePoint[], coupon: string, matures: Day, day: Day): { clean: string; accrued: string } => {
  if (matures <= day) return { clean: "100.0000", accrued: "0.000000" };
  const years = Math.max(0, daysBetween(day, matures)) / 365;
  return bondQuote(coupon, curveYield(curve, years), day, matures);
};
const accruedOf = (face: Cents, accrued: string): Cents => toCents(dec(face).times(accrued).div(100));
const priceOf = (curve: readonly CurvePoint[], coupon: string, matures: Day, day: Day): string => quoteOf(curve, coupon, matures, day).clean;

// ---- Bonds. ----
interface BondRow { id: string; issuer: string; what: string; gl: string; amount: Cents; cost: Cents; rate: string; matures: Day; accrued: string; book: string; bought: Day | null; price: string | null; value: Cents | null; valued: Day | null; pledged: string | null; sold: Day | null }
interface BondBook { bond: string; clean: Cents; premium: Cents; unamortized: Cents; bought: Day; matures: Day }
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
  // Collateral that ended or was not replaced leaves the borrowing short.
  const missing = b.closed ? 0 : Math.max(0, b.drawn - capacity);
  return { ...b, accrued: toCents(dec(b.accrued)), collateral: { bonds, loans }, capacity, missing, lenderName: `${l.name} (pretend)` };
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
export async function ceclNow(q: Q, bank: Bank, day: Day): Promise<{ total: Cents; simple: Cents; reserveNow: Cents; rows: ReturnType<typeof ceclCalc>["rows"]; byGroup: ReturnType<typeof ceclCalc>["byGroup"]; groups: CeclGroup[]; saved: Map<string, GroupRow>; assume: Meta<CeclAssume>; draw: Meta<DrawAssume> }> {
  const { groups, saved } = await groupsOf(q), assume = await latest(q, "cecl", CECL_ASSUME), draw = await latest(q, "draw", DRAW_ASSUME);
  const loans: { id: string; group: string; principal: Cents; daysLate: number; matures: Day; warmYears?: number }[] = [];
  const own = await many<{ id: string; purpose: string; terms: LoanTerms; state: LoanState; weights: number[]; percent: string }>(q, "select l.id, l.purpose, l.terms, l.state || jsonb_build_object('owed', l.owed) state, l.weights, coalesce(g.percent, 0) percent from loan l left join gov_loan g on g.loan = l.id where l.status = 'active'");
  for (const l of own) {
    // The part that a government promises to pay does not need money set aside.
    const gross = split(l.state.principal, l.weights)[0]!, principal = gross - Math.round((gross * Number(l.percent)) / 100);
    if (principal > 0) {
      // WARM uses the average years left of each principal payment, not the years to the final payment.
      // One step for each payment, not one for each night: this is an average of years, not a bill.
      let left = l.state.principal, from = l.state.day;
      const pays: { due: Day; principal: Cents }[] = [];
      for (const o of l.state.owed) {
        if (o.due < l.state.day || left <= 0) continue;
        const interest = (left * Number(l.state.rate) * daysBetween(from, o.due)) / 36500, part = Math.min(left, Math.max(0, Math.round(o.amount - o.paid - interest)));
        pays.push({ due: o.due, principal: part }); left -= part; from = o.due;
      }
      if (left > 0 && pays.length) pays[pays.length - 1]!.principal += left;
      loans.push({ id: l.id, group: groupFor(l.purpose, groups), principal, daysLate: daysLate(l.state), matures: maturity(l.terms), warmYears: warmYears(day, pays) });
    }
  }
  for (const b of await many<{ id: string; borrower: string; purpose: string; matures: Day; days_late: number; principal: Cents; rate: string }>(q, "select id, borrower, purpose, matures, days_late, rate, (part->>'principal')::bigint principal from bought where status = 'active' and part is not null")) {
    if (b.principal > 0) {
      let w: number | undefined = b.matures <= day ? 0 : undefined;
      if (w === undefined) {
        try {
          const months = Math.max(1, Math.min(600, Math.round(daysBetween(day, b.matures) / (365 / 12))));
          const s = schedule({ principal: b.principal, rate: b.rate, basis: "actual/365", start: day, firstDue: addMonths(day, 1), count: months });
          let before = b.principal;
          const pays = s.rows.map((r) => { const part = Math.max(0, before - r.left); before = r.left; return { due: r.due, principal: part }; });
          w = warmYears(day, pays);
        } catch { w = undefined; }
      }
      loans.push({ id: b.id, group: groupFor(b.purpose, groups), principal: b.principal, daysLate: b.days_late, matures: b.matures, ...(w !== undefined ? { warmYears: w } : {}) });
    }
  }
  // Credit lines, the part in use. The years left come from the payments that we expect.
  for (const x of await credits(q)) {
    if (!isLine(x) || x.state!.principal <= 0) continue;
    loans.push({ id: x.id, group: groupFor(riskPurpose(x), groups), principal: x.state!.principal, daysLate: lateDays(x), matures: x.terms.ends, warmYears: warmYears(day, linePlan(x)) });
  }
  // Money that we promised and cannot take back (ASC 326-20-30-11): the part that we expect to be taken. The bank types it.
  // Until it does, the conversion factor of the capital test stands in, and the screen says so.
  for (const o of await offBalance(q, bank, day)) {
    // A loan that has a yes is paid out in full, so all of it is expected.
    const typed = o.what === "line" ? draw.value.lines : o.what === "building" ? draw.value.building : 100;
    const amount = typed === null || o.cancelable ? o.amount : Math.round((o.unused * typed) / 100);
    if (amount <= 0) continue;
    loans.push({ id: `${o.id} unused`, group: groupFor(o.purpose, groups), principal: amount, daysLate: 0, matures: o.matures, warmYears: Math.max(0, daysBetween(day, o.matures) / 365) / 2 });
  }
  const r = ceclCalc(loans, groups, day, { lateDays: assume.value.lateDays, late30: String(assume.value.late30), late90: String(assume.value.late90) }), t = await trial(q), simple = toCents(dec(totals(t).loans - (await guaranteed(q))).times(bank.cfg.reservePercent).div(100));
  return { total: r.total, simple, reserveNow: Math.max(0, -(t.get(GL.reserve) ?? 0)), rows: r.rows, byGroup: r.byGroup, groups, saved, assume, draw };
}
/** The quarter whose figures are complete at the end of `day`. A quarter-end day counts as complete. */
const quarterOf = (day: Day): string => {
  const m = Number(day.slice(5, 7)), y = yearOf(day), end = day.slice(8);
  if (m === 3 && end === "31") return `${y} Q1`;
  if (m === 6 && end === "30") return `${y} Q2`;
  if (m === 9 && end === "30") return `${y} Q3`;
  if (m === 12 && end === "31") return `${y} Q4`;
  if (m <= 3) return `${y - 1} Q4`;
  if (m <= 6) return `${y} Q1`;
  if (m <= 9) return `${y} Q2`;
  return `${y} Q3`;
};

// ---- Cash plan (M3). ----
const cityOf = (address: string | null): string => { const x = address?.split(",").at(-1)?.trim(); return x || "Unknown place"; };
interface Flow { day: Day; what: string; amount: Cents; kind: string }
interface CtxCash { q: Q; bank: Bank; day: Day }
type Nmd = { id: string; name: string; type: string; amount: Cents };
/** Deposit runoff, spread by day from tomorrow. A monthly percent is 12/365 of itself each day. */
function runoffByDay(nmd: readonly Nmd[], day: Day, assume: CashAssume, mult: number): Flow[] {
  const out: Flow[] = [];
  for (const n of nmd) {
    const monthly = Math.min(100, (n.type === "checking" ? assume.checking : assume.savings) * mult);
    const daily = dec(monthly).times(12).div(36500);
    let bal = n.amount;
    for (let k = 1; k <= 365 && bal > 0; k++) {
      const amount = Math.min(bal, toCents(dec(bal).times(daily)));
      if (amount > 0) { out.push({ day: addDays(day, k), what: `${n.name}: money that can leave`, amount, kind: "runoff" }); bal -= amount; }
    }
  }
  return out;
}
/** Money that we already owe or said yes to, each once: loans that wait for payout, supplier bills not paid, pay of the staff, and tax held from pay. */
async function owedFlows({ q, day }: CtxCash): Promise<Flow[]> {
  const out: Flow[] = [], end = addDays(day, 365), next = addDays(day, 1), from = (d: Day): Day => (d > next ? d : next);
  for (const w of await approvedNotPaid(q)) if (w.terms?.plan?.kind !== "build") out.push({ day: next, what: `Loan ${w.id}: approved, not paid out yet`, amount: w.amount, kind: "payout" });
  for (const b of await many<{ id: string; name: string; amount: Cents; due: Day }>(q, "select b.id, v.name, b.amount, b.due from bill b join vendor v on v.id = b.vendor where b.paid is null and b.due <= $1 order by b.due, b.id", [end])) out.push({ day: from(b.due), what: `Bill ${b.id}: ${b.name}`, amount: b.amount, kind: "bill" });
  // A check that is not cashed yet is money that still goes out.
  for (const b of await many<{ id: string; name: string; amount: Cents }>(q, "select b.id, v.name, b.amount from bill b join vendor v on v.id = b.vendor where b.how = 'check' and b.cashed is null order by b.id")) out.push({ day: next, what: `Check for bill ${b.id}: ${b.name}`, amount: b.amount, kind: "bill" });
  // A bank check or money order that we sold and that is not paid yet is money that still goes out, on the same day.
  for (const b of await many<{ number: string; kind: string; amount: Cents }>(q, "select number, kind, amount from bank_check where status = 'issued' order by number")) out.push({ day: next, what: `${b.kind === "money_order" ? "Money order" : "Bank check"} ${b.number}: sold, not cashed yet`, amount: b.amount, kind: "bill" });
  // A building loan goes out by its budget over its building months, at the share that the bank typed.
  const share = (await latest(q, "draw", DRAW_ASSUME)).value.building ?? 100;
  for (const p of await promised(q)) {
    if (p.what !== "building") continue;
    const n = p.build!, total = Math.round((p.unused * share) / 100), step = Math.round(total / n);
    for (let k = 1; k <= n; k++) { const due = addMonths(day, k), amount = k === n ? total - step * (n - 1) : step; if (due <= end && amount > 0) out.push({ day: due, what: `Building loan ${p.id}: planned payout ${k} of ${n}`, amount, kind: "draw" }); }
  }
  // Pay goes out twice a month. A half month that was paid is not counted; one that waits for a second person counts with its own amount.
  const paid = new Set((await many<{ period: string }>(q, "select period from payroll")).map((r) => r.period));
  const asked = new Map((await many<{ period: string; total: Cents }>(q, "select period, total from payrun_request")).map((r) => [r.period, r.total]));
  const usual = add((await many<{ yearly: Cents }>(q, "select yearly from payee_staff")).map((p) => Math.round(p.yearly / 24)));
  const half = (month: Day, n: 1 | 2): { period: string; payday: Day } => ({ period: `${month.slice(0, 7)}-${n}`, payday: n === 1 ? `${month.slice(0, 7)}-15` : addDays(addMonths(`${month.slice(0, 7)}-01`, 1, 1), -1) });
  const halves = Array.from({ length: 14 }, (_, k) => addMonths(`${day.slice(0, 7)}-01`, k - 1, 1)).flatMap((m) => [half(m, 1), half(m, 2)]);
  const now = halves.findIndex((h) => h.period === `${day.slice(0, 7)}-${Number(day.slice(8, 10)) <= 15 ? 1 : 2}`);
  halves.forEach((h, i) => {
    // The half month before this one can still be paid. It counts if it waits for a yes, or if the bank paid pay here before it and left it out.
    const before = i === now - 1 && (asked.has(h.period) || [...paid].some((p) => p < h.period));
    if ((i < now && !before) || h.payday > end || paid.has(h.period)) return;
    const amount = asked.get(h.period) ?? usual;
    if (amount > 0) out.push({ day: from(h.payday), what: `Payroll ${h.period}`, amount, kind: "payroll" });
  });
  const held = (await taxHeld(q)).pay;
  if (held > 0) out.push({ day: next, what: "Tax held from pay, not sent yet", amount: held, kind: "payroll" });
  return out;
}
async function cashFlows(x: CtxCash, assume: CashAssume): Promise<{ base: Flow[]; nmd: Nmd[]; certs: Flow[]; loans: Flow[]; bonds: Flow[]; transfers: Flow[]; borrows: Flow[]; owed: Flow[] }> {
  const { q, day } = x, end = addDays(day, 365), loans: Flow[] = [], bonds: Flow[] = [], transfers: Flow[] = [], certs: Flow[] = [], borrows: Flow[] = [];
  for (const l of await many<{ id: string; state: LoanState; weights: number[] }>(q, "select l.id, l.state || jsonb_build_object('owed', l.owed) state, l.weights from loan l where l.status = 'active'")) {
    for (const o of l.state.owed) { const due = o.amount - o.paid; if (due > 0 && o.due >= day && o.due <= end) loans.push({ day: o.due, what: `Loan ${l.id} payment`, amount: split(due, l.weights)[0]!, kind: "loan" }); }
  }
  for (const x of await credits(q)) if (isLine(x)) for (const p of linePlan(x)) if (p.due >= day && p.due <= end && p.amount > 0) loans.push({ day: p.due, what: `Credit line ${x.id} payment`, amount: p.amount, kind: "loan" });
  // Our parts of partners' loans pay us too.
  for (const b of await many<{ id: string; rate: string; matures: Day; principal: Cents }>(q, "select id, rate, matures, (part->>'principal')::bigint principal from bought where status = 'active' and part is not null order by id")) {
    if (b.principal <= 0 || b.matures <= day) continue;
    const months = Math.max(1, Math.min(600, Math.round(daysBetween(day, b.matures) / (365 / 12))));
    const firstDue = addMonths(day, 1);
    try {
      const s = schedule({ principal: b.principal, rate: b.rate, basis: "actual/365", start: day, firstDue, count: months });
      for (const r of s.rows) if (r.due <= end) loans.push({ day: r.due, what: `Loan ${b.id} payment`, amount: r.principal + r.interest, kind: "loan" });
    } catch { /* an old part with odd dates shows at its end date only */ }
  }
  for (const b of await many<{ id: string; issuer: string; what: string; amount: Cents; matures: Day }>(q, "select id, issuer, what, amount, matures from bond where amount > 0 and matures between $1 and $2 order by matures", [day, end])) bonds.push({ day: b.matures, what: `Bond ${b.id} ends: ${b.issuer}`, amount: b.amount, kind: "bond" });
  for (const b of await many<{ id: string; drawn: Cents; rate: string; matures: Day | null; accrued: string }>(q, "select id, drawn, rate, matures, accrued from borrow where closed is null and drawn > 0 order by id")) {
    const acc = toCents(dec(b.accrued));
    if (b.matures && b.matures > day && b.matures <= end) {
      const more = toCents(dec(b.drawn).times(b.rate).div(36500).times(daysBetween(day, b.matures)));
      borrows.push({ day: b.matures, what: `Borrowing ${b.id} is paid back`, amount: b.drawn + acc + more, kind: "borrow" });
    } else {
      const more = toCents(dec(b.drawn).times(b.rate).div(36500).times(365));
      borrows.push({ day: end, what: `Interest on borrowing ${b.id} for the year`, amount: acc + more, kind: "borrow" });
    }
  }
  for (const t of await many<{ id: number; amount: Cents; status: string; effective: Day | null }>(q, "select id, amount, status, effective from transfer where status in ('waiting','sent') order by id")) transfers.push({ day: t.status === "sent" && t.effective ? t.effective : addBusinessDays(day, 1), what: `Transfer ${t.id} to another bank`, amount: t.amount, kind: "transfer" });
  for (const c of await many<{ id: string; amount: Cents; matures: Day }>(q, "select d.id, -a.balance::bigint amount, d.matures from deposit d join acct a on a.id = d.id join product p on p.id = d.product where d.status = 'open' and p.type = 'certificate' and d.matures between $1 and $2 order by d.matures", [day, end])) certs.push({ day: c.matures, what: `Certificate ${c.id} ends`, amount: c.amount, kind: "cert" });
  const nmd = await many<Nmd>(q, "select p.id, p.name, p.type, sum(-a.balance)::bigint amount from deposit d join acct a on a.id = d.id join product p on p.id = d.product where d.status = 'open' and p.type <> 'certificate' group by p.id, p.name, p.type order by p.type, p.id");
  return { base: runoffByDay(nmd, day, assume, 1), nmd, certs, loans, bonds, transfers, borrows, owed: await owedFlows(x) };
}

// ---- Owners' money full test (M1) and concentration (M7). ----
interface LoanFact { id: string; borrower: string; root: string; rootName: string; kind: string; naics: string | null; place: string; purpose: string; riskAs?: string; amount: Cents; daysLate: number }
async function loanFacts(q: Q): Promise<{ loans: LoanFact[]; cust: Map<string, { id: string; name: string; kind: string; linked_to: string | null; root: string; address: string | null; naics: string | null }>; byName: Map<string, string> }> {
  const custRows = await many<{ id: string; name: string; kind: string; linked_to: string | null; root: string; address: string | null; naics: string | null }>(q, "select c.id, c.name, c.kind, c.linked_to, coalesce(c.linked_to, c.id) root, c.address, c.naics from customer c"), cust = new Map(custRows.map((c) => [c.id, c])), byName = new Map(custRows.map((c) => [c.name.toLowerCase(), c.id]));
  const loans: LoanFact[] = [];
  for (const l of await many<{ id: string; customer: string; purpose: string; state: LoanState; weights: number[] }>(q, "select l.id, l.customer, l.purpose, l.state || jsonb_build_object('owed', l.owed) state, l.weights from loan l where l.status = 'active'")) {
    const amount = split(l.state.principal, l.weights)[0]!, c = cust.get(l.customer);
    if (amount > 0 && c) { const root = cust.get(c.root) ?? c; loans.push({ id: l.id, borrower: c.name, root: root.id, rootName: root.name, kind: c.kind, naics: c.naics ?? root.naics ?? null, place: cityOf(c.address), purpose: l.purpose, amount, daysLate: daysLate(l.state) }); }
  }
  for (const x of await credits(q)) {
    const c = cust.get(x.customer);
    if (!isLine(x) || !c || x.state!.principal <= 0) continue;
    const root = cust.get(c.root) ?? c;
    loans.push({ id: x.id, borrower: c.name, root: root.id, rootName: root.name, kind: c.kind, naics: c.naics ?? root.naics ?? null, place: cityOf(c.address), purpose: x.purpose, riskAs: riskPurpose(x), amount: ownPrincipal(x), daysLate: lateDays(x) });
  }
  for (const b of await many<{ id: string; borrower: string; purpose: string; days_late: number; principal: Cents }>(q, "select id, borrower, purpose, days_late, (part->>'principal')::bigint principal from bought where status = 'active' and part is not null")) {
    if (b.principal <= 0) continue;
    const cid = byName.get(b.borrower.toLowerCase()), c = cid ? cust.get(cid) : undefined, root = c ? cust.get(c.root) ?? c : undefined;
    loans.push({ id: b.id, borrower: b.borrower, root: root?.id ?? `name:${b.borrower.toLowerCase()}`, rootName: root?.name ?? b.borrower, kind: root?.kind ?? "shared", naics: c?.naics ?? root?.naics ?? null, place: root ? cityOf(root.address) : "Unknown place", purpose: b.purpose, amount: b.principal, daysLate: b.days_late });
  }
  return { loans, cust, byName };
}
/** 50% is only for a first loan on a home (12 CFR 324.32(g); 12 CFR 702.104(c)(2)). Behind another loan, or place not written down: 100%. */
const houseClass = (cls: ExposureClass, id: string, places: ReadonlyMap<string, 1 | 2>): ExposureClass => (cls === "loan_residential" && places.get(id) !== 1 ? "loan_junior" : cls);
async function exposuresOf(q: Q, t: Map<string, Cents>, loans: readonly LoanFact[]): Promise<{ cls: ExposureClass; amount: Cents }[]> {
  const out: { cls: ExposureClass; amount: Cents }[] = [], bal = (code: string): Cents => t.get(code) ?? 0, push = (cls: ExposureClass, amount: Cents): void => { if (amount !== 0) out.push({ cls, amount }); };
  push("cash", bal("1000") + bal("1005"));
  push("depository", bal("1006") + bal("1008"));
  push("govt", bal("1100") + bal("1120"));
  push("muni", bal("1110"));
  push("other", bal("1010") + bal("1220") + bal("1230") + bal("1245") + bal("1290") + bal("1300") + bal("1310") + bal("1315") + bal("1320") + bal("1330") + bal("1400"));
  const places = await homePlaces(q);
  for (const l of loans) push(houseClass(exposureClass(l.riskAs ?? l.purpose, l.daysLate), l.id, places), l.amount);
  const total = add(out.map((e) => e.amount)), diff = totals(t).assets - total;
  if (diff !== 0) push("other", diff);
  return out;
}
export interface OffRow { id: string; what: Promised["what"]; purpose: string; unused: Cents; factor: number; amount: Cents; cls: ExposureClass; matures: Day; cancelable: boolean }
/** Unused parts of credit lines and building loans with their conversion factor: 12 CFR 324.33(b), or 12 CFR 702.104(c)(4) for a credit union. */
export async function offBalance(q: Q, bank: Bank, day: Day): Promise<OffRow[]> {
  const rules = await loadRules(q, bank.cfg.kind), pct = (id: string): number => Number(ruleOn(rules, id, bank.cfg.kind, day)?.value ?? 100);
  const out: OffRow[] = [], all = await credits(q), places = await homePlaces(q);
  const waiting = await approvedNotPaid(q);
  for (const p of await promised(q)) {
    // A line whose agreement lets us refuse more money at any time counts as one that can be cancelled.
    // Other lines and building loans are promises.
    const w = waiting.find((c) => c.id === p.id), x = all.find((c) => c.id === p.id)!;
    // Our part of a partner's loan that is not paid yet keeps its own end day, and the years left set short or long.
    const months = w && !w.terms ? Math.ceil(daysBetween(day, w.matures!) / (365 / 12)) : p.months;
    const purpose = riskPurpose(p.what === "line" ? { kind: "line", product: p.product, purpose: p.purpose, person: p.person } : { kind: "loan", product: "term", purpose: p.purpose });
    const home = exposureClass(purpose, 0) === "loan_residential";
    let factor: number;
    const cls = houseClass(exposureClass(purpose, 0), p.id, places);
    if (p.cancelable) factor = pct("ccf-cancelable");
    else if (bank.cfg.kind === "cu") factor = home ? pct("cu-ccf-home") : p.person && loanPurpose(purpose) !== "commercial" ? pct("cu-ccf-consumer") : pct("cu-ccf-business");
    else factor = months > 12 ? pct("ccf-long") : pct("ccf-short");
    out.push({ id: p.id, what: p.what, purpose, unused: p.unused, factor, amount: Math.round((p.unused * factor) / 100), cls, matures: w ? (w.terms ? maturity(w.terms) : w.matures!) : p.what === "line" ? x.terms.ends : maturity(x.terms), cancelable: p.cancelable });
  }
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
  // A spread by the two-digit NAICS sector of each business borrower. The share is of loans to businesses.
  const bizLoans = loans.filter((l) => l.kind === "business"), bizTotal = add(bizLoans.map((l) => l.amount)), bizMap = new Map<string, Cents>();
  for (const l of bizLoans) { const name = sectorName(l.naics); bizMap.set(name, (bizMap.get(name) ?? 0) + l.amount); }
  // "Not known" is shown, and has no limit.
  const industry = [...bizMap].map(([name, amount]) => { const share = bizTotal > 0 ? (amount / bizTotal) * 100 : 0, known = name !== "Not known"; return { name, amount, share, status: known ? against(share, lim.industry, "max") : "none", limit: known ? lim.industry : null }; }).sort((a, b) => b.amount - a.amount);
  const construction = add(loans.filter((l) => creClass(l.riskAs ?? l.purpose) === "construction").map((l) => l.amount)), creTotal = construction + add(loans.filter((l) => creClass(l.riskAs ?? l.purpose) === "cre").map((l) => l.amount));
  const cRule = ruleOn(rules, "cre-construction", bank.cfg.kind, day), tRule = ruleOn(rules, "cre-total", bank.cfg.kind, day), crePct = (v: Cents): number => (capital > 0 ? (v / capital) * 100 : 0);
  const cre = { applicable: !!cRule && !!tRule, construction, creTotal, capital, constructionPct: crePct(construction), crePct: crePct(creTotal), constructionLimit: lim.creConstruction, totalLimit: lim.creTotal, constructionGuidance: cRule ? Number(cRule.value) : lim.creConstruction, totalGuidance: tRule ? Number(tRule.value) : lim.creTotal, constructionStatus: cRule ? against(crePct(construction), lim.creConstruction, "max") : null, totalStatus: tRule ? against(crePct(creTotal), lim.creTotal, "max") : null };
  const oneRule = ruleOn(rules, "one-borrower", bank.cfg.kind, day), onePct = Number(oneRule?.value ?? 15), bMap = new Map<string, { name: string; amount: Cents }>();
  for (const l of loans) { const x = bMap.get(l.root) ?? { name: l.rootName, amount: 0 }; x.amount += l.amount; bMap.set(l.root, x); }
  // What we still promised counts toward one borrower's limit, as it does when a loan is approved.
  const { cust } = await loanFacts(q);
  for (const p of await promised(q)) {
    const c = cust.get(p.customer), root = c ? cust.get(c.root) ?? c : undefined;
    if (!root) continue;
    const x = bMap.get(root.id) ?? { name: root.name, amount: 0 }; x.amount += p.unused; bMap.set(root.id, x);
  }
  const largestBorrowers = [...bMap].map(([root, x]) => ({ root, ...x })).sort((a, b) => b.amount - a.amount).slice(0, 10).map((x) => { const pct = capital > 0 ? (x.amount / capital) * 100 : 0; return { ...x, pct, limitPct: onePct, limitCents: Math.floor((capital * onePct) / 100), status: against(pct, onePct, "max") }; });
  const dep = await many<{ root: string; name: string; amount: Cents }>(q, "select coalesce(c.linked_to, c.id) root, coalesce(r.name, c.name) name, sum(-a.balance)::bigint amount from deposit d join acct a on a.id = d.id join customer c on c.id = d.customer left join customer r on r.id = c.linked_to where d.status = 'open' group by 1, 2 order by 3 desc limit 10");
  const largestDepositors = dep.map((d) => { const share = s.deposits > 0 ? (d.amount / s.deposits) * 100 : 0; return { ...d, share, limit: lim.topDepositor, status: against(share, lim.topDepositor, "max") }; });
  // Full owners' money test.
  const rulesSimple = checkAll(rules, bank.cfg.kind, day, await standing(q)).find((f) => f.id === "capital") ?? null, expo = await exposuresOf(q, t, loans);
  // Promises that are not on the books yet, turned into an amount by the conversion factor of the rule.
  const off = await offBalance(q, bank, day), weighed = [...expo, ...off.filter((o) => o.amount > 0)];
  let full: object;
  if (bank.cfg.kind === "bank" || bank.cfg.kind === "npo") {
    const kind = bank.cfg.kind, rwa = riskWeightedAssets(weighed, BANK_WEIGHTS), allowance = Math.max(0, -(t.get(GL.reserve) ?? 0)), ratios = capitalRatios(capital, rwa, allowance);
    const val = (rid: string, fallback: string): number => Number(ruleOn(rules, rid, kind, day)?.value ?? fallback);
    const minCet1 = val("min-cet1", "4.5"), minT1 = val("min-tier1", "6"), minTot = val("min-total", "8"), buf = val("capital-buffer", "2.5");
    full = { applies: "full", rwa, capital, allowance, exposures: [...expo.reduce((m, x) => m.set(x.cls, (m.get(x.cls) ?? 0) + x.amount), new Map<ExposureClass, Cents>())].map(([cls, amount]) => ({ cls, amount })), offBalance: off, ratios, mins: { cet1: minCet1, tier1: minT1, total: minTot }, withBuffer: { cet1: minCet1 + buf, tier1: minT1 + buf, total: minTot + buf }, status: { cet1: against(ratios.cet1, minCet1 + buf, "min"), tier1: against(ratios.tier1, minT1 + buf, "min"), total: against(ratios.total, minTot + buf, "min") } };
  } else if (bank.cfg.kind === "cu") {
    const nwRule = ruleOn(rules, "capital", "cu", day), nwLimit = Number(nwRule?.value ?? 7), nw = s.assets > 0 ? (capital / s.assets) * 100 : 100;
    const complex = Number(ruleOn(rules, "cu-complex", "cu", day)?.value ?? 50000000000), applies = s.assets > complex;
    let risk: object | null = null;
    if (applies) {
      const rwa = riskWeightedAssets(weighed, CU_WEIGHTS), num = capital + Math.max(0, -(t.get(GL.reserve) ?? 0)), rbc = rwa > 0 ? (num / rwa) * 100 : 0;
      const well = Number(ruleOn(rules, "cu-rbc-well", "cu", day)?.value ?? 10), ok = Number(ruleOn(rules, "cu-rbc-adequate", "cu", day)?.value ?? 8);
      risk = { offBalance: off, rwa, numerator: num, ratio: rbc, well, adequate: ok, wellStatus: against(rbc, well, "min"), adequateStatus: against(rbc, ok, "min") };
    }
    full = { applies: "cu", netWorth: nw, netWorthLimit: nwLimit, netWorthStatus: against(nw, nwLimit, "min"), complexLimit: complex, assets: s.assets, riskBasedApplies: applies, risk };
  } else full = { applies: "none", note: "The full risk test is built for banks, nonprofit-owned banks and credit unions. The city bank is an extra." };
  return { totalLoans, capital, purposes, kinds, industry, businessLoans: bizTotal, places, cre, largestBorrowers, largestDepositors, deposits: s.deposits, simple: rulesSimple, full, limits: lim };
}

export default area({
  id: "risk",
  tables: [["risk_yield", "years"], ["bond_trade", "id"], ["bond_price", "bond, day"], ["bond_book", "bond"], ["risk_line", "id"], ["borrow", "id"], ["risk_assumption", "id"], ["risk_contact", "id"], ["cecl_group", "id"], ["cecl_paper", "id"]],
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
        const quote = quoteOf(await dbCurve(c.q), x.rate, x.matures, c.day), clean = bondValue(x.amount, quote.clean), accr = accruedOf(x.amount, quote.accrued), dirty = clean + accr, premium = clean - x.amount;
        const fed = await balance(c.q, GL.fed);
        if (fed < dirty) throw new RuleError(`There is not enough money at the Federal Reserve. The bond costs ${usd(dirty)} and the Fed account has ${usd(fed)}.`);
        await c.q.query("insert into bond (id, issuer, what, gl, amount, cost, rate, matures, accrued, book, bought) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)", [idv, x.issuer, x.what, gl, x.amount, clean, x.rate, x.matures, accr.toString(), x.book, c.day]);
        await c.q.query("insert into bond_book (bond, clean, premium, unamortized, bought, matures) values ($1,$2,$3,$4,$5,$6)", [idv, clean, premium, premium, c.day, x.matures]);
        const entry = await post(c, { kind: "bonds", memo: `Bought: ${x.issuer}, ${x.what}` }, [[gl, x.amount], [GL.bondPremium, premium], [GL.bondInterest, accr], [GL.fed, -dirty]]);
        const tid = `BT-${String(await next(c, "bond_trade_no")).padStart(4, "0")}`;
        await c.q.query("insert into bond_trade (id, bond, day, side, issuer, what, rate, matures, gl, face, price, value, accrued, gain, cost, book, made_by, entry) values ($1,$2,$3,'buy',$4,$5,$6,$7,$8,$9,$10,$11,$12,0,$11,$13,$14,$15)", [tid, idv, c.day, x.issuer, x.what, x.rate, x.matures, gl, x.amount, quote.clean, clean, accr, x.book, c.staff, entry]);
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
        if (b.gl === GL.safeBonds) {
          const cover = await publicCover(c.q, c.bank, c.day);
          if (cover && cover.safeBonds - b.amount < cover.need) throw new RuleError(`This sale would leave ${usd(Math.max(0, cover.safeBonds - b.amount))} in safe bonds, below the ${usd(cover.need)} that ${cover.cite} asks to protect government money. Pledge another safe bond first.`);
        }
        const quote = quoteOf(await dbCurve(c.q), b.rate, b.matures, c.day), value = bondValue(b.amount, quote.clean), accrued = toCents(dec(b.accrued));
        const bookRow = await one<BondBook>(c.q, "select * from bond_book where bond = $1", [b.id]), left = bookRow?.unamortized ?? 0, bookValue = b.amount + left, gain = value - bookValue, cost = b.cost > 0 ? b.cost : b.amount;
        const lines: [string, Cents][] = [[GL.fed, value + accrued], [b.gl, -b.amount], [GL.bondPremium, -left], [GL.bondInterest, -accrued]];
        if (gain > 0) lines.push([GL.inGains, -gain]); else if (gain < 0) lines.push([GL.coLosses, -gain]);
        const entry = await post(c, { kind: "bonds", memo: `Sold: ${b.issuer}, ${b.what}` }, lines);
        await c.q.query("update bond set amount = 0, accrued = 0, sold = $2, price = $3, value = 0, pledged = null where id = $1", [b.id, c.day, quote.clean]);
        await c.q.query("update bond_book set unamortized = 0 where bond = $1", [b.id]);
        const tid = `BT-${String(await next(c, "bond_trade_no")).padStart(4, "0")}`;
        await c.q.query("insert into bond_trade (id, bond, day, side, issuer, what, rate, matures, gl, face, price, value, accrued, gain, cost, book, made_by, entry) values ($1,$2,$3,'sell',$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)", [tid, b.id, c.day, b.issuer, b.what, b.rate, b.matures, b.gl, b.amount, quote.clean, value, accrued, gain, cost, b.book, c.staff, entry]);
        return { bond: b.id, price: quote.clean, value, accrued, gain };
      },
    }),
    "bond.pledge": def({
      title: "Pledge a bond to government money", who: BOSSES, input: z.strictObject({ bond: bondId, to: z.enum(["none", "public"]) }),
      second: () => "Pledging a bond needs a second person.",
      run: async (c, x) => {
        const b = await one<BondRow>(c.q, "select * from bond where id = $1 for update", [x.bond]);
        if (!b || b.amount <= 0) throw new RuleError(`There is no active bond ${x.bond}.`);
        if (x.to === "public" && b.gl !== GL.safeBonds) throw new RuleError("Only a US government bond can protect government money. Local government bonds do not count.");
        if (b.pledged && b.pledged !== "public" && (x.to === "public" || x.to === "none")) throw new RuleError(`This bond protects borrowing ${b.pledged}. Pay that borrowing back first.`);
        await c.q.query("update bond set pledged = $2 where id = $1", [b.id, x.to === "none" ? null : "public"]);
        return { bond: b.id, pledged: x.to === "none" ? null : "public" };
      },
    }),
    "borrow.line": def({
      title: "Open a credit line (pretend)", who: BOSSES,
      input: z.strictObject({ lender: z.enum(["FHLB", "Fed"]), limit: money, rate, bondCut: z.number().min(0).max(99).default(2), loanCut: z.number().min(0).max(99).default(20), name: text.optional(), note: text.optional() }),
      run: async (c, x) => {
        if (Number(x.rate) >= 30) throw new RuleError("The interest rate on a credit line must be less than 30 percent.");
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
        await c.q.query("select pg_advisory_xact_lock(4)");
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
        const safeCut = bRows.filter((b) => b.gl === GL.safeBonds).reduce((n, b) => n + b.amount, 0);
        if (safeCut > 0) {
          const cover = await publicCover(c.q, c.bank, c.day);
          if (cover && cover.safeBonds - safeCut < cover.need) throw new RuleError(`Pledging these safe bonds would leave ${usd(Math.max(0, cover.safeBonds - safeCut))} in safe bonds, below the ${usd(cover.need)} that ${cover.cite} asks to protect government money.`);
        }
        for (const lid of lids) {
          const loan = await one<{ state: LoanState | null; weights: number[] }>(c.q, "select l.state || jsonb_build_object('owed', l.owed) state, l.weights from loan l where l.id = $1 and l.status = 'active' for update of l", [lid]);
          if (!loan?.state) throw new RuleError(`Loan ${lid} is not active, so it cannot be pledged.`);
          if (await one(c.q, "select 1 from borrow where closed is null and collateral->'loans' ? $1", [lid])) throw new RuleError(`Loan ${lid} is already pledged for a borrowing.`);
          capacity += capacityOfBond(split(loan.state.principal, loan.weights)[0]!, l.loan_cut);
        }
        if (x.amount > capacity) throw new RuleError(`The pledged loans and bonds support ${usd(capacity)} after the cut. Add more collateral or borrow less.`);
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
        const fed = await balance(c.q, GL.fed), need = x.amount + interest;
        if (fed < need) throw new RuleError(`There is not enough money at the Federal Reserve. This payment is ${usd(need)} and the Fed account has ${usd(fed)}.`);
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
      input: z.strictObject({ checking: z.number().min(0).max(100), savings: z.number().min(0).max(100), certAtMaturity: z.number().min(0).max(100), moderateMult: z.number().min(0).max(10), severeMult: z.number().min(0).max(20), moderateMiss: z.number().min(0).max(100), severeMiss: z.number().min(0).max(100), moderateLine: z.number().min(0).max(100), severeLine: z.number().min(0).max(100), moderateHaircut: z.number().min(0).max(100), severeHaircut: z.number().min(0).max(100), severeDraw: z.number().min(0).max(100).nullable().default(null) }),
      run: async (c, x) => { await saveAssume(c, "cash", x); return { saved: true }; },
    }),
    "risk.limits": def({
      title: "Set the board limits for risk", who: BOSSES,
      input: z.strictObject({ creConstruction: z.number().min(0).max(1000), creTotal: z.number().min(0).max(1000), purpose: z.number().min(0).max(100), borrowerKind: z.number().min(0).max(100), industry: z.number().min(0).max(100).default(30), place: z.number().min(0).max(100), topDepositor: z.number().min(0).max(100), nii12: z.number().min(0).max(100), nii24: z.number().min(0).max(100), eve: z.number().min(0).max(100), nevRatio: z.number().min(0).max(100), nevSensitivity: z.number().min(0).max(100), uninsured: z.number().min(0).max(100) }),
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
      second: () => "Changing a bad-loan group needs a second person.",
      run: async (c, x) => {
        if (x.historyRate >= 100) throw new RuleError("The history loss rate must be less than 100 percent a year.");
        await c.q.query("insert into cecl_group (id, name, purposes, history_rate, forecast, reason, day, made_by) values ($1,$2,$3,$4,$5,$6,$7,$8) on conflict (id) do update set name = excluded.name, purposes = excluded.purposes, history_rate = excluded.history_rate, forecast = excluded.forecast, reason = excluded.reason, day = excluded.day, made_by = excluded.made_by", [x.id, x.name, x.purposes, String(x.historyRate), String(x.forecast), x.reason, c.day, c.staff]);
        return { group: x.id };
      },
    }),
    "cecl.draw": def({
      title: "Set the share of unused promises that we expect to be taken", who: BOSSES,
      input: z.strictObject({ lines: z.number().min(0).max(100), building: z.number().min(0).max(100), reason: z.string().trim().min(10, "Write why you expect these shares.").max(500) }),
      run: async (c, x) => {
        await saveAssume(c, "draw", x);
        return { lines: x.lines, building: x.building };
      },
    }),
    "cecl.assume": def({
      title: "Set the late-loan rules for bad loans", who: BOSSES,
      input: z.strictObject({ lateDays: z.number().int().min(1).max(360), late30: z.number().min(0).max(100), late90: z.number().min(0).max(100) }),
      second: () => "Changing the late-loan rules needs a second person.",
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
          `Method: WARM. Each group's yearly loss rate is its history rate times the forecast factor, for the average years left of each loan's principal payments. Loans ${r.assume.value.lateDays} days late or more are tested by themselves.`,
          `Total to set aside: ${usd(r.total)}. The simple percent method gives ${usd(r.simple)}. The books hold ${usd(r.reserveNow)} now.`,
          ...r.byGroup.map((g) => `${g.name}: ${usd(g.allowance)} on ${usd(g.principal)} of loans.`),
          drawNote(r.draw.value),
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
    t.read("bonds", SEES, async (b, w) => {
      const q = b.pool, day = await t.today(b), curve = await dbCurve(q), rows = await many<BondRow>(q, "select * from bond where amount > 0 order by matures, id");
      const bonds = rows.map((x) => { const price = priceOf(curve, x.rate, x.matures, day), v = bondText(x, price); return { id: x.id, issuer: x.issuer, what: x.what, gl: x.gl, amount: x.amount, cost: x.cost > 0 ? x.cost : x.amount, rate: x.rate, matures: x.matures, book: x.book, pledged: x.pledged, bought: x.bought, valued: x.valued, storedPrice: x.price, price, value: v.value, gain: v.gain }; });
      const prices = await many(q, "select bp.bond, bp.day, bp.price, bp.value, bp.gain, b.issuer, b.what from bond_price bp join bond b on b.id = bp.bond order by bp.day desc, bp.bond limit 60");
      const trades = await many(q, "select id, bond, day, side, issuer, what, rate, matures, face, price, value, accrued, gain, cost, book, made_by, entry from bond_trade order by day desc, id desc limit 50");
      const lines = await many<LineRow & { used: Cents }>(q, "select l.*, coalesce((select sum(drawn) from borrow x where x.line = l.id and x.closed is null), 0)::bigint used from risk_line l order by l.id");
      const borrowRows = await many<BorrowRow>(q, "select * from borrow order by closed nulls first, id desc limit 30"), borrows = await Promise.all(borrowRows.map((x) => borrowDetails(q, x, curve, day))) as (object & { collateral: { loans: { id: string }[] } })[];
      const loans = (await many<{ id: string; borrower: string; weights: number[]; state: LoanState }>(q, "select l.id, c.name borrower, l.weights, l.state || jsonb_build_object('owed', l.owed) state from loan l join customer c on c.id = l.customer where l.status = 'active' order by l.id")).map((l) => ({ id: l.id, borrower: l.borrower, principal: split(l.state.principal, l.weights)[0]! })).filter((l) => l.principal > 0);
      const cover = await publicCover(q, b, day);
      const safeRows = bonds.filter((x) => x.gl === GL.safeBonds && (!x.pledged || x.pledged === "public"));
      const safeTotal = safeRows.reduce((n, x) => n + x.amount, 0), pledgedPublic = safeRows.filter((x) => x.pledged === "public").reduce((n, x) => n + x.amount, 0);
      const out = { day, curve, bonds, prices, trades, lines: lines.map((l) => ({ ...l, available: Math.max(0, l.limit_amount - l.used) })), borrows, loans, public: { need: cover?.need ?? 0, pledged: pledgedPublic, safeTotal, rule: cover ? { cite: cover.cite, url: cover.url, value: cover.value } : null }, pretend: "The Federal Home Loan Bank and the Federal Reserve are pretend. No message goes to them." };
      // The borrowing first: its total is that of the collateral, and the numbers of the loans are still there to judge it.
      await t.hide(b, w, [out.borrows, (x) => x.collateral.loans.map((l: { id: string }) => l.id), "capacity missing"], [out.borrows.flatMap((x) => x.collateral.loans), (x) => [x.id], "id principal support"], [out.loans, (x) => [x.id], "borrower principal"]);
      return out;
    });
    t.read("cash-plan", SEES, async (b, w) => {
      const q = b.pool, day = await t.today(b), rules = await loadRules(q, b.cfg.kind), trial_ = await trial(q), s = totals(trial_), curve = await dbCurve(q);
      const cashMeta = await latest(q, "cash", CASH_ASSUME), cash = cashMeta.value, lim = (await latest(q, "limits", LIMITS)).value;
      const insLimit = Number(ruleOn(rules, "insured-limit", b.cfg.kind, day)?.value ?? 25000000);
      const custRows = await many<{ id: string; name: string; kind: string; amount: Cents }>(q, "select c.id, c.name, c.kind, sum(-a.balance)::bigint amount from deposit d join acct a on a.id = d.id join customer c on c.id = d.customer where d.status = 'open' group by c.id, c.name, c.kind order by amount desc");
      const customersArea = AREAS.find((a) => a.id === "customers") as { insured?: (q: Q, customer: string) => Promise<Cents> } | undefined;
      const depos: { id: string; name: string; kind: string; amount: Cents; insured: Cents; uninsured: Cents }[] = [];
      for (const r of custRows) { const insured = customersArea?.insured ? await customersArea.insured(q, r.id) : Math.min(r.amount, insLimit); depos.push({ ...r, insured, uninsured: Math.max(0, r.amount - insured) }); }
      const uninsuredSum = add(depos.map((d) => d.uninsured));
      const flows = await cashFlows({ q, bank: b, day }, cash);
      // In a bad time borrowers take more of what we promised them. We count it out within 30 days.
      // The rates of 12 CFR 50.32(e)(1) are for promises that we cannot take back, so a line that we can stop has none.
      const unusedNow = await promised(q), rate = (id: string, fallback: number): number => Number(ruleOn(rules, id, b.cfg.kind, day)?.value ?? fallback);
      const retail = rate("draw-retail", 100), business = rate("draw-business", 100);
      const public_ = (p: Promised): number => (p.cancelable ? 0 : p.person ? retail : business);
      // Approved loans and building loans are counted out below (cashFlows), so they are not drawn a second time here.
      const draws = (pct: (p: Promised) => number): Flow[] => unusedNow.filter((p) => p.what === "line").map((p) => ({ day: addDays(day, 15), what: `Credit line ${p.id}: money taken`, amount: Math.round((p.unused * pct(p)) / 100), kind: "draw" })).filter((f) => f.amount > 0);
      const publicNote = `borrowers take ${retail}% of what we still promised to people and ${business}% of what we promised to businesses and groups, and nothing on lines that we can stop (12 CFR 50.32(e)(1), a rule for large banks that we use only as a public yardstick)`;
      const severe = cash.severeDraw, severeDraws = severe === null ? public_ : (): number => severe;
      const severeNote = severe === null ? `the bank has not typed its own severe number, so the same rates as in the moderate time are used: ${publicNote}` : `borrowers take ${severe}% of all that we still promised them (the bank's own guess)`;
      const scenarios: object[] = [];
      const bal = (code: string): Cents => Math.max(0, trial_.get(code) ?? 0);
      const end = addDays(day, 365);
      const unpledged = await many<BondRow>(q, "select * from bond where amount > 0 and pledged is null order by id");
      const valueOf = (x: BondRow): Cents => bondValue(x.amount, priceOf(curve, x.rate, x.matures, day));
      // A bond that ends within a year is money in (above), so it is not also a sale source.
      const saleBondValue = unpledged.filter((x) => x.matures > end).reduce((n, x) => n + valueOf(x), 0);
      const unpledgedValue = unpledged.reduce((n, x) => n + valueOf(x), 0);
      // Credit lines count only up to their pledged or free collateral. Loans are shared out once, and
      // bonds used as a sale source are not counted again here.
      const pledgedLids = new Set((await many<{ lid: string }>(q, "select jsonb_array_elements_text(collateral->'loans') lid from borrow where closed is null and collateral ? 'loans'")).map((r) => r.lid));
      const freeLoans = (await many<{ id: string; state: LoanState; weights: number[] }>(q, "select l.id, l.state || jsonb_build_object('owed', l.owed) state, l.weights from loan l where l.status = 'active' order by l.id")).filter((l) => !pledgedLids.has(l.id)).map((l) => ({ id: l.id, principal: split(l.state.principal, l.weights)[0]! })).filter((l) => l.principal > 0);
      const lineRows = await many<LineRow>(q, "select * from risk_line where active order by id"), openBorrows = await many<BorrowRow>(q, "select * from borrow where closed is null order by id");
      const pool = freeLoans.map((l) => ({ ...l }));
      const lineAvailability: { line: LineRow; available: Cents }[] = [];
      for (const line of lineRows) {
        const onLine = openBorrows.filter((x) => x.line === line.id);
        const used = add(onLine.map((x) => x.drawn));
        let support = 0;
        for (const br of onLine) support += (await borrowDetails(q, br, curve, day, line) as { capacity: Cents }).capacity;
        let room = Math.max(0, line.limit_amount - used), freeSupport = 0;
        const needFree = Math.max(0, room - support);
        for (const loan of pool) {
          if (freeSupport >= needFree) break;
          if (loan.principal <= 0) continue;
          const s = capacityOfBond(loan.principal, line.loan_cut), take = Math.min(s, needFree - freeSupport);
          freeSupport += take;
          if (take >= s) loan.principal = 0;
          else loan.principal = toCents(dec(loan.principal).times(dec(s - take).div(s)));
        }
        lineAvailability.push({ line, available: Math.max(0, Math.min(line.limit_amount, support + freeSupport) - used) });
      }
      const lineTotal = add(lineAvailability.map((x) => x.available));
      const SC = [
        { name: "Base", note: "Normal days: deposits leave at the base rate, every loan pays, lines work in full. Building loans pay out by their budget over their building months, in every case: the share that the bank typed for building loans, or all of it.", mult: 1, miss: 0, linePct: 100, haircut: 0, draw: (): number => 0 },
        { name: "Moderate bad time", note: `Deposits leave ${cash.moderateMult} times faster, ${cash.moderateMiss}% of loan payments do not come, ${100 - cash.moderateLine}% of the credit lines are shut, bonds sell ${cash.moderateHaircut}% lower, ${publicNote}.`, mult: cash.moderateMult, miss: cash.moderateMiss, linePct: cash.moderateLine, haircut: cash.moderateHaircut, draw: public_ },
        { name: "Severe bad time", note: `Deposits leave ${cash.severeMult} times faster, ${cash.severeMiss}% of loan payments do not come, ${100 - cash.severeLine}% of the credit lines are shut, bonds sell ${cash.severeHaircut}% lower, ${severeNote}.`, mult: cash.severeMult, miss: cash.severeMiss, linePct: cash.severeLine, haircut: cash.severeHaircut, draw: severeDraws },
      ];
      const buckets = (fl: readonly Flow[]): { days: { in: Cents; out: Cents }; weeks: { in: Cents; out: Cents }; year: { in: Cents; out: Cents } } => {
        const out = { days: { in: 0, out: 0 }, weeks: { in: 0, out: 0 }, year: { in: 0, out: 0 } };
        for (const f of fl) { const k = daysBetween(day, f.day) <= 7 ? "days" : daysBetween(day, f.day) <= 30 ? "weeks" : "year"; out[k][f.kind === "loan" || f.kind === "bond" ? "in" : "out"] += f.amount; }
        return out;
      };
      let baseBuckets: ReturnType<typeof buckets> | null = null;
      for (const sc of SC) {
        const inflow: Flow[] = [...flows.loans.map((f) => ({ ...f, amount: Math.round(f.amount * (1 - sc.miss / 100)) })), ...flows.bonds];
        const outflows: Flow[] = [...flows.transfers, ...flows.borrows, ...flows.certs.map((f) => ({ ...f, amount: Math.round(f.amount * Math.min(100, cash.certAtMaturity * sc.mult) / 100) })), ...runoffByDay(flows.nmd, day, cash, sc.mult), ...draws(sc.draw), ...flows.owed];
        const all = [...inflow, ...outflows], bk = buckets(all);
        if (sc.name === "Base") baseBuckets = bk;
        const totalIn = add(inflow.map((f) => f.amount)), totalOut = add(outflows.map((f) => f.amount)), netNeed = Math.max(0, totalOut - totalIn);
        const sources = [
          { name: "Cash in the vault and drawers", amount: bal("1000") },
          { name: "Money at the Federal Reserve", amount: bal("1005") },
          { name: "Money at other banks", amount: bal("1008") },
          { name: `Bonds not pledged (after ${sc.haircut}% cut in a sale)`, amount: Math.round(saleBondValue * (1 - sc.haircut / 100)) },
          { name: `Credit lines (${sc.linePct}% can be used)`, amount: Math.round(lineTotal * (sc.linePct / 100)) },
        ];
        let left = netNeed;
        const used = sources.map((x) => { const u = Math.min(left, x.amount); left -= u; return { ...x, used: u }; });
        const totalSources = add(sources.map((x) => x.amount)), shortfall = Math.max(0, netNeed - totalSources);
        const out30 = bk.days.out + bk.weeks.out, in30 = bk.days.in + bk.weeks.in, net30 = Math.max(0, out30 - in30);
        scenarios.push({ name: sc.name, note: sc.note, buckets: bk, totalIn, totalOut, netNeed, sources: used, totalSources, coverage: netNeed > 0 ? totalSources / netNeed : 0, net30, shortfall });
      }
      const liq = bal("1000") + bal("1005") + bal("1008") + unpledgedValue, baseNet30 = (baseBuckets?.days.out ?? 0) + (baseBuckets?.weeks.out ?? 0) - (baseBuckets?.days.in ?? 0) - (baseBuckets?.weeks.in ?? 0);
      const savedContacts = await many<{ id: number; role: string; name: string; phone: string; sort: number }>(q, "select id, role, name, phone, sort from risk_contact order by sort, id");
      const contacts = [...DEFAULT_CONTACTS.map((d, i) => savedContacts.find((s) => s.role === d.role) ?? { id: i + 1, ...d }), ...savedContacts.filter((s) => !DEFAULT_CONTACTS.some((d) => d.role === s.role))].sort((a, b) => a.sort - b.sort || a.id - b.id);
      const upcoming = [...flows.owed, ...flows.loans, ...flows.bonds, ...flows.borrows, ...flows.transfers, ...flows.certs.map((f) => ({ ...f, amount: Math.round((f.amount * cash.certAtMaturity) / 100) })), ...flows.base].sort((x, y) => (x.day < y.day ? -1 : x.day > y.day ? 1 : 0)).slice(0, 30);
      const insRule = ruleOn(rules, "insured-limit", b.cfg.kind, day);
      const out = {
        day, assumptions: cashMeta, limits: lim, uninsured: { total: uninsuredSum, limit: insLimit, customers: depos.filter((d) => d.uninsured > 0).length }, insuredRule: insRule ? { cite: insRule.cite, url: insRule.url } : null,
        customers: depos.slice(0, 10).map((d) => ({ id: d.id, name: d.name, kind: d.kind, amount: d.amount, insured: d.insured, uninsured: d.uninsured, share: s.deposits > 0 ? (d.amount / s.deposits) * 100 : 0 })),
        scenarios, upcoming,
        ratios: { liquid: liq, totalAssets: s.assets, liquidPct: s.assets > 0 ? (liq / s.assets) * 100 : 0, deposits: s.deposits, loans: s.loans, loanToDeposit: s.deposits > 0 ? (s.loans / s.deposits) * 100 : 0, uninsuredPct: s.deposits > 0 ? (uninsuredSum / s.deposits) * 100 : 0, uninsuredStatus: against(s.deposits > 0 ? (uninsuredSum / s.deposits) * 100 : 0, lim.uninsured, "max"), coverage30: baseNet30 > 0 ? liq / baseNet30 : 0 },
        contacts, steps: STEPS, pretend: "The Federal Home Loan Bank is pretend. No message goes to it.",
      };
      await t.hide(b, w, [out.customers, (x) => [x.id], "name amount insured uninsured share"], [out.upcoming, (x) => x.what.match(/[A-Z]{1,3}-\d+/g) ?? [], "amount"]);
      return out;
    });
    t.read("rates-what-if", SEES, async (b, w) => {
      const q = b.pool, day = await t.today(b), curve = await dbCurve(q), trial_ = await trial(q), assume = await latest(q, "rate", RATE_DEFAULTS as RateAssumptions), lim = await latest(q, "limits", LIMITS);
      const items: RateItem[] = [];
      for (const l of await many<{ id: string; purpose: string; terms: LoanTerms; state: LoanState; weights: number[] }>(q, "select l.id, l.purpose, l.terms, l.state || jsonb_build_object('owed', l.owed) state, l.weights from loan l where l.status = 'active'")) {
        const own = split(l.state.principal, l.weights)[0]!; if (own > 0) items.push({ kind: "loan", balance: own, rate: l.state.rate, matures: maturity(l.terms), name: l.id, group: l.purpose });
      }
      // A line that follows a public rate gets the new rate on the first of next month, so it counts as ending then.
      const floats = new Set((await many<{ id: string }>(q, "select id from credit_line where idx is not null")).map((r) => r.id));
      for (const x of await credits(q)) if (isLine(x) && x.state!.principal > 0) items.push({ kind: "loan", balance: x.state!.principal, rate: x.state!.rate, matures: floats.has(x.id) ? addMonths(day, 1, 1) : x.terms.ends, name: x.id, group: x.purpose });
      for (const br of await many<{ id: string; purpose: string; rate: string; matures: Day; principal: Cents }>(q, "select id, purpose, rate, matures, (part->>'principal')::bigint principal from bought where status = 'active' and part is not null order by id")) {
        if (br.principal > 0) items.push({ kind: "loan", balance: br.principal, rate: br.rate, matures: br.matures, name: br.id, group: br.purpose });
      }
      for (const x of await many<BondRow>(q, "select * from bond where amount > 0 order by id")) items.push({ kind: "bond", balance: x.amount, rate: x.rate, matures: x.matures, name: x.id, group: x.issuer });
      for (const d of await many<{ id: string; rate: string; matures: Day; amount: Cents }>(q, "select d.id, coalesce(d.rate, 0)::text rate, d.matures, -a.balance::bigint amount from deposit d join acct a on a.id = d.id join product p on p.id = d.product where d.status = 'open' and p.type = 'certificate' and d.matures is not null order by d.matures")) items.push({ kind: "certificate", balance: d.amount, rate: d.rate, matures: d.matures, name: d.id, group: "Certificate" });
      for (const p of await many<{ id: string; name: string; type: string; rate: string; amount: Cents }>(q, "select p.id, p.name, p.type, coalesce((select r.rate from product_rate r where r.product = p.id and r.from_day <= $1 order by r.from_day desc limit 1), 0)::text rate, sum(-a.balance)::bigint amount from deposit d join acct a on a.id = d.id join product p on p.id = d.product where d.status = 'open' and p.type <> 'certificate' group by p.id, p.name, p.type order by p.type, p.id", [day])) items.push({ kind: p.type === "checking" ? "checking" : "savings", balance: p.amount, rate: p.rate, name: p.id, group: p.name });
      for (const x of await many<BorrowRow>(q, "select * from borrow where closed is null and drawn > 0 order by id")) items.push({ kind: "borrow", balance: x.drawn, rate: x.rate, matures: x.matures ?? addMonths(x.opened, 12), name: x.id, group: x.lender });
      const fed = Math.max(0, trial_.get(GL.fed) ?? 0), cash = Math.max(0, trial_.get(GL.cash) ?? 0);
      if (fed > 0) items.push({ kind: "fed", balance: fed, rate: "0", name: "Money at the Federal Reserve", group: "Federal Reserve" });
      if (cash > 0) items.push({ kind: "cash", balance: cash, rate: "0", name: "Cash in the vault and drawers", group: "Vault" });
      const run = rateTests({ day, curve, assumptions: assume.value, items });
      const base12 = run(0, "once", 12), base24 = run(0, "once", 24);
      const rows = [-4, -3, -2, -1, 1, 2, 3, 4].map((shock) => {
        const r12 = run(shock, "once", 12), r24 = run(shock, "once", 24), s12 = run(shock, "slow", 12), s24 = run(shock, "slow", 24);
        const fall = (delta: Cents, base: Cents): number => (base > 0 ? Math.max(0, -delta) / base * 100 : delta < 0 ? 100 : 0);
        const f12 = fall(r12.incomeDelta, base12.incomeBase), f24 = fall(r24.incomeDelta, base24.incomeBase), fe = r12.eveDeltaPct;
        return { shock, once12: r12.incomeDelta, once24: r24.incomeDelta, slow12: s12.incomeDelta, slow24: s24.incomeDelta, evePct: fe, status: { nii12: against(f12, lim.value.nii12, "max"), nii24: against(f24, lim.value.nii24, "max"), eve: against(fe, lim.value.eve, "max") } };
      });
      const nevRaw = run(NEV_TEST.shock, "once", 12), nev = b.cfg.kind === "cu" ? { ratio: nevRaw.nevRatio, baseRatio: nevRaw.baseNevRatio, sensitivity: nevRaw.nevSensitivity, classification: nevClass(nevRaw.nevRatio, nevRaw.nevSensitivity), shock: NEV_TEST.shock, limits: NEV_TEST, ratioStatus: against(nevRaw.nevRatio, lim.value.nevRatio, "min"), sensitivityStatus: against(nevRaw.nevSensitivity, lim.value.nevSensitivity, "max") } : null;
      const repricing = items.filter((x) => x.kind !== "fed" && x.kind !== "cash").map((x) => ({ kind: x.kind, name: x.name ?? "", group: x.group ?? "", balance: x.balance, rate: x.rate, matures: x.matures ?? null, when: x.matures ?? null })).sort((a, bb) => (a.matures === bb.matures ? 0 : a.matures === null ? 1 : bb.matures === null ? -1 : a.matures < bb.matures ? -1 : 1));
      const out = { day, curve, assumptions: assume, limits: lim, items: items.length, base: { income12: base12.incomeBase, income24: base24.incomeBase, eve: base12.eveBase }, rows, nev, repricing };
      await t.hide(b, w, [out.repricing, (x) => [x.name], "balance rate group"]);
      return out;
    });
    t.read("loss-money", SEES, async (b, w) => {
      const q = b.pool, day = await t.today(b), r = await ceclNow(q, b, day), method = (await one<{ value: string }>(q, "select value from setting where key = 'reserve.method'"))?.value ?? "simple";
      const papers = await many<{ id: string; quarter: string; day: Day; text: string; total: Cents; simple_total: Cents; reserve_now: Cents; made_by: string | null; signed: Day | null; signed_by: string | null }>(q, "select * from cecl_paper order by day desc, id desc limit 20");
      const out = { day, quarter: quarterOf(day), method, total: r.total, simple: r.simple, reserveNow: r.reserveNow, rows: r.rows, byGroup: r.byGroup, groups: r.groups.map((g) => ({ ...g, saved: r.saved.get(g.id) ?? null })), assume: r.assume, draw: r.draw, drawNote: drawNote(r.draw.value), papers };
      await t.hide(b, w, [out.rows, (x) => [x.loan], "principal years annualRate allowance"]);
      return out;
    });
    t.read("spread", SEES, async (b, w) => {
      const q = b.pool, day = await t.today(b), lim = await latest(q, "limits", LIMITS), data = await spreadCalc(q, b, day);
      const out = { day, ...data as { largestBorrowers: { root: string }[]; largestDepositors: { root: string }[] }, limits: lim };
      await t.hide(b, w, [out.largestBorrowers, (x) => [x.root], "name amount pct limitCents"], [out.largestDepositors, (x) => [x.root], "name amount share"]);
      return out;
    });
  },
  reports: {
    "bond-valuation": { title: "Bonds: cost and value", nobody: "Our own bonds. No customer is in it.", who: SEES, run: async (q, _bank, _from, to) => {
      const curve = await dbCurve(q), rows = await many<BondRow>(q, "select * from bond where amount > 0 order by id");
      return { title: "Bonds: cost and value", note: "The books hold a bond at face plus the premium or discount not yet counted (for a bond bought here), or at its cost. A change in market value is shown here and is not in the books. When a bond is sold, the gain or loss goes into the books.", heads: ["Bond", "Issuer", "What", "Kind", "Matures", "$Face", "$Cost", ">Price", "$Value", "$Change in value"], rows: rows.map((x) => { const price = priceOf(curve, x.rate, x.matures, to), v = bondText(x, price); return [x.id, x.issuer, x.what, x.book === "sale" ? "For sale" : "Hold to end", x.matures, x.amount, x.cost > 0 ? x.cost : x.amount, Number(price), v.value, v.gain]; }) };
    } },
    "concentration": { title: "Too much of one thing", who: SEES, run: async (q, bank, _from, to) => {
      const d = await spreadCalc(q, bank, to) as unknown as { purposes: { name: string; amount: Cents; share: number; status: string }[]; kinds: { name: string; amount: Cents; share: number; status: string }[]; industry: { name: string; amount: Cents; share: number; status: string }[]; places: { name: string; amount: Cents; share: number; status: string }[]; cre: { applicable: boolean; construction: Cents; creTotal: Cents; constructionPct: number; crePct: number; constructionLimit: number; totalLimit: number; constructionStatus: string | null; totalStatus: string | null }; largestBorrowers: { name: string; amount: Cents; pct: number; limitPct: number; status: string }[]; largestDepositors: { name: string; amount: Cents; share: number; limit: number; status: string }[] };
      const word = (s: string | null): string => (s === "fail" ? "Over" : s === "watch" ? "Look" : s === "pass" ? "OK" : s === "none" ? "No limit" : "Not for this kind");
      const rows: (string | number)[][] = [], of: string[][] = [];
      for (const x of d.purposes) rows.push(["By purpose", x.name, x.amount, `${x.share.toFixed(1)}%`, word(x.status)]);
      for (const x of d.kinds) rows.push(["By kind of borrower", x.name, x.amount, `${x.share.toFixed(1)}%`, word(x.status)]);
      for (const x of d.industry) rows.push(["By kind of business (NAICS)", x.name, x.amount, `${x.share.toFixed(1)}% of business loans`, word(x.status)]);
      for (const x of d.places) rows.push(["By place", x.name, x.amount, `${x.share.toFixed(1)}%`, word(x.status)]);
      rows.push(["Building and land loans", "Against owners' money", d.cre.construction, `${d.cre.constructionPct.toFixed(1)}%`, word(d.cre.constructionStatus)]);
      rows.push(["All CRE loans", "Against owners' money", d.cre.creTotal, `${d.cre.crePct.toFixed(1)}%`, word(d.cre.totalStatus)]);
      for (const x of d.largestBorrowers) of[rows.length] = [(x as unknown as { root: string }).root], rows.push(["Largest borrower (with linked)", x.name, x.amount, `${x.pct.toFixed(1)}%`, word(x.status)]);
      for (const x of d.largestDepositors) of[rows.length] = [(x as unknown as { root: string }).root], rows.push(["Largest depositor", x.name, x.amount, `${x.share.toFixed(1)}%`, word(x.status)]);
      return { own: { of, blank: "1 2 3" }, title: "Too much of one thing", note: "Colours come from the board limits. The 2006 interagency guidance calls building and land development loans at 100% of total risk-based capital, and all commercial real estate loans at 300% of total capital with 50% growth in 36 months, a concentration. It counts building and land loans, multifamily loans, and nonfarm nonresidential loans paid from rental income. It does not count owner-occupied or farm loans. Our data does not go back 36 months. Source: 71 FR 74580 (Dec. 12, 2006), FDIC FIL-104-2006.", heads: ["What", "Name", "$Amount", "Share", "Limit test"], rows };
    } },
  },
  night: async (c, n) => {
    const next = addDays(c.day, 1), rows = await many<{ id: string; drawn: Cents; rate: string; accrued: string; matures: Day | null }>(c.q, "select id, drawn, rate, accrued, matures from borrow where closed is null and drawn > 0 order by id for update");
    let total = 0;
    const ids: string[] = [], acc: string[] = [], accruedNow = new Map<string, Cents>();
    for (const r of rows) { const i = toCents(nightInterest(r.drawn, r.rate)), a = toCents(dec(r.accrued).plus(i)); accruedNow.set(r.id, a); if (i > 0) { total += i; ids.push(r.id); acc.push(dec(r.accrued).plus(i).toString()); } }
    if (total > 0) {
      await post(c, { kind: "borrow-interest", memo: "One night of interest on borrowed money" }, [[GL.coBorrowed, total], [GL.borrowedInterest, -total]]);
      await c.q.query("update borrow set accrued = x.a from unnest($1::text[], $2::numeric[]) x(id, a) where borrow.id = x.id", [ids, acc]);
    }
    // A borrowing on its end date is paid back from the Fed account. If the money is not there, it is late and stays open.
    let fed = await balance(c.q, GL.fed);
    for (const r of rows) {
      if (!r.matures || r.matures > next) continue;
      const owed = r.drawn + (accruedNow.get(r.id) ?? toCents(dec(r.accrued)));
      if (fed >= owed) {
        await post(c, { kind: "borrow-pay", memo: `Paid back ${usd(r.drawn)} of ${r.id} and its interest on its end date` }, [[r.id, r.drawn], [GL.borrowedInterest, owed - r.drawn], [GL.fed, -owed]]);
        await c.q.query("update borrow set drawn = 0, accrued = 0, closed = $2 where id = $1", [r.id, next]);
        await c.q.query("update bond set pledged = null where pledged = $1", [r.id]);
        fed -= owed;
      } else {
        await addTask(c, { area: "risk", text: `Borrowing ${r.id} is late: it ended on ${r.matures} and the Federal Reserve account is short. Pay it back or add money at the Fed.`, due: r.matures, who: "manager", page: "bonds", about: r.id });
      }
    }
    // A pledged bond that ended leaves its borrowing short. Make a task and show the missing amount.
    const ended = await many<{ id: string; pledged: string; matures: Day }>(c.q, "select id, pledged, matures from bond where amount <= 0 and pledged is not null and matures <= $1", [next]);
    if (ended.length) {
      const curve = await dbCurve(c.q);
      for (const b of ended) {
        if (b.pledged === "public") {
          const cover = await publicCover(c.q, c.bank, next);
          if (cover && cover.safeBonds < cover.need) await addTask(c, { area: "risk", text: `Government money is short safe bonds: bond ${b.id} ended. Pledge another US government bond. Short ${usd(cover.need - cover.safeBonds)}.`, due: next, who: "manager", page: "bonds", about: "public-cover" });
        } else {
          const br = await one<BorrowRow>(c.q, "select * from borrow where id = $1 and closed is null", [b.pledged]);
          if (br) { const d = await borrowDetails(c.q, br, curve, next) as { missing: Cents }; await addTask(c, { area: "risk", text: `Borrowing ${br.id} lost collateral: bond ${b.id} ended. It is short ${usd(d.missing)}. Pledge new collateral or pay it back.`, due: next, who: "manager", page: "bonds", about: br.id }); }
        }
      }
    }
    // A bond's premium or discount is spread in equal parts by day to its end date.
    const books = await many<BondBook & { gl: string; amount: Cents }>(c.q, "select bb.*, b.gl, b.amount from bond_book bb join bond b on b.id = bb.bond where bb.unamortized <> 0 and (b.amount > 0 or b.matures <= $1)", [next]);
    if (books.length) {
      const move = new Map<string, Cents>(), upd: { bond: string; left: Cents }[] = [];
      for (const b of books) {
        const days = daysBetween(b.bought, b.matures);
        const target = b.matures <= next || days <= 0 ? 0 : toCents(dec(b.premium).times(days - Math.max(0, Math.min(days, daysBetween(b.bought, next)))).div(days));
        const delta = target - b.unamortized;
        if (delta === 0) continue;
        const income = b.gl === GL.safeBonds ? GL.inSafe : GL.inLocal;
        move.set(GL.bondPremium, (move.get(GL.bondPremium) ?? 0) + delta);
        move.set(income, (move.get(income) ?? 0) - delta);
        upd.push({ bond: b.bond, left: target });
      }
      if (upd.length && [...move.values()].some((v) => v !== 0)) {
        await post(c, { kind: "bonds", memo: "Bond premium or discount counted into interest for the day" }, [...move]);
        await c.q.query("update bond_book set unamortized = x.l from unnest($1::text[], $2::bigint[]) x(id, l) where bond_book.bond = x.id", [upd.map((x) => x.bond), upd.map((x) => x.left)]);
      }
    }
    if (n.monthEnd) {
      const curve = await dbCurve(c.q);
      for (const b of await many<BondRow>(c.q, "select * from bond where amount > 0 order by id")) {
        const price = priceOf(curve, b.rate, b.matures, c.day), value = bondValue(b.amount, price), gain = value - (b.cost > 0 ? b.cost : b.amount), y = curveYield(curve, Math.max(0, daysBetween(c.day, b.matures) / 365));
        await c.q.query("update bond set price = $2, value = $3, valued = $4 where id = $1", [b.id, price, value, c.day]);
        await c.q.query("insert into bond_price (bond, day, price, value, yield, gain) values ($1,$2,$3,$4,$5,$6) on conflict (bond, day) do update set price = excluded.price, value = excluded.value, yield = excluded.yield, gain = excluded.gain", [b.id, c.day, price, value, y, gain]);
      }
      const m = Number(c.day.slice(5, 7));
      if ([3, 6, 9, 12].includes(m)) await addTask(c, { area: "risk", text: "Write the quarterly paper on money for bad loans", due: addDays(c.day, 30), who: "manager", page: "loss-money", about: quarterOf(c.day) });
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
    const prem = (await one<{ n: Cents }>(q, "select coalesce(sum(unamortized), 0)::bigint n from bond_book"))!.n, glPrem = t.get(GL.bondPremium) ?? 0;
    if (glPrem !== prem) bad.push(`Bond premium and discount: the books say ${glPrem}, but the bonds say ${prem}.`);
    for (const b of await many<{ id: string; pledged: string }>(q, "select b.id, b.pledged from bond b where b.amount <= 0 and b.pledged is not null and b.pledged <> 'public' and exists (select 1 from borrow x where x.id = b.pledged and x.closed is null) and not exists (select 1 from task t where t.area = 'risk' and t.about = b.pledged and t.done is null and t.text like '%collateral%')")) bad.push(`Bond ${b.id} protects ${b.pledged} but ended, and the borrowing has no open task about the missing collateral.`);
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
          const line = await one<{ id: string }>(q, "select id from risk_line where active order by id limit 1"), bond = await one<{ id: string }>(q, "select id from bond where amount > 0 and pledged is null order by (gl = '1110') desc, amount desc limit 1");
          if (line && bond) await k.act("demo-manager", "borrow.take", { line: line.id, amount: 1_000_000, bonds: [bond.id], matures: addMonths(day, 12) }, false);
        }
      }
      // Government deposits grow, so the bank buys safe bonds before the law's cover is too small.
      const cover = isBusinessDay(day) ? await publicCover(q, b, day) : null;
      if (cover && cover.need > 0 && cover.safeBonds - cover.need < 200_000_000 && await balance(q, GL.fed) > 320_000_000) await k.act("demo-manager", "bond.buy", { issuer: "US Treasury", what: "Treasury note (practice)", safe: true, amount: 200_000_000, rate: "4", matures: `${yearOf(day) + 3}-06-30`, book: "hold" }, false);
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
