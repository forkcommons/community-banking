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
const CRS38 = "https://leg.colorado.gov/sites/default/files/images/olls/crs2024-title-38.pdf", IRA_URL = "https://www.irs.gov/retirement-plans/plan-participant-employee/retirement-topics-ira-contribution-limits";
const cfr31 = (s: string): string => `https://www.ecfr.gov/current/title-31/section-${s}`;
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
  // Money promised but not paid out yet counts in the risk test at a part of its amount. Read at law.cornell.edu on December 26, 2026.
  r("ccf-cancelable", ["bank", "cu", "npo", "city"], "Unused line that we can stop", "An unused promise that we can stop at any time counts at this part.", "percent", "0", "12 CFR 324.33(b)(1)", "https://www.law.cornell.edu/cfr/text/12/324.33"),
  r("ccf-short", BANKS, "Unused promise of one year or less", "A promise that we cannot stop at will, made for one year or less, counts at this part.", "percent", "20", "12 CFR 324.33(b)(2)", "https://www.law.cornell.edu/cfr/text/12/324.33"),
  r("ccf-long", BANKS, "Unused promise of more than one year", "A promise that we cannot stop at will, made for more than one year, counts at this part.", "percent", "50", "12 CFR 324.33(b)(3)", "https://www.law.cornell.edu/cfr/text/12/324.33"),
  r("cu-ccf-business", ["cu"], "Unused business promise", "An unused business line or building loan counts at this part.", "percent", "50", "12 CFR 702.104(c)(4)(iii)", "https://www.law.cornell.edu/cfr/text/12/702.104"),
  r("cu-ccf-consumer", ["cu"], "Unused consumer promise", "An unused promise to a person that is not for business and not on a home, such as a building loan for a barn or a cabin, counts at this part.", "percent", "10", "12 CFR 702.104(c)(4)(iii)", "https://www.law.cornell.edu/cfr/text/12/702.104"),
  r("draw-retail", ["bank", "cu", "npo", "city"], "Promise to a person that is taken in a bad month", "In a bad time, we count on this part of an unused promise to a person being taken. This rule is written for large banks. We use it only as a public yardstick.", "percent", "5", "12 CFR 50.32(e)(1)(ii)", "https://www.law.cornell.edu/cfr/text/12/50.32"),
  r("draw-business", ["bank", "cu", "npo", "city"], "Promise to a business that is taken in a bad month", "In a bad time, we count on this part of an unused promise to a business or a group being taken. This rule is written for large banks. We use it only as a public yardstick.", "percent", "10", "12 CFR 50.32(e)(1)(iii)", "https://www.law.cornell.edu/cfr/text/12/50.32"),
  r("cu-ccf-home", ["cu"], "Unused home promise", "An unused home equity line or home building loan counts at this part.", "percent", "10", "12 CFR 702.104(c)(4)(iii)", "https://www.law.cornell.edu/cfr/text/12/702.104"),
  r("top-rate", ["cu"], "Highest loan rate", "The law caps the interest that a federal credit union can charge.", "percent", "18", "12 CFR 701.21(c)(7)", cfr("701.21"), START, "2027-09-10"),
  r("top-rate", ["cu"], "Highest loan rate", "The cap goes back to the lower number if the regulator does not act again.", "percent", "15", "12 CFR 701.21(c)(7)", cfr("701.21"), "2027-09-11"),
  r("owner-loans", ["npo"], "Loans to its own owner", "The nonprofit must not use the bank as its own wallet. This is a part of the owners' money.", "percent", "10", "12 CFR 223.11", cfr("223.11")),
  r("public-cover", BANKS, "Safe bonds to protect public money", "Government deposits above the insured amount need this much in safe bonds.", "percent", "102", "Colorado law 11-10.5-107(5)", "https://colorado.public.law/statutes/crs_11-10.5-107"),
  r("public-insured", BANKS, "Insured part of public money", "$250,000 for checking and $250,000 for savings, for each government customer in its own state.", "cents", "50000000", "12 CFR 330.15", cfr("330.15")),
  r("no-public-money", ["cu"], "No city money", "Colorado cities must use banks or savings and loans.", "yes", "1", "Colorado law 24-75-603", "https://colorado.public.law/statutes/crs_24-75-603"),
  r("check-days", ALL, "The rest of a check", "The customer can use the rest after this many business days.", "days", "2", "12 CFR 229.12(b)", cfr("229.12")),
  r("cash-report", ALL, "Large cash report", "Report a person who uses more than this much cash in one day.", "cents", "1000000", "31 CFR 1010.311", "https://www.ecfr.gov/current/title-31/section-1010.311"),
  r("tax-form", ALL, "Interest tax form", "Send a form 1099-INT for this much interest or more in a year.", "cents", "1000", "IRS instructions for Form 1099-INT", "https://www.irs.gov/instructions/i1099int"),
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
  // Read on December 26, 2026.
  r("tax-federal", ["bank", "npo"], "Federal income tax", "The part of a company's taxable income that goes to the United States.", "percent", "21", "26 USC 11(b)", "https://www.law.cornell.edu/uscode/text/26/11"),
  r("tax-state", ["bank", "npo"], "Colorado income tax", "The part of a company's taxable income that goes to Colorado. The state's page lists this number up to tax year 2025.", "percent", "4.4", "Colorado Department of Revenue, Corporate Income Tax Guide", "https://tax.colorado.gov/corporate-income-tax-guide"),
  r("tax-loss-use", ["bank", "npo"], "Loss of an earlier year", "An old loss can lower the taxable income of a later year by no more than this part of it.", "percent", "80", "26 USC 172(a)(2)", "https://www.law.cornell.edu/uscode/text/26/172"),
  r("dividend-capital", BANKS, "Payments to owners only from profit", "A bank must not pay its owners out of their own first money, or more than the profit that it kept.", "yes", "1", "12 USC 56", "https://www.law.cornell.edu/uscode/text/12/56"),
  r("dividend-recent", BANKS, "Payments to owners and recent profit", "In one year a bank pays no more than this year's profit and the profit kept in the two years before, without the regulator's yes.", "yes", "1", "12 USC 60(b)", "https://www.law.cornell.edu/uscode/text/12/60"),
  r("dividend-state", BANKS, "Payments to owners, Colorado", "A Colorado state bank pays its owners from retained earnings, under the rules of the state's banking board.", "yes", "1", "Colorado law 11-103-406", "https://content.leg.colorado.gov/sites/default/files/images/olls/crs2024-title-11.pdf"),
  r("dividend-form", BANKS, "Dividend tax form", "Send a form 1099-DIV for this much or more in a year.", "cents", "1000", "IRS instructions for Form 1099-DIV", "https://www.irs.gov/instructions/i1099div"),
  r("affiliate-all", ["npo"], "Dealings with the owner and its companies together", "All covered dealings with the owner and its companies, added together, may not be more than this part of the owners' money.", "percent", "20", "12 USC 371c(a)(1)", "https://www.law.cornell.edu/uscode/text/12/371c"),
  r("member-check-days", ["cu"], "How often to check members' accounts", "The supervisory committee must check members' passbooks and accounts against the books at least this often.", "calendar-days", "730", "12 CFR 715.8(a)", cfr("715.8")),
  r("cash-instrument-log", ALL, "Log of bank checks bought with cash", "A bank check or money order bought with $3,000 or more in cash needs a log with the buyer and the check numbers.", "cents", "300000", "31 CFR 1010.415", "https://www.ecfr.gov/current/title-31/section-1010.415"),
  r("lost-check-days", ALL, "Wait after a lost bank check", "A lost bank check claim is enforceable on this day after the date of the check, or later if claimed later.", "days", "90", "C.R.S. 4-3-312(b)(1)", "https://colorado.public.law/statutes/crs_4-3-312"),
  r("unclaimed-check-days", ALL, "Old bank check goes to the unclaimed list", "An unpaid bank check is presumed abandoned about three years after it was issued.", "days", "1096", "C.R.S. 38-13-201(1)(m)", "https://colorado.public.law/statutes/crs_38-13-201"),
  r("unclaimed-order-days", ALL, "Old money order goes to the unclaimed list", "An unpaid money order is presumed abandoned about seven years after it was issued.", "days", "2557", "C.R.S. 38-13-201(1)(b)", "https://colorado.public.law/statutes/crs_38-13-201"),
