# Legal briefing: open source software for city banks, community banks and credit unions

December 23, 2026. Colorado and United States.

**What this is:** research to hand to a lawyer if this project becomes real. It is not legal advice. No lawyer has checked it.

**Corrected December 23, 2026.** Four points in the first version were wrong or missing. They are fixed in sections 1, 2.1, 2.2, 2.4 and 4. The full study of every legal form is in [research/legal-options.md](research/legal-options.md). The plan is in [public-bank-plan.md](public-bank-plan.md).

**How sure we are.** Each point has a mark.

- **[A]** We read the law or paper itself, and checked the point.
- **[B]** A research helper read the law or paper itself. We did not check it a second time.
- **[C]** It comes from a news story or another second-hand source.
- **[Our view]** It is our reasoning. A lawyer must test it.

## 1. Short answers

| Question | Answer |
|---|---|
| Does any law stop a bank or credit union from using open source core software? | We found none. |
| Can a community bank or credit union use it today? | Yes, if it manages the risk the way examiners expect. |
| Can a Colorado city own a bank today? | Not settled. The state constitution is a serious problem. |
| Can an uninsured city bank hold the city's money today? | No. |
| Can a Colorado city keep deposits in a credit union today? | A normal city: no, as we read it. A home rule city: not settled. |
| Does the publisher of free code become a regulated bank company? | Probably not, if it only publishes code. A company that **runs** the software for banks probably does. |

**What this means for the project:** community banks and credit unions can use this software under the law as it is. City banks need a change in the law, or a court answer, first.

## 2. City-owned bank

### 2.1 The Colorado constitution

