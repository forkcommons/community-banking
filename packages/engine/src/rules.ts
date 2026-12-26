// Legal limits. Each number is a setting with dates, so a law can change without new code.
// We read each source on December 25, 2026. `from` is the first day that this program uses the number,
// not the day that the law began.
import { add } from "./money.ts";
import type { Cents } from "./money.ts";
import type { Day } from "./dates.ts";

export type Kind = "bank" | "cu" | "npo" | "city";
export const KINDS: readonly Kind[] = ["bank", "cu", "npo", "city"];
export const KIND_NAME: Record<Kind, string> = { bank: "Community bank", cu: "Credit union", npo: "Nonprofit-owned bank", city: "City bank (extra)" };

export interface Rule { id: string; kinds: Kind[]; name: string; plain: string; unit: "percent" | "cents" | "days" | "yes" | "calendar-days" | "months" | "years" | "number"; value: string; from: Day; to: Day | null; cite: string; url: string }
const cfr = (s: string): string => `https://www.ecfr.gov/current/title-12/section-${s}`;
const CRS38 = "https://leg.colorado.gov/sites/default/files/images/olls/crs2024-title-38.pdf", IRA_URL = "https://www.irs.gov/retirement-plans/plan-participant-employee/retirement-topics-ira-contribution-limits";
const START = "2026-01-01", BANKS: Kind[] = ["bank", "npo", "city"], ALL: Kind[] = [...KINDS];
const r = (id: string, kinds: Kind[], name: string, plain: string, unit: Rule["unit"], value: string, cite: string, url: string, from: Day = START, to: Day | null = null): Rule => ({ id, kinds, name, plain, unit, value, from, to, cite, url });