// not the day that the law began. The insider and certificate rows were read on December 26, 2026.
  r("insider-one", BANKS, "Loans to one insider", "All loans to one director, officer or large owner, with their companies, when no special security backs them. This is a part of the owners' money.", "percent", "15", "12 CFR 215.2(i) and 215.4(c)", cfr("215.4")),
  r("insider-all", BANKS, "Loans to all insiders together", "All loans to all insiders. This is a part of the owners' money.", "percent", "100", "12 CFR 215.4(d)(1)", cfr("215.4")),
  r("insider-board-floor", BANKS, "Board yes for an insider: lowest line", "Below this, a loan to an insider never needs the board first.", "cents", "2500000", "12 CFR 215.4(b)(1)", cfr("215.4")),
  r("insider-board-part", BANKS, "Board yes for an insider: part of owners' money", "Above this part of the owners' money, the whole board must say yes first.", "percent", "5", "12 CFR 215.4(b)(1)", cfr("215.4")),
  r("insider-board-top", BANKS, "Board yes for an insider: always above", "Above this, the board must always say yes first.", "cents", "50000000", "12 CFR 215.4(b)(2)", cfr("215.4")),
  r("insider-line-months", BANKS, "How long a board yes for an insider's line lasts", "Money can go out of an insider's line that needed the board only within this many months of the board's yes. Then the board must say yes again.", "months", "14", "12 CFR 215.4(b)(3)", cfr("215.4")),
  r("insider-board", ["cu"], "Board yes for a loan to an official", "When an official's loans are above this, the board must say yes. Pledged savings would add to it; this program does not count them.", "cents", "2000000", "12 CFR 701.21(d)(4)", cfr("701.21")),
  r("insider-terms", ALL, "Same terms for insiders", "An insider must not get a lower rate than others: it is compared with loans to people who are not insiders, the same kind of borrower, with a number of months within one quarter.", "yes", "1", "12 CFR 215.4(a) and 701.21(d)(5)", cfr("215.4")),
  r("cd-notice", BANKS, "Letter before a certificate ends", "The owner gets a letter this many calendar days before the certificate ends.", "days", "30", "12 CFR 1030.5(b)", cfr("1030.5")),
  r("cd-notice", ["cu"], "Letter before a certificate ends", "The member gets a letter this many calendar days before the certificate ends.", "days", "30", "12 CFR 707.5(b)", cfr("707.5")),
  r("insured-limit", BANKS, "Deposit insurance limit", "Money in accounts of one customer above this amount is not insured by the FDIC.", "cents", "25000000", "12 CFR 330.1(o)", cfr("330.1")),
  r("insured-limit", ["cu"], "Share insurance limit", "Money in accounts of one member above this amount is not insured by the NCUSIF.", "cents", "25000000", "12 CFR 745.1", cfr("745.1")),
  r("min-cet1", ["bank", "npo"], "Common equity tier 1 ratio", "The full risk test needs this much common equity against risk-weighted assets.", "percent", "4.5", "12 CFR 324.10(a)(1)(i)", cfr("324.10")),
  r("min-tier1", ["bank", "npo"], "Tier 1 ratio", "The full risk test needs this much tier 1 capital against risk-weighted assets.", "percent", "6", "12 CFR 324.10(a)(1)(ii)", cfr("324.10")),
  r("min-total", ["bank", "npo"], "Total capital ratio", "The full risk test needs this much total capital against risk-weighted assets.", "percent", "8", "12 CFR 324.10(a)(1)(iii)", cfr("324.10")),
  r("capital-buffer", ["bank", "npo"], "Capital conservation buffer", "This much more common equity is needed above the minimum ratios, or payouts are limited.", "percent", "2.5", "12 CFR 324.11(a)(2)", cfr("324.11")),
  r("cu-complex", ["cu"], "Complex credit union line", "A credit union at or below this size of assets does not do the risk-based capital test.", "cents", "50000000000", "12 CFR 702.103", cfr("702.103")),
  r("cu-rbc-well", ["cu"], "Risk-based capital, well capitalized", "A complex credit union needs this risk-based capital ratio to be well capitalized.", "percent", "10", "12 CFR 702.102(a)(1)(i)(B)", cfr("702.102")),
  r("cu-rbc-adequate", ["cu"], "Risk-based capital, adequately capitalized", "A complex credit union needs this risk-based capital ratio to be adequately capitalized.", "percent", "8", "12 CFR 702.102(a)(2)(ii)", cfr("702.102")),
  r("cre-construction", ["bank", "npo", "city"], "Building and land loans", "The 2006 interagency guidance calls this a concentration when construction and land development loans reach this part of total capital.", "percent", "100", "Interagency Guidance on Concentrations in Commercial Real Estate Lending, 71 FR 74580 (Dec. 12, 2006), FDIC FIL-104-2006", "https://www.fdic.gov/news/financial-institution-letters/2006/fil06104.html"),
  r("cre-total", ["bank", "npo", "city"], "Commercial real estate loans", "The 2006 interagency guidance calls this a concentration when CRE loans reach this part of total capital and grew 50% or more in 36 months.", "percent", "300", "Interagency Guidance on Concentrations in Commercial Real Estate Lending, 71 FR 74580 (Dec. 12, 2006), FDIC FIL-104-2006", "https://www.fdic.gov/news/financial-institution-letters/2006/fil06104.html"),
  r("cash-same-day", ALL, "Cash in one day counts together", "Several cash moves by or for one person in one day count as one when the total is more than this amount.", "cents", "1000000", "31 CFR 1010.313(b)", cfr31("1010.313")),
  r("ctr-days", ALL, "Large cash report time", "File the large cash report within this many calendar days after the cash day.", "calendar-days", "15", "31 CFR 1010.306(a)(1)", cfr31("1010.306")),
  r("ctr-keep", ALL, "Keep large cash reports", "Keep a copy of each large cash report for this many years.", "years", "5", "31 CFR 1010.306(a)(2)", cfr31("1010.306")),
  r("exempt-review", ALL, "Excused business review", "Review each excused business at least once a year.", "years", "1", "31 CFR 1020.315(d)", cfr31("1020.315")),
  r("ofac-block-days", ALL, "Blocked property report time", "Report blocked property to OFAC within this many business days.", "days", "10", "31 CFR 501.603(b)(1)(i)", cfr31("501.603")),
  r("ofac-annual-held", ALL, "Blocked property yearly date", "The yearly report covers blocked property held on this date.", "text", "June 30", "31 CFR 501.603(b)(2)(i)", cfr31("501.603")),
  r("ofac-annual-due", ALL, "Blocked property yearly report due", "The yearly blocked property report is due by this date.", "text", "September 30", "31 CFR 501.603(b)(2)(i)", cfr31("501.603")),
  r("sar-days", ALL, "Suspicious activity report time", "File a suspicious activity report within this many calendar days after the bank first sees the facts.", "calendar-days", "30", "31 CFR 1020.320(b)(3); 12 CFR 21.11(d)", cfr31("1020.320")),
  r("sar-days-no-suspect", ALL, "Extra time with no suspect", "If no suspect is known on the first day, filing can wait this many more calendar days.", "calendar-days", "30", "31 CFR 1020.320(b)(3)", cfr31("1020.320")),
  r("sar-max-days", ALL, "Longest time to file", "Never more than this many calendar days after the bank first sees the facts.", "calendar-days", "60", "31 CFR 1020.320(b)(3)", cfr31("1020.320")),
  r("sar-keep", ALL, "Keep a suspicious activity report", "Keep a copy and the papers behind it for this many years after filing.", "years", "5", "31 CFR 1020.320(d); 12 CFR 21.11(g)", cfr31("1020.320")),
  r("sar-review-days", ALL, "Check again after a report", "Suggested practice, not a rule: look again after this many calendar days to see if the activity continued.", "calendar-days", "90", "FinCEN SAR Filing Instructions, Continuing Reports", "https://bsaefiling.fincen.gov/resources/FinCENSARFilingInstructions.pdf"),
  r("req314-days", ALL, "Government name request answer time", "Answer a government name request within this many calendar days after it is posted.", "calendar-days", "14", "31 CFR 1010.520; FinCEN 314(a) fact sheet", "https://www.fincen.gov/system/files/shared/314afactsheet.pdf"),
  r("req314-accounts", ALL, "Government name request account search", "Search accounts kept during this many months before the request.", "months", "12", "31 CFR 1010.520(b)(3)(i)", cfr31("1010.520")),
  r("req314-transactions", ALL, "Government name request transaction search", "Search transactions during this many months before the request.", "months", "6", "31 CFR 1010.520(b)(3)(i)", cfr31("1010.520")),
  r("wire-record", ALL, "Wire records", "Keep a record of each wire of this amount or more, with the sender, the receiver and the bank.", "cents", "300000", "31 CFR 1020.410(a)", "https://www.ecfr.gov/current/title-31/section-1020.410"),
  r("wire-keep", ALL, "How long to keep wire records", "Keep each wire record for this many years.", "years", "5", "31 CFR 1010.430(d)", "https://www.ecfr.gov/current/title-31/section-1010.430"),
  r("stop-days", ALL, "Stop a repeat payment", "A person can stop a repeat payment from their account if they tell the bank this many business days before.", "days", "3", "12 CFR 1005.10(c)", cfr("1005.10")),
  r("unauthorized-days", ALL, "A debit that was not allowed", "A person's bank can send back a debit that the person did not allow for this many calendar days from the day it settled.", "days", "60", "Nacha, return reasons R10 and R11", "https://www.nacha.org/rules/differentiating-unauthorized-return-reasons"),
  r("return-days", ALL, "Time to send an entry back", "A bank has this many banking days to send back most entries, such as one with not enough money.", "days", "2", "Nacha, public page on claims and returns", "https://www.nacha.org/rules/limitation-warranty-claims"),
  r("dishonor-days", ALL, "Time to refuse a return", "The bank that sent a transfer has this many banking days after the return came to say that it was wrong. The public list also gives other limits in its table; the program uses the number in its text.", "days", "5", "Modern Treasury, public list of ACH return codes (it explains the Nacha rules)", "https://www.moderntreasury.com/learn/ach-return-code-reference"),
  r("contest-days", ALL, "Time to answer a refused return", "The bank that sent a return has this many banking days to say that the return was right.", "days", "2", "Modern Treasury, public list of ACH return codes (it explains the Nacha rules)", "https://www.moderntreasury.com/learn/ach-return-code-reference"),
  r("same-day-limit", ALL, "Largest same-day transfer", "One same-day transfer can be at most this large.", "cents", "100000000", "Federal Reserve page on Same Day ACH", "https://www.frbservices.org/resources/resource-centers/same-day-ach", START, "2027-09-16"),
  r("same-day-limit", ALL, "Largest same-day transfer", "One same-day transfer can be at most this large.", "cents", "1000000000", "Nacha, new rules", "https://www.nacha.org/rules", "2027-09-17"),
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
  // Lending papers and protection (area "origination").
  r("answer-days", ALL, "Answer to a loan application", "A lender must answer a full application in this many days.", "calendar-days", "30", "12 CFR 1002.9(a)(1)", cfr("1002.9")),
  r("counter-days", ALL, "Answer to our counteroffer", "If the borrower does not accept a counteroffer, the no letter is due in this many days.", "calendar-days", "90", "12 CFR 1002.9(a)(1)(iv)", cfr("1002.9")),
  r("keep-person", ALL, "Keep a person's application", "Keep the papers this long after the answer.", "months", "25", "12 CFR 1002.12(b)(1)", cfr("1002.12")),
  r("keep-business", ALL, "Keep a business application", "Keep the papers this long after the answer.", "months", "12", "12 CFR 1002.12(b)(1)", cfr("1002.12")),
  r("estimate-days", ALL, "Loan Estimate", "A home loan estimate goes out this soon after the application.", "days", "3", "12 CFR 1026.19(e)(1)(iii)(A)", cfr("1026.19")),
  r("estimate-before", ALL, "Loan Estimate before signing", "The estimate goes out at least this many days (all days but Sundays and holidays) before signing.", "calendar-days", "7", "12 CFR 1026.19(e)(1)(iii)(B)", cfr("1026.19")),
  r("closing-before", ALL, "Closing Disclosure before signing", "The borrower gets it at least this many days (all days but Sundays and holidays) before signing.", "calendar-days", "3", "12 CFR 1026.19(f)(1)(ii)", cfr("1026.19")),
  r("apr-tolerance", ALL, "Annual percentage rate may be off by", "The disclosed annual percentage rate is still accurate if it is off by no more than this many percentage points, up or down.", "percent", "0.125", "12 CFR 1026.22(a)(2)", cfr("1026.22")),
  r("apr-tolerance-irregular", ALL, "Annual percentage rate may be off by, irregular loan", "For a loan with unequal payments or periods, the disclosed rate is still accurate if it is off by no more than this many percentage points.", "percent", "0.25", "12 CFR 1026.22(a)(3)", cfr("1026.22")),
  r("cancel-days", ALL, "Right to cancel a loan on your home", "The borrower may cancel for this many days (all days but Sundays and holidays). No money goes out before.", "calendar-days", "3", "12 CFR 1026.23(a)(3)", cfr("1026.23")),
  r("line-cancel-days", ALL, "Right to cancel a home equity line", "The borrower may cancel a new home equity line, or a higher limit, for this many days (all days but Sundays and holidays). No money goes out before.", "calendar-days", "3", "12 CFR 1026.15(a)(3)", cfr("1026.15")),
  r("military-cap", ALL, "Highest total cost for military borrowers", "The military annual percentage rate, with fees, cannot be higher.", "percent", "36", "32 CFR 232.4(b)", "https://www.ecfr.gov/current/title-32/section-232.4"),
  r("service-rate", ALL, "Rate on older debts in military service", "A debt made before service cannot bear more than this rate during service.", "percent", "6", "50 USC 3937(a)", "https://www.law.cornell.edu/uscode/text/50/3937"),
  r("flood-max-home", ALL, "Most federal flood insurance for a home", "For a building of one to four homes.", "cents", "25000000", "42 USC 4013(b)(2)", "https://www.law.cornell.edu/uscode/text/42/4013"),
  r("flood-max-other", ALL, "Most federal flood insurance for other buildings", "For a building that is not a home.", "cents", "50000000", "42 USC 4013(b)(4)", "https://www.law.cornell.edu/uscode/text/42/4013"),
  r("flood-force", ["bank", "npo", "city"], "Forced flood insurance", "If the borrower does not buy it this long after our notice, the lender buys it.", "calendar-days", "45", "12 CFR 339.7(a)", cfr("339.7")),
  r("flood-force", ["cu"], "Forced flood insurance", "If the borrower does not buy it this long after our notice, the lender buys it.", "calendar-days", "45", "12 CFR 760.7(a)", cfr("760.7")),
  r("claim-years", ALL, "A filed claim on goods lasts", "A UCC-1 filing ends after five years unless it is continued.", "months", "60", "UCC 9-515(a), Colorado 4-9-515", "https://colorado.public.law/statutes/crs_4-9-515"),
  r("release-days", ALL, "Release of a claim on a house or land", "After payoff, record the release within this many days.", "calendar-days", "90", "C.R.S. 38-35-124(1)", "https://colorado.public.law/statutes/crs_38-35-124"),
  r("hmda-assets", ALL, "Home loan data: asset limit", "A lender with this much or less does not collect home loan data for 2026.", "cents", "5900000000", "12 CFR 1003, comment 2(g)-2", cfr("1003.2")),
  r("hmda-loans", ALL, "Home loan data: number of loans", "Report only with at least this many home loans in each of the two years before.", "number", "25", "12 CFR 1003.2(g)(1)(v)", cfr("1003.2")),
  // Community lending (CRA) and holding company reports. Read December 26, 2026. The 2023 CRA rule is enjoined;
  // these are the thresholds in the rule that applies, adjusted for 2026 by 91 FR 509.
  r("cra-small", ["bank", "npo"], "Small bank for community lending", "A bank that had assets below this amount on December 31 in either of the prior two years is a small bank under the community lending rule (CRA). The agency adjusts the amount each year.", "cents", "164900000000", "12 CFR 25.12(u); 12 CFR 345.12(u); 91 FR 509 (Jan. 7, 2026)", cfr("25.12"), "2026-01-07"),
  r("cra-intermediate", ["bank", "npo"], "Intermediate small bank for community lending", "A small bank that had assets of at least this amount on December 31 in both of the prior two years is an intermediate small bank under the community lending rule (CRA).", "cents", "41200000000", "12 CFR 25.12(u); 12 CFR 345.12(u); 91 FR 509 (Jan. 7, 2026)", cfr("25.12"), "2026-01-07"),
  r("cra-large", ["bank", "npo"], "Large bank for community lending", "A bank at or above the small-bank threshold on December 31 in both of the prior two years is a large bank under the community lending rule (CRA).", "cents", "164900000000", "12 CFR 25.12(u); 12 CFR 345.12(u); 91 FR 509 (Jan. 7, 2026)", cfr("25.12"), "2026-01-07"),
  r("cra-revenue", ["bank", "npo"], "Revenue limit for a small business or farm", "A loan to a business or farm with gross annual revenue at or below this amount is in the small business or small farm group of the community lending rule.", "cents", "100000000", "12 CFR 25.42(b)(1)(iv); 12 CFR 345.42(b)(1)(iv)", cfr("25.42")),
  r("cra-eval-days", ["bank", "npo"], "Public file: latest evaluation", "Put the public part of the latest community lending evaluation in the public file within this many business days after you get it.", "days", "30", "12 CFR 25.43(a)(2)", cfr("25.43")),
  r("cra-branch-days", ["bank", "npo"], "Public file at a branch", "A branch without a website must give its public file within this many calendar days of a request.", "calendar-days", "5", "12 CFR 25.43(c)(2)(ii)(B)", cfr("25.43")),
  r("fdic-insured", ["bank", "npo"], "Insured amount for one depositor", "The standard maximum deposit insurance amount (SMDIA) for one depositor in one ownership category.", "cents", "25000000", "12 CFR 330.1(o)", cfr("330.1")),
  r("y6-days", ["bank", "npo"], "Annual holding company report (FR Y-6)", "The top-tier holding company files the annual report (FR Y-6) within this many calendar days after its fiscal year ends.", "calendar-days", "90", "FR Y-6 general instructions", "https://www.federalreserve.gov/apps/reportingforms/Report/Index/FR_Y-6"),
  r("y6-audit", ["bank", "npo"], "Audit of a holding company", "A top-tier holding company at or above this size must have an annual audit of its consolidated statements.", "cents", "50000000000", "FR Y-6 general instructions", "https://www.federalreserve.gov/apps/reportingforms/Report/Index/FR_Y-6"),
  r("y9sp-days", ["bank", "npo"], "Small holding company report (FR Y-9SP)", "A small holding company files FR Y-9SP within this many calendar days after June 30 and December 31.", "calendar-days", "45", "FR Y-9SP instructions", "https://www.federalreserve.gov/apps/reportingforms/Report/Index/FR_Y-9SP"),
  r("y9sp-assets", ["bank", "npo"], "Small holding company size", "A holding company with total consolidated assets below this amount files FR Y-9SP. At or above it, the company files FR Y-9C and FR Y-9LP.", "cents", "300000000000", "FR Y-9SP instructions", "https://www.federalreserve.gov/apps/reportingforms/Report/Index/FR_Y-9SP"),
  r("y10-days", ["bank", "npo"], "Change in holding company structure (FR Y-10)", "A holding company files FR Y-10 within this many calendar days after a reportable change in its structure.", "calendar-days", "30", "FR Y-10 instructions", "https://www.federalreserve.gov/apps/reportingforms/Report/Index/FR_Y-10"),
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
// We read each source on December 25 or 26, 2026. `from` is the first day that this program uses the number,
  r("backup-withholding", ALL, "Tax held back from interest", "Without a good tax number, this part of each interest payment goes to the IRS.", "percent", "24", "26 USC 3406 and IRS Publication 1281", "https://www.irs.gov/pub/irs-pdf/p1281.pdf"),
  r("b-notice-start", ALL, "Start holding tax back after a notice from the IRS", "Holding back starts at the latest this many business days after the notice about a wrong tax number.", "days", "30", "IRS Publication 1281", "https://www.irs.gov/pub/irs-pdf/p1281.pdf"),
  r("b-notice-send", ALL, "Send a B notice after the IRS writes", "Send the B notice to the customer within this many business days after the notice from the IRS.", "days", "15", "IRS Publication 1281, question 15", "https://www.irs.gov/pub/irs-pdf/p1281.pdf"),
  r("form-1098", ALL, "Home loan interest form", "Send a form 1098 for this much home loan interest or more in a year.", "cents", "60000", "IRS instructions for Form 1098", "https://www.irs.gov/pub/irs-pdf/i1098.pdf"),
  r("form-1099c", ALL, "Forgiven debt form", "Send a form 1099-C when we forgive this much debt or more.", "cents", "60000", "IRS instructions for Forms 1099-A and 1099-C", "https://www.irs.gov/pub/irs-pdf/i1099ac.pdf"),
  r("error-days", ALL, "Time to decide an electronic payment case", "Decide in this time, or give the money back for now.", "days", "10", "12 CFR 1005.11(c)(1)", cfr("1005.11")),
  r("error-days-new", ALL, "The same for a new account", "For a payment in the first 30 days after the first deposit.", "days", "20", "12 CFR 1005.11(c)(3)(i)", cfr("1005.11")),
  r("error-long", ALL, "Longest time for a case", "Only with the money given back for now.", "calendar-days", "45", "12 CFR 1005.11(c)(2)", cfr("1005.11")),
  r("error-long-new", ALL, "Longest time for a new account or a card payment", "Also for payments that started outside the country.", "calendar-days", "90", "12 CFR 1005.11(c)(3)(ii)", cfr("1005.11")),
  r("error-tell", ALL, "Tell the customer about money given back for now", "After we put the money back.", "days", "2", "12 CFR 1005.11(c)(2)(ii)", cfr("1005.11")),
  r("error-answer", ALL, "Send the result", "After we finish looking into it.", "days", "3", "12 CFR 1005.11(c)(1)", cfr("1005.11")),
  r("error-honor", ALL, "Payments we still make after we take money back", "The customer gets this long after the notice.", "days", "5", "12 CFR 1005.11(d)(2)(ii)", cfr("1005.11")),
  r("error-notice", ALL, "Time for the customer to report", "After we send the first statement that shows the payment.", "calendar-days", "60", "12 CFR 1005.11(b)(1)(i)", cfr("1005.11")),
  r("large-check", ALL, "A large check deposit", "The part of one day's check deposits above this may be held longer.", "cents", "672500", "12 CFR 229.13(b)", cfr("229.13")),
  r("loss-soon", ALL, "Most the customer loses after a quick report", "A lost card or code, reported soon.", "cents", "5000", "12 CFR 1005.6(b)(1)", cfr("1005.6")),
  r("loss-soon-days", ALL, "What a quick report is", "Business days after the customer learns of the loss.", "days", "2", "12 CFR 1005.6(b)(1)", cfr("1005.6")),
  r("loss-late", ALL, "Most the customer loses after a late report", "A lost card or code, reported later.", "cents", "50000", "12 CFR 1005.6(b)(2)", cfr("1005.6")),
  r("complaint-days", ALL, "Answer a complaint", "The time that the consumer bureau's website names.", "calendar-days", "15", "CFPB complaint process", "https://www.consumerfinance.gov/complaint/process/"),
  r("complaint-long", ALL, "Longest time for a complaint", "When the answer needs more time.", "calendar-days", "60", "CFPB complaint process", "https://www.consumerfinance.gov/complaint/process/"),
  r("loan-error-ack", ALL, "Say that we got a home loan error notice", "Business days.", "days", "5", "12 CFR 1024.35(d)", cfr("1024.35")),
  r("loan-error-answer", ALL, "Answer a home loan error notice", "Business days.", "days", "30", "12 CFR 1024.35(e)(3)", cfr("1024.35")),
  r("tax-deposit-day", ALL, "Day to send held-back tax to the IRS", "A small payer sends held-back tax by this day of the next month, on the monthly schedule.", "number", "15", "IRS Instructions for Form 945 (2026), Depositing Withheld Taxes", "https://www.irs.gov/pub/irs-pdf/i945.pdf"),
  r("arm-first-days", ALL, "Early letter before the first rate change", "For a home loan, write at least this many days before the first payment at the new rate (and at most 240).", "days", "210", "12 CFR 1026.20(d)", cfr("1026.20")),
  r("arm-days", ALL, "Letter before a new payment", "For a home loan, write at least this many days before the first payment at the new rate (and at most 120).", "days", "60", "12 CFR 1026.20(c)", cfr("1026.20")),
  r("statement-days", ALL, "Time to pay a credit line bill", "A person gets the statement at least this many days before the payment counts as late.", "days", "14", "12 CFR 1026.5(b)(2)(ii)", cfr("1026.5")),
  r("sba-small-loan", ALL, "Small SBA loan", "Up to this size a loan counts as small.", "cents", "15000000", "13 CFR 120.210", "https://www.ecfr.gov/current/title-13/section-120.210"),
  r("sba-share-small", ALL, "Most that the SBA promises on a small loan", "The largest promised part.", "percent", "85", "13 CFR 120.210", "https://www.ecfr.gov/current/title-13/section-120.210"),
  r("sba-share-large", ALL, "Most that the SBA promises on a larger loan", "The largest promised part. The law has some exceptions that this program does not offer.", "percent", "75", "13 CFR 120.210", "https://www.ecfr.gov/current/title-13/section-120.210"),
  r("sba-middle-loan", ALL, "Middle SBA loan", "Up to this size the middle first fee applies.", "cents", "70000000", "13 CFR 120.220(a)", "https://www.ecfr.gov/current/title-13/section-120.220"),
  r("sba-jumbo-loan", ALL, "First SBA fee step", "The first fee is higher for the promised part above this much, on a loan of more than 700,000 dollars.", "cents", "100000000", "13 CFR 120.220(a)(1)(iv) and SBA Information Notice 5000-881797", "https://www.sba.gov/document/information-notice-5000-881797-fy-2027-7a-program-fees/"),
  r("sba-fee-small", ALL, "First SBA fee, small loan", "The most, as a part of the promised amount, for a loan longer than a year.", "percent", "2", "13 CFR 120.220(a)(1)(i) and SBA Information Notice 5000-881797", "https://www.sba.gov/document/information-notice-5000-881797-fy-2027-7a-program-fees/"),
  r("sba-fee-middle", ALL, "First SBA fee, middle loan", "The most, as a part of the promised amount.", "percent", "3", "13 CFR 120.220(a)(1)(ii) and SBA Information Notice 5000-881797", "https://www.sba.gov/document/information-notice-5000-881797-fy-2027-7a-program-fees/"),
  r("sba-fee-large", ALL, "First SBA fee, large loan", "The most, as a part of the promised amount up to 1,000,000 dollars.", "percent", "3.5", "13 CFR 120.220(a)(1)(iii) and SBA Information Notice 5000-881797", "https://www.sba.gov/document/information-notice-5000-881797-fy-2027-7a-program-fees/"),
  r("sba-fee-jumbo", ALL, "Extra first SBA fee, very large loan", "Added for the promised part above 1,000,000 dollars.", "percent", "0.25", "13 CFR 120.220(a)(1)(iv) and SBA Information Notice 5000-881797", "https://www.sba.gov/document/information-notice-5000-881797-fy-2027-7a-program-fees/"),
  r("sba-fee-short", ALL, "First SBA fee, short loan", "The most, as a part of the promised amount, for a loan of 12 months or less.", "percent", "0.25", "13 CFR 120.220(a)(1) and SBA Information Notice 5000-881797", "https://www.sba.gov/document/information-notice-5000-881797-fy-2027-7a-program-fees/"),
  r("sba-max-loan", ALL, "Largest SBA 7(a) loan", "The largest gross loan amount for one SBA 7(a) loan.", "cents", "500000000", "13 CFR 120.151", "https://www.ecfr.gov/current/title-13/section-120.151"),
  r("sba-max-guarantee", ALL, "Most the SBA promises to one borrower", "All SBA promised parts of loans to one borrower and its companies together.", "cents", "375000000", "13 CFR 120.151", "https://www.ecfr.gov/current/title-13/section-120.151"),
  r("sba-yearly-fee", ALL, "Most for the yearly SBA fee", "A part of the promised money that is still owed. The borrower cannot be charged it.", "percent", "0.55", "13 CFR 120.220(f) and SBA Information Notice 5000-881797", "https://www.sba.gov/document/information-notice-5000-881797-fy-2027-7a-program-fees/"),
  r("fsa-share", ALL, "Most that the Farm Service Agency promises", "The usual largest promised part of a farm loan. Some special loans get more; this program does not offer them.", "percent", "90", "7 CFR 762.129(a)", "https://www.ecfr.gov/current/title-7/section-762.129"),
  r("hmda-partial-closed", ALL, "Home loan data: small lender part-exemption, closed-end", "An insured bank or credit union that made fewer than this many closed-end home loans in each of the two years before may leave out optional home loan data.", "number", "500", "12 CFR 1003.3(d)(2)", cfr("1003.3")),
  r("hmda-partial-open", ALL, "Home loan data: small lender part-exemption, open-end", "The same part-exemption for open-end lines of credit: fewer than this many in each of the two years before.", "number", "500", "12 CFR 1003.3(d)(3)", cfr("1003.3")),
  r("hmda-open-min", ALL, "Home loan data: home equity lines in the file", "Open-end lines of credit are reported only when the lender opened at least this many in each of the two years before.", "number", "200", "12 CFR 1003.3(c)(12)", cfr("1003.3")),
  r("form-1099r", ALL, "Retirement payout form", "Send a form 1099-R for a retirement payout of this much or more in a year.", "cents", "1000", "IRS Instructions for Forms 1099-R and 5498 (2026)", "https://www.irs.gov/instructions/i1099r"),
  r("stop-oral-days", ALL, "A stop by voice without writing", "A bank may ask for a written confirmation of a stop given by voice. Without it, the stop ends after this many calendar days.", "calendar-days", "14", "12 CFR 1005.10(c)(2)", cfr("1005.10")),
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
