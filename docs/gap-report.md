# Gap report: what we have, and what a real bank still needs

December 26, 2026. Code checked: commit `94a6035`.

## The short answer

We have a good engine. We do not have a full bank system yet.

I made a list of **151 things** that a small bank or credit union needs. I looked for each one in our code.

- ✅ **4** are complete.
- 🟡 **41** are there in part.
- ❌ **106** are missing.

This count is strict. "Have" means that nothing is missing. One small missing piece makes it "Part".

Of the 151, **106** must work before a bank opens its doors. Of those, 4 are complete, 34 are there in part and 68 are missing.

The five biggest holes:

1. **Crime checks.** No identity check, no sanctions check, no alerts for strange activity.
2. **Real cash and real checks.** No teller drawers, no vault, no branches. We cannot finish a returned check if the money is gone.
3. **Letters.** The program makes no letter and no legal paper at all.
4. **The customer's side.** No debit card, no web or phone banking.
5. **Loans in real life.** No co-borrower, no collateral, no credit lines, no risk grades.

## What we have now

These parts work, and tests cover them.

- A ledger (the list of all money moves). Each entry balances, and nobody can change an old entry.
- Daily interest, loan schedules, late fees, payoff, write-off and undo. A second program in Python works out the ledger, the loans and the interest again.
- Loans that several lenders share, each with its own books.
- Two people for most risky work (see fix 11). A record of every action, and of each opened customer page.
- Limits with dates and sources: owners' money, one borrower, top rate for credit unions, owner loans.
- Simple transfer files (ACH), in and out. Holds on checks.
- Sign-in with a password and a phone code. Six jobs, one of them for the program itself.
- A day close, a draft quarterly report, a full copy of all data, and a way to load it again.

## Count by area