export const RULES: readonly Rule[] = [
  r("capital", ["bank", "npo"], "Owners' money", "This is the simple test that a small bank can choose. The owners' money must be more than this part of what the bank owns.", "percent", "8", "12 CFR 324.12", cfr("324.12")),
  r("capital", ["cu"], "Net worth", "Net worth is the members' own money. It takes the first loss.", "percent", "7", "12 CFR 702.102", cfr("702.102")),
  r("capital", ["city"], "Owners' money in a new bank", "New banks need more of the owner's money for the first three years.", "percent", "8", "FDIC policy on new banks, 63 FR 44752", "https://archive.fdic.gov/view/fdic/5200/fdic_5200_DS1.pdf"),
  r("one-borrower", BANKS, "Not too much to one borrower", "If one borrower fails, it must not sink the lender. This is a part of the owners' money.", "percent", "15", "Colorado bank rule CB101.64, which uses 12 CFR 32.3", cfr("32.3")),
  r("one-borrower", ["cu"], "Not too much to one member", "All loans to one member together. This is a part of the net worth.", "percent", "10", "12 CFR 701.21(c)(5)", cfr("701.21")),
  r("shared-borrower", ["cu"], "Shared loans to one borrower", "Our parts of loans that a partner lender runs. This is a part of the net worth.", "percent", "15", "12 CFR 701.22(b)(5)(iv)", cfr("701.22")),
  r("top-rate", ["cu"], "Highest loan rate", "The law caps the interest that a federal credit union can charge.", "percent", "18", "12 CFR 701.21(c)(7)", cfr("701.21"), START, "2027-09-10"),
  r("top-rate", ["cu"], "Highest loan rate", "The cap goes back to the lower number if the regulator does not act again.", "percent", "15", "12 CFR 701.21(c)(7)", cfr("701.21"), "2027-09-11"),
  r("owner-loans", ["npo"], "Loans to its own owner", "The nonprofit must not use the bank as its own wallet. This is a part of the owners' money.", "percent", "10", "12 CFR 223.11", cfr("223.11")),
  r("public-cover", BANKS, "Safe bonds to protect public money", "Government deposits above the insured amount need this much in safe bonds.", "percent", "102", "Colorado law 11-10.5-107(5)", "https://colorado.public.law/statutes/crs_11-10.5-107"),
  r("public-insured", BANKS, "Insured part of public money", "$250,000 for checking and $250,000 for savings, for each government customer in its own state.", "cents", "50000000", "12 CFR 330.15", cfr("330.15")),
  r("no-public-money", ["cu"], "No city money", "Colorado cities must use banks or savings and loans.", "yes", "1", "Colorado law 24-75-603", "https://colorado.public.law/statutes/crs_24-75-603"),
  r("check-first", ALL, "First part of a check", "The customer can use this much on the next business day.", "cents", "27500", "12 CFR 229.10(c)(1)(vii)", cfr("229.10")),
  r("check-days", ALL, "The rest of a check", "The customer can use the rest after this many business days.", "days", "2", "12 CFR 229.12(b)", cfr("229.12")),
  r("cash-report", ALL, "Large cash report", "Report a person who uses more than this much cash in one day.", "cents", "1000000", "31 CFR 1010.311", "https://www.ecfr.gov/current/title-31/section-1010.311"),
  r("tax-form", ALL, "Interest tax form", "Send a form 1099-INT for this much interest or more in a year.", "cents", "1000", "IRS instructions for Form 1099-INT", "https://www.irs.gov/instructions/i1099int"),
  // Accounts. Read on December 26, 2026.
  r("change-notice", ALL, "Notice before a term gets worse", "The customer gets a letter this long before a new term that costs more or gives less.", "calendar-days", "30", "12 CFR 1030.5(a)", cfr("1030.5")),
  r("od-charge-off", ALL, "Give up on an overdraft", "An account that stayed below zero this long is written off as a loss, at the latest.", "calendar-days", "60", "Joint Guidance on Overdraft Protection Programs, 70 FR 9127 (2005)", "https://www.federalregister.gov/documents/full_text/text/2005/02/24/05-3499.txt"),
  r("unclaimed-deposit", ALL, "Unclaimed deposit", "A checking, savings or ended certificate account goes to the state after this long with no sign from the owner.", "years", "5", "C.R.S. 38-13-207.5", CRS38),
  r("unclaimed-retirement", ALL, "Unclaimed retirement account", "This long after mail comes back undelivered, or after the age or death rules. The program does not follow returned mail, so a person must watch these.", "years", "3", "C.R.S. 38-13-202", CRS38),
  r("unclaimed-hsa", ALL, "Unclaimed health savings account", "Three years after payouts must begin, or this long after the account opened and three years more.", "years", "30", "C.R.S. 38-13-203", CRS38),
  r("unclaimed-notice-least", ALL, "Letter before the report, at the latest", "The owner gets the letter at least this long before the report to the state.", "calendar-days", "60", "C.R.S. 38-13-501", CRS38),
  r("unclaimed-notice-most", ALL, "Letter before the report, at the earliest", "The owner gets the letter no more than this long before the report.", "calendar-days", "180", "C.R.S. 38-13-501", CRS38),
  r("unclaimed-notice-value", ALL, "Smallest amount that needs a letter", "Below this, the property is reported without a letter.", "cents", "2500", "C.R.S. 38-13-501", CRS38),
  r("ira-limit", ALL, "Money into retirement accounts in a year", "The most that one person can put into all traditional and Roth accounts for one tax year.", "cents", "700000", "IRS: IRA contribution limits", IRA_URL, "2025-01-01", "2025-12-31"),
  r("ira-limit", ALL, "Money into retirement accounts in a year", "The most that one person can put into all traditional and Roth accounts for one tax year.", "cents", "750000", "IRS: IRA contribution limits", IRA_URL, "2026-01-01"),
  r("ira-catch-up", ALL, "More from age 50", "A person who is 50 or older at the end of the year can put in this much more.", "cents", "100000", "IRS: IRA contribution limits", IRA_URL, "2025-01-01", "2025-12-31"),
  r("ira-catch-up", ALL, "More from age 50", "A person who is 50 or older at the end of the year can put in this much more.", "cents", "110000", "IRS: IRA contribution limits", IRA_URL, "2026-01-01"),
  r("ira-payout-age", ALL, "Age when payouts are forced", "For people born from 1951 to 1959. People born in 1960 or later start at 75.", "years", "73", "26 U.S.C. 401(a)(9)(C)", "https://www.law.cornell.edu/uscode/text/26/401"),
  r("ira-tax-held", ALL, "Tax held back from a payout", "Held back from a traditional retirement payout, unless the owner chooses another rate.", "percent", "10", "IRS Form W-4R", "https://www.irs.gov/pub/irs-pdf/fw4r.pdf"),
  // Customers. Read on December 26, 2026.
  r("id-keep", ALL, "Keep the proof of identity", "The bank keeps what it wrote down about who a customer is for this long after the last account closes.", "years", "5", "31 CFR 1020.220(a)(3)(ii)", "https://www.ecfr.gov/current/title-31/section-1020.220"),
  r("owner-share", ALL, "Owners of a company", "A company must name each person who owns this part of it or more, and one person who runs it.", "percent", "25", "31 CFR 1010.230(d), with relief order FIN-2026-R001", "https://www.ecfr.gov/current/title-31/section-1010.230"),
  r("insured-amount", BANKS, "Deposit insurance", "Insured for each owner and each kind of ownership.", "cents", "25000000", "12 CFR 330.1(o)", cfr("330.1")),
  r("insured-amount", ["cu"], "Share insurance", "Insured for each owner and each kind of ownership.", "cents", "25000000", "12 CFR 745.1", cfr("745.1")),
  r("insured-trust-people", BANKS, "Beneficiaries that count", "Money that passes to other people at death is insured once for each of them, up to this many.", "number", "5", "12 CFR 330.10(b)", cfr("330.10")),
  r("insured-trust-people", ["cu"], "Beneficiaries that count", "Money that passes to other people at death is insured once for each of them, up to this many.", "number", "5", "12 CFR 745.4(b)", cfr("745.4")),
  r("insured-after-death", BANKS, "Insurance after an owner dies", "The insurance stays as it was for this long.", "months", "6", "12 CFR 330.3(j)", cfr("330.3")),
  r("insured-after-death", ["cu"], "Insurance after a member dies", "The insurance stays as it was for this long.", "months", "6", "12 CFR 745.2", cfr("745.2")),
  r("levy-tax-wait", ALL, "Tax levy: wait before paying", "A bank holds the money this long after the IRS levy arrives, and only then sends it.", "calendar-days", "21", "26 USC 6332(c)", "https://www.law.cornell.edu/uscode/text/26/6332"),
  r("benefit-look", ALL, "Court order: look back for benefits", "Federal benefits that came in during this time stay free to the customer.", "months", "2", "31 CFR 212.3", "https://www.ecfr.gov/current/title-31/section-212.3"),
  r("garnish-review", ALL, "Court order: look at the account", "The bank must look for benefits this soon.", "days", "2", "31 CFR 212.5", "https://www.ecfr.gov/current/title-31/section-212.5"),
  r("garnish-notice", ALL, "Court order: tell the customer", "The letter about protected money must go out this soon.", "days", "3", "31 CFR 212.7(f)", "https://www.ecfr.gov/current/title-31/section-212.7"),
  r("adverse-free-report", ALL, "Free report after a refusal", "A person who is refused because of a report can ask the reporting company for a free copy during this time.", "calendar-days", "60", "15 USC 1681m(a)", "https://www.law.cornell.edu/uscode/text/15/1681m"),
];
export const ruleOn = (rules: readonly Rule[], id: string, kind: Kind, day: Day): Rule | undefined =>
  rules.filter((x) => x.id === id && x.kinds.includes(kind) && x.from <= day && (x.to === null || day <= x.to)).sort((a, b) => (a.from < b.from ? 1 : -1))[0];