**The problem.** Article XI, section 2 says that no city may be a shareholder in, or a joint owner with, any company, "public or private". The one exception written for cities is about energy. **[A]** [Text](https://codes.findlaw.com/co/colorado-constitution-of-1876/co-const-art-xi-sect-2/)

**The newest word on it.** The Colorado Attorney General wrote about this section on April 13, 2026. **[A]** [Formal Opinion 26-001](https://coag.gov/app/uploads/2026/04/AG-Formal-Opinion-No-26-001.pdf)
- The question was about the **State** buying stock. It was not about cities or banks.
- The answer: the section generally bans the State from owning stock in a corporation.
- The section names cities in the same sentence. So the same reasoning can reach them. **[Our view]**
- Footnote 2 says that no Colorado appeals court has decided if the "public purpose" exception reaches the ownership ban. It calls this an open question.

**City promises.** Article XI, section 1 says that a city may not lend its credit to a company or take on a company's debts. **[A]** The 2023 draft bill lets a city back its bank's deposits with its own property or its full faith and credit. **[A]** That may break section 1. **[Our view]**

**Is a city bank a separate company, or part of the city?** This is the center of the problem.

| It is not allowed | It is allowed |
|---|---|
| The words ban ownership of a "public or private" company. | In 1977 the state supreme court let the State give money to its housing finance authority. The authority was a political subdivision, so section 2 did not bar the grant. *In re Interrogatories (HB 1247)*, 566 P.2d 350. **[A]** [Case](https://static.case.law/colo/193/cases/0298-01.json) |
| Cities got a written exception for energy only. That suggests that other companies are banned. | The old purpose of the ban was to stop public money from going into private railroads. The 2026 opinion says this too. **[A]** |
| The 2026 opinion reads the ban by its plain words. | *Milheim v. Moffat Tunnel* (1922) allowed a project where the public district was the only owner. **[B]** [Case](https://static.case.law/colo/72/cases/0268-01.json) |

**Two points that help an authority. Our first version missed them.**
- Article XI, section 7 says that nothing in the constitution stops a government from giving financial support to **any political subdivision**, "as may be authorized by general statute". **[A]**
- A Colorado Attorney General opinion from 1977 says that "public corporations" in section 2 does not include "political subdivisions" in section 7. It was about counties and school districts, not banks. **[A, on a third-party copy]** [Copy](https://cetient.com/case/3310658/no)

**Best path to give the lawyer [Our view]:** a public authority made by state law. It has no stock and no private co-owner. It is not a normal bank company. The state banking law does not clearly allow that form today, so the legislature would have to act.

### 2.2 Can a home rule city do it alone?

- Home rule means that a city controls its own local matters. Article XX, section 6. **[B]**
- A lawyer for the legislature wrote on December 19, 2019 that a home rule city could "probably" do it alone, if the business is purely local. **[B]** [Email](https://publicbankinginstitute.org/wp-content/uploads/2022/02/0_OLLS_T_Morris_Pub_Banks_Legal_for_Home_Rule_Cities_Counties_12-19-2019.pdf)
- The earlier memo of October 18, 2019 is about a **state** bank. It does not study section 2 at all. **[B]** [Memo](https://publicbankinginstitute.org/wp-content/uploads/2020/05/0_OLLS_Legal_Opinion_10-18-19_Legality_of_Public_Banks_under_Colorado_Constitution.pdf)
- Courts look at four things: the need for one state rule, effects outside the city, who usually controls the subject, and the constitution. *Telluride v. Lot Thirty-Four*, 3 P.3d 30 (2000). **[B]**
- Banking looks like a state matter on the first three. **[Our view]** We found no Colorado case about home rule and banking.
- State law says that the **regulation** of banking is a statewide concern: C.R.S. 11-101-301(2). The public deposit law also overrides a home rule charter: 11-10.5-102(2). **[A]** So a city charter alone cannot remove the insurance rule.

### 2.3 Getting a Colorado charter

| Rule | Source | Problem for a city |
|---|---|---|
| Five or more **people** must start the bank. Each must buy shares. | [C.R.S. 11-103-301](https://colorado.public.law/statutes/crs_11-103-301) **[B]** | The city, not five people, must own it. |
| The applicant must prove a public need. | [11-103-304(3)](https://colorado.public.law/statutes/crs_11-103-304) **[A]** | This one may help a city. |
| The applicant must prove that a profit can be reasonably expected. | Same **[A]** | 10 of 11 similar new banks lost money in 2025. See [real costs](real-costs.md). |
| The charter depends on an **application** to the FDIC or the Federal Reserve. | Same section **[B]** | The city must apply. The text does not say that the application must be approved. |
| The state may examine whoever controls the bank. | [11-102-301(3)](https://colorado.public.law/statutes/crs_11-102-301) **[A]** | That reaches the city's own books. |

We found no minimum dollar amount for starting money in Colorado law. **[B]**

### 2.4 Holding the city's money

- A bank needs federal deposit insurance to hold public money. [C.R.S. 11-10.5-106(2)(a)](https://colorado.public.law/statutes/crs_11-10.5-106) **[A]**
- It is unlawful to put public money in a bank that the state has not approved for it. A court may remove the official from office. [11-10.5-111](https://colorado.public.law/statutes/crs_11-10.5-111) **[A]**
- The bank must set aside safe assets worth more than 102% of the public money that insurance does not cover. This goes up to 120% or 140% for a weak bank. [11-10.5-107](https://colorado.public.law/statutes/crs_11-10.5-107) and [3 CCR 701-4](https://www.law.cornell.edu/regulations/colorado/title-3/agency-701/division-4) **[B]**
- US government bonds count. Colorado general obligation bonds count. Colorado revenue bonds count, except those for industrial development. First home loans count at half value, and only for up to half of the total. The guaranteed part of SBA and USDA loans counts at 85%. A letter of credit from a Federal Home Loan Bank counts at 100%. **[A]**
- Money that is swapped into fully insured accounts at other banks needs no safe assets. [24-75-603(4)](https://colorado.public.law/statutes/crs_24-75-603) **[A]**

**What this does to the business [Our view].** The first version said that the bank can lend mostly its owner's money. That was wrong. A bank that joins a Federal Home Loan Bank can use its good loans to back a letter of credit, and the letter protects the city's money. So deposits can pay for loans, up to a limit.

### 2.5 Federal insurance

- We found no federal law that stops a city-owned bank from getting insurance. 12 USC 1813, 1815, 1816. **[B]**
- FDIC policy says that it reviews a bank owned by a state, county or city "very closely". It worries about politics, stable managers, and real owner's money. It also says that such a bank may serve its community well. **[A]** [63 FR 44752, page 44761](https://archive.fdic.gov/view/fdic/5200/fdic_5200_DS1.pdf)
- A new insured bank must keep owner's money of at least 8% of what it owns for three years. Same policy. **[A]**
- The FDIC website still listed this 1998 policy on October 15, 2026. **[B]**

### 2.6 Payments and the Federal Reserve

- An uninsured state bank with no federal supervisor is in the strictest group (Tier 3) when it asks for a Federal Reserve account. **[B]** [Guidelines](https://www.govinfo.gov/content/pkg/FR-2022-08-19/html/2022-17885.htm)
- In May 2026 the Federal Reserve asked its banks to pause Tier 3 decisions. We found no end to the pause. **[B]** [Notice](https://www.federalregister.gov/documents/2026/05/26/2026-10375/proposed-revisions-to-the-federal-reserve-policy-on-payment-system-risk-and-the-guidelines-for)
- **For the software:** it must be able to send payments through another bank.

### 2.7 Is the city a "bank holding company"?

A bank holding company must follow many federal rules. The law leaves out a corporation that is mostly owned by the United States "or by any State". It does not name cities. 12 USC 1841(b). **[A]** [Text](https://www.law.cornell.edu/uscode/text/12/1841) A city may not be a "company" at all. We found no ruling. A nonprofit placed between the city and the bank could be one. **[Our view]**

### 2.8 The taxpayer's bill of rights (TABOR)

- TABOR needs a public vote for city debt that lasts more than one year. A city "enterprise" is free from this. An enterprise must get less than 10% of its yearly money from Colorado state and local **grants**. Article X, section 20. **[B]**
- Is the city's starting money a grant or an investment? We found no answer. It could decide the first year. **[Our view]**

### 2.9 Other places

- **North Dakota:** the bank has no federal insurance. State law makes the State guarantee its deposits. N.D.C.C. 6-09-10. **[B]** A Colorado city that copies this meets Article XI, section 1.
- **American Samoa:** the public bank has no federal insurance. **[C]**
- **California:** a 2019 law allows local public banks. Federal insurance is required. Government Code 57600 to 57607. **[B]** We found no licensed bank.
- **San Francisco:** voters passed Proposition B in November 2026. A lending company comes first, and a bank later. **[C]**
- **Colorado 2026:** no public bank bill is on the legislature's final list. **[B]** For 2024 and 2025 we found none, but we could not open the full lists.

## 3. Community bank

These rules bind the **bank**. The software must make them easy to follow.

| Subject | Rule | The software must | Source |
|---|---|---|---|
| Call Report | Four a year, within 30 days of quarter end | Fill the form from the books and keep a trail to each account | 12 USC 1817(a); [FFIEC 051 instructions](https://www.fdic.gov/bank-financial-reports/ffiec-051-general-instructions-december-2025.pdf) **[B]** |
| Owners' money | Simple test: more than 8% | Work it out each day | [12 CFR 324.12](https://www.ecfr.gov/current/title-12/section-324.12) **[A]** |
| One borrower | 15% of capital and surplus, plus 10% with very safe backing | Add up all loans to linked borrowers, and stop at the limit | [12 CFR 32.3](https://www.ecfr.gov/current/title-12/section-32.3) **[A]**; Colorado Rule CB101.64 **[B]** |
| Payment mistakes | Look into it in 10 business days, or give the money back for now and take up to 45 days. Some cases get 90. | Run a clock for each claim | 12 CFR 1005.11 **[B]** |
| Check holds | $275 next day; $6,725 large deposit line | Keep dated limits, not fixed ones | 12 CFR 229 **[B]** |
| Savings and loan rates | Exact math for APY and APR | Pass the government's own examples | 12 CFR 1030 and 1026 **[B]** |
| Large cash | Report more than $10,000 in one day, within 15 days | Add up cash by person by day | 31 CFR 1010.311 and 1010.306 **[B]** |
| Suspicious acts | Report within 30 days. Never tell the customer. | Hide these files from normal users | 31 CFR 1020.320 **[B]** |
| Blocked people | Report within 10 business days. Keep records for 10 years. | Check names against the list and keep proof | 31 CFR 501 **[B]** |
| Break-ins and outages | Tell the FDIC within 36 hours | Run a clock and keep proof | 12 CFR 304.23 **[B]** |
| Tax forms | $10 of interest. The new IRS system (IRIS) is required from January 1, 2027. | Build for IRIS only | [IRS](https://www.irs.gov/filing/e-file-forms-1099-with-iris) **[B]** |
| Permanent records | Main ledger, daily statements and minutes stay forever | Keep an archive that cannot be changed | C.R.S. 11-102-308 **[B]** |
| Forgotten accounts | 5 years with no owner activity | Track the owner's last action apart from system entries | C.R.S. 38-13-207.5 **[B]** |

## 4. Credit union

Many limits are the same as for a bank. These are different.

| Subject | Rule | The software must | Source |
|---|---|---|---|
| Members | Each person must qualify to join | Record why each member qualifies | 12 CFR 701.1 **[B]** |
| Loan rates | 18% cap until September 10, 2027, then 15% unless the board acts | Stop a rate over a dated cap | 12 CFR 701.21(c)(7) **[B]** |
| Net worth | 7% to be "well capitalized" | Work it out each quarter | [12 CFR 702.102](https://www.ecfr.gov/current/title-12/section-702.102) **[A]** |
| Shared loans | One borrower: 15% of net worth. The first lender keeps 10% (federal charter) or 5% (others). | Track each part for the life of the loan | [12 CFR 701.22](https://www.ecfr.gov/current/title-12/section-701.22) **[A]** |
| Call Report | Form 5300, each quarter | Fill it from the books | 12 CFR 741.6 **[B]** |
| Cyber events | Tell NCUA within 72 hours | Run a clock | 12 CFR 748.1(c) **[B]** |
| Backup | New rule from July 16, 2026. A copy of member balances stays off site. | Save a full open-format copy each night | 12 CFR 749 **[B]** |
| State examination | At least every 18 months for state charters | Give examiners read-only access | C.R.S. 11-30-106 **[B]** |

**City money.** Colorado's credit union law lets a credit union **accept** deposits from local governments: C.R.S. 11-30-104(1)(p). **[A]** But the laws for cities point only to banks and savings and loans: [24-75-603](https://colorado.public.law/statutes/crs_24-75-603) and 31-20-303. **[A]** A bill to change this, [HB22-1277](https://leg.colorado.gov/bills/hb22-1277), failed in 2022. **[A]** A home rule city may set its own investment rules, 24-75-601.1(3)(b), so it has an argument. No one has tested it. Until a lawyer agrees, the software must keep city accounts switched off for a Colorado credit union.

**A shared loan is different from a deposit.** A city bank, a community bank and a credit union may be able to share one loan. The borrower must be a member of a credit union that takes part. 12 CFR 701.22 and C.R.S. 11-30-104(1)(n). **[B]** A lawyer should check this for a city bank.

## 5. The software project itself

### 5.1 Are we regulated?

- Federal agencies may examine a company that does bank work for a bank, as if the bank did it. 12 USC 1867(c). **[B]**
- Colorado may examine any data center that serves a state bank, in any place. C.R.S. 11-102-301(2). **[A]**
- NCUA has no direct power over credit union software sellers today. A bill, H.R. 10230, would change that. **[B for the first point, C for the bill]**
- **Our view:** publishing code is not a service to a bank. Hosting it is. Paid support and managed updates are in between. We found no ruling about open source projects.

**So keep the plan we have:** Forkcommons publishes the software. A separate company runs it for banks, and accepts examination.

### 5.2 The government now worries about lock-in

On September 11, 2026 the Federal Reserve, FDIC and OCC issued a [joint statement on core providers](https://www.federalreserve.gov/newsevents/pressreleases/files/bcreg20260911a3.pdf). **[A]** It says:
- A few large companies hold much of the market. This limits a small bank's power to bargain.
- The agencies will look at unclear prices, late "back billing", undefined exit fees, and limits on connecting other software.
- They may treat some core companies as responsible for a bank's violations.

This is the strongest official support we found for the project. The same agencies proposed new vendor guidance on the same day. We found no final version. **[B]**

### 5.3 What examiners want from open source

Federal guidance from 2004 (FIL-114-2004) says that open source risk is not basically different from other software risk. It asks banks to check code safety, support, licenses and project health. **[B]** [Text](https://www.fdic.gov/news/financial-institution-letters/2004/fil11404a.html) We could not confirm that it is still active.

**So each release must come with:** signed files, a list of all parts, security test results, support terms, license terms, and an exit plan.

## 6. Rules for the software design

1. Keep each limit, date and form version as a setting with a start date. Many rules changed in 2026.
2. The kind of institution is a setting. It changes the limits, forms and words.
3. Every total must lead back to its entries.
4. A full copy of the data must be available at any time, in open files, for free.
5. Payments must work through another bank.
6. Stop a loan that breaks a limit **before** it is approved.
7. Keep suspicious-activity files away from normal users.

## 7. Questions for the lawyer

1. Does Article XI, section 2 stop a city from being the only owner of a bank? Does a public authority with no stock avoid it?
2. Does the "public purpose" exception reach the ownership ban?
3. Can a home rule city act without a new state law?
4. Is a city's pledge to back deposits a loan of its credit under section 1?
5. Under TABOR, is starting money a grant?
6. Is a city, or a nonprofit it controls, a bank holding company?
7. When does an open source project become a service provider under 12 USC 1867? Do support contracts change the answer?
8. May a city bank share loans with a credit union in Colorado?
9. Are city leaders "insiders" under the federal insider loan rules?

## 8. What we could not check

- The official Colorado law for 2026. We used copies. One copy says that it comes from the 2024 books.
- The date of the 102% rule text.
- Colorado's list of how long a bank must keep each record.
- The Colorado Division of Banking website. It blocked us.
- FFIEC's newer computer handbook. It blocked us.
- Full mortgage rules, fair lending, privacy, card network rules, and public records law.

## 9. Other rules that the mock-up shows

- **City insurance amount:** one city money officer gets up to $250,000 for checking and $250,000 for savings at a bank in the same state. The mock-up uses $500,000. 12 CFR 330.15. **[B]**
- **Public money report:** a bank that holds public money reports to the state by the 10th of each month. 3 CCR 701-4, rule PDP7. **[B]**
- **Home loan reporting:** one test is 25 or more home loans in each of the two years before. Small banks are exempt by size, and the size limit changes each year. [12 CFR 1003.2](https://www.ecfr.gov/current/title-12/section-1003.2) **[A for the loan count, B for the size limit]**
- **2023 draft bill:** starting money must be at least 10% of the first year's planned loans. **[A]** [Draft bill](https://fiddle-bugle-p89k.squarespace.com/s/2023-03-01-DRAFT-BILL-AUTHORIZ-COLO-LOCAL-PUBLIC-BANKSv-150.pdf)
