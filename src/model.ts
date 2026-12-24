// Makes the made-up institutions. Same seed, same numbers, every time.
// All money is in whole cents.

export type Kind = "bank" | "cu" | "npo" | "city";

export interface Config {
  kind: Kind;
  name: string;
  short: string;
  what: string;
  owner?: string; // the company or nonprofit that owns all of it
  seed: number;
  people: { one: string; many: string };
  accountCount: number;
  capital: number; // dollars
  deposits: number;
  safeBonds: number;
  cityBonds: number;
  loans: number;
  depositRate: number;
  safeRate: number;
  cityBondRate: number;
  loanRate: number;
  feesYear: number;
  costYear: number;
  lossYear: number;
  allowance: number;
  staff: number;
}

export interface Share { who: string; cents: number }
export interface Loan {
  id: string; borrower: string; type: string; rate: number; months: number;
  start: number; // month index, -1 means before the year began
  opening: number; // our part, cents
  balances: number[]; // our part at each month end
  payments: number[]; interest: number[];
  shares?: Share[]; lead?: string; daysLate: number;
}
export interface Account {
  id: string; holder: string; type: string; opening: number;
  changes: number[]; interest: number[]; balance: number;
}
export interface Line { account: string; cents: number } // plus = debit, minus = credit
export interface Entry { id: string; month: number; what: string; lines: Line[] }
export interface Institution {
  cfg: Config; accounts: Account[]; loans: Loan[]; bonds: Bond[]; journal: Entry[];
}
export interface Bond { issuer: string; what: string; cents: number; rate: number }

export const YEAR = 2025;
export const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
export const CITY = "Vista Verde";

export const COA: Record<string, string> = {
  cash: "Cash", safe: "US government bonds", muni: "Local government bonds", loans: "Loans",
  allow: "Set aside for bad loans", deposits: "Deposits", capital: "Owners' money",
  incLoans: "Interest from loans", incSafe: "Interest from US bonds", incMuni: "Interest from local bonds",
  incFees: "Fees", expDep: "Interest paid on deposits", expStaff: "Staff", expTech: "Computer systems",
  expOther: "Other running costs", expLoss: "Cost of bad loans",
};
export const ASSETS = ["cash", "safe", "muni", "loans", "allow"];
export const INCOME = ["incLoans", "incSafe", "incMuni", "incFees"];
export const COSTS = ["expDep", "expStaff", "expTech", "expOther", "expLoss"];

export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const FIRST = ["Ada", "Ben", "Carla", "Dev", "Elena", "Farid", "Grace", "Hugo", "Imani", "Jonas", "Kira", "Leo", "Mina", "Noel", "Opal", "Pablo", "Quinn", "Rosa", "Sam", "Tess", "Uma", "Victor", "Wren", "Yusuf", "Zoe"];
const LAST = ["Abernethy", "Bolanos", "Castellan", "Dunmore", "Eastwick", "Farrow", "Greenlee", "Hathorne", "Iverley", "Jessup", "Kowalke", "Lindqvist", "Marchetti", "Norcross", "Okonjo", "Pellworth", "Quintero", "Rademaker", "Silvanus", "Tremblay", "Underhay", "Vasquell", "Wetherly", "Yarrow", "Zelinka"];
const BIZ1 = ["Alder", "Bluestem", "Cottonwood", "Dry Creek", "Elk Run", "Foothill", "Granite", "High Mesa", "Juniper", "Larkspur", "Magpie", "North Fork", "Prairie", "Red Clay", "Sagebrush", "Tumbleweed"];
const BIZ2 = ["Bakery", "Auto Repair", "Dental", "Hardware", "Farm Supply", "Brewing", "Plumbing", "Books", "Child Care", "Roofing", "Print Shop", "Grocery", "Welding", "Cafe"];

export const PARTNERS: Record<Kind, string> = {
  city: "Vista Verde Public Bank", bank: "Alder County Community Bank", cu: "Vista Verde Neighbors Credit Union", npo: "Larkspur Community Bank",
};
/** The order of lenders on a shared loan. Each lender keeps its color. */
export const LENDERS: Kind[] = ["bank", "npo", "cu", "city"];

const usd = (d: number): number => Math.round(d * 100);

