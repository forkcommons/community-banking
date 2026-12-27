# User manual

Community Banking, version 0.0.1.

This program does the work behind a small bank or credit union: accounts, the teller window, loans, payments, letters, crime checks, the books and the reports. It also has online banking for customers. This version is a prototype. All data in it is made up, and it connects to no real bank.

## Pick your part

| You are | Read |
|---|---|
| New here | [What it is](#what-it-is) and [Your first ten minutes](#your-first-ten-minutes) on this page |
| **Part 1. No technical knowledge needed** | |
| Teller, back office, manager | [Daily work](daily-work.md) |
| Lender, rules officer, board member, auditor | [Lending and control](lending-and-control.md) |
| A customer of the bank | [Online banking](online-banking.md) |
| Anybody who asks “what is this page for?” | [Every page](every-page.md) |
| **Part 2. For technical people** | |
| System administrator | [Technical guide](technical-guide.md) and [Running it safely](../operations.md) |
| Developer | [Architecture](../architecture.md), [How the engine counts](../engine.md), [How to build one area](../building-areas.md) |

## What it is

A bank needs one program that knows whose money is where. Banks call it the **core**. This is such a program.

The practice version has four made-up institutions in a made-up place called Vista Verde:

| Kind | Name | Who owns it |
|---|---|---|
| Community bank | Alder County Community Bank | Local owners |
| Credit union | Vista Verde Neighbors Credit Union | Its members |
| Nonprofit-owned bank | Larkspur Community Bank | A nonprofit |
| City bank (an extra) | Vista Verde Public Bank | The city |

You can look inside all four. Some pages change with the kind. For example, a credit union has members where a bank has customers.

## Your first ten minutes

You need a running copy. A technical person can make one with the [technical guide](technical-guide.md#contents).

1. Open the start page. Under **Community bank**, choose **Look inside Alder County Community Bank**.
2. Choose **Enter as a manager**. In the practice version you need no password.
3. You are on **Today**. The green box says what the page shows, why it matters and what to try. Each page has this box.
4. Look at the list **Needs a person**. Choose a link in it.
5. At the top, find **Change to**. Choose **Teller**. You are now another person with another job.
6. Open **At the window** in the list at the left. This is where a teller takes and gives cash.
7. Choose **Change to** again and pick **Auditor**. An auditor sees everything and can change nothing.
8. At the bottom of each page, **Next** takes you to the next stop of the tour.
9. To see what a customer sees, go back to the start page and choose **Enter as a customer**.

You cannot break anything real. You can only change made-up data.

## The jobs

A person can do only what the job needs.

| Job | What this person does |
|---|---|
| Teller | Takes cash and checks, opens accounts, sends transfers |
| Lender | Writes loan applications and pays out loans |
| Manager | Says yes or no, and closes the day |
| Back office | Watches money that moves between banks, returned items and the daily match with the Fed |
| Rules officer | Checks alerts about crime, and that the bank follows the law |
| Board member | Reads the board papers and votes. Sees no customer names |
| Admin | Adds staff, changes limits, takes a full copy |
| Auditor | Sees everything and can change nothing |

## Four things to know

1. **Big or risky actions wait for a second person.** You see “waiting”. The question goes to the page **Second person**. You cannot say yes to your own question.
2. **Nothing is erased.** A mistake gets a new entry that takes the old one back.
3. **The day has an end.** A manager closes the day. Then the program adds interest, takes loan payments and checks that every cent matches. If one cent is wrong, the day stays open.
4. **When the program says no, it says why.** Read the sentence. It tells you what to do.

## Words

| Word | Meaning |
|---|---|
| Deposit | Money that people put in. The bank owes it back. |
| The books, or ledger | The full record of all money |
| Entry | One change in the books. Its lines add up to zero. |
| Hold | Money in an account that the customer cannot use yet |
| Capital, or owners' money | What is left after the bank pays everything that it owes |
| Collateral | A thing that the bank can take if a loan is not paid |
| ACH | The network that carries most transfers between banks in the US |
| Wire | A fast transfer of one large amount |
| The Fed | The Federal Reserve, the bank of the banks |
| Bank day | The date that the bank works in. It moves when the day is closed. |

Each page of the program has its own list under **Words on this page**.

## What this version is not

- It is not ready for real money. Nobody from outside has tested its safety, and no lawyer has read its letters, limits and reports.
- The networks are pretend: cards, the Fed, credit bureaus, text messages and email.
- Nothing in this manual is legal advice.
- The Spanish has not been checked by a translator.

What works and what is open, need by need, is in the [gap report](../gap-report.md).
