# Tax and public-accounting analysis: city-owned bank, Colorado home rule city (~120,000 people)

Date: 2026-12-23. Research for counsel and CPAs, not tax or legal advice. No ruling exists for this exact project.

**Marks.** [read] = I read the primary text (statute, rule, ruling, case or audited report; statutes mostly on Cornell LII or colorado.public.law copies). [secondary] = from a summary, news item, firm alert, or a ruling as quoted inside another document I read. [inference] = my reasoning from read sources; an expert must test it.
**Colorado statute copies** come from the 2024 books (site access date May 2025). Constitution copies are dated Jan 1, 2025. Check both against the 2026 official text.

---

## 0. Conclusions

| Form | Federal income tax | Colorado income tax | Property / sales tax | TABOR | Accounting | Confidence |
|---|---|---|---|---|---|---|
| (a) City department / enterprise fund | Not taxable: the income is the city's own | Not taxable | Property exempt; sales exemption covers "governmental capacities only" | Enterprise if under 10% grants; year-1 capital is the risk | Enterprise fund, inside the primary government | High on tax. Low that a charter or FDIC insurance is available in this form |
| (b) Authority / political subdivision | Likely not taxable: integral part, or s.115. **Get a private letter ruling (PLR)** | Follows federal | Exempt as a political subdivision; same sales caution | Same; it must have no taxing power | Component unit, probably discrete | Medium-high if no private owner and only incidental private benefit |
| (c) Stock bank owned 100% by city or authority | Is a corporation by regulation, no election out. Income excluded **only if s.115 is met** | Follows federal | Not automatic: the owner of the property is the bank, not the city | Can be an enterprise (*Fixed Base Operators*) | Component unit; GASB 90 decides investment or component unit | Medium. **PLR essential** |
| (d) 501(c)(3)-owned or nonprofit | A deposit bank is very unlikely to be a 501(c)(3). A charity can own a *taxable* bank | Same as federal | Charitable-use tests | Outside TABOR only if not government-owned/controlled | FASB, unless it meets the definition of a government | High that the bank itself is taxable |
| (e) Ordinary bank | 21% | 4.4% for 2026; up to 8.4% from 2027 | Taxable | n/a | FASB, CECL | High |

**Recommendation.** Use (b), a statutory public authority with no stock, no private owner and no taxing power, with all residual value going to the city. Ask the IRS for a PLR before opening. Run the financial model twice, tax-free and fully taxed. The bank must still make sense in the taxed case until the PLR is in hand.

**Tax is not what decides profitability in the early years.** A bank with losses pays no income tax in any form. The exemption is worth roughly 24% to 27% of pre-tax profit once there is profit (section 9).

---

## 1. Federal income tax

### 1.1 Three different theories. Do not mix them.

**Theory A: the income is the city's own (integral part).**
- Rev. Rul. 87-2 [read]: income earned by a state, a political subdivision, "or an integral part of a state or political subdivision" is generally not taxable without specific statutory authorization. It cites Rev. Ruls. 71-131 and 71-132 (state liquor stores, a commercial business). https://www.eitc.irs.gov/pub/irs-tege/rr87-002.pdf
- Its integral-part facts: government creates it, picks and removes its board, controls its investments and spending, monitors daily operation, and can abolish it. [read]
- Treas. Reg. 301.7701-1(a)(3) [read]: an entity formed under local law is not always a separate entity for tax; one wholly owned by a State is not recognized if it is an integral part of the State. https://www.law.cornell.edu/cfr/text/26/301.7701-1
- *Michigan v. United States*, 40 F.3d 817 (6th Cir. 1994) [read in part]: a state education trust taking money from private buyers was held not taxable on its investment income. The court quoted the six Rev. Rul. 57-128 factors and declined to treat corporate form or separate funds as decisive. There was a dissent, and it does not bind courts in Colorado (10th Circuit). https://static.case.law/f3d/40/cases/0817-01.json

**Theory B: IRC s.115(1).** For a *separate* entity.
- Text [read]: gross income does not include income "derived from any public utility or the exercise of any essential governmental function and accruing to a State or any political subdivision thereof". https://www.law.cornell.edu/uscode/text/26/115
- Rev. Rul. 77-261 [read]: a state investment fund for state and local cash. Income is excluded, **but the fund is classed as a corporation and must file a federal return each year**. https://www.stayexempt.irs.gov/pub/irs-tege/rr77-261.pdf
- Rev. Rul. 90-74 [secondary, as described in PLR 202552001, which I read]: a risk pool of political subdivisions qualifies because pooling is an essential function, private interests do not participate or benefit except for incidental benefits, and income accrues to political subdivisions. https://www.irs.gov/pub/irs-wd/202552001.pdf
- PLR 202552001 (dated Sept 18, 2025) [read] shows the IRS still rules on s.115(1). It stresses the dissolution clause: assets only to a state, a subdivision, or a s.115 entity. PLRs bind only the taxpayer that asked (s.6110(k)(3)).

**Theory C: section 501(c)(3).** See 1.5. Not a good route for a deposit bank.

Rev. Rul. 57-128 factors (instrumentality) [secondary, quoted in *Michigan*, read]: (1) governmental purpose and function; (2) done on behalf of a state or subdivision; (3) any private interests, or whether government has the powers and interests of an owner; (4) control in public authority; (5) statutory authority exists; (6) financial autonomy and source of operating expenses.