export const SHARED = [
  { id: "S-001", borrower: "Riverbend Affordable Homes", type: "Housing", rate: 0.053, months: 300, lead: "npo" as Kind, bank: 1_900_000, npo: 2_600_000, cu: 400_000, city: 1_000_000 },
  { id: "S-002", borrower: "Blue Spruce Business Center", type: "Small business", rate: 0.061, months: 180, lead: "bank" as Kind, bank: 900_000, npo: 1_200_000, cu: 300_000, city: 0 },
  { id: "S-003", borrower: "Alder Solar Cooperative", type: "Clean energy", rate: 0.056, months: 240, lead: "cu" as Kind, bank: 700_000, npo: 1_500_000, cu: 300_000, city: 0 },
];

const CITY_FUNDS: [string, string, number][] = [
  ["General Fund", "Daily city costs", 0.30], ["Water Fund", "Water service", 0.20], ["Sewer Fund", "Sewer service", 0.13],
  ["Street Fund", "Roads and signals", 0.12], ["Parks Fund", "Parks and trails", 0.07], ["Building Projects Fund", "New city buildings", 0.09],
  ["Library Fund", "Library", 0.03], ["Housing Fund", "Affordable housing", 0.06],
];

/** Splits a total into n parts that add up exactly. */
export function split(total: number, weights: number[]): number[] {
  const sum = weights.reduce((a, b) => a + b, 0);
  const out = weights.map((w) => Math.floor((total * w) / sum));
  out[0] = (out[0] ?? 0) + total - out.reduce((a, b) => a + b, 0);
  return out;
}

function amortize(loan: Loan): void {
  const r = loan.rate / 12;
  const pay = Math.round((loan.opening * r) / (1 - (1 + r) ** -loan.months));
  // A late borrower paid nothing in the last months of the year.
  const stopped = loan.daysLate >= 90 ? 9 : loan.daysLate >= 30 ? 10 : 12;
  let bal = loan.opening;
  for (let m = 0; m < 12; m++) {
    if (m <= loan.start) {
      loan.balances.push(m === loan.start ? loan.opening : 0);
      loan.payments.push(0); loan.interest.push(0);
      continue;
    }
    if (m >= stopped) { loan.balances.push(bal); loan.payments.push(0); loan.interest.push(0); continue; }
    const interest = Math.round(bal * r);
    const principal = Math.min(bal, pay - interest);
    bal -= principal;
    loan.balances.push(bal); loan.payments.push(principal); loan.interest.push(interest);
  }
}

