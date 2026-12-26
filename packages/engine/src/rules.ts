// Legal limits. Each number is a setting with dates, so a law can change without new code.
// We read each source on December 25, 2026. `from` is the first day that this program uses the number,
// not the day that the law began.
import { add } from "./money.ts";
import type { Cents } from "./money.ts";
import type { Day } from "./dates.ts";

export type Kind = "bank" | "cu" | "npo" | "city";
export const KINDS: readonly Kind[] = ["bank", "cu", "npo", "city"];
export const KIND_NAME: Record<Kind, string> = { bank: "Community bank", cu: "Credit union", npo: "Nonprofit-owned bank", city: "City bank (extra)" };

export interface Rule { id: string; kinds: Kind[]; name: string; plain: string; unit: "percent" | "cents" | "days" | "calendar-days" | "months" | "years" | "number" | "text" | "yes"; value: string; from: Day; to: Day | null; cite: string; url: string }
const cfr = (s: string): string => `https://www.ecfr.gov/current/title-12/section-${s}`;
const START = "2026-01-01", BANKS: Kind[] = ["bank", "npo", "city"], ALL: Kind[] = [...KINDS];
/** Cards are at the three kinds that serve people: not the city bank. */
const CARD: Kind[] = ["bank", "cu", "npo"];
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
  r("check-days", ALL, "The rest of a check", "The customer can use the rest after this many business days.", "days", "2", "12 CFR 229.12(b)", cfr("229.12")),
  r("cash-report", ALL, "Large cash report", "Report a person who uses more than this much cash in one day.", "cents", "1000000", "31 CFR 1010.311", "https://www.ecfr.gov/current/title-31/section-1010.311"),
  r("tax-form", ALL, "Interest tax form", "Send a form 1099-INT for this much interest or more in a year.", "cents", "1000", "IRS instructions for Form 1099-INT", "https://www.irs.gov/instructions/i1099int"),
  // Running loans: statements, escrow, collections, property taken back, credit reports. Read December 26, 2026.
  r("small-servicer-loans", ALL, "Small mortgage servicer", "A small servicer with this many mortgage loans or fewer, all owned by it, is excused from the mortgage statement rule (1026.41) and the early contact rules (1024.39). It is NOT excused from the 120-day wait before foreclosure in 12 CFR 1024.41(f) and (j).", "number", "5000", "12 CFR 1026.41(e)(4)(ii)(A)", cfr("1026.41")),
  r("mortgage-delinquent-days", ALL, "Mortgage statement late details", "A mortgage statement shows delinquency details once the borrower is more than this many days late.", "calendar-days", "45", "12 CFR 1026.41(d)(8)", cfr("1026.41")),
  r("early-contact-days", ALL, "Mortgage live contact", "A large mortgage servicer must try to reach a late borrower by phone or in person by this day of the delinquency.", "calendar-days", "36", "12 CFR 1024.39(a)", cfr("1024.39")),
  r("early-notice-days", ALL, "Mortgage early written notice", "A large mortgage servicer must send a written early intervention notice by this day of the delinquency.", "calendar-days", "45", "12 CFR 1024.39(b)(1)", cfr("1024.39")),
  r("early-repeat-days", ALL, "Early notice repeat", "The early written notice is not sent more than once in this many days while the borrower stays late.", "calendar-days", "180", "12 CFR 1024.39(b)(1)", cfr("1024.39")),
  r("escrow-cushion", ALL, "Escrow cushion", "The most the bank may hold as a cushion in an escrow account is this many months of the escrow payment (one-sixth of the year's bills).", "months", "2", "12 CFR 1024.17(c)(1)(ii), (d)(2)(i)(C)", cfr("1024.17")),
  r("escrow-surplus", ALL, "Escrow surplus refund", "At the yearly escrow check, a surplus of this much or more goes back to the borrower.", "cents", "5000", "12 CFR 1024.17(f)(2)(i)", cfr("1024.17")),
  r("escrow-refund-days", ALL, "Escrow surplus days", "Refund a surplus of $50 or more within this many days after the yearly escrow check.", "calendar-days", "30", "12 CFR 1024.17(f)(2)(i)", cfr("1024.17")),
  r("escrow-payoff-days", ALL, "Escrow refund after payoff", "Return the rest of an escrow account within this many business days after the loan is paid in full.", "days", "20", "12 CFR 1024.34(b)(1)", cfr("1024.34")),
  r("foreclose-wait-days", ALL, "Foreclosure: days late first", "A servicer, including a small servicer, must not make the first foreclosure notice or filing until the home loan is more than this many days late.", "calendar-days", "120", "12 CFR 1024.41(f)(1)(i), (j)", cfr("1024.41")),
  r("escrow-shortage-months", ALL, "Escrow shortage payments", "A shortage of one month's payment or more may be paid back over at least this many monthly payments.", "months", "12", "12 CFR 1024.17(f)(3)(ii)(B)", cfr("1024.17")),
  r("escrow-statement-days", ALL, "Yearly escrow statement", "Send the yearly escrow statement within this many days after the escrow computation year ends.", "calendar-days", "30", "12 CFR 1024.17(i)", cfr("1024.17")),
  r("cure-default-days", ALL, "Right to cure: days late", "A consumer must be at least this many days late before the bank may send a notice of right to cure.", "calendar-days", "10", "C.R.S. 5-5-110(1)", "https://colorado.public.law/statutes/crs_5-5-110"),
  r("cure-days", ALL, "Right to cure: wait", "After a notice of right to cure, wait this many days before taking collateral or speeding up a consumer loan.", "calendar-days", "20", "C.R.S. 5-5-111(1)", "https://colorado.public.law/statutes/crs_5-5-111"),
  r("cure-repeat-months", ALL, "Right to cure: repeat", "After a notice of right to cure, a new late payment on the same loan within this many months needs no new notice.", "months", "12", "C.R.S. 5-5-111(2)", "https://colorado.public.law/statutes/crs_5-5-111"),
  r("repo-notice-days", ALL, "Notice before selling collateral", "This many days' written notice of a sale of collateral is timely for a business loan. Consumer goods need a reasonable time.", "calendar-days", "10", "Colorado UCC 4-9-611, 4-9-612(b)", "https://colorado.public.law/statutes/crs_4-9-612"),
  r("call-from", ALL, "First call hour", "A debt collector must not call a person in connection with a debt before this hour, local time.", "number", "8", "12 CFR 1006.6(b)(1)(i)", cfr("1006.6")),
  r("call-to", ALL, "Last call hour", "A debt collector must not call a person in connection with a debt after this hour, local time.", "number", "21", "12 CFR 1006.6(b)(1)(i)", cfr("1006.6")),
  r("call-week", ALL, "Calls in seven days", "A debt collector must not call more than this many times in seven days about one debt.", "number", "7", "12 CFR 1006.14(b)(2)(i)(A)", cfr("1006.14")),
  r("dispute-days", ALL, "Credit report dispute", "Finish an investigation of a credit report dispute and report the result within this many days.", "calendar-days", "30", "15 USC 1681s-2(a)(8)(E)(iii), 1681i(a)(1)(A)", "https://www.law.cornell.edu/uscode/text/15/1681s-2"),
  r("neg-notice-days", ALL, "Late payment reported", "Tell a customer in writing no later than this many days after reporting negative information to a credit bureau.", "calendar-days", "30", "15 USC 1681s-2(a)(7)(B)(i)", "https://www.law.cornell.edu/uscode/text/15/1681s-2"),
  r("taken-real-years", ALL, "Sell taken real estate", "Real estate taken back must be sold. Federal law allows 5 years and up to 5 more with approval; Colorado allows state banks 15 years. We warn at 10.", "years", "10", "12 USC 29; C.R.S. 11-105-401(1)(b)", "https://www.law.cornell.edu/uscode/text/12/29"),
  r("taken-other-years", ALL, "Sell other taken property", "Other property taken back, not real estate, must be sold within this many years unless the banking board allows more.", "years", "2", "C.R.S. 11-105-401(1)(c)", "https://colorado.public.law/statutes/crs_11-105-401"),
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
  r("check-first", ALL, "First part of a check", "The customer can use this much on the next business day. It is for all checks of one customer on one day.", "cents", "27500", "12 CFR 229.10(c)(1)(vii)", cfr("229.10")),
  r("check-new-first", ALL, "First part of a check in a new account", "In the first 30 days of an account, the customer can use this much of the checks that come in one day on the next business day.", "cents", "672500", "12 CFR 229.13(a)(1)(ii)", cfr("229.13")),
  r("check-new-days", ALL, "New account days", "An account is new for this many calendar days after it opens.", "calendar-days", "30", "12 CFR 229.13(a)(2)", cfr("229.13")),
  r("check-new-longest", ALL, "Longest hold in a new account", "The rest of a new account's check deposit is free after this many business days.", "days", "9", "12 CFR 229.13(a)(1)(ii)", cfr("229.13")),
  r("check-large", ALL, "Large check deposit", "Checks of one customer above this much in one banking day can be held longer.", "cents", "672500", "12 CFR 229.13(b)", cfr("229.13")),
  r("check-longest", ALL, "Longest hold for a check to another bank", "With an exception, a local check can be held for this many business days: 2 days plus up to 5 more.", "days", "7", "12 CFR 229.13(h)(4)", cfr("229.13")),
  r("check-own-extra", ALL, "Longest hold for a check of our bank", "With an exception, a check drawn on our bank can be held for this many business days: next day plus up to 1 more.", "days", "2", "12 CFR 229.13(h)(4)", cfr("229.13")),
  r("check-repeat-days", ALL, "Repeated overdrafts", "The account was below zero on this many banking days in the last six months.", "days", "6", "12 CFR 229.13(d)(1)", cfr("229.13")),
  r("check-repeat-large", ALL, "Large repeated overdrafts", "The account was below zero by this much or more on two banking days in the last six months.", "cents", "672500", "12 CFR 229.13(d)(2)", cfr("229.13")),
  r("check-repeat-months", ALL, "How long the overdraft rule lasts", "Longer holds can apply for this many months after the last overdraft.", "months", "6", "12 CFR 229.13(d)", cfr("229.13")),
  r("check-stop-months", ALL, "How long a stop lasts", "A customer's stop on a payment lasts for this many months. The customer can renew it in writing.", "months", "6", "UCC 4-403(b)", "https://www.law.cornell.edu/ucc/4/4-403"),
  r("check-stop-oral-days", ALL, "An oral stop without writing", "An oral stop lapses after this many calendar days if the customer does not confirm it in writing.", "calendar-days", "14", "UCC 4-403(b)", "https://www.law.cornell.edu/ucc/4/4-403"),
  r("check-stale-months", ALL, "A check that is too old", "A bank does not have to pay a check presented more than this many months after its date. Certified checks are different.", "months", "6", "UCC 4-404", "https://www.law.cornell.edu/ucc/4/4-404"),
  // Cards. Read in the eCFR on December 26, 2026.
  r("card-lost-50", CARD, "Small loss limit for a card", "If the customer tells us within 2 business days after learning of a lost or stolen card, the customer pays no more than this or the amount taken, whichever is less.", "cents", "5000", "12 CFR 1005.6(b)(1)", cfr("1005.6")),
  r("card-lost-500", CARD, "Larger loss limit for a card", "If the customer tells us later, the customer pays no more than this or the amounts in the rule.", "cents", "50000", "12 CFR 1005.6(b)(2)", cfr("1005.6")),
  r("card-lost-days", CARD, "Days to tell us of a lost card", "Tell us within this many business days after learning of the loss to get the smaller loss limit.", "days", "2", "12 CFR 1005.6(b)(1)", cfr("1005.6")),
  r("card-statement-days", CARD, "Days to report a card error on a statement", "A customer must report an unauthorized card payment within this many days after we send the statement, or the customer can lose more.", "calendar-days", "60", "12 CFR 1005.6(b)(3)", cfr("1005.6")),
  r("card-error-days", CARD, "Days to decide a card error", "We must decide a card error within this many business days after the customer tells us.", "days", "10", "12 CFR 1005.11(c)(1)", cfr("1005.11")),
  r("card-error-report-days", CARD, "Days to tell the customer the result", "We must tell the customer the result within this many business days after we finish.", "days", "3", "12 CFR 1005.11(c)(1)", cfr("1005.11")),
  r("card-error-fix-days", CARD, "Days to fix a card error", "We must fix the error within this many business days after we decide that it happened.", "days", "1", "12 CFR 1005.11(c)(1)", cfr("1005.11")),
  r("card-error-long-days", CARD, "Days with money back for now", "If we cannot decide in 10 business days, we may take this many calendar days in all, but we must put the money back for now within 10 business days.", "calendar-days", "45", "12 CFR 1005.11(c)(2)", cfr("1005.11")),
  r("card-error-new-days", CARD, "Days to decide for a new account", "For an account opened in the last 30 days, the 10 business days become this many.", "days", "20", "12 CFR 1005.11(c)(3)(i)", cfr("1005.11")),
  r("card-error-pos-days", CARD, "Days for a card payment at a shop", "For a debit card payment at a shop, a new account, or a payment from another country, the 45 days become this many calendar days.", "calendar-days", "90", "12 CFR 1005.11(c)(3)(ii)", cfr("1005.11")),
  r("card-error-credit-days", CARD, "Days to put money back for now", "We must put the disputed money back in the account for now within this many business days after the customer tells us.", "days", "10", "12 CFR 1005.11(c)(2)(i)", cfr("1005.11")),
  r("card-error-notice-days", CARD, "Days to tell the customer of the money back", "We must tell the customer the amount and day of the money back within this many business days after we put it back.", "days", "2", "12 CFR 1005.11(c)(2)(ii)", cfr("1005.11")),
  r("card-error-withhold", CARD, "Most we may hold back from the money back", "When we put money back for now, we may hold back no more than this if we believe the card was used by someone else and the rules are met.", "cents", "5000", "12 CFR 1005.11(c)(2)(i)", cfr("1005.11")),
  r("card-error-honor-days", CARD, "Days to honor payments after a take back", "If we take back money that we put back for now, we must honor checks and payments without a fee for this many business days.", "days", "5", "12 CFR 1005.11(d)(2)(ii)", cfr("1005.11")),
  r("card-overdraft-optin", CARD, "Customer must say yes to card overdrafts", "We may not charge a fee to pay an overdraft from a cash machine or a one-time debit card payment unless the customer said yes first. The customer may say no at any time.", "yes", "1", "12 CFR 1005.17(b)(1)", cfr("1005.17")),
  r("card-record-years", CARD, "Years to keep card rule records", "Keep the records that show that we followed the card rules for at least this many years.", "years", "2", "12 CFR 1005.13(b)(1)", cfr("1005.13")),
  r("card-interchange-cents", CARD, "Card fee from a shop: first part", "A large bank with $10 billion or more in assets can get no more than this for each debit card payment, plus a small part of the amount.", "cents", "21", "12 CFR 235.3(b)(1)", cfr("235.3")),
  r("card-interchange-pct", CARD, "Card fee from a shop: second part", "The second part of the large-bank limit on a debit card payment.", "percent", "0.05", "12 CFR 235.3(b)(2)", cfr("235.3")),
  r("card-fraud-cent", CARD, "More for a fraud plan", "A large bank may get this many cents more for each payment if it has a fraud plan that meets the rule.", "cents", "1", "12 CFR 235.4(a)", cfr("235.4")),
  r("card-small-issuer", CARD, "Small card issuer", "A bank with less than this much in assets is a small issuer. The card fee limit and the yearly report do not apply to it.", "cents", "1000000000000", "12 CFR 235.5(a)(1)", cfr("235.5")),
  r("card-networks", CARD, "Card networks on a debit card", "Every debit card must work on at least this many networks that are not owned by the same company.", "number", "2", "12 CFR 235.7(a)(1)", cfr("235.7")),
  r("card-ii-record-years", CARD, "Years to keep card payment records", "A bank covered by this part keeps its records for at least this many years after the year of the payment.", "years", "5", "12 CFR 235.8(c)(1)", cfr("235.8")),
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