### 1.2 The regulation that catches public banks: 301.7701-2(b)(5) and (6) [read]
https://www.law.cornell.edu/cfr/text/26/301.7701-2

A "corporation" includes:
- (b)(5) "A State-chartered business entity conducting banking activities, if any of its deposits are insured under the Federal Deposit Insurance Act ... or a similar federal statute".
- (b)(6) "A business entity wholly owned by a State or any political subdivision thereof ...".

Consequences:
1. **No check-the-box election.** A state-chartered, FDIC-insured bank is a corporation even if it is an LLC. It cannot be a disregarded arm of a nonprofit or a partnership.
2. **Being a corporation is classification, not taxation.** The corporation in Rev. Rul. 77-261 had excluded income. So (b)(5)/(6) and s.115 can both apply.
3. **It removes the fallback.** If s.115 fails, the bank owes full corporate tax at 21% (s.11(b)) [read]. The city cannot elect out.
4. **An uninsured bank escapes (b)(5) but not (b)(6)** if it is a wholly owned separate business entity.
5. **The rule only reaches a "business entity".** A true integral part is not a separate entity, so the rule should not reach it. [inference: this follows from 301.7701-1(a)(3), but I found no authority that says how (b)(5) works for an *insured, chartered* city department. This is a question for the PLR.]
6. Expect a Form 1120 or another return position each year, not silence. [77-261, read]

### 1.3 Can the income be tax free if private people benefit?

Two different questions:

| Question | Answer |
|---|---|
| May private people *own* a share or take profit? | No. That breaks Theory B and damages Theory A. No private stock, no profit share, no private residual on dissolution. |
| May private people be ordinary customers (loans, deposits)? | Not settled for a retail bank. State liquor stores sold to the public and were not taxed (71-131/71-132). *Michigan* accepted a fund that served private families. But *Maryland Savings-Share* went the other way. |

***Maryland Savings-Share Ins. Corp. v. United States*, 308 F. Supp. 761 (D. Md. 1970)** [read in part] is the case a hostile expert will use. A state-chartered nonprofit insuring private depositors failed s.115 on both accrual and essential function. https://static.case.law/f-supp/308/cases/0761-01.json
The Supreme Court, 400 U.S. 4 (1970), reversed on another issue but said the lower court "properly rejected" the s.115 and immunity claims [read]. https://static.case.law/us/400/cases/0004-01.json

How our facts differ, using that court's own reasons [read; application is inference]:
- There, no state money was in the capital, and the state had no claim on earnings and no exposure. Here, all capital is public and all residual value is the city's.
- The court distinguished *Jamestown & Newport Ferry*, 41 F.2d 920 (1st Cir. 1930), where a **town owned all the stock** of a ferry company and its income was exempt.
- *Michigan* called *Maryland* not controlling because it involved a private corporation.

**Risk ranking by business line** [inference]: city cash management and lending to public bodies (strong, close to 77-261) > participation loans for housing and economic development (fair) > loans to ordinary private borrowers (weaker) > general retail deposits and consumer credit (weakest).

**All-or-nothing problem.** Rev. Proc. 2026-3, s.3.01(31) [read]: the IRS will not rule on whether *some but not all* of an entity's income comes from an essential governmental function. So a PLR request must defend the whole business. A mixed bank should consider putting weak lines in a separate taxable entity. (IRB 2026-1; the 2027 list, due about January 2027, must be checked.) https://www.irs.gov/pub/irs-irbs/irb26-01.pdf

### 1.4 UBIT
- s.511(a)(2)(A) reaches organizations exempt under s.501(a); s.511(a)(2)(B) reaches state colleges and universities [read]. https://www.law.cornell.edu/uscode/text/26/511
- A city or s.115 entity that is neither is not on the list. Rev. Rul. 87-2 calls s.511(a)(2)(B) a statutory exception to the general rule [read]. So **no UBIT on forms (a), (b) or (c)** if they rely on Theory A or B.
- If the entity also obtains 501(c)(3) status, UBIT arrives with it. That is a reason **not** to seek dual status. [inference]

### 1.5 501(c)(3), 501(c)(14), 501(m)
- **The most relevant document found: IRS final adverse determination 202628011 (final Apr 14, 2026; released July 10, 2026)** [read in full]. An unincorporated association formed by a government as a "semi-autonomous agency", board appointed by the governor, making home and business loans and taking no deposits, was **denied** 501(c)(3) status: "You are operating a bank in a manner similar to a for-profit bank". Reasons: no proof of rates well below commercial, no proof of serving people refused elsewhere, some customers not low income, "development" is not an exempt purpose. https://www.irs.gov/pub/irs-wd/202628011.pdf
  - Limits: not precedent, thin record, no protest filed, and it **did not decide s.115 or integral-part status**. Do not cite it as "public banks are taxable".
- Charity lending can qualify when loans are low-cost and for those unable to get conventional credit in depressed areas: Rev. Rul. 81-284 [read], describing Rev. Rul. 74-587. https://www.eitc.irs.gov/pub/irs-tege/rr81_284.pdf That fits a loan fund, not a general deposit bank.
- 501(c)(14)(A): credit unions without capital stock, mutual, nonprofit. (B) reserve funds organized before Sept 1, 1957 [read]. A city bank fits neither.
- **501(m) is about commercial-type *insurance*, not banking** [read]. It is a common mis-citation. The issue for a bank is the operational/commerciality test.
- A charity may own a taxable bank. The bank pays 21%; dividends to the charity are generally outside UBTI under s.512(b)(1) [read]. If the owner is a private foundation, s.4943 excess business holdings can force a sale [read: general rule only]. https://www.law.cornell.edu/uscode/text/26/4943

