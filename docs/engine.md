# How the engine counts

This page has the rules that the program follows. The TypeScript engine (`packages/engine`) does the math. The Python checker (`checker`) works out the ledger, loans, credit lines and deposit interest a second time. Where both do the same sum, they must agree.

## Where the ideas come from

We studied [Apache Fineract](https://fineract.apache.org/), open source bank software with the Apache 2.0 license. We took ideas and test numbers from it. We copied none of its code. `checker/extract_fineract.py` pulls worked examples from Fineract's own tests. Our schedules match all 58 plain examples to the cent. The script lists each example that we leave out, and why. One of those is a real, unexplained difference: a loan of $127.17 at 9.51% is one cent different in month 16.

We chose to do three things in a different way:

- The ledger is the only record of money. Fineract can record several versions of the same money. We keep one.
- A loan can have several owners from its first day. In Fineract, a loan sale moves the whole loan to one owner at a time.
- Legal limits are in the engine. They stop a loan before the yes.

## Money and rounding

- Money is a whole number of cents. No part of the program uses decimal dollars.
- Interest is worked out with 34 digits and rounded one time, when we need a cent.
- Exactly half a cent goes to the even cent.

## Loans

- **Each night** the loan earns interest on its principal: principal × rate ÷ 100 × one day's part of a year.
- **One day's part of a year** depends on the loan: actual/365, actual/360, actual/actual, or 30/360. For actual/actual, the night that ends on January 1 counts for the new year.
- **Equal payment.** The value today of all payments is the amount lent. If rounding makes the last payment stand out, the payment moves by a cent or so, at most three times.
- **A payment** covers interest first, then principal, then late fees. The order is a setting.
- A payment up to 21 days early counts for the next bill. Money above that makes the principal smaller.
- **Late fee**: one for each bill, when it is more than 15 days late. Both numbers are settings.
- **90 days late**: the interest no longer counts as income. The borrower still owes it.
- **Other payment plans:** interest only first, one large last payment, payments in farm seasons or every few months, and building loans paid out in steps.
- **A rate that follows a public rate** is that rate plus a margin. It is rounded first, then held between the caps and the floor.
- **On a due date** a bill is never more than the whole debt. The last bill asks for everything that is left.
- **Automatic payment**: it takes the bills that are due. It takes late fees only when no bill comes in the next 21 days. Otherwise that money would go to the next bill, and the fee would stay.
- **Undo**: the program plays the loan again from day one, without the wrong payment. Then it posts the difference.
- **Written off**: the principal is taken from the money that was set aside. Money that comes later goes back there.

## Credit lines

- The borrower takes money, pays it back and takes it again, up to a limit.
- Each night the money in use earns principal × rate ÷ 36,500.
- A bill is made on the first of each month. It asks for the interest, the fees and a part of the money in use, with a smallest amount. After the time for taking money ends, it spreads what is left over the months that remain.
- A payment covers interest first, then fees, then the money in use.
- No more money goes out while a bill is late, or when the line is frozen. After 90 days late, interest stops.

## Deposits

- Each night, the balance at the end of the day earns balance × rate ÷ 36,500. A leap year also uses 365.
- An account can have rates by balance: one rate for the whole balance, or a rate for each step.
- Interest goes into the account on the last day of each month.
- A certificate that is closed early loses a set number of days of interest, and at least 7 days' interest in its first 6 days (12 CFR 204.2(c)(1)). A certificate that renewed by itself can be closed without a penalty for 10 days.
- The yield (APY) follows 12 CFR 1030, Appendix A.

## APR

The APR follows Regulation Z, Appendix J (12 CFR 1026).

## The ledger

- Every entry has two or more lines that add up to zero. Plus is debit. Minus is credit.
- Each deposit account and each loan is its own ledger account. So a list of accounts can never disagree with the books.
- The database refuses to change or delete an entry. It also refuses to add a line to an old entry.

## The end of the day

All of these happen in one step, or none of them do:

1. Send tonight's transfers, on business days. Transfers that are due today settle.
2. Collect the loan payments that are due from accounts.
3. Add one night of loan interest, late fees, deposit interest and bond interest.
4. At the end of a month: pay interest into accounts, pay partner lenders, and set money aside for bad loans.
5. Renew certificates that end.
6. On December 31: move the year's result to the owners' money.
7. Compare every account and loan with the books. If one cent is wrong, the day stays open.

Each part of the program also has its own night work here, such as bills, letters, alerts and card holds.

## Shared loans

- The lead lender runs the whole loan. Its books show the full loan, less the parts that partners own.
- Each lender has its own database. The lead sends each partner a notice every night. A notice has totals, not changes, so a notice that comes twice does no harm.
- Partners get their money at the end of each month.
- A credit union's limit for one borrower is 10% of the owners' money for its own loans, and 15% for loans that a partner runs. Its own loan keeps the 10% limit when a partner owns a part.
- A shared loan keeps its rate.
- Each cent is split so that the parts always add up. Late fees stay with the lead.

## Two people

- Big or risky actions wait for a second person. The list is in `apps/server/src/commands.ts`, as `second`.
- One admin cannot make up a second person. The admin who adds a staff member sets the password. Another manager or admin must let the person start, and only that one sees the phone code.
- In demo mode anyone can enter as any practice person. So the demo shows the rule, but does not protect anything.
