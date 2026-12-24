import { totals, YEAR } from "./model.ts";
import type { Institution, Kind } from "./model.ts";

export type Law = "today" | "bill";
export interface Check { name: string; plain: string; now: string; limit: string; status: "pass" | "watch" | "fail"; cite: string; url: string }

const FULL_MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const m = (c: number): string => `$${(c / 1e8).toFixed(2)} million`;
const p = (x: number, d = 1): string => `${(x * 100).toFixed(d)}%`;
const ecfr = (s: string): string => `https://www.ecfr.gov/current/title-12/section-${s}`;
const crs = (s: string): string => `https://colorado.public.law/statutes/crs_${s}`;
const BILL = "https://fiddle-bugle-p89k.squarespace.com/s/2023-03-01-DRAFT-BILL-AUTHORIZ-COLO-LOCAL-PUBLIC-BANKSv-150.pdf";

/** One custodian, same state: $250,000 for checking and $250,000 for savings (12 CFR 330.15). */
export const INSURED_CITY = 50_000_000;

/** The month where the pledged bonds cover the city's money by the smallest margin. */
export function worstCover(i: Institution): { month: number; need: number; have: number } {
  let worst = { month: 0, need: 0, have: Infinity };
  for (let k = 0; k < 12; k++) {
    const t = totals(i, k), need = Math.round(Math.max(0, t.deposits - INSURED_CITY) * 1.02), have = t.safe + t.muni;
    if (have - need < worst.have - worst.need) worst = { month: k, need, have };
  }
  return worst;
}

export function biggestLoan(i: Institution): { who: string; cents: number } {
  const by = new Map<string, number>();
  for (const l of i.loans) by.set(l.borrower, (by.get(l.borrower) ?? 0) + (l.balances[11] as number));
  const [who, cents] = [...by].sort((a, b) => b[1] - a[1])[0] ?? ["", 0];
  return { who, cents };
}

export function checks(i: Institution, law: Law): Check[] {
  const t = totals(i), big = biggestLoan(i), out: Check[] = [], strength = t.ownersMoney / t.assets;
  const borrower = (share: number, cite: string, url: string): Check => {
    const cap = t.ownersMoney * share;
    return { name: "Not too much to one borrower", plain: "If one borrower fails, it must not sink the lender.", now: `${m(big.cents)} to ${big.who}`, limit: `${m(cap)}, which is ${p(share, 0)} of the owners' money`, status: big.cents > cap ? "fail" : big.cents > cap * 0.9 ? "watch" : "pass", cite, url };
  };
  if (i.cfg.kind === "city") {
    out.push({ name: "May a city own a bank?", plain: "The state constitution says that a city may not own part of a company. We found no court case that says if this stops a city bank.", now: "This mock-up pretends that it is allowed", limit: "Not settled", status: "watch", cite: "Colorado Constitution, Article XI, section 2, and Attorney General Opinion 26-001", url: "https://coag.gov/app/uploads/2026/04/AG-Formal-Opinion-No-26-001.pdf" });
    if (law === "today") {
      const w = worstCover(i);
      out.push({ name: "Federal insurance", plain: "A bank must have federal deposit insurance before it can hold a city's money.", now: "This mock-up pretends that the bank has it", limit: "Required", status: "watch", cite: "Colorado law 11-10.5-106(2)(a)", url: crs("11-10.5-106") });
      out.push({ name: "Safe bonds to protect city money", plain: "The bank sets aside safe bonds. If the bank fails, they pay the city back.", now: `${m(w.have)} set aside in ${FULL_MONTHS[w.month]}, the tightest month`, limit: `More than ${m(w.need)}, which is 102% of the money above the insurance`, status: w.have <= w.need ? "fail" : w.have < w.need * 1.02 ? "watch" : "pass", cite: "Colorado law 11-10.5-107(5)", url: crs("11-10.5-107") });
      out.push({ name: "Owners' money in a new bank", plain: "Owners' money takes the first loss. New banks need more of it.", now: `${p(strength)} of what it owns`, limit: "At least 8% for the first three years", status: strength < 0.08 ? "fail" : "pass", cite: "FDIC policy on new banks, 63 FR 44752", url: "https://archive.fdic.gov/view/fdic/5200/fdic_5200_DS1.pdf" });
    } else {
      out.push({ name: "Federal insurance", plain: "The draft bill says that the bank does not need it.", now: "None", limit: "Not required", status: "watch", cite: "2023 draft bill, 11-92-103(d)", url: BILL });
      out.push({ name: "Protection for city money", plain: "The city promises its own property or its taxes in place of safe bonds. So the city protects itself.", now: "The bank does not have to set bonds aside", limit: "A promise from the city is enough", status: "watch", cite: "2023 draft bill, charter application", url: BILL });
      out.push({ name: "Starting money", plain: "The bank needs enough of the owner's money for the loans it plans in year one.", now: `${m(t.ownersMoney)} for ${m(t.loans)} of loans`, limit: "At least 10% of the first year's loans", status: t.ownersMoney < t.loans * 0.1 ? "fail" : "pass", cite: "2023 draft bill, charter application", url: BILL });
    }
    if (law === "today") out.push(borrower(0.15, "Colorado bank rule CB101.64, which uses 12 CFR 32.3", ecfr("32.3")));
  }
  if (i.cfg.kind === "bank" || i.cfg.kind === "npo") {
    const homes = i.loans.filter((l) => l.type === "Home" && l.start >= 0).length;
    out.push({ name: "Owners' money", plain: "This is the simple test that a small bank can choose.", now: `${p(strength)} of what it owns`, limit: "More than 8%", status: strength <= 0.08 ? "fail" : strength < 0.085 ? "watch" : "pass", cite: "12 CFR 324.12", url: ecfr("324.12") });
    out.push(borrower(0.15, "Colorado bank rule CB101.64, which uses 12 CFR 32.3", ecfr("32.3")));
    out.push({ name: "Home loan reporting", plain: "A bank that makes many home loans must report each one to the government.", now: `${homes} home loans made in ${YEAR}`, limit: "Report if 25 or more in each of two years", status: homes >= 25 ? "watch" : "pass", cite: "12 CFR 1003.2(g)", url: ecfr("1003.2") });
  }
  if (i.cfg.kind === "npo") {
    const owed = i.loans.filter((l) => l.borrower === i.cfg.owner).reduce((s, l) => s + (l.balances[11] as number), 0), cap = t.ownersMoney * 0.1;
    out.push({ name: "Loans to its own owner", plain: "The nonprofit must not use the bank as its own wallet.", now: `${m(owed)} lent to the ${i.cfg.owner}`, limit: `${m(cap)}, which is 10% of the owners' money`, status: owed > cap ? "fail" : owed > cap * 0.9 ? "watch" : "pass", cite: "12 CFR 223.11", url: ecfr("223.11") });
    out.push({ name: "Permission to own a bank", plain: "A nonprofit that owns a bank needs a yes from the Federal Reserve first.", now: "This mock-up pretends that the Federal Reserve said yes", limit: "Required", status: "watch", cite: "12 CFR 225.11", url: ecfr("225.11") });
  }
  if (i.cfg.kind === "cu") {
    const top = Math.max(...i.loans.map((l) => l.rate)), part = Math.max(...i.loans.filter((l) => l.shares).map((l) => l.balances[11] as number));
    out.push({ name: "Net worth", plain: "Net worth is the members' own money. It takes the first loss.", now: `${p(strength)} of what it owns`, limit: "At least 7% to be “well capitalized”", status: strength < 0.06 ? "fail" : strength < 0.07 ? "watch" : "pass", cite: "12 CFR 702.102", url: ecfr("702.102") });
    out.push({ name: "Highest loan rate", plain: "The law caps the interest that a federal credit union can charge.", now: `${p(top, 2)} is the highest rate`, limit: "18% until September 10, 2027", status: top > 0.18 ? "fail" : "pass", cite: "12 CFR 701.21(c)(7)", url: ecfr("701.21") });
    out.push({ name: "Shared loans to one borrower", plain: "This limits the credit union's part of loans that it shares with other lenders.", now: `${m(part)} to one borrower`, limit: `${m(t.ownersMoney * 0.15)}, which is 15% of net worth`, status: part > t.ownersMoney * 0.15 ? "fail" : "pass", cite: "12 CFR 701.22", url: ecfr("701.22") });
    out.push({ name: "No city money", plain: "Colorado cities must use banks or savings and loans. A bill to change this failed in 2022.", now: "City accounts are switched off", limit: "Not allowed in Colorado today", status: "pass", cite: "Colorado law 24-75-603", url: crs("24-75-603") });
  }
  return out;
}

