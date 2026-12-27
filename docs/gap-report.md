# Gap report: what we have, and what a real bank still needs

December 26, 2026. Code checked: commit `b46f9ef`.

## The short answer

The eight build steps are done. The program now does the work in this list, on made-up data. It is not ready for a real bank.

I made a list of **151 things** that a small bank or credit union needs.

- ✅ **144** are complete.
- 🟡 **7** are there in part.
- ❌ **0** are missing.

At the start the counts were 4 complete, 41 in part and 106 missing.

"Have" means the program does its side of the need. Outside networks, lists and services are pretend. "Part" means that something outside the program is still needed.

Of the 151, **106** must work before a bank opens its doors. Of those, 101 are complete, 5 are there in part and none is missing.

The seven that are left:

1. **Screen reader and Spanish (J6).** No test with a real screen reader, and no translator has checked the Spanish.
2. **Log copy (O4).** No copy on a machine that no admin can change.
3. **Second backup machine (O6).**
4. **Locked disk (O7).**
5. **Outside security test (O8).**
6. **Old systems (O9).** No reader for a real old core system.
7. **Signs (R9).** No official sign artwork.

## What we have now

The project has tests for these parts. I did not run them for this report.

- Customers, identity checks and crime checks.
- Teller drawers, vault, branches, checks, cards, wires, instant payments, bills and ACH files.
- Loans and credit lines from application to payoff, shared loans, late loans and losses.
- Letters, statements, disputes, complaints and tax forms. Online banking in English and Spanish.
- The books, budget, money and risk reports, and drafts of government reports.
- Board, audit, staff, building and supplier records.
- Two people for risky work, a log of actions and looks, locked backups and a full copy.

## Count by area

