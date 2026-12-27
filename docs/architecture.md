# Architecture

Version 0.0.1. This page shows how the program is built and why. For how the math works, read [How the engine counts](engine.md). For how to add a part, read [How to build one area](building-areas.md). For how to run it, read the [technical guide](manual/technical-guide.md).

**Contents:** [The whole system](#the-whole-system) · [Where the code is](#where-the-code-is) · [How one action runs](#how-one-action-runs) · [The ledger](#the-ledger) · [The end of the day](#the-end-of-the-day) · [Areas](#areas) · [Loans shared by lenders](#loans-shared-by-lenders) · [How data is protected](#how-data-is-protected) · [How it runs on a machine](#how-it-runs-on-a-machine) · [How we check the math](#how-we-check-the-math) · [Choices and their price](#choices-and-their-price)

## Five ideas

1. **One record of money.** The ledger is the only place where money is written. An account balance is a balance of the ledger, so a list of accounts cannot disagree with the books.
2. **Every change is a command.** Nothing else writes money. A command knows who may ask, and when a second person must say yes.
3. **The database protects itself.** Triggers in PostgreSQL refuse to change or delete an entry, and refuse an entry that does not add up to zero.
4. **All or nothing.** An action, and the whole close of a day, happens in one transaction. If one cent is wrong, nothing is kept.
5. **Two programs do the math.** A second version in Python works out the most important numbers again. Where both do the same sum, they must agree.

## The whole system

```mermaid
flowchart LR
  staff["Bank staff<br/>(browser)"] --> web
  customer["Customers<br/>(browser or phone)"] --> web
  subgraph program["One Node.js process"]
    web["Web screens<br/>React"] --> server["Server<br/>Fastify"]
    server --> engine["Engine<br/>math and legal limits"]
  end
  server --> db1[("Database of<br/>institution 1")]
  server --> db2[("Database of<br/>institution 2")]
  server --> log["Log files with<br/>chained fingerprints"]
  server -. "files that a person sends" .-> outside["Government,<br/>other banks"]
  server --> pretend["Pretend networks:<br/>cards, Fed, credit bureaus"]
  db1 --> copy["Full copy<br/>(one text file)"]
  copy --> checker["Checker<br/>Python"]
```

- Each institution has its own PostgreSQL database. Two institutions never share a table.
- One server can serve many institutions. `CB_BANKS` names them.
- The outside networks are stand-ins that we wrote. The program calls nothing on the internet.

## Where the code is

```mermaid
flowchart TD
  web["apps/web<br/>screens"] -->|"HTTP and JSON"| srv["apps/server<br/>commands, reads, day close"]
  srv -->|"imports"| eng["packages/engine<br/>pure math, no database"]
  srv -->|"SQL"| pg[("PostgreSQL")]
  chk["checker<br/>Python"] -->|"reads a full copy"| exp["ndjson file"]
  srv -->|"writes"| exp
  ops["scripts/ops<br/>backup, keys, users"] --> pg
```

| Folder | What is in it | Depends on |
|---|---|---|
| `packages/engine` | Money, dates, interest, loans, credit lines, APR, legal limits, ACH files, tax forms. It has no database and no clock. | `decimal.js` |
| `apps/server` | The ledger, commands, approvals, sign-in, reports, the day close, practice data | engine, `fastify`, `pg`, `zod` |
| `apps/web` | The screens for staff and customers | `react`, `vite` |
| `checker` | A second version of the math, in Python. It uses only the standard library. | nothing from the other parts |
| `scripts/ops` | Database users, backups, load tests, key change, log check | PostgreSQL tools, `gpg` |
| `src` | The older click-through mock-up. It is one HTML file with no server. | nothing |
| `website` | The landing page | nothing |

## How one action runs

A person at a screen asks for something: put cash in, pay out a loan, change a rate. Each time, the screen sends a command with a key that is used only once.

```mermaid
sequenceDiagram
  actor A as First person
  participant S as Server
  participant D as Database
  actor B as Second person
  A->>S: command, with a new key
  S->>S: Is this job allowed? Is the input right?
  S->>D: begin, and lock the bank day
  S->>D: write the command
  S->>D: do the work inside a savepoint
  alt a rule says no
    S->>D: roll back the work, keep the refusal
    S-->>A: refused, with a plain reason
  else one person is enough
    S->>D: commit
    S-->>A: done
  else a second person is needed
    S->>D: roll back the work, keep the question
    S-->>A: waiting
    B->>S: yes
    S->>D: do the work now, and commit
    S-->>B: done
  end
```

What this gives:

- **The same key never runs twice.** If the network fails and the screen asks again, the answer is the first answer.
- **The work is tried before it waits.** So the second person is not asked about something that cannot work.
- **The person who asked cannot be the one who says yes.** The database has this rule too.
- **Refusals are kept.** The list of commands is also the log of actions.

Code: [`commands.ts`](../apps/server/src/commands.ts) and [`define.ts`](../apps/server/src/define.ts).

## The ledger

```mermaid
erDiagram
  COMMAND ||--o{ ENTRY : "makes"
  ENTRY ||--|{ LINE : "has two or more"
  ACCT ||--o{ LINE : "is moved by"
  GL ||--o{ ACCT : "groups"
  ACCT ||--o| DEPOSIT : "is"
  ACCT ||--o| LOAN : "is"
  CUSTOMER ||--o{ DEPOSIT : "owns"
  CUSTOMER ||--o{ LOAN : "owes"
  LOAN ||--o{ LOAN_EVENT : "history"
  ENTRY {
    bigint id
    date day
    text kind
    bigint undoes "the entry that this one takes back"
  }
  LINE {
    bigint entry
    text acct
    bigint amount "whole cents, never zero"
  }
  ACCT {
    text id
    text gl
    bigint balance
  }
```

- Money is a whole number of cents. Plus is debit, minus is credit.
- The lines of an entry add up to zero. PostgreSQL checks this at the end of the transaction.
- An old entry never changes. A mistake gets a new entry that takes the old one back.
- A new line can join only an entry of the same transaction. Old entries are closed for good.
- A deposit and a loan **are** ledger accounts. There is no second balance that could be wrong.

Code: [`00-core.sql`](../apps/server/src/schema/00-core.sql) and [`ledger.ts`](../apps/server/src/ledger.ts).

## The end of the day

```mermaid
flowchart TD
  start(["A manager closes the day"]) --> early["Areas do their early work"]
  early --> settle["Transfers that are due settle"]
  settle --> autopay["Loan payments are taken from accounts"]
  autopay --> loans["One night of loan interest and late fees"]
  loans --> deposits["One night of deposit and bond interest"]
  deposits --> certs["Certificates that end renew or pay out"]
  certs --> month{"End of the month?"}
  month -->|yes| extra["Pay partner lenders,<br/>set money aside for bad loans"] --> night
  month -->|no| night["Areas do their night work:<br/>bills, letters, alerts, card holds"]
  night --> proof{"Does every account<br/>match the books?"}
  proof -->|yes| next(["The next bank day starts"])
  proof -->|no| undo(["Everything is taken back.<br/>The day stays open."])
```

While a day closes, no other command runs. The bank day is a date in the database. The program never uses the clock of the computer for a bank date.

Code: [`close.ts`](../apps/server/src/close.ts).

## Areas

An area is one part of the work of a bank. Each area brings its own commands, tables, screens, night work and practice data. The core does not know what an area does. It calls all areas at fixed moments.

```mermaid
flowchart LR
  core["Core<br/>ledger, commands, day close, sign-in"]
  subgraph c["Customers and safety"]
    customers & crime & access & letters & online
  end
  subgraph m["Money that moves"]
    cash & checks & cards & payments & transfers
  end
  subgraph a["Accounts and lending"]
    accounts & products & lending & origination & plans & loancare & shared
  end
  subgraph b["Books and control"]
    books & risk & returns & board & house & office
  end
  core --- c
  core --- m
  core --- a
  core --- b
```

Before money moves, the core asks every area to look. The crime area can stop a payment to a blocked person. The customer area can stop money from a frozen account. An area stops an action with a plain sentence, and that sentence is what the person at the screen reads.

Code: [`registry.ts`](../apps/server/src/registry.ts). It has each hook, with a comment.

## Loans shared by lenders

Two lenders can each own a part of one loan. Each keeps its own books in its own database.

```mermaid
sequenceDiagram
  participant L as Lead lender
  participant P as Partner lender
  L->>P: offer of a part
  P-->>L: accepted
  L->>P: the loan is paid out
  loop every night
    L->>P: notice with the totals of the partner's part
    P->>P: book the difference
  end
  L->>P: the partner's money, at the end of the month
```

A notice has totals, not changes. So a notice that comes twice does no harm, and a lost one is put right by the next. In this version, both lenders must run on the same server.

Code: [`deliver.ts`](../apps/server/src/deliver.ts) and [`areas/shared.ts`](../apps/server/src/areas/shared.ts).

## How data is protected

| What | How |
|---|---|
| Tax numbers and phone codes | Locked with `CB_SECRET_KEY`. The key is not in the database and not in the backups. Screens show the last four digits. |
| Who sees what | Each read names the jobs that may open it. Each look at a customer is written in a log. |
| Accounts of colleagues | A teller or lender sees “Staff account” and no amounts. |
| The books | The database user of the program cannot change a table or switch off a trigger. Outside demo mode, the program does not start if it could. |
| The log | Each line in the log file has the fingerprint of the line before it. A missing or changed line shows. |
| Backups | Locked with a key of their own, read back at once, and loaded for a test each day. |

**Demo mode has no protection.** Anyone who can open the page can enter as anyone. Use it only with made-up data.

## How it runs on a machine

```mermaid
flowchart LR
  browser["Browser"] -->|https| node
  subgraph machine["Linux machine with a locked disk"]
    node["Node.js<br/>port 4170"] -->|"user cb_app<br/>rows only"| pg[("PostgreSQL 18")]
    owner["user cb_owner"] -.->|"makes tables"| pg
    timer["systemd timers"] --> dump["Backup, each hour"]
    pg --> dump
    node --> logs["Log files"]
  end
  dump -->|ssh| second["Second machine"]
```

One process and one database server are enough. There is no queue, no cache and no container to look after. The program does not start by itself, and the backup is not on until you set it up. See [Running the program safely](operations.md).

## How we check the math

```mermaid
flowchart LR
  stories["Thousands of made-up<br/>loans and credit lines"] --> ts["Engine<br/>TypeScript"]
  stories --> py["Checker<br/>Python"]
  ts --> same{"Same to<br/>the cent?"}
  py --> same
  practice["Practice days of<br/>four institutions"] --> full["Full copy"] --> py2["Checker works out the ledger,<br/>loans, lines and interest again"]
  same --> ci["CI runs all of it<br/>when code changes on main"]
  py2 --> ci
```

The two versions are written apart, from the rules. This finds mistakes that a normal test misses, because a test often has the same mistake as the code. The checker does not work out bonds, transfers or the parts of shared loans.

## Choices and their price

| Choice | Why | Price |
|---|---|---|
| One language from the math to the screen | A small team can read all of it | TypeScript has no money type. We use whole cents and `decimal.js`. |
| Triggers in the database | The books are safe even if the program has a mistake | The program depends on PostgreSQL |
| One database for each institution | Nothing leaks from one to another. Leaving is easy. | Reports over many institutions need a copy of each |
| The day close locks everything else | The proof is simple: nothing moves while we count | No work for some seconds each night |
| Loans are played again from their events | An undo is exact | Long histories take more time |
| No upgrade path yet | The tables still change a lot | A new version needs a new database |
