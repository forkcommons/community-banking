// Legal limits. Each number is a setting with dates, so a law can change without new code.
// We read each source on December 25, 2026. `from` is the first day that this program uses the number,
// not the day that the law began.
import { add } from "./money.ts";
import type { Cents } from "./money.ts";
import type { Day } from "./dates.ts";

export type Kind = "bank" | "cu" | "npo" | "city";
export const KINDS: readonly Kind[] = ["bank", "cu", "npo", "city"];
export const KIND_NAME: Record<Kind, string> = { bank: "Community bank", cu: "Credit union", npo: "Nonprofit-owned bank", city: "City bank (extra)" };

export interface Rule { id: string; kinds: Kind[]; name: string; plain: string; unit: "percent" | "cents" | "days" | "months" | "years" | "caldays" | "count" | "yes"; value: string; from: Day; to: Day | null; cite: string; url: string }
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
  // Running loans: statements, escrow, collections, property taken back, credit reports. Read December 26, 2026.
  r("small-servicer-loans", ALL, "Small mortgage servicer", "A small servicer with this many mortgage loans or fewer, all owned by it, is excused from the mortgage statement and early contact rules.", "count", "5000", "12 CFR 1026.41(e)(4)(ii)(A)", cfr("1026.41")),
  r("mortgage-delinquent-days", ALL, "Mortgage statement late details", "A mortgage statement shows delinquency details once the borrower is more than this many days late.", "caldays", "45", "12 CFR 1026.41(d)(8)", cfr("1026.41")),
  r("early-contact-days", ALL, "Mortgage live contact", "A large mortgage servicer must try to reach a late borrower by phone or in person by this day of the delinquency.", "caldays", "36", "12 CFR 1024.39(a)", cfr("1024.39")),
  r("early-notice-days", ALL, "Mortgage early written notice", "A large mortgage servicer must send a written early intervention notice by this day of the delinquency.", "caldays", "45", "12 CFR 1024.39(b)(1)", cfr("1024.39")),
  r("early-repeat-days", ALL, "Early notice repeat", "The early written notice is not sent more than once in this many days while the borrower stays late.", "caldays", "180", "12 CFR 1024.39(b)(1)", cfr("1024.39")),
  r("escrow-cushion", ALL, "Escrow cushion", "The most the bank may hold as a cushion in an escrow account is this many months of the escrow payment (one-sixth of the year's bills).", "months", "2", "12 CFR 1024.17(c)(1)(ii), (d)(2)(i)(C)", cfr("1024.17")),
  r("escrow-surplus", ALL, "Escrow surplus refund", "At the yearly escrow check, a surplus of this much or more goes back to the borrower.", "cents", "5000", "12 CFR 1024.17(f)(2)(i)", cfr("1024.17")),
  r("escrow-refund-days", ALL, "Escrow surplus days", "Refund a surplus of $50 or more within this many days after the yearly escrow check.", "caldays", "30", "12 CFR 1024.17(f)(2)(i)", cfr("1024.17")),
  r("escrow-shortage-months", ALL, "Escrow shortage payments", "A shortage of one month's payment or more may be paid back over at least this many monthly payments.", "months", "12", "12 CFR 1024.17(f)(3)(ii)(B)", cfr("1024.17")),
  r("escrow-statement-days", ALL, "Yearly escrow statement", "Send the yearly escrow statement within this many days after the escrow computation year ends.", "caldays", "30", "12 CFR 1024.17(i)", cfr("1024.17")),
  r("cure-default-days", ALL, "Right to cure: days late", "A consumer must be at least this many days late before the bank may send a notice of right to cure.", "caldays", "10", "C.R.S. 5-5-110(1)", "https://colorado.public.law/statutes/crs_5-5-110"),
  r("cure-days", ALL, "Right to cure: wait", "After a notice of right to cure, wait this many days before taking collateral or speeding up a consumer loan.", "caldays", "20", "C.R.S. 5-5-111(1)", "https://colorado.public.law/statutes/crs_5-5-111"),
  r("cure-repeat-months", ALL, "Right to cure: repeat", "After a notice of right to cure, a new late payment on the same loan within this many months needs no new notice.", "months", "12", "C.R.S. 5-5-111(2)", "https://colorado.public.law/statutes/crs_5-5-111"),
  r("repo-notice-days", ALL, "Notice before selling collateral", "This many days' written notice of a sale of collateral is timely for a business loan. Consumer goods need a reasonable time.", "caldays", "10", "Colorado UCC 4-9-611, 4-9-612(b)", "https://colorado.public.law/statutes/crs_4-9-612"),
  r("call-from", ALL, "First call hour", "A debt collector must not call a person in connection with a debt before this hour, local time.", "count", "8", "12 CFR 1006.6(b)(1)(i)", cfr("1006.6")),
  r("call-to", ALL, "Last call hour", "A debt collector must not call a person in connection with a debt after this hour, local time.", "count", "21", "12 CFR 1006.6(b)(1)(i)", cfr("1006.6")),
  r("call-week", ALL, "Calls in seven days", "A debt collector must not call more than this many times in seven days about one debt.", "count", "7", "12 CFR 1006.14(b)(2)(i)(A)", cfr("1006.14")),
  r("dispute-days", ALL, "Credit report dispute", "Finish an investigation of a credit report dispute and report the result within this many days.", "caldays", "30", "15 USC 1681s-2(a)(8)(E)(iii), 1681i(a)(1)(A)", "https://www.law.cornell.edu/uscode/text/15/1681s-2"),
  r("neg-notice-days", ALL, "Late payment reported", "Tell a customer in writing no later than this many days after reporting negative information to a credit bureau.", "caldays", "30", "15 USC 1681s-2(a)(7)(B)(i)", "https://www.law.cornell.edu/uscode/text/15/1681s-2"),
  r("taken-real-years", ALL, "Sell taken real estate", "Real estate taken back must be sold. Federal law allows 5 years and up to 5 more with approval; Colorado allows state banks 15 years. We warn at 10.", "years", "10", "12 USC 29; C.R.S. 11-105-401(1)(b)", "https://www.law.cornell.edu/uscode/text/12/29"),
  r("taken-other-years", ALL, "Sell other taken property", "Other property taken back, not real estate, must be sold within this many years unless the banking board allows more.", "years", "2", "C.R.S. 11-105-401(1)(c)", "https://colorado.public.law/statutes/crs_11-105-401"),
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