export interface Report { name: string; what: string; to: string; when: string; state: string }
const DRAFT = "Draft is ready to check";
const BANK_REPORTS: Report[] = [
  { name: "Call Report", what: "The bank's books, in the government's format", to: "Federal and state bank regulators", when: "Within 30 days of each quarter's end", state: DRAFT },
  { name: "Large cash report", what: "Each person who uses more than $10,000 in cash in one day", to: "FinCEN, part of the US Treasury", when: "Within 15 days", state: "Not in this mock-up yet" },
  { name: "Interest tax forms (1099-INT)", what: "Interest of $10 or more", to: "Customers and the IRS", when: "Each year", state: "Not in this mock-up yet" },
];
export const REPORTS: Record<Kind, Report[]> = {
  city: [
    { name: "Call Report", what: "The bank's books, in the government's format", to: "Federal and state bank regulators", when: "Within 30 days of each quarter's end", state: DRAFT },
    { name: "Public money report", what: "City deposits and the bonds that protect them", to: "Colorado Division of Banking", when: "By the 10th of each month", state: "Not in this mock-up yet" },
    { name: "Report to the city", what: "Loans made, results and the yearly audit", to: "City council and the public", when: "Each year", state: "Not in this mock-up yet" },
  ],
  bank: BANK_REPORTS,
  npo: [...BANK_REPORTS, { name: "Owner's report (FR Y-9SP)", what: "The nonprofit owner's own books", to: "Federal Reserve", when: "Twice a year", state: "Not in this mock-up yet" }],
  cu: [
    { name: "5300 Call Report", what: "The credit union's books, in NCUA's format", to: "National Credit Union Administration", when: "Each quarter", state: DRAFT },
    { name: "Large cash report", what: "Each person who uses more than $10,000 in cash in one day", to: "FinCEN, part of the US Treasury", when: "Within 15 days", state: "Not in this mock-up yet" },
    { name: "Interest tax forms (1099-INT)", what: "Interest of $10 or more", to: "Members and the IRS", when: "Each year", state: "Not in this mock-up yet" },
  ],
};
export const REPORT_NOTE = "This is a small sample. The real form has many more lines.";
