// Legal limits. Each number is a setting with dates, so a law can change without new code.
// We read each source on December 25, 2026. `from` is the first day that this program uses the number,
// not the day that the law began. The insider and certificate rows were read on December 26, 2026.
import { add } from "./money.ts";
import type { Cents } from "./money.ts";
import type { Day } from "./dates.ts";

export type Kind = "bank" | "cu" | "npo" | "city";
export const KINDS: readonly Kind[] = ["bank", "cu", "npo", "city"];
export const KIND_NAME: Record<Kind, string> = { bank: "Community bank", cu: "Credit union", npo: "Nonprofit-owned bank", city: "City bank (extra)" };

export interface Rule { id: string; kinds: Kind[]; name: string; plain: string; unit: "percent" | "cents" | "days" | "yes"; value: string; from: Day; to: Day | null; cite: string; url: string }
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
  r("stop-days", ALL, "Stop a repeat payment", "A person can stop a repeat payment from their account if they tell the bank this many business days before.", "days", "3", "12 CFR 1005.10(c)", cfr("1005.10")),
  r("unauthorized-days", ALL, "A debit that was not allowed", "A person's bank can send back a debit that the person did not allow for this many calendar days from the day it settled.", "days", "60", "Nacha, return reasons R10 and R11", "https://www.nacha.org/rules/differentiating-unauthorized-return-reasons"),
  r("return-days", ALL, "Time to send an entry back", "A bank has this many banking days to send back most entries, such as one with not enough money.", "days", "2", "Nacha, public page on claims and returns", "https://www.nacha.org/rules/limitation-warranty-claims"),
  r("same-day-limit", ALL, "Largest same-day transfer", "One same-day transfer can be at most this large.", "cents", "100000000", "Federal Reserve page on Same Day ACH", "https://www.frbservices.org/resources/resource-centers/same-day-ach", START, "2027-09-16"),
  r("same-day-limit", ALL, "Largest same-day transfer", "One same-day transfer can be at most this large.", "cents", "1000000000", "Nacha, new rules", "https://www.nacha.org/rules", "2027-09-17"),
  r("cash-report", ALL, "Large cash report", "Report a person who uses more than this much cash in one day.", "cents", "1000000", "31 CFR 1010.311", "https://www.ecfr.gov/current/title-31/section-1010.311"),
  r("insider-one", BANKS, "Loans to one insider", "All loans to one director, officer or large owner, with their companies, when no special security backs them. This is a part of the owners' money.", "percent", "15", "12 CFR 215.2(i) and 215.4(c)", cfr("215.4")),
  r("insider-all", BANKS, "Loans to all insiders together", "All loans to all insiders. This is a part of the owners' money.", "percent", "100", "12 CFR 215.4(d)(1)", cfr("215.4")),
  r("insider-board-floor", BANKS, "Board yes for an insider: lowest line", "Below this, a loan to an insider never needs the board first.", "cents", "2500000", "12 CFR 215.4(b)(1)", cfr("215.4")),
  r("insider-board-part", BANKS, "Board yes for an insider: part of owners' money", "Above this part of the owners' money, the whole board must say yes first.", "percent", "5", "12 CFR 215.4(b)(1)", cfr("215.4")),
  r("insider-board-top", BANKS, "Board yes for an insider: always above", "Above this, the board must always say yes first.", "cents", "50000000", "12 CFR 215.4(b)(2)", cfr("215.4")),
  r("insider-board", ["cu"], "Board yes for a loan to an official", "When an official's loans are above this, the board must say yes. Pledged savings would add to it; this program does not count them.", "cents", "2000000", "12 CFR 701.21(d)(4)", cfr("701.21")),
  r("insider-terms", ALL, "Same terms for insiders", "An insider must not get a better rate than others get.", "yes", "1", "12 CFR 215.4(a) and 701.21(d)(5)", cfr("215.4")),
  r("cd-notice", BANKS, "Letter before a certificate ends", "The owner gets a letter this many calendar days before the certificate ends.", "days", "30", "12 CFR 1030.5(b)", cfr("1030.5")),
  r("cd-notice", ["cu"], "Letter before a certificate ends", "The member gets a letter this many calendar days before the certificate ends.", "days", "30", "12 CFR 707.5(b)", cfr("707.5")),
  r("tax-form", ALL, "Interest tax form", "Send a form 1099-INT for this much interest or more in a year.", "cents", "1000", "IRS instructions for Form 1099-INT", "https://www.irs.gov/instructions/i1099int"),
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
