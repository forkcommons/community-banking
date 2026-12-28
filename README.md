# Coffersmith

**Open source core banking for community banks, credit unions and banks owned by a nonprofit.** [A Fork Commons project](https://forkcommons.org/everyday.html#shipping-now). It keeps the books, runs the teller window, makes and services loans, moves money, watches for crime, writes the letters, drafts the government reports and gives customers their own online banking. TypeScript and PostgreSQL, with a second version of the math in Python that must agree.

[Website](https://forkcommons.github.io/community-banking/) · [Mock-up in your browser](https://forkcommons.github.io/community-banking/demo/) · [User manual](docs/manual/README.md) · [Architecture](docs/architecture.md) · [What works and what does not](docs/gap-report.md)

**Version 0.0.1** · [Apache License 2.0](LICENSE)

> **This is a prototype. Do not use it with real money.** All data in it is made up. The card network, the Federal Reserve and the credit bureaus are stand-ins. No lawyer has read its letters and limits, and nobody from outside has tested its safety.

![The first page that a manager sees each morning, with what is fine and what needs a person](website/assets/today.webp)

## Why

A small bank rents the program that holds its books from a large company. Leaving is hard, so the price and the pace belong to the seller. This project builds a core that a bank can read, run on its own machine, change and leave. One button gives a full copy of everything in one file.

## What it does

| Part | Examples |
|---|---|
| **The window** | Drawers, vault, cash, checks with holds, bank checks, safe deposit boxes, branches |
| **Accounts** | Checking, savings, certificates, retirement and health accounts, joint owners, fees, overdrafts |
| **Lending** | Application to last payment, collateral, credit lines, building loans, rates that move, loans shared by lenders, late loans |
| **Moving money** | ACH files, wires, instant payments, cards, bill pay, company payrolls |
| **Safety** | Two people for risky work, crime alerts and cases, sanctions checks, a log of every action and look |
| **The books** | A ledger that cannot be changed, a daily close that must match to the cent, budget, month end |
| **Risk and reports** | Cash plan, rate tests, money for bad loans, drafts of the quarterly report (FFIEC 051 or NCUA 5300), home loan data, tax forms |
| **Customers online** | Accounts, payments, cards, papers and messages, in English or Spanish, on a phone |

There are 83 staff pages. [Every page](docs/manual/every-page.md) is in the manual.

## Quick start

You need Linux, Node 22.18 or newer, pnpm 10 and PostgreSQL 18. Your Linux user needs a PostgreSQL role that can create databases.

```bash
git clone https://github.com/forkcommons/community-banking.git
cd community-banking
pnpm install
export CB_SECRET_KEY=$(openssl rand -hex 32)   # keep this key; it opens the tax numbers
pnpm practice 8                                # four made-up institutions, 8 working days, about 2 minutes
pnpm build:web
pnpm start                                     # http://127.0.0.1:4170/
```

Choose an institution, then **Enter as a manager**. `pnpm practice` without a number makes 90 days in about 12 minutes. It erases the databases `cb_bank`, `cb_cu`, `cb_npo` and `cb_city` first.

No Linux machine at hand? The [mock-up](https://forkcommons.github.io/community-banking/demo/) runs in your browser. It is an older, smaller picture of the idea, not the program.

## Documentation

| For | Read |
|---|---|
| People who work in a bank | [User manual](docs/manual/README.md): [daily work](docs/manual/daily-work.md), [lending and control](docs/manual/lending-and-control.md) |
| Customers of the bank | [Online banking](docs/manual/online-banking.md) |
| System administrators | [Technical guide](docs/manual/technical-guide.md), [running it safely](docs/operations.md) |
| Developers | [Architecture](docs/architecture.md), [how the engine counts](docs/engine.md), [how to build one area](docs/building-areas.md) |
| Anyone who wants proof | [Gap report](docs/gap-report.md): 151 needs of a small bank, checked one by one |
| Background research | [Direction](docs/direction.md), [real costs](docs/real-costs.md), [legal briefing](docs/legal-briefing.md), [public bank plan](docs/public-bank-plan.md) |

## Project status

Version 0.0.1 is an early prototype. Of the 151 needs in the gap report, 144 are met on the program's side, with pretend networks. The other 7 need something from outside: a test with a real screen reader and a translator, a log copy that no admin can change, a second backup machine, a locked disk, an outside security test, a reader for a real old core system, and official sign artwork.

Two more limits that matter:

- There is **no upgrade path** yet. A new version needs new databases.
- The quarterly report is a **draft**. The program fills about 170 of the 1,379 lines of the FFIEC 051 from the books. A person types the rest.

## Repository

| Folder | What is in it |
|---|---|
| `packages/engine` | The math and the legal limits, with no database |
| `apps/server` | The ledger, commands, approvals, day close, reports, practice data |
| `apps/web` | The screens |
| `checker` | The second version of the math, in Python |
| `scripts/ops` | Backups, keys, database users |
| `docs` | The manual, architecture and research |
| `website` | The landing page |
| `src`, `model`, `data` | The mock-up, the money model for public banks, and public data from the FDIC, FFIEC and NCUA |

### Stack

TypeScript, because one language from the math to the screen lets a small team read all of it. PostgreSQL, because it can refuse a wrong entry by itself. Python for the second version of the math, because another language finds mistakes that tests miss. We looked at Java with [Apache Fineract](https://fineract.apache.org/), which does much more today. We learned from its design and compared our schedules with its test numbers. We copied none of its code.

## Tests

```bash
pnpm typecheck
pnpm test           # the engine and the mock-up
pnpm test:server    # the server, with a real PostgreSQL; about 25 minutes on GitHub
```

CI also compares the TypeScript and Python math on 3,500 made-up loans and credit lines, runs eight practice days, and lets Python check the books.

## Contributing

Open an [issue](https://github.com/forkcommons/community-banking/issues) for a mistake or an idea. For code, start with [AGENTS.md](AGENTS.md) and [how to build one area](docs/building-areas.md). Four rules matter most: money moves only through the ledger, amounts are whole cents, a legal number needs a source that you read, and all data is made up. Never put real customer data in an issue or a test.

## License

[Apache License 2.0](LICENSE). See [NOTICE](NOTICE) for the numbers that come from Apache Fineract's tests. Nothing in this repository is legal, tax or investment advice.