export interface Finding { id: string; name: string; plain: string; now: string; limit: string; status: "pass" | "watch" | "fail"; cite: string; url: string }
export interface LoanAsk { ownPart: Cents; rate: string; owesNow: Cents; isShared: boolean; toOwner: boolean }
const money = (c: Cents): string => `$${Math.round(c / 100).toLocaleString("en-US")}`;
const share = (whole: Cents, percent: string): Cents => Math.floor((whole * Number(percent)) / 100);
/** Over the limit fails. The last tenth below the limit gets a warning. */
const under = (now: Cents, max: Cents): Finding["status"] => (now > max ? "fail" : now > max * 0.9 ? "watch" : "pass");
const found = (x: Rule, now: string, limit: string, status: Finding["status"]): Finding => ({ id: x.id, name: x.name, plain: x.plain, cite: x.cite, url: x.url, now, limit, status });

/** Tests one new loan before anyone can approve it. */
export function checkLoan(rules: readonly Rule[], kind: Kind, day: Day, ownersMoney: Cents, ask: LoanAsk): Finding[] {
  const out: Finding[] = [], after = ask.owesNow + ask.ownPart;
  const cap = (id: string): void => {
    const x = ruleOn(rules, id, kind, day);
    if (x) { const max = share(ownersMoney, x.value); out.push(found(x, `${money(after)} with this loan`, `${money(max)}, which is ${x.value}% of the owners' money`, under(after, max))); }
  };
  cap(ask.isShared && kind === "cu" ? "shared-borrower" : "one-borrower");
  if (ask.toOwner) cap("owner-loans");
  const top = ruleOn(rules, "top-rate", kind, day);
  if (top) out.push(found(top, `${ask.rate}%`, `${top.value}%`, Number(ask.rate) > Number(top.value) ? "fail" : "pass"));
  return out;
}