### 1.6 How the two existing public banks are treated
- **Bank of North Dakota (BND)** 2024 audit, income tax note [read]: BND "is a governmental agency of the State of North Dakota and, as such, is not subject to federal or state income taxes". That is Theory A. BND is **not FDIC insured**; the State guarantees deposits. It is mainly a participation lender, and its primary deposit products are for state and political subdivisions [all read]. https://www.nd.gov/auditor/sites/www/files/documents/Reports/State/2024%20Bank%20of%20ND%20-%20IPA%20Report.pdf
  - **Caution:** BND is a *state agency, uninsured*. It is support for form (a) or (b). It is not proof for an insured city stock bank that lends to the public.
- **Territorial Bank of American Samoa**: A.S.C.A. 28.0215 (2015, amended 2017) declares a bank operating for the American Samoa Government and its people exempt from taxes [read, in the chapter titled Territorial Bank of American Samoa]. s.115(2) covers income accruing to a *possession's* government with **no** "essential governmental function" test [read]. So it is weak precedent for a Colorado city. https://www.americansamoa.gov/_files/ugd/4bfff9_8516e96980154a4789300b4399e5930e.pdf

### 1.7 Three traps few people mention
1. **Capital from a government can be taxable income to a taxable bank.** s.118(b)(2) [read]: a contribution by a governmental entity is *not* an excluded capital contribution, "other than a contribution made by a shareholder as such". So in forms (c)-(e), the city must receive stock or be a shareholder. A "grant" of $20 million to a non-stock taxable bank could be $20 million of income. https://www.law.cornell.edu/uscode/text/26/118
2. **Converting later is taxed.** Reg. 1.337(d)-4(a)(2) [read]: if a political subdivision buys a taxable corporation whose income then becomes excluded under s.115, the corporation is treated as selling all its assets at fair value just before. **Buying an existing Colorado bank triggers a gain tax**; opening a new one does not. https://www.law.cornell.edu/cfr/text/26/1.337(d)-4
3. **Start-up losses.** If taxable, NOLs offset only 80% of later taxable income (s.172) [read]. If exempt, losses have no tax value.

### 1.8 When a PLR is wise
Always for (b) or (c). Ask before opening, once the statute, charter, board rules, dissolution clause and business plan are final. Questions to ask: (i) integral part? (ii) if not, s.115(1)? (iii) status with FDIC insurance under 301.7701-2(b)(5); (iv) return filing. Request (i) and (ii) in the alternative. A PLR protects only on the facts stated; adding retail lines later can void it. User fee and timing: not checked.

---

## 2. Can tax-exempt bonds capitalize the bank?

**No, in practice. Plan on taxable bonds.** Four separate barriers, each [read]:

| Barrier | Rule | Effect |
|---|---|---|
| Private loan financing test, s.141(c) and Reg. 1.141-5 | Bond is a private activity bond if proceeds used directly **or indirectly** to make loans to non-governmental persons exceed the *lesser of* 5% of proceeds or $5 million | Capital that supports private lending fails. $20M issue: limit is $1M |
| Private business tests, s.141(b) | More than 10% private use and private payment/security | A second way to fail |
| Federal guarantee, s.149(b)(2)(B)(ii) | Not exempt if 5% or more of proceeds are invested, directly or indirectly, in **federally insured deposits** or used for federally guaranteed loans | Blocks parking proceeds in FDIC deposits or making SBA-type guaranteed loans (FHA/VA/Fannie/Freddie/Ginnie exceptions) |
| Arbitrage, s.148 | No investing in materially higher-yielding investments, with exceptions such as a reasonable temporary period | A bank's whole business is earning a spread |

URLs: https://www.law.cornell.edu/uscode/text/26/141 , https://www.law.cornell.edu/cfr/text/26/1.141-5 , https://www.law.cornell.edu/uscode/text/26/149 , https://www.law.cornell.edu/uscode/text/26/148

- Exception: lending only to governmental units is outside s.141(c). A narrow "public lender only" authority could use tax-exempt bonds, still under the arbitrage, pooled-bond (s.149(f)) and guarantee rules. That looks like a bond bank, not a bank.
- Qualified private activity bonds (housing, small issue) can fund *specific loans*, not general bank equity. Volume cap issues: not researched.
- **Bond money is debt of the city, but equity of the bank.** Bank capital must not have a repayment promise: CET1 needs no maturity, no expectation of redemption, and full discretion over dividends (12 CFR 324.20(b)(1)) [read]. So **the city, not the bank, must be able to pay bond debt service from its own sources in years 1-5 or longer**. A model that uses bank dividends to pay the bonds from year 1 is wrong. https://www.law.cornell.edu/cfr/text/12/324.20
- Bonds issued *by the bank* are bank liabilities. They are not CET1.

---

## 3. The bank holding the city's own bonds

- **Taxable bank.** s.265(b) [read] disallows interest expense allocable to tax-exempt obligations acquired after Aug 7, 1986. Exception: "qualified tax-exempt obligations" (bank-qualified): non-private-activity, designated, and the issuer reasonably expects to issue no more than **$10 million** in the calendar year. For those, only 20% is disallowed (s.265(b)(3)(A) with s.291(a)(3), (e)(1)(B)) [read]. The $30 million limit applied only to 2009-2010. A city of 120,000 will often exceed $10 million in a bond year. https://www.law.cornell.edu/uscode/text/26/265
- **Tax-exempt bank.** Tax exemption on the bond is worth **zero** to it. It should compare the raw yield.

