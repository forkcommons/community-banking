# Daily work

Part of [the manual](README.md), version 0.0.1. All names and numbers in the practice data are made up.

This page shows how to do common tasks. For what each screen is for, see [Every page](every-page.md).

- [Before you start](#before-you-start)
- [1. How a working day goes](#1-how-a-working-day-goes)
- [2. At the window](#2-at-the-window)
- [3. Customers](#3-customers)
- [4. Kinds of account and fees](#4-kinds-of-account-and-fees)
- [5. Money that moves](#5-money-that-moves)
- [6. Letters, statements, complaints and error claims](#6-letters-statements-complaints-and-error-claims)
- [7. Crime checks](#7-crime-checks)
- [8. Fixing mistakes](#8-fixing-mistakes)
- [9. Things that surprise new people](#9-things-that-surprise-new-people)

## Before you start

Words used here:

- **Job**: what you are allowed to do, such as Teller or Manager. You see a form only if your job may use it.
- **Back office**: the staff who handle money between banks, returned items and daily matching.
- **Rules officer**: the person who checks for crime and that the bank follows the law.
- **Second person**: another staff member who must say yes before a big or risky action happens.
- **Page**: a name in the list at the left.
- **Drawer**: the cash box that one teller uses. **Vault**: the big safe.

After you press a form's button, you see one of these:

- **Done.** It happened.
- **It waits for a second person.** Nothing has happened yet. Do not press the button again, or you may ask twice.
- **Not done.** A rule refused it. Read the reason that follows.

Type money like 125.50. In the practice data, the teller limit is $5,000. Your bank may use another limit, and one person can have their own.

## 1. How a working day goes

1. Job: everyone. Page: **Today** (Every day). Read **Needs a person**.
2. Job: Teller. Page: **Drawers and vault** (Money that moves). Open your drawer with a count. A manager or the back office says yes.
3. Serve customers. Use **At the window** (Every day) or the **Accounts** page (Customers).
4. Job: usually Manager. Page: **Second person** (Every day). Press **Say yes** or **Say no** on each waiting item.
5. Job: Teller. Page: **Drawers and vault**. Close your drawer with a count. A manager or the back office says yes.
6. Job: Manager. Page: **Close the day** (Every day). Press **Close the day**.

Notes on the second person:

- You cannot say yes to your own request. The page says **You asked for this, so another person must answer.**
- The person who says yes may have a limit too. A bigger amount needs someone with a higher limit.
- A rule is checked again at the time of the yes. The action can still be refused then.

When the day closes, the program adds interest, collects loan payments, sends transfers and checks that the books match. The bank day then moves forward. Waiting items do not stop the close. Open drawers do.

Most common refusal: **Drawer T-001 is still open. Close it before the day closes.** (Your drawer number may differ.) Ask the teller to close the drawer, and have the second person say yes.

## 2. At the window

A teller can work on the account page or use **At the window** for several steps at once.

### Open and count a drawer

1. Job: Teller. Page: **Drawers and vault** (Money that moves).
2. Open **Open a drawer with a count**.
3. Choose your **Drawer**. Type how many of each bill and coin you take. The **Total** shows below.
4. Press **Open the drawer**.
5. A second person (Manager or Back office) says yes on **Second person**. Then the cash moves from the vault to your drawer.

Common refusals:

- **That teller has an open drawer already.** Close it first.
- **The vault does not have that much cash.** Take less, or tell a manager.
- **Drawer … holds at most …** Count less.

If you have no open drawer, cash work is refused: **You do not have an open drawer. Open your drawer with a count first.**

### Take cash in

1. Job: Teller. Page: **Accounts** (Customers). Open the customer's account.
2. Open **Put cash in**.
3. Type the **Amount**. Press **Put cash in**.
4. The money is in the account at once. No second person is needed.

Common refusal: **Drawer … holds at most …** Move cash to the vault first (see below). Money cannot be added to a certificate. A certificate is money that stays in for a set time.

### Pay cash out

1. Job: Teller. Page: **Accounts**. Open the account.
2. Open **Take cash out**. Type the **Amount**. Press **Take cash out**.
3. If your cash paid out today goes above your limit, it waits. A manager says yes on **Second person**.
4. Hand over the cash only after you see that it is done.

Common refusal: **Not enough money. … can leave this account today.** Check **Can leave today** and **On hold** on the account page. Money on hold cannot be used yet.

### Take a check

1. Job: Teller. Page: **Accounts**. Open the account.
2. Open **Put a check in**. Type the **Amount**. Press **Put a check in**.
3. The program may put a hold on the money. The message says how much is free, and on which day.
4. No second person is needed.

You can also use **Checks** (Money that moves), form **Put a check in at the window**.

Common refusal: **This check was deposited before.** Do not try again. Tell a manager.

### Several steps in one visit

1. Job: Teller. Page: **At the window** (Every day).
2. Open **One customer visit with several steps**.
3. Type the **Customer number** and the **Account number**.
4. Fill in only the steps you want, such as **Cash in**, **Check in**, **Cash out** or **Loan payment from the account**.
5. Press **Run the visit**.
6. All steps work, or none do. One receipt appears under **Receipts**. Press its number, then **Print this receipt**.

A second person is needed if a step needs one. All cash paid out in the visit counts together.

Common refusal: **Account … is not for customer …** Check both numbers.

### Large cash

1. Job: Teller. Take the cash in or pay it out as usual.
2. When one person's cash in, or cash out, is more than $10,000 in one day, the program makes a large cash report. Several small amounts count together.
3. The Rules officer fills in and files the report (see [Crime checks](#7-crime-checks)).

Paying out above your limit still needs a second person.

### Move cash between drawer and vault

1. Job: Teller. Page: **Drawers and vault**.
2. Open **Move cash between the vault and a drawer (two people)**.
3. Choose the **Drawer**, the **Direction** and the **Amount**. Write **Why**.
4. Press the button. A manager says yes.

Common refusal: **Only this drawer's teller can ask for this vault move.**

### Close your drawer at the end of the day

1. Job: Teller. Page: **Drawers and vault**.
2. Open **Close a drawer with a count**. Choose your **Open drawer**.
3. Count and type each bill and coin. Press **Close the drawer**.
4. A second person (Manager or Back office) says yes. The cash goes back to the vault.

Common refusal: **Count again. The balance changed after this count was asked.** Count and ask again.

### A drawer that is short or over

Short means less cash than the books say. Over means more.

1. Job: Teller. Count again with care.
2. In **Close a drawer with a count**, write the reason in **Why it is over or short**.
3. Press **Close the drawer**. A second person says yes.
4. The difference is booked, with your reason. It shows under **Drawer days**.

Without a reason you get **Write why the drawer is over or short.**

Above $50 (the setting at the start), the message says a manager must sign.

## 3. Customers

### Add a customer

1. Job: Teller. Page: **Accounts** (Customers).
2. Open **Add a customer**. In a credit union it is **Add a person who wants to join**.
3. Fill in **Name** and **Kind**. You can skip most other fields. **Tax number, made up, nine digits** is for practice numbers only.
4. Press **Add**. The message gives the customer number, like C-00012. No second person is needed.

Common refusal: **This needs a check by the rules officer.** The name is close to one on the sanctions list (names a bank must not serve). Tell the Rules officer.

### Check who the customer is

1. Job: Teller. Page: **New customers to check** (Customers). Press **Check** next to the name.
2. Open **Write down the identity check**.
3. Fill in **Paper**, **Its number**, **State or country that gave it**, **Runs out on**, **How you checked** and **Result**.
4. Press the button. No second person is needed.

If the check must wait, a manager uses **Let the check wait (manager)**. Money cannot leave while it waits.

Common refusal: **That paper has run out. Ask for one that is still good.**

### Open an account

1. Job: Teller. Page: **Accounts**.
2. Open **Open an account**.
3. Type the **Customer number**. Choose the **Kind of account**. Type the **First deposit, in cash**.
4. Press the button. The message gives the account number, like A-00012.

Common refusals:

- **First check who this customer is, on the page New customers to check.** Do the identity check.
- **This account needs at least …** Take a larger first deposit.
- **This person is not a member yet. Open a share account first.** (Credit union only. A share account is the membership account.)

### Add a joint owner

A joint owner is a second owner of the account.

1. Job: Teller. Page: **Accounts**. Open the account.
2. Open **Add an owner**. Type the **Customer number**.
3. In **As**, choose **A second owner**, or **A person who gets the money if the owner dies**.
4. Press the button. Changing the role of a person already on the account needs a second person.

Common refusal: **First check who this customer is, on the page New customers to check.** Check the new owner first.

To remove a name, use **Take a name off this account**. That needs a second person.

### Freeze an account at the customer's wish

A freeze stops money from leaving.

1. Job: Teller. Page: **Accounts**. Open the account.
2. Open **Freeze because the customer asks**. Write **Why**. **Until** is optional.
3. Press the button. No second person is needed.
4. To end it, press **Lift the freeze** under **Freezes and court orders**, and write **Why**.

If someone tries to take money out, you see **Account … is blocked.** and the reason.

Other freezes are on the same page:

- **Freeze for a court or a bankruptcy** (Back office or Manager).
- **Enter a levy (an order to take money)** (Back office or Manager).
- **Freeze for a possible crime** (Rules officer or Manager). Tellers do not see the reason.

Ending a court order, levy or bankruptcy freeze takes a manager and a second person.

### When a customer dies

1. Job: Teller. Page: the customer's page (open from **Accounts**, button **People and businesses**).
2. Under **If this person dies**, open **Write down a death**. Type the **Day of death**.
3. A second person says yes. Money is then frozen.
4. Page: **Frozen accounts and court orders** (Customers), under **Deaths to settle**.
5. Press **It arrived** for each paper as it comes in.
6. The back office or a manager then finishes: **Joint account: put the other owner first**, **Pay the beneficiaries in equal parts**, or **Move the rest to the estate**. A beneficiary is a person named to get the money. The estate is all that the person left. These need a second person.

Common refusal: **Write down the tax number of the estate first.** Use **Write the tax number of the estate**.

If the death was entered by mistake, use **This death was written down by mistake** (Back office or Manager, with a second person).

### Close an account

1. Job: Teller. Page: **Accounts**. Open the account.
2. Open **Close this account** and press the button.
3. A second person says yes. The program then works out the interest and what to pay out. It needs your drawer to be open.

Common refusals: **Some money is still on hold.** Or **This account is below zero.** Or **Stop or finish these first: …** (such as repeat payments). Do what the message says, then ask again.

## 4. Kinds of account and fees

### Change a rate

1. Job: Manager. Page: **Kinds of account and fees** (Customers).
2. Under **Change them**, open **Set one rate for a kind**.
3. Choose the kind. Type **New rate, percent** and the **From** date.
4. Press the button. A second person says yes.

The **Accounts** page has a similar form, **Set a new deposit rate**.

Common refusal: **A new rate must start after today.** Choose a later date.

To change a fee, use **Set a fee** on the same page as the rates. It also needs a second person.

### Give a fee back

1. Job: Teller. Page: **Accounts**. Open the account.
2. Under **Fees and overdrafts**, find the fee and its number. An overdraft is spending more than the balance.
3. Open **Give a fee back**. Type **Number of the fee above** and **Why**.
4. Press the button. At the start, every give-back needs a second person.

A manager can change how much one person may give back alone in a day, with **Set how much one person may give back alone**.

Common refusal: **There is no such fee.** Check the number.

## 5. Money that moves

For money that a customer sends by wire, instant payment or bill pay, the bank adds up the day. Above the limit, it needs a second person.

### Transfer to another bank

1. Job: Teller. Page: **Accounts**. Open the account.
2. Open **Send money to another bank**.
3. Fill in **Name of the person**, **Routing number** (the number of the other bank), **Their account number**, **Kind** and **Amount**. Tick **Send it the same day** if needed.
4. Press the button. A manager says yes if it is above the limit.
5. It goes out in a file later. While it waits, you can press **Stop it** on the **Transfers** page.

Common refusal: **Not enough money.**

### Wire

A wire sends a large amount to another bank. It cannot be taken back once sent.

1. Job: Teller. Page: **Wires** (Money that moves). Open **Make a wire (then do the call-back check)**.
2. Fill in the account, the sender, the receiver, the bank, the **Amount** and the **Reason for the wire**. Press **Make the wire**.
3. A **different** person calls the customer back on a number the bank already has. They fill in **Call-back check** (**Wire number**, **Who called**, **Number we called back**).
4. Open **Send a wire**. Type the **Wire number**. Press **Send the wire**.
5. Above the limit, a second person says yes. It cannot be the typist or the caller.

Common refusals:

- **Another person must do the call-back check. You typed this wire.**
- **That number has not been on file for 30 days.** Use an older number on file.

Before it is sent, use **Stop a wire before it is sent**. The back office handles incoming wires.

### Instant payment

The money arrives in seconds. You cannot take it back by yourself.

1. Job: Teller. Page: **Instant payments** (Money that moves).
2. Read the **Fraud warning** to the customer.
3. Open **Send an instant payment**. Fill in the fields. The **Pretend reply from the other bank** is for practice.
4. Tick **I read the fraud warning to the customer.** Press the button.
5. Above the daily limit, a second person says yes.

Common refusal: **Read the fraud warning to the customer first.** Read it and tick the box.

Incoming requests are for the back office: **Log an incoming instant payment request**, then **Answer a request: yes or no**. Answer on the same bank day.

### Bill pay

1. Job: Teller. Page: **Bill pay** (Money that moves).
2. If the payee is new, open **Add a payee**. A payee is who gets paid.
3. Open **Pay a bill or a friend**. Choose the account, **Payee**, **Amount** and **How it goes**.
4. Press the button. A second person is needed above the daily limit, or above the new payee limit for a payee added today.
5. To stop it before it goes, use **Stop a bill payment**.

**Add a monthly repeat payment** sends the same payment each month.

Common refusal: **That payee is not this customer's.** Add the payee for this customer.

### Bank check

A bank check is a check that the bank itself promises to pay.

1. Job: Teller. Page: **Bank checks** (Money that moves).
2. Open **Sell a bank check or money order**.
3. Fill in **Kind**, **Amount**, **Pay from cash, or an account like A-00012** and **Pay to the order of**.
4. Press the button. Press **Print view**, then **Print this check**.
5. A second person is needed for a check from an account above the teller limit.

Common refusal: **A cash purchase of bank checks or money orders of $3,000 or more needs the buyer's name, address, date of birth and ID.** (The amount may differ if the rule number was changed.) Fill in all of these. Several purchases on one day count together.

A lost check: use **Report a check lost**. The program sets a waiting day. After it, a manager uses **Pay a lost check to the claimant (two people)**. **Void a check (two people)** cancels one.

### Card lost

Cards are not offered by the city-owned bank.

1. Job: Teller. Page: **Accounts**. Open the account. Find **Cards for this account**.
2. Open **Lock a card**. Choose the **Card**. Press the button. No second person is needed.
3. Open **Replace a card**. In **Why**, choose **Lost**. Press the button.
4. If the customer did not make some payments, see the next task.

Common refusal: **This card is locked already.** Go on to replace it.

If the card is found, **Unlock a card** turns a locked card on again. Do not unlock a card after you replace it.

### Card dispute

A dispute is when the customer says a card payment is wrong.

1. Job: Teller. Page: **Accounts**. Open the account.
2. Under **I did not buy these payments**, tick the payments. Write **Why**.
3. Press **Open a case and lock the card**. The message gives the case number and the day to decide by.
4. Job: Back office or Manager. Page: **Card cases** (Safety and rules).
5. If more time is needed, use **Put the disputed money back for now**.
6. Use **Decide a case**: **Case**, **Decision**, **Why**.

A second person is needed when the money put back or paid is above the teller limit.

Common refusal: **Payment … is not posted yet. Wait until it posts.**

### Returned check

A returned check is one that the other bank did not pay.

1. Job: Back office or Manager. Page: **Returned and stopped checks** (Money that moves).
2. Find the check in the table under **Returned checks**. Note the number in the **#** column.
3. Open **Make a check come back**. Type that row number. Choose the **Reason from the other bank**.
4. Press the button. The money comes out of the account, a fee is charged and a letter is written. No second person is needed.

Common refusal: **Only a check that is on its way to another bank or was collected can come back.** Check the row number.

A check written **by** our customer, with not enough money, waits on the **Checks** page. The back office presses **Pay it** or **Send it back**.

### Stop a check

1. Job: Teller. Page: **Returned and stopped checks**.
2. Open **Stop a check or a company payment**.
3. Type the **Account**. In **Stop a**, choose **Check or a range of checks**.
4. Type the check number, or the first and last number. Write **Why the customer stopped it**.
5. Tick **The customer gave this stop in writing**. Press the button.

No second person is needed. A stop on a check lasts six months. Use **Renew a stop for six more months**, or **Cancel a stop**.

Common refusal: **A stop on a check needs the customer's written request.** Get it in writing. A stop on a company that takes money by itself can be made by phone.

## 6. Letters, statements, complaints and error claims

### Letters

1. Job: Teller. Page: **Letters** (Customers).
2. To write one, open **Write a letter**. Fill in the **Customer number**, **Title** and **Text**.
3. Open a waiting letter. Press **Print** if you need paper.
4. Open **Send this letter**. Choose **How**. Press the button.

The program records that the letter went out. No second person is needed. A back office worker or manager can use **Send all letters that wait**.

### Statements

A statement is the list of what happened on an account over a period.

1. Job: Teller. Page: **Accounts**. Open the account.
2. Under **Statement**, open **Make a statement up to the last closed day**.
3. Page: **Statements** (Customers). Open it. Press **Print**, or tick **Large print** first.
4. Open **Send this statement** and choose **How**.

Common refusal: **There is no such statement, or it went out already.**

### Complaints

1. Job: Teller. Page: **Complaints** (Customers).
2. Open **Write down a complaint**. Give the **Customer number** or a name. Choose **How it came** and **About**. Write **What they say**.
3. Press the button. Note the **Answer by** date.
4. Job: Manager, Back office or Rules officer. Open **Answer and close**. Say if the customer was right and write **Our answer**.

If more time is needed, use **We need more time**. No second person is needed.

Common refusal: **Give the customer number, or the name of the person.**

### This is wrong (error claims)

Use this when a customer says an electronic payment is wrong. For a debit card payment, you can also use the [card dispute](#card-dispute) steps.

1. Job: Teller. Page: **Accounts**. Open the account. Find the payment in the statement. Note its **Entry** number.
2. Page: **This is wrong** (Customers). Open **A customer says a payment is wrong**.
3. Fill in the account, the entry number, the amount, the day, **How they told us** and **What they say**. Tick the boxes that fit.
4. Press the button. The list shows the day to decide by.
5. Job: Back office or Manager. Use **Give the money back for now** if you need more time.
6. Use **Decide a case**: **Result** and **What we found**.

A second person is needed for amounts above the teller limit. The person who opened a case cannot decide that the customer is right.

Common refusal: **Entry … is from …, not …** Type the day shown on the statement.

## 7. Crime checks

Tellers do not decide about crime. The program finds things, and the Rules officer looks at them.

### At the window

- Cash over $10,000 in one day makes a large cash report.
- A name close to the sanctions list stops the action with **This needs a check by the rules officer.** Do not try another way. Tell the Rules officer.
- If you see something odd on an account, use **Report a fraud alert on this account** on the account page.

### What makes an alert

An alert is a pattern that a person must look at. The program looks when the day closes. These are the starting settings:

| Alert | What sets it off |
| --- | --- |
| Cash just below the limit | Cash deposits at 80% of the limit or more, but under it, on 3 days in 30 |
| Fast in and out | $5,000 or more comes in and 80% leaves within 3 days |
| Small deposits, then a transfer out | 5 deposits under $1,000 in 10 days, then 80% goes out by transfer |
| Sleeping account wakes up | No activity for 180 days, then $1,000 or more |
| New account, high activity | An account under 30 days old moves $10,000 in a day |
| Round amounts | 3 moves of round thousands in one day |
| Much more than usual | A month 3 times busier than usual, and at least $2,000 |

The Rules officer can change these, with a second person.

### In the back office

1. Job: Rules officer. Page: **Crime checks** (Safety and rules). Read **Work with a clock** and **Alerts to look at**.
2. On an alert, press **Take it**. Use **Add a note**.
3. Use **Finish this alert**. Choose **Nothing found** or **Open a case**, and write **What we did**.
4. A case is on **Cases (secret)**. Only the Rules officer can open that page.

Large cash report:

1. Job: Rules officer. Page: **Large cash**.
2. Use **Fill in the rest of this report**: who brought the cash, the ID, and for whom.
3. Press **Mark as filed**.

Common refusal: **Fill in who brought the cash and the ID first.** The program files nothing outside. It is a practice program.

Sanctions list:

1. Job: Rules officer. Page: **Sanctions list**. It shows the made-up list and past name checks.
2. A match opens a case. On **Cases (secret)**, open it and use **Decide this sanctions case**.
3. Choose **Clear: false alarm, allow the action** or **Block: it is a match, block the money**. Write **Why**. Clearing needs a second person.

## 8. Fixing mistakes

Nobody can erase an entry in the books. An **undo** adds a new entry that reverses the first one.

This works for cash, checks and moves between accounts.

1. Job: Teller. Page: **Accounts**. Open the account.
2. In the statement, press the **Entry** number of the mistake.
3. Open **Undo this entry**. Write **Why**. Press the button.
4. A second person says yes. Both entries stay visible.

Cash is put back through the drawer of the person who asked for the undo.

Common refusals:

- **The customer already used this money.** The account would go below zero. Tell a manager.
- **Only cash, checks and moves can be undone here.** For a loan payment, open the loan and use **Undo something above**.
- **This check is on its way to another bank or was collected.** Use the [returned check](#returned-check) steps.

## 9. Things that surprise new people

- **The page covers itself.** After five minutes with no use, the page is hidden. In the practice banks, press any key or **Continue**. Otherwise press **Sign in again**.
- **Actions wait.** A waiting action has not happened. Look at **Second person**.
- **Forms are missing.** You only see forms your job may use. The Auditor can look but change nothing.
- **Colleagues are hidden.** Tellers and lenders see **Staff account** instead of a colleague's name. To open the account, type a reason. The reason is kept.
- **Your own money is off limits.** You see **This is your own money, or money that counts together with it. Another person must do this.**
- **The date is the bank day.** It is not the date on your clock. It moves only when a manager closes the day.
- **Night work happens at the close.** Interest, loan payments, transfer files and crime alerts all run then. Some things with no answer go back at the close, such as a check that waits for money.
- **A yes can come back as no.** The rules run again when the second person presses **Say yes**.
- **Practice data is made up.** The links to other banks, the card network and government offices are pretend.