export interface Standing { assets: Cents; ownersMoney: Cents; topBorrower: { name: string; cents: Cents }; topShared: { name: string; cents: Cents }; topRate: string; toOwner: Cents; publicMoney: Cents[]; safeBonds: Cents }
/** Tests the whole institution. */
export function checkAll(rules: readonly Rule[], kind: Kind, day: Day, s: Standing): Finding[] {
  const out: Finding[] = [], get = (id: string): Rule | undefined => ruleOn(rules, id, kind, day);
  const capital = get("capital");
  if (capital) {
    const p = s.assets > 0 ? (s.ownersMoney / s.assets) * 100 : 100, min = Number(capital.value);
    out.push(found(capital, `${p.toFixed(2)}% of what it owns`, `${kind === "cu" ? "At least" : "More than"} ${capital.value}%`, p < min || (kind !== "cu" && p === min) ? "fail" : p < min + 0.5 ? "watch" : "pass"));
  }
  const cap = (id: string, name: string, now: Cents): void => {
    const x = get(id);
    if (x) { const max = share(s.ownersMoney, x.value); out.push(found(x, name ? `${money(now)} to ${name}` : money(now), `${money(max)}, which is ${x.value}% of the owners' money`, under(now, max))); }
  };
  cap("one-borrower", s.topBorrower.name, s.topBorrower.cents);
  if (s.topShared.cents > 0) cap("shared-borrower", s.topShared.name, s.topShared.cents);
  cap("owner-loans", "", s.toOwner);
  const top = get("top-rate");
  if (top) out.push(found(top, `${s.topRate}% is the highest rate`, `${top.value}%${top.to ? ` until ${top.to}` : ""}`, Number(s.topRate) > Number(top.value) ? "fail" : "pass"));
  const cover = get("public-cover"), insured = get("public-insured");
  if (cover && insured && s.publicMoney.length) {
    const need = Math.ceil((add(s.publicMoney.map((c) => Math.max(0, c - Number(insured.value)))) * Number(cover.value)) / 100);
    out.push(found(cover, `${money(s.safeBonds)} in bonds`, `At least ${money(need)}`, s.safeBonds < need ? "fail" : s.safeBonds < need * 1.02 ? "watch" : "pass"));
  }
  const none = get("no-public-money");
  if (none) out.push(found(none, s.publicMoney.length ? "There is a government account" : "No government accounts", "Not allowed in Colorado today", s.publicMoney.length ? "fail" : "pass"));
  return out;
}
