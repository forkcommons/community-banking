// Legal limits. Each number is a setting with dates, so a law can change without new code.
// We read each source on December 25, 2026. `from` is the first day that this program uses the number,
// not the day that the law began.
import { add } from "./money.ts";
import type { Cents } from "./money.ts";
import type { Day } from "./dates.ts";

export type Kind = "bank" | "cu" | "npo" | "city";
export const KINDS: readonly Kind[] = ["bank", "cu", "npo", "city"];
export const KIND_NAME: Record<Kind, string> = { bank: "Community bank", cu: "Credit union", npo: "Nonprofit-owned bank", city: "City bank (extra)" };

export interface Rule { id: string; kinds: Kind[]; name: string; plain: string; unit: "percent" | "cents" | "days" | "calendar-days" | "months" | "count" | "yes"; value: string; from: Day; to: Day | null; cite: string; url: string }
const cfr = (s: string): string => `https://www.ecfr.gov/current/title-12/section-${s}`;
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
  // Lending papers and protection (area "origination").
  r("answer-days", ALL, "Answer to a loan application", "A lender must answer a full application in this many days.", "calendar-days", "30", "12 CFR 1002.9(a)(1)", cfr("1002.9")),
  r("counter-days", ALL, "Answer to our counteroffer", "If the borrower does not accept a counteroffer, the no letter is due in this many days.", "calendar-days", "90", "12 CFR 1002.9(a)(1)(iv)", cfr("1002.9")),
  r("keep-person", ALL, "Keep a person's application", "Keep the papers this long after the answer.", "months", "25", "12 CFR 1002.12(b)(1)", cfr("1002.12")),
  r("keep-business", ALL, "Keep a business application", "Keep the papers this long after the answer.", "months", "12", "12 CFR 1002.12(b)(1)", cfr("1002.12")),
  r("estimate-days", ALL, "Loan Estimate", "A home loan estimate goes out this soon after the application.", "days", "3", "12 CFR 1026.19(e)(1)(iii)(A)", cfr("1026.19")),
  r("estimate-before", ALL, "Loan Estimate before signing", "The estimate goes out at least this many days (all days but Sundays and holidays) before signing.", "calendar-days", "7", "12 CFR 1026.19(e)(1)(iii)(B)", cfr("1026.19")),
  r("closing-before", ALL, "Closing Disclosure before signing", "The borrower gets it at least this many days (all days but Sundays and holidays) before signing.", "calendar-days", "3", "12 CFR 1026.19(f)(1)(ii)", cfr("1026.19")),
  r("cancel-days", ALL, "Right to cancel a loan on your home", "The borrower may cancel for this many days (all days but Sundays and holidays). No money goes out before.", "calendar-days", "3", "12 CFR 1026.23(a)(3)", cfr("1026.23")),
  r("military-cap", ALL, "Highest total cost for military borrowers", "The military annual percentage rate, with fees, cannot be higher.", "percent", "36", "32 CFR 232.4(b)", "https://www.ecfr.gov/current/title-32/section-232.4"),
  r("service-rate", ALL, "Rate on older debts in military service", "A debt made before service cannot bear more than this rate during service.", "percent", "6", "50 USC 3937(a)", "https://www.law.cornell.edu/uscode/text/50/3937"),
  r("flood-max-home", ALL, "Most federal flood insurance for a home", "For a building of one to four homes.", "cents", "25000000", "42 USC 4013(b)(2)", "https://www.law.cornell.edu/uscode/text/42/4013"),
  r("flood-max-other", ALL, "Most federal flood insurance for other buildings", "For a building that is not a home.", "cents", "50000000", "42 USC 4013(b)(4)", "https://www.law.cornell.edu/uscode/text/42/4013"),
  r("flood-force", ["bank", "npo", "city"], "Forced flood insurance", "If the borrower does not buy it this long after our notice, the lender buys it.", "calendar-days", "45", "12 CFR 339.7(a)", cfr("339.7")),
  r("flood-force", ["cu"], "Forced flood insurance", "If the borrower does not buy it this long after our notice, the lender buys it.", "calendar-days", "45", "12 CFR 760.7(a)", cfr("760.7")),
  r("claim-years", ALL, "A filed claim on goods lasts", "A UCC-1 filing ends after five years unless it is continued.", "months", "60", "UCC 9-515(a), Colorado 4-9-515", "https://colorado.public.law/statutes/crs_4-9-515"),
  r("release-days", ALL, "Release of a claim on a house or land", "After payoff, record the release within this many days.", "calendar-days", "90", "C.R.S. 38-35-124(1)", "https://colorado.public.law/statutes/crs_38-35-124"),
  r("hmda-assets", ALL, "Home loan data: asset limit", "A lender with this much or less does not collect home loan data for 2026.", "cents", "5900000000", "12 CFR 1003, comment 2(g)-2", cfr("1003.2")),
  r("hmda-loans", ALL, "Home loan data: number of loans", "Report only with at least this many home loans in each of the two years before.", "count", "25", "12 CFR 1003.2(g)(1)(v)", cfr("1003.2")),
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