Illustration (4.00% city bond, 2.03% cost of deposits from the project's model; federal tax only):

| Holder | Taxable-equivalent yield |
|---|---|
| Taxable bank, bank-qualified bond | 4.96% |
| Taxable bank, non-qualified bond | 4.52% |
| Tax-exempt city bank | 4.00% |

At the model's 4.45% on safe US bonds, the exempt bank **loses 0.45 points** by holding the 4.00% city bond. The city saves the same. It is a transfer within the family, not a profit. Say this plainly.

- **Self-dealing/retirement risk.** Reg. 1.150-3(b)(1)(ii) [read]: a tax-exempt bond is retired when "the issuer or its agent acquires the bond in a manner that extinguishes the bond". If the bank is a city *department*, the city would owe itself. The bond may be extinguished, and a later resale is a new issue. Form (b) or (c) lowers this risk but the bank may still be a "related party"/controlled group (1.150-1) [read]. Bond counsel must clear it. https://www.law.cornell.edu/cfr/text/26/1.150-3
- If the bank is inside the city, "new money for city projects" is accounting circularity unless outside deposits or capital fund it.

---

## 4. Payroll, pensions, information returns

| Item | Rule | Source |
|---|---|---|
| Medicare | Mandatory for public employees hired or rehired after March 31, 1986. New bank staff: yes | IRS Pub. 963 [read] https://www.irs.gov/pub/irs-pdf/p963.pdf |
| Social Security | Mandatory from July 2, 1991 unless covered by a Section 218 agreement or a member of a qualifying public retirement system | Pub. 963; IRC 3121(b)(7) [read] |
| Section 218 "proprietary function" | Coverage groups treat employees in a proprietary function separately (42 USC 418(b)(5)) | **A city's existing 218 agreement may not cover bank staff.** Ask the State Social Security Administrator [read; application is inference] https://www.law.cornell.edu/uscode/text/42/418 |
| FUTA | Service for a state, subdivision or wholly owned instrumentality is excepted (s.3306(c)(7)) | [read] Forms (d), (e) pay it |
| W-2, income tax withholding | Ordinary employer duty in all forms | general rule |
| PERA | Any political subdivision or public agency created by the state or its subdivisions *may apply* to affiliate; the PERA board must approve (C.R.S. 24-51-309) | [read] https://colorado.public.law/statutes/crs_24-51-309 If the city is not a PERA employer, use its own plan |
| Pension cost | GASB 68 puts a share of net pension liability on the bank's books if it joins a cost-sharing plan. This can cut GAAP equity | inference; capital treatment not checked. **Prefer a defined-contribution plan** |
| 1099-INT | Every person paying $10 or more of interest files. "Person" includes any governmental unit; the officer having control of the payment must file (s.6049(a), (d)(1), (d)(3)) | [read] https://www.law.cornell.edu/uscode/text/26/6049 **A public bank gets no pass** |
| Exempt payees | Payments to a State, subdivision or its wholly owned agency are excepted | s.6049(b)(4) [read]. The city's own accounts need no 1099-INT |
| Backup withholding | "Fourth lowest rate" under s.1(c) (24% under current rates [secondary]) when no TIN or IRS notice | s.3406 [read] |
| Customer identification (CIP) | Applies to the bank as a bank. Government customers are excluded from "customer" (31 CFR 1020.100, 1020.315(b)) | [read] https://www.law.cornell.edu/cfr/text/31/1020.100 |

**Will deposit interest be tax-free to depositors because the bank is a city?** Do not promise this. A deposit in a city department might look like an "obligation of a political subdivision" (s.103(c)(1)), but FDIC insurance is a federal guarantee (s.149(b)) and private lending meets s.141(c). Treat interest as taxable and report it. [inference]

---

## 5. Colorado and local

### 5.1 Income tax: the law changed last month
- 2026: 4.4% corporate rate [Blue Book read].
- **From tax years beginning Jan 1, 2027: Amendment 87, approved Nov 3, 2026**, sets brackets for individuals **and corporations**:

| Taxable income | Rate |
|---|---|
| to $25,000 | 3.7% |
| $25,001-100,000 | 4.2% |
| $100,001-500,000 | 4.4% |
| $500,001-750,000 | 7.4% |
| $750,001-1,000,000 | 7.9% |
| over $1,000,000 | 8.4% |

  Blue Book [read, before the vote]: https://leg.colorado.gov/ballots/graduated-income-tax-2/files/blue-book . Passage, governor's Dec 8 proclamation, corporate application, and a **pending legal challenge** [secondary: KPMG Dec 14, 2026; EY]: https://kpmg.com/kpmg-us/content/dam/kpmg/pdf/2026/twist-121426-colorado.pdf , https://taxnews.ey.com/news/2026-2482 . The rival Proposition 136 (4.4% cap) failed [secondary].
- **Any plan that uses a flat 4.4% for a taxable comparison after 2026 is out of date.** Show both.
- City bank: C.R.S. 39-22-112(1) exempts an organization exempt under the Internal Revenue Code; (2) taxes UBTI [read]. The words fit 501(a) better than s.115. But Colorado starts from *federal taxable income*, so income excluded under s.115 or not the entity's own should not enter the base. [inference] Consider a Department of Revenue private letter ruling. https://colorado.public.law/statutes/crs_39-22-112

### 5.2 Property, sales, other
- **Property:** Colo. Const. art. X s.4 exempts property "of the state, counties, cities, towns and other municipal corporations" [read]; C.R.S. 39-3-105 exempts property of the state "and its political subdivisions" [read]. Forms (a), (b): exempt. Form (c): the bank corporation, not the city, owns the property; city ownership of *stock* is not the same thing. [inference; have the enabling law say it is exempt]
- **Foreclosed property**: exempt while owned by the exempt bank, so tax leaves the rolls. Expect county objection; consider payments in lieu. [inference]
- **Private tenants** in the bank's building may have a taxable possessory interest (C.R.S. 39-1-103(17)) [read in part].
- **State sales/use tax:** C.R.S. 39-26-704(1) exempts sales to political subdivisions "**in their governmental capacities only**" [read]. A bank is arguably proprietary. Do not assume exemption for the core banking software, equipment or furniture; get a ruling. https://colorado.public.law/statutes/crs_39-26-704
- **Home rule sales tax:** the city's own code controls. Read the code.
- **Specific ownership tax** on vehicles: minor; not researched. **Severance tax:** not relevant; the bank extracts no minerals.

### 5.3 TABOR (Colo. Const. art. X s.20) [read] https://codes.findlaw.com/co/colorado-constitution-of-1876/co-const-art-x-sect-20/

**Enterprise test**, s.20(2)(d): (1) government-owned business, (2) authorized to issue its own revenue bonds, (3) under 10% of annual revenue in grants from all Colorado state and local governments combined.
- *Nicholl v. E-470*, 896 P.2d 859 (Colo. 1995) [read in part]: an entity with power to levy general taxes is **not** an enterprise. So the authority must have no taxing power. https://static.case.law/p2d/896/cases/0859-01.json
- *Board of County Commissioners v. Fixed Base Operators*, 939 P.2d 464 (Colo. App. 1997) [read in part]: a **county-created, government-owned nonprofit corporation** was an enterprise. Useful for (b) and (c). https://static.case.law/p2d/939/cases/0464-01.json

**The central conflict: bank capital versus "grant".**
- C.R.S. 24-77-102(7)(a) [read]: a grant is "any direct cash subsidy or other direct contribution of money ... **which is not required to be repaid**". https://colorado.public.law/statutes/crs_24-77-102
- *TABOR Foundation v. Colorado Bridge Enterprise*, 2014 COA 106, 353 P.3d 896 [read in part] used that statutory definition to read the constitution. It also held that **transferred bridges were not grants**, because they were not money. https://static.case.law/p3d/353/cases/0896-01.json
- 12 CFR 324.20 [read]: CET1 capital must have **no** repayment expectation.
- So the money FDIC wants (never repaid) is on its face what TABOR calls a grant. With $5M of annual revenue the grant limit is about $0.5M; a $20M cash contribution is far over it.
- **Answers, best first** [inference]:
  1. **Voter approval** of the capital, any debt, and retention of revenue. It ends most of the argument. A charter/TABOR question at the start is the most robust route.
  2. City *buys* an ownership interest at fair value with a right to residual assets. An investment, not a "subsidy". Reasonable, but the statutory words "direct contribution of money ... not required to be repaid" are against it, and Colo. Const. art. XI s.2 is a separate obstacle to stock.
  3. Contribute property, not cash (Bridge Enterprise). Not useful for most Tier 1 needs.
  4. Repayable loan to the bank: not a grant, but **not CET1**.
  5. Fund it before the entity's first enterprise fiscal year or let the bank fail the test in year 1 and qualify later. TABOR s.20(7)(d) contemplates qualifying and disqualifying [read]. During the non-enterprise year it is a "district", so do not sign multi-year debt.
- I found **no** Colorado authority on equity contributed to a government bank. Any later recapitalization raises the same issue again, just when the bank is weak.

**Are deposits "debt"?** s.20(4)(b) requires votes for "any multiple-fiscal year direct or indirect district debt or other financial obligation whatsoever without adequate present cash reserves" [read]. If the bank is an enterprise it is not a "district" and the question goes away. If it loses enterprise status: demand deposits are payable now, so weak as "multiple-fiscal year"; certificates over one year, FHLB advances, leases and long service contracts are exposed. No authority found. [inference]

**Art. XI s.6** (local debt) requires an election for general obligation debt, *except as a home rule charter provides otherwise* [read]. **TABOR still applies to home rule cities**, so the stricter rule wins. https://codes.findlaw.com/co/colorado-constitution-of-1876/co-const-art-xi-sect-6/
A **city guarantee of deposits** is a multi-year contingent obligation: needs a vote under TABOR and meets art. XI s.1. [inference; see legal-briefing.md]

**Proposition 117** (C.R.S. 24-77-108) [read]: applies to "a **state** enterprise" with over $100 million of fees and surcharges in its first five years. **It does not apply to a city enterprise.** A *state-created* authority should have its bill say it is not a state enterprise. https://colorado.public.law/statutes/crs_24-77-108

**Dividends to the city.** The city is a district. Money it receives is not on the s.20(2)(e) exclusion list by name (gifts, federal funds, collections for another government, pension items, reserve transfers, damage awards, property sales) [read]. For the State, spending from "moneys received by the state from enterprises" expressly counts (C.R.S. 24-77-102(17)(a)(I)) [read]. By analogy, **bank dividends count toward the city's TABOR limit** unless voters have approved keeping excess revenue. Check the city's own ballot history. [inference]

### 5.4 Who can form it
C.R.S. 29-1-203.5 [read]: two or more counties, cities or districts can create a "separate legal entity" that is "a political subdivision and public corporation of the state", can issue revenue bonds and **may not levy a tax**. That matches the tax and TABOR design above very well. Limits: needs **at least two** governments; each must already be authorized to provide the function; it gives **no banking charter**. https://colorado.public.law/statutes/crs_29-1-203.5
A one-city option needs charter action or a new state law.

### 5.5 Budget and audit law
- C.R.S. 29-1-102(13) and 29-1-602(5) [read] define "local government" to include any authority, other political subdivision, agency, and any entity formed by intergovernmental agreement. So (a) and (b) need an **annual adopted budget and appropriation** and an **annual audit** (29-1-603).
- A bank cannot run if interest expense above budget needs a council vote. The enabling law should set a special budget method (29-1-102(13) already excludes bodies such as the Colorado Housing and Finance Authority) [read].
- The s.29-1-604 audit exemption is for revenues/expenditures up to $750,000 [read]. The bank will not qualify after start-up.
- https://colorado.public.law/statutes/crs_29-1-102 , https://colorado.public.law/statutes/crs_29-1-603

---

## 6. Accounting

### 6.1 GASB or FASB?
**BND is the warning** [read]. Its auditor says BND is a governmental entity, so GASB is the right GAAP. BND's stand-alone statements follow FASB because bankers and regulators need them. Result: **unmodified opinion on the FASB basis, but an adverse opinion on U.S. GAAP**. BND also prepares GASB statements for the State. Same in the 2025 report. https://bnd.nd.gov/wp-content/uploads/2025-BND-Annual-Report.pdf

For a city bank: forms (a), (b), and very likely (c) are governmental, so GASB. Plan **two sets**:
1. GASB statements for the city's annual report.
2. Call Report under bank rules. 12 USC 1831n(a)(2) [read]: accounting in reports to federal banking agencies must be "uniform and consistent with" GAAP, or no less stringent. Colorado rule CB101.45 [read] says the same style. https://www.law.cornell.edu/uscode/text/12/1831n
Agree in writing with the FDIC, the state and the auditor **before opening** on which basis is used and how an adverse GAAP opinion will be read by lenders and rating agencies. The software needs a dual-basis ledger.

### 6.2 CECL (ASC 326)
- Yes for the FASB-basis statements and Call Report. BND's FASB statements show the ASC 326 adoption entry [read].
- No for GASB statements: ASC 326 is a FASB standard. GASB 62 brings in older loss-contingency guidance. [**not verified in GASB text**]
- So the allowance and equity can differ between the two sets. Keep a reconciliation.

### 6.3 In the city's annual report

| Form | Presentation |
|---|---|
| (a) | Major enterprise fund, business-type activities. This is the BND model: major enterprise fund of the primary government, no classified balance sheet (ND ACFR note 17) [read] https://www.omb.nd.gov/sites/www/files/documents/financial-transparency/cafr/2025-acfr.pdf |
| (b) | Component unit if the city appoints a voting majority and can impose its will or has a financial benefit/burden (GASB 14 as amended by 61) [read] https://www.ncosc.gov/sites/default/files/2025-01/GASB_Standard_61.pdf |
| (b) multi-city | No city may have a majority: joint venture or related organization analysis. [inference] |
| (c) | GASB 90: if the stake meets the GASB definition of an *investment* (held mainly for income or profit), report an investment, generally equity method; otherwise a component unit [secondary]. A bank held for public policy is a component unit. https://www.journalofaccountancy.com/news/2018/sep/gasb-reporting-rules-majority-equity-interest-201819637/ |

**Blended or discrete?** GASB 61 para. 8 [read]: blend if (a) substantively the same governing body **and** financial benefit/burden or city management runs it; (b) it serves the city almost exclusively; or (c) its debt is expected to be repaid almost entirely with city resources.
- Independent board plus public customers: **discrete**. Bank regulators want an independent board, so this fits.
- A bank that takes only city deposits and lends mainly to the city: **blended**.
- GASB 80 adds blending for a not-for-profit corporation whose *sole corporate member* is the government. Relevant to (d). GASB 39, 84: mainly fundraising affiliates and custodial funds. [secondary; not read]

### 6.4 Eliminations: where double counting hides
North Dakota shows it [read]: agencies' "Cash Deposits at the Bank of North Dakota" are reclassified to **internal balances** in the government-wide statement.
- (a) or blended: city cash in the bank and the bank's deposit liability become internal balances. Interest the bank pays the city, and interest the city pays the bank on its bonds, does not add wealth to the city as a whole.
- Discrete: shown in separate columns with receivables/payables disclosed; the primary government's own column still shows the cash. [inference]
- **Different year ends** (BND December, State June) leave differences that do not cancel [read]. Use the city's year end.
- Rule for the plan: *profit counts only if it comes from someone outside the city family, or from lower cost paid to outsiders.*

### 6.5 Capital transfer
- (a): a **transfer** out of the general fund and into the enterprise fund. Not revenue, not an expense of the city as a whole.
- (b), (c): city records an equity interest or a payment to a component unit; the bank records capital contribution / net position. If the city books it as an *expense or grant*, it hurts the TABOR argument in 5.3. **Accounting label and legal label must match.** [inference]
- If funded by bonds: the city shows the liability on day one. Bank start-up losses then cut city net position with no matching cut in debt.

### 6.6 Notes and disclosures [not read; standard titles from general knowledge]
GASB 31 and 72 (investments at fair value), GASB 40 (credit, custodial, interest rate and concentration risk). GASB 40 will put **a concentration at the city's own bank** in the city's notes. North Dakota discloses "significant concentrations of uninsured and uncollateralized deposits" at BND [read]. Unrealized losses on long bonds run through GASB results, while FASB may use OCI: 2022-type rate moves hit harder.

### 6.7 Audits

| Audit | Rule now |
|---|---|
| FDIC Part 363 | Threshold is **$1 billion** in total assets from Jan 1, 2026 (was $500 million); internal-control audit $5 billion (was $1 billion); indexed every two years. 12 CFR 363.1(a); 90 FR, Dec 4, 2025 [read] https://www.federalregister.gov/documents/2025/12/04/2025-21914/adjusting-and-indexing-certain-regulatory-thresholds |
| New bank | FDIC Statement of Policy, 63 FR 44752 (Aug 20, 1998) [read]: applicants commit to an annual independent audit "for at least the first three years". Size does not matter |
| Colorado local government | Annual audit by a CPA (29-1-603) [read]. Permanent for (a), (b) |
| Single Audit | $1,000,000 or more of federal awards **spent** in a year. 2 CFR 200.501 [read]. Deposit insurance alone is not the usual trigger; CDFI Fund or SBA/EDA program money can be |

---

## 7. Paying money to the city

1. **Colorado rule CB101.44** (under C.R.S. 11-103-406) [read]: without Banking Board approval, dividends in a calendar year may not exceed this year's net income plus retained net income of the prior two years, **reduced by losses in those years**; no dividend above undivided profits without Board approval and two-thirds of shareholders; no withdrawal of permanent capital without the same. https://www.law.cornell.edu/regulations/colorado/title-3/agency-701/division-1
2. **FDIC de novo policy** [read]: in the first three years, cash dividends only from net operating income, and not until an adequate loan loss allowance exists and capital is adequate. Tier 1 leverage of at least 8% for three years. Growth needs about $0.08 of capital for each new $1.00 of assets.
3. **12 USC 1831o(d)(1)** [read]: no capital distribution if the bank would then be undercapitalized. Management fees to a controlling person are restricted too, so "overhead charges" to the bank are not a way round. https://www.law.cornell.edu/uscode/text/12/1831o
4. **Tax:** a distribution to the city is not taxed to the city. An exempt bank gets no deduction and needs none.

**Planning result** [inference]: early losses create a hole in retained earnings that must be filled first. If the bank loses money for three years and then breaks even, the first dividend is realistically year 6-8 or later, and a growing bank should keep most earnings. BND's transfers to the State come from a century of retained capital and are set by the legislature. They do not show what a new bank can pay.

---

## 8. Affiliate and insider rules

**Section 23A / Regulation W** (applies to insured nonmember banks through 12 USC 1828(j)) [read]
- "Affiliate" starts with "any **company** that controls the member bank". Company = corporation, partnership, LLC, business trust, association, or similar organization (12 CFR 223.3(f)) [read]. Cities and states are not named, in or out. https://www.law.cornell.edu/cfr/text/12/223.3
- Best reading: the city itself is probably not a "company". Not settled; municipalities are often "municipal corporations". **A city-owned corporation, nonprofit parent or authority standing above the bank is much more likely an affiliate.** [inference] Ask the FDIC and the Federal Reserve in writing.
- If it applies: covered transactions limited to 10% of capital and surplus per affiliate, 20% overall, with collateral (12 USC 371c); 110% collateral if state/municipal obligations are the collateral [read]. On $12M of capital, 10% is $1.2M. That would **end the "bank buys the city's bonds" plan**. https://www.law.cornell.edu/uscode/text/12/371c
- Behave as if s.23B applies: market terms, written file, vote by directors with no city role.

**Regulation O** [read]
- "Principal shareholder" is a person owning more than 10% of voting securities. "Company" **excludes a corporation majority-owned by the United States or a State, but does not mention cities** (12 CFR 215.2(b)(2)). https://www.law.cornell.edu/cfr/text/12/215.2
- Council members or the city manager who sit on the bank board are directors: insiders in their own right. Their businesses are related interests. Is the *city* a related interest? Not settled. Avoid it: no sitting elected official or city manager on the bank board.
- 12 USC 1828(z) [read]: asset sales between the bank and an insider must be on market terms; over 10% of capital needs approval by disinterested directors.

**Legal lending limit**: loans that are general obligations of a state or political subdivision are outside the limit with a legal opinion (12 CFR 32.3(c)(5)) [read; national-bank rule. Colorado's rule for a state bank must be checked]. Revenue bonds, leases and annual-appropriation debt are not general obligations. https://www.law.cornell.edu/cfr/text/12/32.3

**Same-party problem:** the city would be owner, main depositor, main borrower and capital backstop. One city budget crisis hits all four at once. Set board limits even where no law does.

---

## 9. What tax would change

Assumes full-year taxable income equals pre-tax profit, state tax deducted for federal, no NOL. My arithmetic.

| Pre-tax profit | Tax-free keeps | Taxed, 2026 (4.4% CO) | Taxed, 2027+ (Amendment 87) | Combined rate 2026 / 2027+ |
|---|---|---|---|---|
| $250,000 | $250,000 | $188,810 | $189,067 | 24.5% / 24.4% |
| $500,000 | $500,000 | $377,620 | $377,877 | 24.5% / 24.4% |
| $1,000,000 | $1,000,000 | $755,240 | $742,659 | 24.5% / 25.7% |
| $3,000,000 | $3,000,000 | $2,265,720 | $2,189,939 | 24.5% / 27.0% |
| $5,000,000 | $5,000,000 | $3,776,200 | $3,637,219 | 24.5% / 27.3% |
| $10,000,000 | $10,000,000 | $7,552,400 | $7,255,419 | 24.5% / 27.5% |

Top marginal rate from 2027: 8.4% + 21% x (1 - 8.4%) = **27.6%**. Same formula at 4.4%: 24.5%.

- The current model loses $0.36M a year. **Tax effect: $0 in any form.**
- An exempt bank can break even at the same point as a taxed bank. Exemption speeds up capital growth after break-even; it does not create break-even.
- The benefit is partly paid by others: lost federal, state and possibly property tax. Community banks will raise this.
- Compare fairly with peers: use *pre-tax* return, since FDIC peer net income is after tax for C corporations.

---

## 10. Ten toughest questions from a hostile CPA

1. **"Show me the authority that a city bank lending to private people is tax exempt."**
   There is no ruling or case on that exact fact. We have the integral-part rule (Rev. Rul. 87-2), s.115 (77-261), *Michigan*, and BND's audited position. Against us: *Maryland Savings-Share*. We show a taxed case and will not open on an assumed exemption without a PLR or a written opinion.

2. **"The IRS denied a government lender this year. Why are you different?"**
   202628011 denied *501(c)(3)* status and did not address s.115 or integral-part status. We do not ask for 501(c)(3). It does show that the IRS looks at a public lender's commercial behavior, so our mission limits and loan rules must be written down.

3. **"Isn't your bank a per se corporation?"**
   Yes, if it is a separate state-chartered insured bank or a wholly owned business entity: 301.7701-2(b)(5), (6). That sets its class, not its tax. Rev. Rul. 77-261 excluded a corporation's income. But if s.115 fails, there is no election to escape 21% tax.

4. **"Your capital is a grant. You fail the TABOR 10% test in year 1."**
   That is a serious risk. The statutory definition fits a cash contribution that need not be repaid, and bank rules forbid a promise to repay. No Colorado case decides it. Our answer is a vote of the people, not a clever label.

5. **"How much of this profit is the city paying itself?"**
   Any interest between city and bank is eliminated or an internal balance. We report outside income separately. Holding the city's own 4% bonds instead of 4.45% US bonds costs the bank what the city saves.

6. **"Can you fund it with cheap tax-exempt bonds?"**
   No. The private loan test (lesser of 5% or $5M), arbitrage and federal guarantee rules stop it. We model taxable bonds, paid by the city from its own revenue, because the bank may not be able to pay dividends for years.

7. **"Will your auditor give a clean opinion?"**
   Not automatically. BND has a clean opinion on the FASB basis and an adverse one on U.S. GAAP. We will prepare GASB statements as the official set and a separate bank-basis report, agreed before opening.

8. **"When does the city get a dividend, and does the money push it over its TABOR limit?"**
   Not in the loss years. Colorado counts prior losses, FDIC limits the first three years, and 8% capital must support growth. Dividends likely count as city revenue under TABOR unless voters have allowed the city to keep excess revenue.

9. **"The city owns it, deposits in it, borrows from it and will rescue it. Is that arm's length?"**
   Not by nature. It is unclear if a city is an "affiliate" or "principal shareholder". We will act as if market-terms rules apply, keep city officials off the board, cap city exposure, and ask the regulators in writing. There will be no unwritten rescue promise; a written one needs voters.

10. **"New banks lose money. Why won't this one, and what does the taxpayer lose if it fails?"**
    It probably will at first: 10 of 11 comparable new banks lost money in 2025 (real-costs.md). Tax exemption gives nothing in those years. The loss at risk is all paid-in capital, plus uninsured city deposits not covered by collateral, plus remaining debt service on any bonds. That number must be on page one.

---

## 11. Not verified, and work for professionals

1. **s.115/integral part for an FDIC-insured city bank:** no authority found either way.
2. **Year-1 capital as a TABOR grant; deposits as debt:** no Colorado authority found.
3. **City as "company"/affiliate/principal shareholder:** no agency ruling found.
4. Not read in the original: Rev. Ruls. 57-128, 71-131, 71-132, 74-587, 90-74; GASB 14, 31, 34, 39, 40, 62, 68, 72, 80, 84, 90 (GASB site blocked access; 61 was read); FFIEC Call Report instructions (blocked).
5. *Michigan*, *Maryland*, *Nicholl*, *Bridge Enterprise*, *Fixed Base Operators*: read in the relevant parts, not cover to cover, and **not cite-checked for later history**.
6. Amendment 87 lawsuit: pending per Dec 14, 2026 KPMG alert. I did not read the enacted statute text or the complaint.
7. FDIC's current practice on de novo conditions: the 1998 policy text was read; FDIC pages on current practice were blocked.
8. TBAS audited statements and any federal tax ruling for it: not found.
9. FHLB membership, volume cap, PLR fee, specific ownership tax, PERA rates, and Colorado's own lending limit: not researched here.
10. The city's charter, sales tax code, Section 218 agreement and TABOR ballot history: the most important local documents, none reviewed.