export function build(cfg: Config): Institution {
  const rand = rng(cfg.seed), isBank = cfg.kind === "bank" || cfg.kind === "npo";
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)] as T;

  // Loans
  const loans: Loan[] = [];
  const add = (l: Omit<Loan, "balances" | "payments" | "interest">): void => {
    const loan: Loan = { ...l, balances: [], payments: [], interest: [] };
    amortize(loan); loans.push(loan);
  };
  let left = usd(cfg.loans);
  for (const s of SHARED) {
    const mine = usd(s[cfg.kind]);
    if (mine === 0) continue;
    left -= mine;
    add({
      id: s.id, borrower: s.borrower, type: s.type, rate: s.rate, months: s.months, start: -1, opening: mine, lead: PARTNERS[s.lead], daysLate: 0,
      shares: LENDERS.filter((k) => s[k] > 0).map((k) => ({ who: PARTNERS[k], cents: usd(s[k]) })),
    });
  }
  const types: readonly (readonly [string, number])[] = cfg.kind === "city" ? [["Small business", 1], ["Housing", 1], ["Clean energy", 0.7]]
    : isBank ? [["Business", 1], ["Farm", 0.9], ["Home", 0.8], ["Building", 1.6]]
    : [["Car", 0.35], ["Home", 1.8], ["Personal", 0.08]];
  const count = cfg.kind === "city" ? 22 : cfg.kind === "bank" ? 540 : cfg.kind === "npo" ? 820 : 610;
  const picks = Array.from({ length: count }, () => pick(types));
  const sizes = split(left, picks.map((t) => t[1] * (0.3 + rand() * 1.4)));
  picks.forEach((t, i) => {
    const person = t[0] === "Car" || t[0] === "Home" || t[0] === "Personal";
    const months = t[0] === "Car" ? 60 : t[0] === "Personal" ? 36 : t[0] === "Home" ? 240 : 180;
    const roll = rand(), start = rand() < 0.14 ? Math.floor(rand() * 11) : -1;
    add({
      id: `L-${String(i + 1).padStart(4, "0")}`,
      borrower: person ? `${pick(FIRST)} ${pick(LAST)}` : `${pick(BIZ1)} ${pick(BIZ2)}`,
      type: t[0], rate: Math.round((cfg.loanRate + (rand() - 0.5) * 0.02) * 10000) / 10000, months, opening: sizes[i] as number,
      start,
      daysLate: start >= 0 ? 0 : roll > 0.988 ? 95 : roll > 0.965 ? 35 : 0,
    });
  });

  // Deposits
  const n = cfg.kind === "city" ? CITY_FUNDS.length : cfg.accountCount;
  const weights = Array.from({ length: n }, (_, i) => cfg.kind === "city" ? (CITY_FUNDS[i]?.[2] ?? 0.01) : Math.exp((rand() + rand() + rand()) * 2.2));
  const accounts: Account[] = split(usd(cfg.deposits), weights).map((opening, i) => {
    const biz = isBank && rand() < 0.22;
    const fund = CITY_FUNDS[i];
    return {
      id: `A-${String(i + 1).padStart(5, "0")}`, opening, changes: [], interest: [], balance: opening,
      holder: cfg.kind === "city" && fund ? `City of ${CITY}: ${fund[0]}` : biz ? `${pick(BIZ1)} ${pick(BIZ2)}` : `${pick(FIRST)} ${pick(LAST)}`,
      type: cfg.kind === "city" && fund ? fund[1] : cfg.kind === "cu" ? pick(["Share savings", "Share draft", "Share certificate"]) : pick(["Checking", "Savings", "Certificate"]),
    };
  });
  // City tax money comes in spring and goes out in autumn. Others just wander.
  const season = [0, 0, 0.01, 0.025, 0.015, 0.005, 0, -0.005, -0.01, -0.015, -0.015, -0.01];
  for (const a of accounts) {
    for (let m = 0; m < 12; m++) {
      const drift = cfg.kind === "city" ? (season[m] ?? 0) : (rand() - 0.49) * 0.05;
      const interest = Math.round((a.balance * cfg.depositRate) / 12);
      const change = Math.round(a.balance * drift);
      a.changes.push(change); a.interest.push(interest); a.balance += change + interest;
    }
  }

  // General obligation bonds: the issuer promises its taxes, so the one-borrower limit can treat them differently.
  const issuers: [string, string, number][] = [
    [`${CITY} School District`, "School building bonds", 0.24], [`City of ${CITY}`, "Street bonds", 0.22], ["Alder County", "Road bonds", 0.20],
    ["Quarry Creek Water District", "Pipe repair bonds", 0.18], ["Foothill Fire District", "Fire station bonds", 0.16],
  ];
  const bonds: Bond[] = cfg.cityBonds > 0 ? split(usd(cfg.cityBonds), issuers.map((b) => b[2])).map((cents, i) => ({ issuer: issuers[i]![0], what: issuers[i]![1], cents, rate: cfg.cityBondRate })) : [];

  // The books: every entry adds up to zero.
  const journal: Entry[] = [];
  const post = (month: number, what: string, lines: Line[]): void => {
    const used = lines.filter((l) => l.cents !== 0);
    if (used.length) journal.push({ id: `J-${String(journal.length + 1).padStart(4, "0")}`, month, what, lines: used });
  };
  const sum = (xs: number[]): number => xs.reduce((a, b) => a + b, 0);
  const openLoans = sum(loans.filter((l) => l.start < 0).map((l) => l.opening));
  const safe = usd(cfg.safeBonds), muni = usd(cfg.cityBonds), dep = usd(cfg.deposits), cap = usd(cfg.capital), allow = usd(cfg.allowance);
  post(-1, `Balances carried in from ${YEAR - 1}`, [
    { account: "safe", cents: safe }, { account: "muni", cents: muni }, { account: "loans", cents: openLoans }, { account: "allow", cents: -allow },
    { account: "cash", cents: dep + cap + allow - safe - muni - openLoans }, { account: "deposits", cents: -dep }, { account: "capital", cents: -cap },
  ]);
  // Twelve parts that add up to the year exactly.
  const part = (cents: number, m: number): number => Math.round((cents * (m + 1)) / 12) - Math.round((cents * m) / 12);
  for (let m = 0; m < 12; m++) {
    const lent = sum(loans.filter((l) => l.start === m).map((l) => l.opening));
    const princ = sum(loans.map((l) => l.payments[m] as number)), li = sum(loans.map((l) => l.interest[m] as number));
    const flow = sum(accounts.map((a) => a.changes[m] as number)), di = sum(accounts.map((a) => a.interest[m] as number));
    const si = part(Math.round(safe * cfg.safeRate), m), mi = part(Math.round(muni * cfg.cityBondRate), m);
    const fees = part(usd(cfg.feesYear), m), cost = part(usd(cfg.costYear), m), loss = part(usd(cfg.lossYear), m);
    const staff = Math.round(cost * 0.55), tech = Math.round(cost * 0.12);
    post(m, "New loans paid out", [{ account: "loans", cents: lent }, { account: "cash", cents: -lent }]);
    post(m, "Loan payments received", [{ account: "cash", cents: princ + li }, { account: "loans", cents: -princ }, { account: "incLoans", cents: -li }]);
    post(m, "Deposits in, less money taken out", [{ account: "cash", cents: flow }, { account: "deposits", cents: -flow }]);
    post(m, "Interest paid into deposit accounts", [{ account: "expDep", cents: di }, { account: "deposits", cents: -di }]);
    post(m, "Bond interest received", [{ account: "cash", cents: si + mi }, { account: "incSafe", cents: -si }, { account: "incMuni", cents: -mi }]);
    post(m, "Fees received", [{ account: "cash", cents: fees }, { account: "incFees", cents: -fees }]);
    post(m, "Running costs paid", [{ account: "expStaff", cents: staff }, { account: "expTech", cents: tech }, { account: "expOther", cents: cost - staff - tech }, { account: "cash", cents: -cost }]);
    post(m, "Money set aside for bad loans", [{ account: "expLoss", cents: loss }, { account: "allow", cents: -loss }]);
  }
  return { cfg, accounts, loans, bonds, journal };
}