| Area | ✅ Have | 🟡 Part | ❌ Missing |
|---|---|---|---|
| [A. Customers and who they are](#a-customers-and-who-they-are) | 12 | 0 | 0 |
| [B. Crime checks](#b-crime-checks) | 8 | 0 | 0 |
| [C. Deposit accounts](#c-deposit-accounts) | 12 | 0 | 0 |
| [D. Cash, tellers and the branch](#d-cash-tellers-and-the-branch) | 9 | 0 | 0 |
| [E. Checks](#e-checks) | 7 | 0 | 0 |
| [F. Transfers between banks](#f-transfers-between-banks) | 9 | 0 | 0 |
| [G. Cards](#g-cards) | 4 | 0 | 0 |
| [H. Making a loan](#h-making-a-loan) | 11 | 0 | 0 |
| [I. Running a loan](#i-running-a-loan) | 14 | 0 | 0 |
| [J. Letters, statements and problems](#j-letters-statements-and-problems) | 5 | 1 | 0 |
| [K. The customer's own screens](#k-the-customers-own-screens) | 6 | 0 | 0 |
| [L. The books and money inside](#l-the-books-and-money-inside) | 9 | 0 | 0 |
| [M. Money supply and risk](#m-money-supply-and-risk) | 7 | 0 | 0 |
| [N. Reports to the government](#n-reports-to-the-government) | 7 | 0 | 0 |
| [O. Safety of the program](#o-safety-of-the-program) | 4 | 5 | 0 |
| [P. Audit and examiners](#p-audit-and-examiners) | 6 | 0 | 0 |
| [Q. The board, the owners and the members](#q-the-board-the-owners-and-the-members) | 6 | 0 | 0 |
| [R. People, building and suppliers](#r-people-building-and-suppliers) | 8 | 1 | 0 |
| **All** | **144** | **7** | **0** |

## Fix first: weak spots we had at the start

All eleven are fixed.

| Fix | Weak spot | Fixed how |
|---|---|---|
| 1 | Staff could not be turned off, moved to a new job or change their password | Screens to turn off, change job and change your own password |
| 2 | Customer details could not be corrected | A change form that keeps old and new values |
| 3 | One payment note or zero-dollar test made the whole transfer file fail | The file reader handles both, and judges each line |
| 4 | All cash was one number | Drawers and vault are separate, and the vault and drawers cannot go below zero |
| 5 | A returned check failed if the money was spent | The money is taken back below zero, with a fee and a collection task |
| 6 | The "insider" mark did nothing | Legal limits, board votes, a terms test and a report |
| 7 | Every job could read everything, and staff could work on their own accounts | Reading limits by job, colleagues hidden, own accounts blocked |
| 8 | Any manager could approve any loan size | A limit for each person, a committee and a board vote |
| 9 | A renewed certificate lost its first opening date, with no letter | Each term is kept, and a letter goes out before the end |
| 10 | No backups, plain http, open demo mode, an all-powerful database user | Backup scripts and timers, https, and a limited database user. Demo mode stays open on purpose: turn it off for anything real |
| 11 | One teller could move any amount alone | Dollar limits, a second person, and a check of who owns both accounts |

## What each person can do now

The codes point to the full list below.

| Person | Can do now | What stays |
|---|---|---|
| **Janitor, cleaner** | Visits, keys and shredding are recorded (R2, R3) | Alarm and door hardware are outside the program |
| **Guard, branch opener** | Two-person opening and closing, alarm tests, plans (R1, R4) | Hardware is outside |
| **Window teller** | Drawer, receipts, bank checks, one-visit form, blocks on accounts (D1, D2, D7, D8, A8) | Official sign artwork (R9) |
| **Head teller** | Vault counts, cash orders, over and short (D2, D3, D5) | The Fed is pretend |
| **New accounts desk** | Identity and sanctions checks, opening papers, signature cards (A2, A3, B1, J3) | Lists and fraud service are pretend |
| **Call center** | Stop a payment, lock a card, open a case, write a note (E5, G3, J4, A9) | The card network is pretend |
| **Loan officer** | Co-borrowers, collateral, papers, credit lines (H2 to H4, H8, I3) | The credit score is pretend |
| **Loan desk** | Bills, escrow, insurance dates, credit bureau file (I6, I7, H4, I11) | The bureau is pretend |
| **Collector** | Call list, notes, promises, new terms, repossession (I8, I9, I12) | Nothing in the program |
| **Back office** | Returned checks, returns, Fed match, unclear items (E2, F3, F8, L4) | Files and statements are pretend |
| **Accountant** | Bills, buildings, tax, budget, quarterly report (L3, L6, L7, N1) | Reports are drafts |
| **Money and risk manager** | Cash forecast, borrowing, bonds, rate test (M2 to M5) | Markets are pretend |
| **Crime rules officer** | Alerts, cases, reports, name requests (area B) | Nothing is sent to the government |
| **Consumer rules officer** | Letters, cases with clocks, complaints, fair lending (J2 to J5, H10) | Spanish needs a translator (J6) |
| **Computer and safety person** | Turn off staff, backups, alerts, attack clock (O2, O6, O8, N5) | Second machine, locked disk, outside test (O6, O7, O8) |
| **Staff office (HR)** | Training, time away (R5) | Nothing in the program |
| **Internal auditor** | Samples, proof letters, change list, findings (P1, P3 to P6) | A log copy no admin can change (O4) |
| **Outside auditor** | Audit packet, books on a past date, second check in Python (P1, P4, L8) | Nothing in the program |
| **Bank examiner** | Crime files, loan grades, insider report, policies, reports (areas B, I, H6, Q3, N1) | Reports are drafts |
| **CEO** | Budget against actual, risks, complaints, tasks (L7, M7, J5) | Nothing in the program |
| **Board member** | Monthly page, votes, minutes, policies (Q1 to Q3) | Nothing in the program |
| **Credit union member** | Joins, votes, gets statements (Q5, J1) | Mail is pretend |
| **Shareholder or parent nonprofit** | Owner list, votes, payments, list of dealings (Q4, Q6, L9) | Nothing in the program |
| **Customer** | Online banking, card lock, bills, alerts, letters, disputes (areas G, J, K) | Screen reader and Spanish check (J6) |
| **Business customer** | Several users, payroll files, wires, check matching (K6, F4, F5, E7) | Networks are pretend |
| **Family of a customer who died** | Staff work the estate steps, beneficiaries and power of attorney (A5, A6, A8) | Staff do it, not the family online |

## The full list

How to read "When":

- **1 First**: a bank needs it before it opens.
- **2 Year one**: it can come soon after.
- **3 If offered**: only when the bank sells that service.
- **link**: this needs an outside network or company in real life. We can build our side and a pretend other side.

"When" is my judgment, from the law and from normal practice. It is not a quote from a law.

### A. Customers and who they are

Law: [31 CFR 1020.220](https://www.ecfr.gov/current/title-31/section-1020.220) (identity), [1010.230](https://www.ecfr.gov/current/title-31/section-1010.230) (owners of a company), [12 CFR 330](https://www.ecfr.gov/current/title-12/part-330) (insurance), [31 CFR 212](https://www.ecfr.gov/current/title-31/part-212) (benefits).

| # | What a bank needs | What we have | Still needs | State | When |
|---|---|---|---|---|---|
| A1 | Add a customer | Add a customer with name, kind, tax number, birth day, address, phone, email and the insider mark. | Nothing | ✅ Have | 1 First |
| A2 | Correct a customer's details | Change a customer's details. The old and new value, who and when are kept. Name, kind and tax number need a second person. | Nothing | ✅ Have | 1 First |
| A3 | Check identity | Record an identity check: the ID, its end date, how it was checked and the result. It is kept for five years after the last account closes. | Nothing | ✅ Have | 1 First |
| A4 | Know who owns a company | Record who owns 25% or more of a company, who is in control, who signed and when. | Nothing | ✅ Have | 1 First |
| A5 | Joint owners and beneficiaries | Add and remove joint owners and beneficiaries, set their rights and signature cards, and work the steps when an owner dies. | Nothing | ✅ Have | 1 First |
| A6 | People who act for others | Add or end a person who acts for another: power of attorney, guardian, trustee, benefits payee or parent. | Nothing | ✅ Have | 1 First |
| A7 | Deposit insurance for each person | See how much of each owner's money is insured, get a warning above $250,000, and report the total that is not insured. | Nothing | ✅ Have | 1 First |
| A8 | Freeze, court order, bankruptcy, death | Block an account with a reason and dates, work court and tax levies, and work the steps of an estate. | Nothing | ✅ Have | 1 First |
| A9 | One view of the whole customer | See accounts, loans, notes, letters, complaints and papers on one customer page, and link people who count together. | Nothing | ✅ Have | 2 Year one |
| A10 | Signed papers and pictures | Keep papers and pictures tied to a customer, account or loan, with keep-until dates. | Nothing | ✅ Have | 1 First |
| A11 | Fraud history at account opening | Ask a pretend fraud service about a new customer and record the decision. | Nothing | ✅ Have | 2 Year one · link |
| A12 | Protect government benefits from a court order | A levy looks back two months for government benefits and leaves that money free. | Nothing | ✅ Have | 1 First |

### B. Crime checks

Law: [31 CFR 1010](https://www.ecfr.gov/current/title-31/part-1010), [31 CFR 1020.320](https://www.ecfr.gov/current/title-31/section-1020.320), [31 CFR 501](https://www.ecfr.gov/current/title-31/part-501). An examiner looks here first.

| # | What a bank needs | What we have | Still needs | State | When |
|---|---|---|---|---|---|
| B1 | Sanctions list check (OFAC) | Check names against a pretend sanctions list at opening, on each new list and on payments. A blocked payment gets a report due in 10 business days. | Nothing | ✅ Have | 1 First |
| B2 | Large cash report (CTR) | Make the large cash report with the person who brought the cash, a draft file, the 15-day date and a list of excused businesses. | Nothing | ✅ Have | 1 First |
| B3 | Watch for strange activity | Get alerts each night for strange activity, and take, note and finish each one. | Nothing | ✅ Have | 1 First |
| B4 | Suspicious activity report (SAR) | Keep a secret case file with a 30-day clock, a draft report file and five years of storage. Only the crime rules officer can read it. | Nothing | ✅ Have | 1 First |
| B5 | Risk level of each customer | Rate each customer low, medium or high, with reasons and the next review date. | Nothing | ✅ Have | 1 First |
| B6 | Government name requests (314(a)) | Load a government name request, search 12 months of accounts and 6 months of transactions, and record the answer. | Nothing | ✅ Have | 1 First |
| B7 | Cash sales of bank checks, $3,000 to $10,000 | Log buyers of bank checks and money orders bought with $3,000 or more in cash. | Nothing | ✅ Have | 3 If offered |
| B8 | Fraud work list | Work a fraud case: alerts, a hold on the money, notes, the loss and what came back. | Nothing | ✅ Have | 2 Year one |

### C. Deposit accounts

Law: [12 CFR 1030](https://www.ecfr.gov/current/title-12/part-1030) for banks and [12 CFR 707](https://www.ecfr.gov/current/title-12/part-707) for credit unions.

| # | What a bank needs | What we have | Still needs | State | When |
|---|---|---|---|---|---|
| C1 | Checking, savings, certificates | Open checking, savings and certificate accounts. | Nothing | ✅ Have | 1 First |
| C2 | Daily interest and yield | Earn daily interest, with rates that can change with the balance. | Nothing | ✅ Have | 2 Year one |
| C3 | Make or change a kind of account | Make and change kinds of account, with fees, smallest balance and terms. | Nothing | ✅ Have | 1 First |
| C4 | Account fees | Charge monthly and returned-item fees, excuse them by rule, and give one back. | Nothing | ✅ Have | 1 First |
| C5 | Overdrafts | Set an overdraft limit, decide each day what to pay, record the customer's yes, and write off old ones. | Nothing | ✅ Have | 1 First |
| C6 | Certificates that end | Send a letter before a certificate ends, give 10 days to take the money out without a penalty, and let the customer choose. | Nothing | ✅ Have | 1 First |
| C7 | Sleeping accounts | Mark and lock sleeping accounts, wake them with two people, and send the Colorado letter, report and money to the state. | Nothing | ✅ Have | 2 Year one |
| C8 | Retirement accounts (IRA) | Run retirement accounts: yearly limits, forced payouts, tax held back and tax forms. | Nothing | ✅ Have | 3 If offered |
| C9 | Health savings, club, youth, money market | Open health savings, holiday club, youth and money market accounts with their rules. | Nothing | ✅ Have | 3 If offered |
| C10 | Business and lawyer accounts | Set signers with limits and "two must sign", charge an analysis fee, and keep a lawyer's clients' money apart. | Nothing | ✅ Have | 2 Year one |
| C11 | Move spare money each night (sweep) | Move spare money each night to another account, a loan or a credit line. There is no partner network. | Nothing | ✅ Have | 3 If offered · link |
| C12 | Order checkbooks | Order checkbooks from a pretend printer, with the number range and fee. | Nothing | ✅ Have | 2 Year one · link |

### D. Cash, tellers and the branch

Law: [12 CFR 326](https://www.ecfr.gov/current/title-12/part-326) and [748](https://www.ecfr.gov/current/title-12/part-748). Guide: [FDIC manual 3.4](https://www.fdic.gov/resources/supervision-and-examinations/examination-policies-manual/section3-4.pdf).

| # | What a bank needs | What we have | Still needs | State | When |
|---|---|---|---|---|---|
| D1 | Cash in and out | Take in and pay out cash with a printed receipt. | Nothing | ✅ Have | 1 First |
| D2 | A drawer for each teller | Give each teller a drawer, count it at the start and end, and have a manager sign off what is over or short. | Nothing | ✅ Have | 1 First |
| D3 | Vault | Count the vault with two people, move cash to drawers, make surprise counts and set a cash limit. | Nothing | ✅ Have | 1 First |
| D4 | Branches | Give drawers, staff, customers, accounts and entries a branch, and see reports by branch. | Nothing | ✅ Have | 1 First |
| D5 | Order and ship cash | Order cash from a pretend Federal Reserve and send spare cash back, with bag numbers and two signatures. | Nothing | ✅ Have | 2 Year one |
| D6 | Night drop, cash machine, coin | Log night box openings with two people and keep a balance for each cash machine and the coin. | Nothing | ✅ Have | 3 If offered |
| D7 | Bank checks and money orders | Sell numbered bank checks and money orders, see the unpaid list, void one and claim a lost one. | Nothing | ✅ Have | 1 First |
| D8 | Many steps for one customer visit | Do many steps in one visit, such as cash a check and pay a loan, with one receipt. | Nothing | ✅ Have | 2 Year one |
| D9 | Safe deposit boxes | Rent out safe deposit boxes, charge rent and log each opening. | Nothing | ✅ Have | 3 If offered |

### E. Checks

Law: [12 CFR 229](https://www.ecfr.gov/current/title-12/part-229).

| # | What a bank needs | What we have | Still needs | State | When |
|---|---|---|---|---|---|
| E1 | Take a check and hold the money | Hold a deposited check for the right time, with longer holds for new, large or doubtful cases and a hold letter. | Nothing | ✅ Have | 1 First |
| E2 | A check that comes back | Take a returned check back, even below zero, charge a fee, write the customer and make a collection task. | Nothing | ✅ Have | 1 First |
| E3 | Checks that our customers write | Load the daily file of our customers' checks, check signatures where needed, pay or return each, and keep a copy. | Nothing | ✅ Have | 1 First · link |
| E4 | Send checks to other banks | Make a nightly pretend file with check pictures for other banks, and show money not yet collected in the books. | Nothing | ✅ Have | 1 First · link |
| E5 | Stop a payment | Stop one check, a number range or a company, with an end date. | Nothing | ✅ Have | 1 First |
| E6 | Deposit by phone picture or scanner | Deposit a check by picture, with limits and a test for the same check twice. | Nothing | ✅ Have | 2 Year one · link |
| E7 | Match checks for businesses (positive pay) | A business sends its list of checks, online or through staff, and answers yes or no on each one that does not match. | Nothing | ✅ Have | 3 If offered |

### F. Transfers between banks

Rules of the payment networks, and [12 CFR 1005](https://www.ecfr.gov/current/title-12/part-1005).

| # | What a bank needs | What we have | Still needs | State | When |
|---|---|---|---|---|---|
| F1 | Send money by file (ACH) | Send money by ACH file, set repeat and same-day payments, and stop one before the file goes. | Nothing | ✅ Have | 1 First |
| F2 | Receive a file (ACH) | Load a received file, including payment notes and zero-dollar tests. Each line gets its own result. | Nothing | ✅ Have | 1 First |
| F3 | Returns and corrections | Send and receive return reasons and correction notices, with time limits, and record "I did not allow this". | Nothing | ✅ Have | 1 First |
| F4 | Businesses pay staff or collect bills | Let a business send pay and collect files, with limits and a second person at the company. | Nothing | ✅ Have | 2 Year one |
| F5 | Wires | Send a wire with a call-back check, a second person, a sanctions check and records at $3,000 or more. The Fed link is pretend. | Nothing | ✅ Have | 1 First · link |
| F6 | Instant payments (FedNow) | Receive and send instant payments on a pretend network. | Nothing | ✅ Have | 2 Year one · link |
| F7 | Pay bills, pay a friend | Pay bills and people once or monthly, with limits. The sending is pretend. | Nothing | ✅ Have | 2 Year one · link |
| F8 | Match our Fed account each day | Match a pretend Fed statement with our books and see open items by age. | Nothing | ✅ Have | 1 First |
| F9 | Take a payment from an account at another bank | Record the customer's written yes and take money from an account at another bank, with returns. | Nothing | ✅ Have | 1 First |

### G. Cards

The debit card is a main part of a checking account. We left it out on purpose until now.

| # | What a bank needs | What we have | Still needs | State | When |
|---|---|---|---|---|---|
| G1 | Debit cards | Order, turn on, lock, replace and limit debit cards with a pretend card maker. | Nothing | ✅ Have | 1 First · link |
| G2 | Card payments | Answer yes or no to card payments on a pretend network, hold the money, post the final amount and match the day. | Nothing | ✅ Have | 1 First · link |
| G3 | Lost card and "I did not buy this" | Lock a card at once, open a case, give the money back for now, decide and charge back on the pretend network. | Nothing | ✅ Have | 1 First |
| G4 | Credit cards | Send a credit card application to a pretend partner bank and record its answer and monthly report. | Nothing | ✅ Have | 3 If offered · link |

### H. Making a loan

Law: [12 CFR 1002](https://www.ecfr.gov/current/title-12/part-1002), [1026](https://www.ecfr.gov/current/title-12/part-1026), [215](https://www.ecfr.gov/current/title-12/part-215), [339](https://www.ecfr.gov/current/title-12/part-339) and [760](https://www.ecfr.gov/current/title-12/part-760) (flood), [32 CFR 232](https://www.ecfr.gov/current/title-32/part-232).

| # | What a bank needs | What we have | Still needs | State | When |
|---|---|---|---|---|---|
| H1 | Application, limits, yes, payout | Take a loan application, test the limits, say yes with a second person and pay out. | Nothing | ✅ Have | 1 First |
| H2 | More than one borrower, and people who promise to pay | Add co-borrowers and guarantors, and count all their debts in the one-borrower limit. | Nothing | ✅ Have | 1 First |
| H3 | Income, debts, credit report, reason | Record income, debts, a pretend credit score, a written summary and any exception to the rules. | Nothing | ✅ Have | 1 First |
| H4 | Things that protect the loan (collateral) | Record a house, land, car or machine behind a loan or line, with value, claim, insurance end and release. | Nothing | ✅ Have | 1 First |
| H5 | Who may say yes to how much | Give each person a limit, and use a committee or a board vote for large loans and lines. | Nothing | ✅ Have | 1 First |
| H6 | Loans to insiders | Test loans and lines to insiders against the legal limits, take the board vote, compare the terms and report them. | Nothing | ✅ Have | 1 First |
| H7 | The "no" letter | Write the "no" letter with reasons and legal words, watch the 30 days and keep it 25 months. | Nothing | ✅ Have | 1 First |
| H8 | Cost papers before signing | Make draft cost papers, home loan papers, right to cancel and the note. No money goes out before the signing is recorded. | Nothing | ✅ Have | 1 First |
| H9 | Military borrowers | Check a pretend military list, keep the 36% cap, and lower older debt to 6%. | Nothing | ✅ Have | 1 First |
| H10 | Fair treatment proof | Compare yes, no, days and price between groups, and make a draft of the home loan data file. | Nothing | ✅ Have | 2 Year one |
| H11 | Flood check for buildings | Check a pretend flood map, tell the borrower, require enough flood insurance and watch it. | Nothing | ✅ Have | 1 First |

### I. Running a loan

Law: [12 CFR 1024](https://www.ecfr.gov/current/title-12/part-1024), [1022](https://www.ecfr.gov/current/title-12/part-1022). Guide: [FDIC manual, asset quality](https://www.fdic.gov/risk-management-manual-examination-policies/section-31-asset-quality.pdf).

| # | What a bank needs | What we have | Still needs | State | When |
|---|---|---|---|---|---|
| I1 | Payments, late fees, undo, payoff, write-off | Take payments, charge late fees, undo, work out payoff and write off. | Nothing | ✅ Have | 1 First |
| I2 | Shared loans | Share a loan, change its rate, sell a part later and add a lender outside our system. | Nothing | ✅ Have | 2 Year one |
| I3 | Credit lines | Open business, home equity and overdraft lines: borrow, pay back and borrow again. | Nothing | ✅ Have | 1 First |
| I4 | Other payment plans | Make loans that are interest only, end in one big payment, follow farm seasons or pay out in building steps. | Nothing | ✅ Have | 1 First |
| I5 | Rates that move | Let a rate follow a public rate, with caps, change dates and a letter. | Nothing | ✅ Have | 1 First |
| I6 | Home loan tax and insurance money (escrow) | Collect home loan tax and insurance money, pay the bills and do the yearly check and letter. | Nothing | ✅ Have | 3 If offered |
| I7 | Bills and loan statements | Send bills and statements, a yearly statement and a payoff letter for a later day. | Nothing | ✅ Have | 1 First |
| I8 | Collections | Work late loans and lines: daily list, notes, promises, letters, repossession and legal steps. | Nothing | ✅ Have | 1 First |
| I9 | Help for a borrower in trouble | Give a borrower new terms or skipped payments, and report these for examiners. | Nothing | ✅ Have | 1 First |
| I10 | Risk grade of each loan | Grade each loan and line, keep the history, a watch list, yearly reviews and a missing papers list. | Nothing | ✅ Have | 1 First |
| I11 | Report to the credit bureaus | Make a monthly credit bureau file in a pretend form, and work corrections and disputes. | Nothing | ✅ Have | 2 Year one · link |
| I12 | Property we took back | Keep property taken back on its own book line, with value, costs, rent and sale. | Nothing | ✅ Have | 2 Year one |
| I13 | Government-backed loans (SBA, farm) | Record the government's promised part of an SBA or farm loan, its fee and the monthly report. | Nothing | ✅ Have | 3 If offered |
| I14 | Take a late loan from the borrower's own account (setoff) | Take a late payment from the borrower's own account, with a manager's yes, protected money left alone and a letter. | Nothing | ✅ Have | 2 Year one |

### J. Letters, statements and problems

Law: [12 CFR 1005.11](https://www.ecfr.gov/current/title-12/section-1005.11), [1030.6](https://www.ecfr.gov/current/title-12/section-1030.6).

| # | What a bank needs | What we have | Still needs | State | When |
|---|---|---|---|---|---|
| J1 | Account statement | Print or send a statement with yield, fees this year, the error address and the bank's name. | Nothing | ✅ Have | 1 First |
| J2 | Letters and legal papers | Write letters from patterns, date them and keep proof of what went out. | Nothing | ✅ Have | 1 First |
| J3 | Account opening papers | Make the account opening papers: rates and fees, money availability, electronic payments and privacy. | Nothing | ✅ Have | 1 First |
| J4 | "This is wrong" cases | Work a "this is wrong" case with its 10 and 45 day clocks, money back for now and decision letters. | Nothing | ✅ Have | 1 First |
| J5 | Complaints | Log a complaint with an owner and answer date, and see patterns for the board. | Nothing | ✅ Have | 1 First |
| J6 | Languages and disability | Use large print, Spanish letters and online banking in English or Spanish. Screens are checked by program for screen readers. | A test with a real screen reader, and a translator's check of the Spanish. | 🟡 Part | 2 Year one |

### K. The customer's own screens

The mobile phone was the main way to the bank for 48% of banked households in 2023 (FDIC survey, read in a search result only).

| # | What a bank needs | What we have | Still needs | State | When |
|---|---|---|---|---|---|
| K1 | Web and phone banking | Use online banking on a phone: balances, history, transfers, loan payments, card lock and messages. | Nothing | ✅ Have | 1 First |
| K2 | Safe sign-in for customers | Sign in with a password and a second step, with known devices, warnings and limits. | Nothing | ✅ Have | 1 First |
| K3 | Alerts | Choose alerts for low balance, large payment, sign-in, card use and a late loan. Text and email are pretend. | Nothing | ✅ Have | 2 Year one |
| K4 | Electronic statements and tax forms | Say yes to online statements and tax forms, and read them there. | Nothing | ✅ Have | 2 Year one |
| K5 | Open an account or ask for a loan online | Ask online to open an account or get a loan, with an identity check, pictures and a typed signature. | Nothing | ✅ Have | 2 Year one · link |
| K6 | Business users | Let several people of one business use it, each with rights and limits. | Nothing | ✅ Have | 2 Year one |

### L. The books and money inside

Guide: [FDIC manual 4.2](https://www.fdic.gov/resources/supervision-and-examinations/examination-policies-manual/section4-2.pdf).

| # | What a bank needs | What we have | Still needs | State | When |
|---|---|---|---|---|---|
| L1 | Ledger that cannot be changed, daily proof | Keep a ledger that the database refuses to change, with a daily proof. | Nothing | ✅ Have | 1 First |
| L2 | A full list of accounts | Add and change book accounts on a screen, with reports by branch and department. | Nothing | ✅ Have | 1 First |
| L3 | Bills, buildings, payroll | Enter suppliers, bills with a second person, wearing out of buildings and payroll. | Nothing | ✅ Have | 1 First |
| L4 | Unclear items (suspense) | Park unclear items with an age and an owner, then clear them. | Nothing | ✅ Have | 1 First |
| L5 | Matching with outside accounts | Match Fed, other bank and card statements, with a second person to review. The statements are pretend. | Nothing | ✅ Have | 1 First |
| L6 | Income tax | Book income tax each month for banks and nonprofit-owned banks, and none for credit unions. | Nothing | ✅ Have | 1 First |
| L7 | Month-end and budget | Run a month-end checklist, enter a budget and compare it with what happened. | Nothing | ✅ Have | 2 Year one |
| L8 | Books on any past date | See the books on any past day. | Nothing | ✅ Have | 1 First |
| L9 | Payments to owners | Keep the owner list, declare a payment with a board vote and a legal test, and make its tax form. | Nothing | ✅ Have | 2 Year one |

### M. Money supply and risk

Guide: FDIC manual [6.1](https://www.fdic.gov/risk-management-manual-examination-policies/section-61-liquidity-and-funds-management.pdf) and [7.1](https://www.fdic.gov/risk-management-manual-examination-policies/section-7-1.pdf).

| # | What a bank needs | What we have | Still needs | State | When |
|---|---|---|---|---|---|
| M1 | Owners' money test | See the owners' money test, simple or risk-weighted. | Nothing | ✅ Have | 2 Year one |
| M2 | Bonds | Buy and sell bonds, price them each month and pledge them. | Nothing | ✅ Have | 1 First |
| M3 | Do we have enough cash? | See cash coming in and going out, bad-times cases and money that is not insured. | Nothing | ✅ Have | 1 First |
| M4 | What if rates change? | See what happens to income and value if rates rise or fall. | Nothing | ✅ Have | 1 First |
| M5 | Borrow from others | Borrow and pay back loans from others, and record what is pledged. | Nothing | ✅ Have | 1 First |
| M6 | Money for bad loans (CECL) | Work out money for bad loans by loan group, with a written reason and sign-off. | Nothing | ✅ Have | 1 First |
| M7 | Too much of one thing | See how much is in one kind of business, town, purpose, borrower or depositor, with limits. | Nothing | ✅ Have | 1 First |

### N. Reports to the government

| # | What a bank needs | What we have | Still needs | State | When |
|---|---|---|---|---|---|
| N1 | Quarterly report (Call Report or 5300) | Make a draft 051 or 5300 quarterly report. The program fills the lines that it knows from the books (about 170 of 1,379 on the 051). A person types the rest. Run the official checks that are held, sign with two people and get files. | Nothing | ✅ Have | 1 First |
| N2 | Interest tax form (1099-INT) | Make 1099-INT forms and a draft file, with early penalty and corrections. | Nothing | ✅ Have | 1 First |
| N3 | Other tax forms | Make 1098, 1099-C, 1099-R and 5498 forms and draft files. | Nothing | ✅ Have | 2 Year one |
| N4 | Hold back tax (24%) | Hold back 24% when there is no good tax number, send the letters and pay the tax over. | Nothing | ✅ Have | 1 First |
| N5 | Report a computer attack | Log a computer attack and watch the 36 or 72 hour clock. | Nothing | ✅ Have | 1 First |
| N6 | Community lending proof (CRA) | See where the bank lends and takes deposits, small business loans and the public file. The places are made up. | Nothing | ✅ Have | 2 Year one |
| N7 | Holding company reports | Make draft Y-6, Y-9SP and Y-10 papers, with due dates and filed marks. | Nothing | ✅ Have | 2 Year one |

### O. Safety of the program

Law: [12 CFR 364, Appendix B](https://www.ecfr.gov/current/title-12/part-364) and [748, Appendix A](https://www.ecfr.gov/current/title-12/part-748).

| # | What a bank needs | What we have | Still needs | State | When |
|---|---|---|---|---|---|
| O1 | Sign-in with password and phone code | Sign in with password and phone code, change your own password, and get a new phone code from two people. | Nothing | ✅ Have | 1 First |
| O2 | Turn off a person who leaves | Turn a person off, change their job, or lock them out for a vacation. | Nothing | ✅ Have | 1 First |
| O3 | Each job sees only what it needs | Each job reads only what it needs. Staff accounts are hidden and an unusual look needs a reason. | Nothing | ✅ Have | 1 First |
| O4 | Record of every action and every look | Actions, opened records and staff screens are logged, with a weekly review and a chained log file. | A copy of the log on a machine that no admin can change. | 🟡 Part | 1 First |
| O5 | Two people for risky work | Risky work needs a second person, with dollar limits for each person. | Nothing | ✅ Have | 1 First |
| O6 | Backups and a second computer | Scripts and timers make an hourly locked backup, copy it and test a reload. There is a plan for a day without power. | A second backup machine. | 🟡 Part | 1 First |
| O7 | Locked connection and locked data | Use https, change the secret key, and run with a database user that cannot change the tables. | Encryption of the disk, set when the machine is installed. | 🟡 Part | 1 First |
| O8 | Watch for attacks, outside test | Attack signals become tasks. A safety page shows parts, updates and outside tests. | An outside security test. | 🟡 Part | 1 First |
| O9 | Way out: full copy and reload | Make a full copy and load it again, and load a made-up old system's files with a column map. | A reader made for a real old core system. | 🟡 Part | 2 Year one |

### P. Audit and examiners

Law: [12 CFR 715](https://www.ecfr.gov/current/title-12/part-715), [12 CFR 363](https://www.ecfr.gov/current/title-12/part-363).

| # | What a bank needs | What we have | Still needs | State | When |
|---|---|---|---|---|---|
| P1 | Read-only job for an auditor | Make one audit packet with account, loan, entry, rights and change files and samples. | Nothing | ✅ Have | 1 First |
| P2 | List of who can do what | See the full list of who can do what, and sign it each year. | Nothing | ✅ Have | 1 First |
| P3 | Report of changed details | See a daily list of changed details with old value, new value, person and reviewer. | Nothing | ✅ Have | 1 First |
| P4 | Letters to prove balances | Draw a sample, print balance letters and follow the answers, including the members' check. | Nothing | ✅ Have | 2 Year one |
| P5 | Follow up on findings | Log audit findings with owner, date and proof of the fix. | Nothing | ✅ Have | 2 Year one |
| P6 | Report on staff and insider accounts | Link staff to their own accounts, stop work on them and list insider activity each month. | Nothing | ✅ Have | 1 First |

### Q. The board, the owners and the members

Guide: [OCC guide to board reports](https://occ.gov/publications-and-resources/publications/banker-education/files/pub-directors-reference-guide.pdf), [FDIC manual 4.1](https://www.fdic.gov/risk-management-manual-examination-policies/section-41-management.pdf).

| # | What a bank needs | What we have | Still needs | State | When |
|---|---|---|---|---|---|
| Q1 | Board packet | Read one frozen monthly board page: money, late loans, limits, cash, crime report counts, complaints, audits, attacks. | Nothing | ✅ Have | 1 First |
| Q2 | Meetings, votes and minutes | Record meetings, each vote, who left for a conflict, and minutes. | Nothing | ✅ Have | 1 First |
| Q3 | Policies | Keep policies with owner, yearly board yes and links to limits. | Nothing | ✅ Have | 1 First |
| Q4 | Owner list and votes (bank) | Keep shares and owners, yearly meetings and votes. | Nothing | ✅ Have | 2 Year one |
| Q5 | Members and votes (credit union) | Check who may join a credit union, run its yearly meeting with one vote each, and keep volunteers and the supervisory committee. | Nothing | ✅ Have | 1 First |
| Q6 | The nonprofit that owns the bank | Record all dealings with the nonprofit owner and report them to its board. | Nothing | ✅ Have | 1 First |

### R. People, building and suppliers

Law: [12 CFR 326.3](https://www.ecfr.gov/current/title-12/section-326.3). This is the janitor's part, and an examiner reads it.

| # | What a bank needs | What we have | Still needs | State | When |
|---|---|---|---|---|---|
| R1 | Open and close the building safely | Open and close the building with two people, and record alarm, vault light and lock tests. | Nothing | ✅ Have | 1 First |
| R2 | Keys, codes and visitors | Track keys, codes and visitors. | Nothing | ✅ Have | 1 First |
| R3 | Clean desk and shredding | The screen covers itself after 5 minutes. Keep a shred log and a desk check. | Nothing | ✅ Have | 1 First |
| R4 | Robbery and disaster steps | Keep robbery and disaster plans, training dates, drills and a call list. | Nothing | ✅ Have | 1 First |
| R5 | Training and staff files | Track training and two weeks away for each person. | Nothing | ✅ Have | 1 First |
| R6 | Suppliers | List suppliers with risk, contract end, yearly check and safety report. | Nothing | ✅ Have | 1 First |
| R7 | How long we keep records | Keep-until dates, legal hold and two-person deletion of old papers, letters, files and look logs. The ledger is never deleted. | Nothing | ✅ Have | 2 Year one |
| R8 | Report a wrong without fear | Report a wrong without signing in, and get an answer with a code word. | Nothing | ✅ Have | 2 Year one |
| R9 | Deposit insurance signs | Show the FDIC or NCUA sign words on screens. The city bank shows none. | The official FDIC or NCUA sign artwork. | 🟡 Part | 1 First |

## What to build, in this order

All eight steps are built.

| Step | What | Codes | State | Stays open |
|---|---|---|---|---|
| 1 | Repair and lock down | The eleven fixes (fix 4 is step 2), O1 to O7, A1, A2, P2, P3, P6, F2, F3, H5, H6, C6, E2 | Built | O4, O6, O7 |
| 2 | Real cash and real books | D1 to D5, D8, F8, L2 to L8 | Built | Nothing |
| 3 | Know the customer, stop crime | A3 to A12, B1 to B8 | Built | Nothing |
| 4 | Accounts, checks and letters | C2 to C5, C7, C10, C12, E1, E3 to E5, D7, J1 to J6, N2 to N4 | Built | J6 |
| 5 | Full loans | H2 to H4, H7 to H11, I2 to I5, I7 to I14 | Built | Nothing |
| 6 | Cards, payments and the customer's own screens, with pretend networks | G1 to G4, F1, F4 to F7, F9, E6, E7, K1 to K6 | Built | Real networks |
| 7 | Risk, reports, board and audit | M1 to M7, N1, N5 to N7, P1, P4, P5, Q1 to Q6, L9 | Built | Nothing |
| 8 | Building, staff, suppliers and extras | R1 to R9, O8, O9, D6, D9, C8, C9, C11, I6 | Built | O8, O9, R9 |

## What we should not build ourselves

Some things need an outside network, even for a bank with perfect software. We build our side and a clean plug.

| Outside part | Why |
|---|---|
| Card network and card printing | Only the networks can approve a card payment in a store |
| Fed services: ACH, checks, wires, FedNow | The Fed moves the money between banks |
| Credit bureaus | They own the credit files |
| Sanctions list, military list | The government publishes them. We only read them |
| Report sites of FinCEN, IRS, FFIEC, NCUA | We make the file. The bank sends it |
| Alarm, camera and door systems | Real hardware. We keep only the logs |

## Laws that move now

These pages were collected in December 2026. I did not open each one a second time. Check them before you rely on a part.

| Topic | State |
|---|---|
| Small business loan data (1071) | [Final rule of May 1, 2026](https://www.federalregister.gov/documents/2026/05/01/2026-08494/small-business-lending-under-the-equal-credit-opportunity-act-regulation-b). Starts January 1, 2028, from 1,000 loans a year. Most small banks are out |
| Community lending proof (CRA) | [The 1995 rules still apply](https://www.federalregister.gov/documents/2026/08/12/2026-16454/community-reinvestment-act-regulations). A change is proposed |
| Owners of a company | [Relief since February 2026](https://www.fincen.gov/system/files/2026-02/FinCEN-Order-CCDExceptiveRelief.pdf). A bigger change is proposed |
| Crime program rules | A new rule was proposed in April 2026. Not final |
| Credit union audits (Part 715) | [New rule from December 28, 2026](https://www.govinfo.gov/content/pkg/FR-2026-11-25/pdf/2026-23997.pdf). The check of members' accounts every two years stays |
| Bank audits (Part 363) | [Starts at $1 billion now](https://www.federalregister.gov/documents/2025/12/04/2025-21914/adjusting-and-indexing-certain-regulatory-thresholds). Small banks are out |
| Customer data sharing (1033) | [The dates are on hold](https://www.consumerfinance.gov/compliance/compliance-resources/other-applicable-requirements/personal-financial-data-rights/) |

## What I did not check

- **No lawyer looked at it.** Not at any limit, letter, paper or report.
- **No real bank data.** All data is made up.
- **The networks are pretend:** cards, ACH, wires, instant payments, the Fed, credit bureaus, sanctions, military, flood and fraud lists, and the offices that get reports.
- **Spanish** was not checked by a translator.
- **Screens** were not tested with a real screen reader.
- **Quarterly report lines.** Our program works out about 170 of the 1,379 lines of the 051 report from the books, and about 90 of the 1,113 lines of the 5300. Another 42 and 61 are zero, because the bank does not do that thing. A person must type the rest, often a zero. The page says "not known" until then.
- **Quarterly report checks.** 1,613 of 3,615 official 051 checks are not run. The list, with the reason for each, is in [data/call-report-051-checks-not-held.csv](../data/call-report-051-checks-not-held.csv).
- **The XBRL file** of the 051 was not checked by an official tool. It can be made for only two quarters (September and December 2026), with a stand-in bank number.
- **The 5300 upload format** is not public, so the program does not make that file.
- **No upgrade path** for an existing database. A new version needs a new database.
- **ACH rules (Nacha)** were read from public pages only. The card network rule books were not read.
- **Keep-times.** Half of them (10 of 20 kinds) are our own setting, not a number from a law.
- **State law.** Only some Colorado rules on sleeping accounts are used.
- Trust departments, insurance sales, stock sales and foreign money are not in the count.
- The parts about jobs (area R and the table of people) come mostly from normal practice, not from a law.

## Where this comes from

- Our side: the server, engine, screen and script code in this repo.
- The law: the official text of the parts linked in each area, as of December 1, 2026.
- Examiners: the FDIC exam manual, chapters 3.1, 3.4, 4.1, 4.2, 6.1 and 7.1. I searched them for the topics here. I did not read every page.
- The board: the OCC guide to board reports.
- What banks offer: the [2024 survey of community banks](https://www.csbs.org/sites/default/files/other-files/FINAL2024CSBSSurvey.pdf). Banks chose to answer it, so it is a hint, not proof for all banks.