| Area | ✅ Have | 🟡 Part | ❌ Missing |
|---|---|---|---|
| [A. Customers and who they are](#a-customers-and-who-they-are) | 0 | 3 | 9 |
| [B. Crime checks](#b-crime-checks) | 0 | 1 | 7 |
| [C. Deposit accounts](#c-deposit-accounts) | 1 | 4 | 7 |
| [D. Cash, tellers and the branch](#d-cash-tellers-and-the-branch) | 0 | 1 | 8 |
| [E. Checks](#e-checks) | 0 | 2 | 5 |
| [F. Transfers between banks](#f-transfers-between-banks) | 0 | 3 | 6 |
| [G. Cards](#g-cards) | 0 | 0 | 4 |
| [H. Making a loan](#h-making-a-loan) | 1 | 1 | 9 |
| [I. Running a loan](#i-running-a-loan) | 1 | 2 | 11 |
| [J. Letters, statements and problems](#j-letters-statements-and-problems) | 0 | 2 | 4 |
| [K. The customer's own screens](#k-the-customers-own-screens) | 0 | 0 | 6 |
| [L. The books and money inside](#l-the-books-and-money-inside) | 1 | 2 | 6 |
| [M. Money supply and risk](#m-money-supply-and-risk) | 0 | 5 | 2 |
| [N. Reports to the government](#n-reports-to-the-government) | 0 | 2 | 5 |
| [O. Safety of the program](#o-safety-of-the-program) | 0 | 6 | 3 |
| [P. Audit and examiners](#p-audit-and-examiners) | 0 | 3 | 3 |
| [Q. The board, the owners and the members](#q-the-board-the-owners-and-the-members) | 0 | 3 | 3 |
| [R. People, building and suppliers](#r-people-building-and-suppliers) | 0 | 1 | 8 |
| **All** | **4** | **41** | **106** |

## Fix first: weak spots in what we already built

These are not new features. These are holes in parts that exist. I would fix them before anything else.

| Fix | What is wrong | Why it matters |
|---|---|---|
| 1 | You cannot turn off a staff member, or change that person's job. A new person cannot change the password that the admin made. | A person who leaves can still sign in. |
| 2 | You cannot correct a customer's name, address or tax number. | People move and marry. The tax forms will be wrong. |
| 3 | One payment note or one zero-dollar test in a received transfer file makes the program refuse the whole file. I tested both. | Real files contain these. Nobody in that file gets paid. |
| 4 | All cash is one number. Vault, drawers, our money at the Fed and checks on their way are mixed. It can go below zero. | Nobody can count a drawer against the books. |
| 5 | A returned check works only with Undo. If the customer used the money, Undo refuses. | This is normal daily work in a bank. |
| 6 | The "insider" mark does nothing. | Loans to directors and officers have their own law, [12 CFR 215](https://www.ecfr.gov/current/title-12/part-215). |
| 7 | Every job can read everything. Staff can work on their own accounts. | Examiners look for exactly this. |
| 8 | Any manager can approve a loan of any size inside the legal limits. | Large loans need a higher person or a vote. |
| 9 | When a certificate starts again, the program writes over the first opening date. No letter goes out. | The old terms stay in the database, but no screen shows them. Law asks for a letter first, [12 CFR 1030.5](https://www.ecfr.gov/current/title-12/section-1030.5). |
| 10 | No backup runs. The page address has no lock (http). Demo mode lets anyone in. The program's database user can switch off the protection. | Fine for made-up data. Not fine for real money. |
| 11 | One teller can move any amount between any two accounts, alone. One teller can also pay a loan or open an account with another customer's money. One lender can take off any late fee. | This is an easy way to steal. It needs a dollar limit, a second person, and a check of who owns both accounts. |

## What each person still cannot do

The codes point to the full list below.

| Person | Works today | Cannot do yet |
|---|---|---|
| **Janitor, cleaner** | Needs no sign-in | No log for after-hours entry, keys or shredding (R2, R3). A staff page stays readable on an empty desk (R3) |
| **Guard, branch opener** | Nothing | Open and close steps, alarm tests, robbery steps (R1, R4) |
| **Window teller** | Take in and pay out cash, take a check, move money | Count a drawer, give a receipt, sell a bank check, do one visit in one form, see a "stop" on an account (D1, D2, D7, D8, A8) |
| **Head teller** | Say yes above a limit | Vault count, cash orders, over and short (D2, D3, D5) |
| **New accounts desk** | Add a customer, open an account | Check an ID, sanctions check, opening papers, signature card, change an address (A2, A3, B1, J3) |
| **Call center** | Find a customer, see the balance | Stop a payment, lock a card, open a case, write a note (E5, G3, J4, A9) |
| **Loan officer** | Take an application, test the limits | Co-borrower, collateral, credit report, loan papers, credit line (H2 to H4, H8, I3) |
| **Loan desk (after the payout)** | Payments, payoff, late list | Bills, escrow, insurance dates, credit bureau file (I6, I7, H4, I11) |
| **Collector** | See late loans | Call list, notes, promises, new terms, repossession (I8, I9, I12) |
| **Back office** | Make and read simple files, close the day | Returned checks, all return reasons, match with the Fed, unclear items (E2, F3, F8, L4) |
| **Accountant** | Trial balance, hand entries, day close | Bills, buildings, tax, budget, full report (L3, L6, L7, N1) |
| **Money and risk manager** | Simple rate slider, owners' money test | Cash forecast, borrowing, bond trades, real rate test (M2 to M5) |
| **Crime rules officer** | List of large cash | Everything else in area B |
| **Consumer rules officer** | Nothing of its own | Letters, cases with clocks, complaints, fair lending check (J2 to J5, H10) |
| **Computer and safety person** | Add staff, action list, full copy | Turn off staff, backups, alerts, attack report clock (O2, O6, O8, N5) |
| **Staff office (HR)** | Nothing | Training, two weeks away, staff files (R5) |
| **Internal auditor** | Read-only sign-in, action list | Samples, proof letters, change list, findings (P1, P3 to P6) |
| **Outside auditor** | Full copy, second check in Python | Audit packet, proof letters, books on a past date (P1, P4, L8) |
| **Bank examiner** | Limits, draft report, action list | Crime files, loan grades, insider report, policies, full report (B1 to B6, I10, H6, Q3, N1) |
| **CEO** | Today page, rule checks, what-if | Budget against actual, risks, complaints, who has to do what (L7, M7, J5) |
| **Board member** | Can read the same pages, with an auditor sign-in | One packet, votes, minutes, policies (Q1 to Q3) |
| **Credit union member** | Is a member through a share account | Vote, yearly meeting, statement in the mail (Q5, J1) |
| **Shareholder or parent nonprofit** | Limit on loans to the owner | Owner list, votes, payments, list of all dealings (Q4, Q6, L9) |
| **Customer** | Nothing directly. Staff do it all | Web and phone, card, bills, alerts, letters, disputes (areas G, J, K) |
| **Business customer** | A normal account | Several users, payroll files, wires, check matching (K6, F4, F5, E7) |
| **Family of a customer who died** | Nothing | Estate steps, beneficiaries, power of attorney (A5, A6, A8) |

## The full list

How to read "When":

- **1 First**: a bank needs it before it opens.
- **2 Year one**: it can come soon after.
- **3 If offered**: only when the bank sells that service.
- **link**: this needs an outside network or company in real life. We can build our side and a pretend other side.

"When" is my judgment, from the law and from normal practice. It is not a quote from a law.

### A. Customers and who they are

Law: [31 CFR 1020.220](https://www.ecfr.gov/current/title-31/section-1020.220) (identity), [1010.230](https://www.ecfr.gov/current/title-31/section-1010.230) (owners of a company), [12 CFR 330](https://www.ecfr.gov/current/title-12/part-330) (insurance), [31 CFR 212](https://www.ecfr.gov/current/title-31/part-212) (benefits).

| # | What a bank needs | What we have | What is still missing | State | When |
|---|---|---|---|---|---|
| A1 | Add a customer | Name, kind, tax number (locked), birth date, address, phone, email | The form asks for only some of these. Birth date, phone, email and the insider mark have no box on the screen | 🟡 Part | 1 First |
| A2 | Correct a customer's details | Nothing. A wrong name or a new address can never be fixed | A change form, with old value, new value, who and when. A second person for a name or tax number | ❌ Missing | 1 First |
| A3 | Check identity | No record of an ID | ID type, number, end date, how we checked, result. Keep 5 years after the account closes | ❌ Missing | 1 First |
| A4 | Know who owns a company | Nothing | People who own 25% or more, and one person in control. Date and signature | ❌ Missing | 1 First |
| A5 | Joint owners and beneficiaries | You can add them to an account | Remove them, their rights, signature cards, what happens when an owner dies | 🟡 Part | 1 First |
| A6 | People who act for others | Nothing | Power of attorney, guardian, trustee, a person who gets benefits for another, parents of a child | ❌ Missing | 1 First |
| A7 | Deposit insurance for each person | Only for government customers | Count each owner group ($250,000 each), warn when money is not insured, report the total | ❌ Missing | 1 First |
| A8 | Freeze, court order, bankruptcy, death | Nothing | A block on an account, with reason, dates and who can lift it. Court levies and tax levies. Estate steps | ❌ Missing | 1 First |
| A9 | One view of the whole customer | Accounts and loans on one page | Notes, contacts, letters, complaints, documents. A screen to link people who count together | 🟡 Part | 2 Year one |
| A10 | Signed papers and pictures | Nothing. The program cannot hold a file | A safe place for documents, tied to the customer, account or loan, with keep-until dates | ❌ Missing | 1 First |
| A11 | Fraud history at account opening | Nothing | Ask a service if this person misused accounts at other banks | ❌ Missing | 2 Year one · link |
| A12 | Protect government benefits from a court order | Nothing | Look back two months for benefits, and keep that money free | ❌ Missing | 1 First |

### B. Crime checks

Law: [31 CFR 1010](https://www.ecfr.gov/current/title-31/part-1010), [31 CFR 1020.320](https://www.ecfr.gov/current/title-31/section-1020.320), [31 CFR 501](https://www.ecfr.gov/current/title-31/part-501). An examiner looks here first.

| # | What a bank needs | What we have | What is still missing | State | When |
|---|---|---|---|---|---|
| B1 | Sanctions list check (OFAC) | Nothing | Check names at opening, on each new list, and on payments. Record each answer. Report a blocked payment in 10 business days | ❌ Missing | 1 First |
| B2 | Large cash report (CTR) | A list of customers above $10,000 in a day | The person who brought the cash (not only the account owner), the ID, the real file, the 15-day clock, the list of excused businesses | 🟡 Part | 1 First |
| B3 | Watch for strange activity | Nothing | Rules that raise alerts, for example many cash deposits just below $10,000. A work list for each alert | ❌ Missing | 1 First |
| B4 | Suspicious activity report (SAR) | Nothing | A secret case file, the 30-day clock, the report file, 5 years of storage. Other staff must not see it | ❌ Missing | 1 First |
| B5 | Risk level of each customer | Nothing | Low, medium or high, why, and the next review date | ❌ Missing | 1 First |
| B6 | Government name requests (314(a)) | Nothing | Search 12 months of accounts and 6 months of transactions, and record the answer | ❌ Missing | 1 First |
| B7 | Cash sales of bank checks, $3,000 to $10,000 | Nothing | A log with the buyer and the check numbers | ❌ Missing | 3 If offered |
| B8 | Fraud work list | Nothing | Alerts, a hold on the money, notes, the loss and what came back | ❌ Missing | 2 Year one |

### C. Deposit accounts

Law: [12 CFR 1030](https://www.ecfr.gov/current/title-12/part-1030) for banks and [12 CFR 707](https://www.ecfr.gov/current/title-12/part-707) for credit unions.

| # | What a bank needs | What we have | What is still missing | State | When |
|---|---|---|---|---|---|
| C1 | Checking, savings, certificates | Yes, three kinds in each practice bank. The city bank has one | Nothing for the basic kinds | ✅ Have | 1 First |
| C2 | Daily interest and yield | Yes. A second program checks it | Rates that change with the balance | 🟡 Part | 2 Year one |
| C3 | Make or change a kind of account | Only the rate. Kinds are made in the setup | A screen for new kinds, fees, smallest balance, terms | 🟡 Part | 1 First |
| C4 | Account fees | Nothing | Monthly fee, excused when a rule is met, returned item fee, a second person to give a fee back | ❌ Missing | 1 First |
| C5 | Overdrafts | The program refuses every overdraft | A limit for each account, daily decisions, the customer's yes before a card overdraft fee, charge-off of old ones | ❌ Missing | 1 First |
| C6 | Certificates that end | They start again by themselves | A letter 30 days before, days to take the money out, and a choice to stop | 🟡 Part | 1 First |
| C7 | Sleeping accounts | Nothing | Mark them, lock them, two people to wake them. In Colorado, after 5 years: letter, report and money to the state by November 1 | ❌ Missing | 2 Year one |
| C8 | Retirement accounts (IRA) | Nothing | Yearly limits, forced payouts, tax forms | ❌ Missing | 3 If offered |
| C9 | Health savings, club, youth, money market | Nothing | Extra kinds on top of the kinds screen | ❌ Missing | 3 If offered |
| C10 | Business and lawyer accounts | A business can have a normal account | Several signers with limits, fee analysis, sub-accounts for clients | 🟡 Part | 2 Year one |
| C11 | Move spare money each night (sweep) | Nothing | Rules that move money between accounts or to a partner network | ❌ Missing | 3 If offered · link |
| C12 | Order checkbooks | Nothing | Send the order to a check printer, with the number range and the fee | ❌ Missing | 2 Year one · link |

### D. Cash, tellers and the branch

Law: [12 CFR 326](https://www.ecfr.gov/current/title-12/part-326) and [748](https://www.ecfr.gov/current/title-12/part-748). Guide: [FDIC manual 3.4](https://www.fdic.gov/resources/supervision-and-examinations/examination-policies-manual/section3-4.pdf).

| # | What a bank needs | What we have | What is still missing | State | When |
|---|---|---|---|---|---|
| D1 | Cash in and out | Yes. Cash out above a limit needs a second person | A receipt for the customer | 🟡 Part | 1 First |
| D2 | A drawer for each teller | Nothing. All cash is one number | Start count, end count by bill size, over or short, manager sign-off | ❌ Missing | 1 First |
| D3 | Vault | Nothing. Cash can go below zero | Vault count by two people, moves between vault and drawer, surprise counts, a cash limit | ❌ Missing | 1 First |
| D4 | Branches | Nothing. The program does not know the word | Each drawer, person, account and entry belongs to a branch | ❌ Missing | 1 First |
| D5 | Order and ship cash | Nothing | Orders, bag numbers, two signatures, the courier's name | ❌ Missing | 2 Year one |
| D6 | Night drop, cash machine, coin | Nothing | A log with two people for each opening, and a balance for each machine | ❌ Missing | 3 If offered |
| D7 | Bank checks and money orders | Nothing | Print, number, list of unpaid ones, void, lost check | ❌ Missing | 1 First |
| D8 | Many steps for one customer visit | One form at a time | One visit: cash a check, pay a loan, get cash back, one receipt | ❌ Missing | 2 Year one |
| D9 | Safe deposit boxes | Nothing | Boxes, rent, who opened it and when | ❌ Missing | 3 If offered |

### E. Checks

Law: [12 CFR 229](https://www.ecfr.gov/current/title-12/part-229).

| # | What a bank needs | What we have | What is still missing | State | When |
|---|---|---|---|---|---|
| E1 | Take a check and hold the money | One rule: $275 next day, the rest after 2 business days | Bank and government checks next day. Longer holds for new accounts, amounts above $6,725 and doubtful checks. A hold letter | 🟡 Part | 1 First |
| E2 | A check that comes back | Undo works, if the money is still there. If the customer used it, Undo refuses | Take the money back below zero, charge a fee, tell the customer, collect the debt | 🟡 Part | 1 First |
| E3 | Checks that our customers write | Nothing. No check can be paid | Read the daily check file, pay or refuse, find a wrong number, a copy of each check | ❌ Missing | 1 First · link |
| E4 | Send checks to other banks | Nothing. The money counts as cash at once | A picture file, and a "not collected yet" line in the books | ❌ Missing | 1 First · link |
| E5 | Stop a payment | Nothing | By check number or company, with an end date | ❌ Missing | 1 First |
| E6 | Deposit by phone picture or scanner | Nothing | Pictures, limits, a test for the same check twice. 88% of community banks offered this in 2024 | ❌ Missing | 2 Year one · link |
| E7 | Match checks for businesses (positive pay) | Nothing | The business sends its list. We ask about each check that does not match | ❌ Missing | 3 If offered |

### F. Transfers between banks

Rules of the payment networks, and [12 CFR 1005](https://www.ecfr.gov/current/title-12/part-1005).

| # | What a bank needs | What we have | What is still missing | State | When |
|---|---|---|---|---|---|
| F1 | Send money by file (ACH) | Yes, credits only | Repeat payments, same-day files, a stop before the file goes | 🟡 Part | 1 First |
| F2 | Receive a file (ACH) | Yes, for simple files | It refuses a whole normal file if one line has a payment note or a zero-dollar test. See fix 3 | 🟡 Part | 1 First |
| F3 | Returns and corrections | We send three return reasons (R01, R02, R03). We accept any reason from others | All reasons, the time limits, correction notices, a customer's "I did not allow this" | 🟡 Part | 1 First |
| F4 | Businesses pay staff or collect bills | Nothing | Company files, limits for each company, a second person at the company | ❌ Missing | 2 Year one |
| F5 | Wires | Nothing | Form, call-back check, second person, sanctions check, sender and receiver records at $3,000 or more | ❌ Missing | 1 First · link |
| F6 | Instant payments (FedNow) | Nothing | Receive first, then send. 24% of community banks received them in 2024 | ❌ Missing | 2 Year one · link |
| F7 | Pay bills, pay a friend | Nothing | Payees, repeat payments, limits. 75% of community banks had online bill pay in 2024 | ❌ Missing | 2 Year one · link |
| F8 | Match our Fed account each day | Nothing. There is no Fed account in the books | The Fed's daily list next to our books, with open items by age | ❌ Missing | 1 First |
| F9 | Take a payment from an account at another bank | Nothing | The customer's written yes, a debit file, returns. For loan payments and first deposits | ❌ Missing | 1 First |

### G. Cards

The debit card is a main part of a checking account. We left it out on purpose until now.

| # | What a bank needs | What we have | What is still missing | State | When |
|---|---|---|---|---|---|
| G1 | Debit cards | Nothing | Make, send, turn on, lock, replace. Limits. We can build this with a pretend card network | ❌ Missing | 1 First · link |
| G2 | Card payments | Nothing | A quick yes or no, a hold on the money, the final amount, the daily match with the network | ❌ Missing | 1 First · link |
| G3 | Lost card and "I did not buy this" | Nothing | Lock at once, open a case, give the money back for now. See J | ❌ Missing | 1 First |
| G4 | Credit cards | Nothing | Small banks normally use a partner. We need the link, not the whole system | ❌ Missing | 3 If offered · link |

### H. Making a loan

Law: [12 CFR 1002](https://www.ecfr.gov/current/title-12/part-1002), [1026](https://www.ecfr.gov/current/title-12/part-1026), [215](https://www.ecfr.gov/current/title-12/part-215), [339](https://www.ecfr.gov/current/title-12/part-339) and [760](https://www.ecfr.gov/current/title-12/part-760) (flood), [32 CFR 232](https://www.ecfr.gov/current/title-32/part-232).

| # | What a bank needs | What we have | What is still missing | State | When |
|---|---|---|---|---|---|
| H1 | Application, limits, yes, payout | Yes. A loan that breaks a limit is stopped | Nothing for a simple loan | ✅ Have | 1 First |
| H2 | More than one borrower, and people who promise to pay | One borrower only | Co-borrowers and guarantors, and all their debts in the limit test | ❌ Missing | 1 First |
| H3 | Income, debts, credit report, reason | Nothing | The numbers behind the yes: income against debt, credit score, a written summary, rule exceptions | ❌ Missing | 1 First |
| H4 | Things that protect the loan (collateral) | Nothing | House, car or machine. Value, date, our claim, insurance and its end date, release after payoff | ❌ Missing | 1 First |
| H5 | Who may say yes to how much | Any manager, any size inside the legal limits | A limit for each person, a loan committee, a board vote for large loans | ❌ Missing | 1 First |
| H6 | Loans to insiders | A mark in the data that does nothing | Limits, a vote by the full board above the set amount, a report, the same terms as others | ❌ Missing | 1 First |
| H7 | The "no" letter | A reason is in the action log only. The Today page always writes "The manager said no" | A letter in 30 days with the reasons and the legal words. Keep it 25 months | ❌ Missing | 1 First |
| H8 | Cost papers before signing | APR is worked out, and proven | The truth-in-lending paper, the two home loan papers, the right to cancel, the signed note | 🟡 Part | 1 First |
| H9 | Military borrowers | Nothing | Check the military list, a 36% cap on total cost, 6% for older debt | ❌ Missing | 1 First |
| H10 | Fair treatment proof | Nothing | Compare yes, no and price between groups. Home loan data where the law asks for it | ❌ Missing | 2 Year one |
| H11 | Flood check for buildings | Nothing | Check the flood map, tell the borrower, and prove flood insurance for the whole loan | ❌ Missing | 1 First |

### I. Running a loan

Law: [12 CFR 1024](https://www.ecfr.gov/current/title-12/part-1024), [1022](https://www.ecfr.gov/current/title-12/part-1022). Guide: [FDIC manual, asset quality](https://www.fdic.gov/risk-management-manual-examination-policies/section-31-asset-quality.pdf).

| # | What a bank needs | What we have | What is still missing | State | When |
|---|---|---|---|---|---|
| I1 | Payments, late fees, undo, payoff, write-off | Yes. This is our strongest part | Nothing for equal monthly payments | ✅ Have | 1 First |
| I2 | Shared loans | Yes, between our four institutions | A rate change, a part sold after the start, lenders outside our system | 🟡 Part | 2 Year one |
| I3 | Credit lines | Nothing | Business line, home equity line, overdraft line. Borrow, pay back, borrow again | ❌ Missing | 1 First |
| I4 | Other payment plans | Equal monthly payments only | Interest only, one big last payment, farm seasons, building loans paid out in steps | ❌ Missing | 1 First |
| I5 | Rates that move | A person can change one rate | Follow a public rate, with caps, dates and a letter | ❌ Missing | 1 First |
| I6 | Home loan tax and insurance money (escrow) | Nothing | Collect it, pay the bills, a yearly check and letter | ❌ Missing | 3 If offered |
| I7 | Bills and loan statements | Nothing | A bill each month, a yearly statement, a payoff letter for a later date, letters for each change | ❌ Missing | 1 First |
| I8 | Collections | A list of late loans | A daily call list, notes, promises to pay, letters, repossession, legal steps | 🟡 Part | 1 First |
| I9 | Help for a borrower in trouble | Nothing | New terms, skipped payments, and the special mark that examiners want | ❌ Missing | 1 First |
| I10 | Risk grade of each loan | Nothing | Grade, history, watch list, yearly review, missing papers list | ❌ Missing | 1 First |
| I11 | Report to the credit bureaus | Nothing | Monthly file, corrections, disputes | ❌ Missing | 2 Year one · link |
| I12 | Property we took back | Nothing | Its own line in the books, value, costs, sale | ❌ Missing | 2 Year one |
| I13 | Government-backed loans (SBA, farm) | Nothing | The promised part, fees, monthly report. 73% of community banks made SBA loans in 2024 | ❌ Missing | 3 If offered |
| I14 | Take a late loan from the borrower's own account (setoff) | Nothing | A yes from a manager, a test for protected money, a letter | ❌ Missing | 2 Year one |

### J. Letters, statements and problems

Law: [12 CFR 1005.11](https://www.ecfr.gov/current/title-12/section-1005.11), [1030.6](https://www.ecfr.gov/current/title-12/section-1030.6).

| # | What a bank needs | What we have | What is still missing | State | When |
|---|---|---|---|---|---|
| J1 | Account statement | On the staff screen | A real statement to print or send: yield earned, fees this year, the error address, bank name | 🟡 Part | 1 First |
| J2 | Letters and legal papers | Nothing. The program makes no letter at all | A letter maker with templates, dates, and proof of what we sent | ❌ Missing | 1 First |
| J3 | Account opening papers | Nothing | Rates and fees paper, when-is-my-money-free paper, electronic payments paper, privacy paper | ❌ Missing | 1 First |
| J4 | "This is wrong" cases | Nothing | A case with clocks: 10 business days, or 45 days if we give the money back for now | ❌ Missing | 1 First |
| J5 | Complaints | Nothing | A log, an owner, an answer date, patterns for the board | ❌ Missing | 1 First |
| J6 | Languages and disability | English only. No full accessibility test | Large print, screen reader test, Spanish | 🟡 Part | 2 Year one |

### K. The customer's own screens

The mobile phone was the main way to the bank for 48% of banked households in 2023 (FDIC survey, read in a search result only).

| # | What a bank needs | What we have | What is still missing | State | When |
|---|---|---|---|---|---|
| K1 | Web and phone banking | Nothing. Only staff can use the program | Balances, history, transfers, loan payments, card lock, messages | ❌ Missing | 1 First |
| K2 | Safe sign-in for customers | Nothing | Two steps, known devices, warnings, limits | ❌ Missing | 1 First |
| K3 | Alerts | Nothing | Low balance, large payment, sign-in, card use | ❌ Missing | 2 Year one |
| K4 | Electronic statements and tax forms | Nothing | The customer's yes, delivery, storage | ❌ Missing | 2 Year one |
| K5 | Open an account or ask for a loan online | Nothing | Online forms, identity check, signature. In 2024: 46% took loan forms online, about 34% opened accounts online | ❌ Missing | 2 Year one · link |
| K6 | Business users | Nothing | Several users for one business, each with rights and limits | ❌ Missing | 2 Year one |

### L. The books and money inside

Guide: [FDIC manual 4.2](https://www.fdic.gov/resources/supervision-and-examinations/examination-policies-manual/section4-2.pdf).

| # | What a bank needs | What we have | What is still missing | State | When |
|---|---|---|---|---|---|
| L1 | Ledger that cannot be changed, daily proof | Yes. The database itself refuses changes | Nothing in the ledger. The weak database user is in O7 | ✅ Have | 1 First |
| L2 | A full list of accounts | About 25 lines, fixed in the code | A few hundred lines that staff can add to, by branch and department | 🟡 Part | 1 First |
| L3 | Bills, buildings, payroll | A hand entry for staff cost and other cost | Vendors, bills with a second person, buildings that lose value over time, payroll entry | ❌ Missing | 1 First |
| L4 | Unclear items (suspense) | Nothing | A waiting line for unclear items, with age and an owner | ❌ Missing | 1 First |
| L5 | Matching with outside accounts | Nothing | Fed, other banks, card network. One person matches, another reviews | ❌ Missing | 1 First |
| L6 | Income tax | Not booked | Tax each month, for banks and nonprofit-owned banks. Credit unions pay none on this income | ❌ Missing | 1 First |
| L7 | Month-end and budget | Month-end interest runs. No budget | A closing checklist, a budget, actual against budget | ❌ Missing | 2 Year one |
| L8 | Books on any past date | Totals for each line are saved each day | A screen that shows them | 🟡 Part | 1 First |
| L9 | Payments to owners | Nothing | Owner list, a board vote, a legal limit test, the payment, the tax form | ❌ Missing | 2 Year one |

### M. Money supply and risk

Guide: FDIC manual [6.1](https://www.fdic.gov/risk-management-manual-examination-policies/section-61-liquidity-and-funds-management.pdf) and [7.1](https://www.fdic.gov/risk-management-manual-examination-policies/section-7-1.pdf).

| # | What a bank needs | What we have | What is still missing | State | When |
|---|---|---|---|---|---|
| M1 | Owners' money test | Yes, the simple test, every day | The full risk test, for a bank that does not use the simple one | 🟡 Part | 2 Year one |
| M2 | Bonds | Interest works. Bought only in the setup | Buy, sell, price each month, gains and losses, which bonds protect which deposits | 🟡 Part | 1 First |
| M3 | Do we have enough cash? | Nothing | Cash coming in and out for the next days and months, a bad-times plan, uninsured deposits | ❌ Missing | 1 First |
| M4 | What if rates change? | A simple slider | Income and value if rates go up or down, with real dates of each loan and certificate | 🟡 Part | 1 First |
| M5 | Borrow from others | Nothing | Loans from the Federal Home Loan Bank or the Fed, credit lines, what we pledged | ❌ Missing | 1 First |
| M6 | Money for bad loans (CECL) | One fixed percent of all loans | A method by loan group, from history and forecast, with a written reason | 🟡 Part | 1 First |
| M7 | Too much of one thing | Only one borrower, or one owner | By business type, area, building loans, large depositors | 🟡 Part | 1 First |

### N. Reports to the government

We did not get the full forms this time. The FFIEC and NCUA form pages did not open for the program.

| # | What a bank needs | What we have | What is still missing | State | When |
|---|---|---|---|---|---|
| N1 | Quarterly report (Call Report or 5300) | A draft with 13 lines | Every page and line of the form, the checks, and the file to send | 🟡 Part | 1 First |
| N2 | Interest tax form (1099-INT) | A list | The real form and file, early penalty amount, corrections | 🟡 Part | 1 First |
| N3 | Other tax forms | Nothing | 1098 for home loan interest, 1099-C for forgiven debt, retirement forms | ❌ Missing | 2 Year one |
| N4 | Hold back tax (24%) | Nothing | For a customer with no good tax number, with the letters | ❌ Missing | 1 First |
| N5 | Report a computer attack | Nothing | A log and a clock: 36 hours for banks, 72 hours for credit unions | ❌ Missing | 1 First |
| N6 | Community lending proof (CRA) | Nothing | For banks: where we lend and take deposits. The rules may change soon | ❌ Missing | 2 Year one |
| N7 | Holding company reports | Nothing | For a nonprofit or company that owns a bank: Federal Reserve forms. Not read yet | ❌ Missing | 2 Year one |

### O. Safety of the program

Law: [12 CFR 364, Appendix B](https://www.ecfr.gov/current/title-12/part-364) and [748, Appendix A](https://www.ecfr.gov/current/title-12/part-748).

| # | What a bank needs | What we have | What is still missing | State | When |
|---|---|---|---|---|---|
| O1 | Sign-in with password and phone code | Yes, with a lock after five mistakes. A new password or phone code needs a command on the server | Change your own password and replace a lost phone, on a screen | 🟡 Part | 1 First |
| O2 | Turn off a person who leaves | Nothing. See fix 1 | Turn off, change job, vacation lock | ❌ Missing | 1 First |
| O3 | Each job sees only what it needs | Jobs limit actions. Every job can read everything | Limits on reading, hidden staff accounts, a reason for each unusual look | 🟡 Part | 1 First |
| O4 | Record of every action and every look | Every action, each opened customer, account and loan, and each download. Lists and reports on the screen are not recorded | Record those too. A weekly review list, and a copy in a place that no admin can change | 🟡 Part | 1 First |
| O5 | Two people for risky work | For cash out, transfers, undo, loans, write-offs, limits and new staff. Not for a move between accounts. See fix 11 | Close the holes. Limits in dollars for each person | 🟡 Part | 1 First |
| O6 | Backups and a second computer | Nothing runs. I looked on the test PC | A copy each hour, a tested return, a second machine, a plan for a day without power | ❌ Missing | 1 First |
| O7 | Locked connection and locked data | Tax numbers are locked. The page address is plain http | https, the whole disk locked, key change, an own database user | 🟡 Part | 1 First |
| O8 | Watch for attacks, outside test | Nothing | Alerts, a list of parts, updates, an outside security test | ❌ Missing | 1 First |
| O9 | Way out: full copy and reload | Yes, tested | Readers for the old systems that banks leave | 🟡 Part | 2 Year one |

### P. Audit and examiners

Law: [12 CFR 715](https://www.ecfr.gov/current/title-12/part-715), [12 CFR 363](https://www.ecfr.gov/current/title-12/part-363).

| # | What a bank needs | What we have | What is still missing | State | When |
|---|---|---|---|---|---|
| P1 | Read-only job for an auditor | Yes | A packet for one visit: lists, samples and files | 🟡 Part | 1 First |
| P2 | List of who can do what | A staff list with jobs | The full rights list, with date and a yearly sign-off | 🟡 Part | 1 First |
| P3 | Report of changed details | New limits and rates are in the action log | A daily list with old value, new value and reviewer | 🟡 Part | 1 First |
| P4 | Letters to prove balances | Nothing | Choose a sample, print the letters, follow the answers. Credit unions must check members' accounts | ❌ Missing | 2 Year one |
| P5 | Follow up on findings | Nothing | Each finding, owner, date, proof that it is fixed | ❌ Missing | 2 Year one |
| P6 | Report on staff and insider accounts | Nothing. Staff are not linked to their own accounts | The link, a stop on work on your own account, a monthly list | ❌ Missing | 1 First |

### Q. The board, the owners and the members

Guide: [OCC guide to board reports](https://occ.gov/publications-and-resources/publications/banker-education/files/pub-directors-reference-guide.pdf), [FDIC manual 4.1](https://www.fdic.gov/risk-management-manual-examination-policies/section-41-management.pdf).

| # | What a bank needs | What we have | What is still missing | State | When |
|---|---|---|---|---|---|
| Q1 | Board packet | Today, Rule checks and What if pages | One monthly packet: money, late loans, limits, cash, crime reports count, complaints, audits, attacks | 🟡 Part | 1 First |
| Q2 | Meetings, votes and minutes | Nothing | Who came, how each person voted, who left the room for a conflict | ❌ Missing | 1 First |
| Q3 | Policies | Nothing | Each policy, its owner, the yearly yes, and links to limits in the program | ❌ Missing | 1 First |
| Q4 | Owner list and votes (bank) | Nothing | Shares, owners, yearly meeting, votes | ❌ Missing | 2 Year one |
| Q5 | Members and votes (credit union) | Share account makes a member | Who may join, yearly meeting, one vote each, volunteers, supervisory committee | 🟡 Part | 1 First |
| Q6 | The nonprofit that owns the bank | A limit on loans to the owner | All dealings with the owner: services, rent, payments. A report for the nonprofit's own board | 🟡 Part | 1 First |

### R. People, building and suppliers

Law: [12 CFR 326.3](https://www.ecfr.gov/current/title-12/section-326.3). This is the janitor's part, and an examiner reads it.

| # | What a bank needs | What we have | What is still missing | State | When |
|---|---|---|---|---|---|
| R1 | Open and close the building safely | Nothing | A two-person list with times. Alarm, vault light and lock tests | ❌ Missing | 1 First |
| R2 | Keys, codes and visitors | Nothing | Who holds which key, code changes, cleaners and repair people after hours | ❌ Missing | 1 First |
| R3 | Clean desk and shredding | An unused sign-in ends after 30 minutes. The page stays readable | Cover the screen after a few minutes. A shred log and a desk check list | 🟡 Part | 1 First |
| R4 | Robbery and disaster steps | Nothing | Steps on paper, training dates, drills, call list | ❌ Missing | 1 First |
| R5 | Training and staff files | Nothing | Who learned what, when, and when again. Two weeks away from work each year | ❌ Missing | 1 First |
| R6 | Suppliers | Nothing | List, risk, contract end, yearly check, their safety report | ❌ Missing | 1 First |
| R7 | How long we keep records | Everything stays forever | A keep-until date for each kind, a legal hold, safe deletion. This must fit with a ledger that never deletes | ❌ Missing | 2 Year one |
| R8 | Report a wrong without fear | Nothing | A private way to the audit committee | ❌ Missing | 2 Year one |
| R9 | Deposit insurance signs | Nothing | The official sign on teller windows and on customer screens ([12 CFR 328](https://www.ecfr.gov/current/title-12/part-328)) | ❌ Missing | 1 First |

## What to build, in this order

Each step uses the step before it. Together, the steps cover every open line in the list.

1. **Repair and lock down.** The eleven fixes (fix 4 is step 2). O1 to O7, A1, A2, P2, P3, P6, F2, F3, H5, H6, C6, E2.
2. **Real cash and real books.** Branches, drawers, vault, Fed account, bills, tax, unclear items. D1 to D5, D8, F8, L2 to L8.
3. **Know the customer, stop crime.** Identity, sanctions, large cash, alerts, cases, documents. A3 to A12, B1 to B8.
4. **Accounts, checks and letters.** New kinds of accounts, fees, overdrafts, letters, cases, tax forms. C2 to C5, C7, C10, C12, E1, E3 to E5, D7, J1 to J6, N2 to N4.
5. **Full loans.** Co-borrowers, collateral, papers, credit lines, other payment plans, grades, collections. H2 to H4, H7 to H11, I2 to I5, I7 to I14.
6. **Cards, payments and the customer's own screens.** With pretend networks first. G1 to G4, F1, F4 to F7, F9, E6, E7, K1 to K6.
7. **Risk, reports, board and audit.** M1 to M7, N1, N5 to N7, P1, P4, P5, Q1 to Q6, L9.
8. **Building, staff, suppliers and extras.** R1 to R9, O8, O9, D6, D9, C8, C9, C11, I6.

Rules cost less when they come first. A sanctions check, for example, must sit inside each payment type. If we build payments first, we must open each one again.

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

A helper program read these pages in December 2026. I did not open each one again. Check them before we build the part.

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

- The full forms of the quarterly reports. The pages did not open for the program. So N1 is surely larger than it looks.
- State law, except one table on [sleeping accounts in Colorado](https://unclaimed.org/reporting/colorado/).
- The rule books of the card networks and of Nacha (the ACH rules). They cost money or need a contract.
- Federal Reserve forms for a company that owns a bank.
- Trust departments, insurance sales, stock sales and foreign money. A small bank can live without them. They are not in the count.
- The parts about jobs (area R and the table of people) come mostly from normal practice, not from a law.

## Where this comes from

- Our side: all server and engine code, the screens and the database on the test computer. "Nothing" means that I searched for it and found nothing.
- The law: the official text of the parts linked in each area, as of December 1, 2026.
- Examiners: the FDIC exam manual, chapters 3.1, 3.4, 4.1, 4.2, 6.1 and 7.1. I searched them for the topics here. I did not read every page.
- The board: the OCC guide to board reports.
- What banks offer: the [2024 survey of community banks](https://www.csbs.org/sites/default/files/other-files/FINAL2024CSBSSurvey.pdf). Banks chose to answer it, so it is a hint, not proof for all banks.