/** Balance of one ledger account at a month end. Debits are plus. */
export function balance(i: Institution, account: string, month = 11): number {
  let t = 0;
  for (const e of i.journal) if (e.month <= month) for (const l of e.lines) if (l.account === account) t += l.cents;
  return t;
}

export interface Totals {
  assets: number; deposits: number; ownersMoney: number; loans: number; cash: number; safe: number; muni: number;
  income: number; costs: number; result: number; running: number; loss: number; depInterest: number; late: number;
}
export function totals(i: Institution, month = 11): Totals {
  const b = (a: string): number => balance(i, a, month);
  const income = -INCOME.reduce((t, a) => t + b(a), 0), costs = COSTS.reduce((t, a) => t + b(a), 0);
  return {
    assets: ASSETS.reduce((t, a) => t + b(a), 0), deposits: -b("deposits"), ownersMoney: -b("capital") + income - costs,
    loans: b("loans"), cash: b("cash"), safe: b("safe"), muni: b("muni"), income, costs, result: income - costs,
    running: b("expStaff") + b("expTech") + b("expOther"), loss: b("expLoss"), depInterest: b("expDep"),
    late: i.loans.filter((l) => l.daysLate >= 60).reduce((t, l) => t + (l.balances[month] as number), 0),
  };
}

/** The checks that must always pass. Empty list means the books match. */
export function audit(i: Institution): string[] {
  const bad: string[] = [];
  for (const e of i.journal) if (e.lines.reduce((t, l) => t + l.cents, 0) !== 0) bad.push(`Entry ${e.id} does not add up`);
  for (let m = 0; m < 12; m++) {
    const t = totals(i, m);
    if (t.assets !== t.deposits + t.ownersMoney) bad.push(`${MONTHS[m]}: the books do not balance`);
    if (i.loans.reduce((s, l) => s + (l.balances[m] as number), 0) !== t.loans) bad.push(`${MONTHS[m]}: loan list does not match the books`);
    if (t.cash < 0) bad.push(`${MONTHS[m]}: cash is below zero`);
  }
  if (i.accounts.reduce((s, a) => s + a.balance, 0) !== totals(i).deposits) bad.push("Account list does not match the books");
  return bad;
}
