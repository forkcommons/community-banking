# The prototype

A working program for a small bank or credit union. We wrote it from nothing, in TypeScript, with PostgreSQL for the data and Python for the second check. All data in it is made up.

## Run it

You need Linux, Node 22.18 or newer, pnpm 10 and PostgreSQL 18. Your Linux user needs a PostgreSQL role that can create databases.

```
pnpm install
export CB_SECRET_KEY=$(openssl rand -hex 32)    # keep this key; it opens the tax numbers
pnpm practice                                    # makes four institutions and runs 90 days; about 12 minutes
pnpm build:web
pnpm start                                       # http://127.0.0.1:4170/
```

`node apps/server/src/load.ts <copy.ndjson> <name>` loads a full copy into a new database. Passwords are not in a copy. `node apps/server/src/person.ts <bank> <sign-in name>` gives a person a new password and phone code. Add a job and a name to make the first admin. Then start the program with `CB_BANKS=<name>`.

`pnpm practice` erases the databases `cb_bank`, `cb_cu`, `cb_npo` and `cb_city` and makes them again.

| Setting | What it does |
|---|---|
| `CB_SECRET_KEY` | 64 hex letters. It locks the tax numbers. |
| `CB_DATABASE_URL` | The address of the databases. `{id}` becomes the institution. |
| `CB_ADMIN_URL` | The address that can create databases. Only for practice data and tests. |
| `HOST`, `PORT` | Where the program listens. `CB_HTTPS=1` marks the sign-in cookie as secure. |

## The copy that runs now

It runs on the test computer `the test computer`, as the user service `community-banking`, from the folder `~/community-banking/app`. Only computers on our private network can open it. On the main PC, run `scripts/open-prototype.ps1`. It opens http://localhost:4170/ in Chrome. Something in that Chrome, most likely an extension, blocks http://the test computer:4170/. The key is in `~/community-banking/key`. Node, pnpm and uv are in `~/community-banking/tools`.

What runs now: commit 3e11477, put there on December 26, 2026, with new practice data (90 days). To go back to the version before it (a86059f): stop the service, rename the databases `cb_bank`, `cb_cu`, `cb_npo` and `cb_city` to another name, rename `cbold_bank`, `cbold_cu`, `cbold_npo` and `cbold_city` to those names, do the same with the folders `app` and `app-old`, and start the service.

To put a new version there, on `the test computer`:

1. Put the new code in `~/community-banking/app-new`. Run `pnpm install --frozen-lockfile`, `pnpm build` and `pnpm build:web` there.
2. In `app-new/apps/server`, with the key set and `CB_PREFIX=cbnew_`, run `node src/seed.ts --replace 90`. This makes four new databases. The old copy keeps running.
3. Stop the service. Rename the old databases and the folder `app` to an `old` name. Rename the `cbnew_` databases to `cb_`, and `app-new` to `app`. Start the service.
4. Look at the pages. Then delete the old databases and the old folder. To go back before that, rename them again.

To make the practice data fresh: stop the service, run `node src/seed.ts --replace 90` in `apps/server` with the key set, then start the service.

## Test it

| Command | What it tests |
|---|---|
| `pnpm typecheck` | Types |
| `pnpm test` | The engine and the mock-up |
| `pnpm test:server` | The server, with a real PostgreSQL |
| `uv run --project checker python checker/check_copy.py <copy>` | Python works out the ledger, every loan and credit line and the interest of every account again, from a full copy. It does not work out bonds, transfers or the parts of shared loans. |

## What it does

The full list, with what is still open, is in [the gap report](gap-report.md). In short:

- **Customers:** who they are, joint owners, helpers, minors, deaths, court orders, papers.
- **Crime checks:** blocked people, large cash, strange activity, cases, reports.
- **The window:** drawers, vault, machines, safe boxes, bank checks, night drops, branches.
- **Accounts:** many kinds, fees, overdrafts, retirement accounts, business accounts, sweeps.
- **Checks, cards and payments:** checks in and out, stops, debit cards, wires, instant payments, bills, transfer files (ACH).
- **Loans:** application to payoff, collateral, co-borrowers, credit lines, building loans, balloon loans, moving rates, shared and sold parts, grades, late loans, losses.
- **Letters and tax forms:** account statements, loan bills, notices, disputes, complaints, Spanish letters, large print.
- **The books:** full list of ledger lines, bills, wages, equipment, budget, owners' payments.
- **Risk and reports:** money supply, interest risk, loan-loss money, drafts of the government reports (quarterly 051 or 5300, home loan data, holding company papers).
- **The board, audit, staff and building:** minutes, policies, findings, training, keys, plans for bad days.
- **The customer's own online banking,** made for a phone first, in English or Spanish. On the start page, choose "Enter as a customer".
- **Safety:** two people for risky work, a log of actions and looks, locked backups, a full copy.

## What is pretend

The program makes our side and a clean plug. The other side is a stand-in that we wrote:

- the card network and the card printer
- the Federal Reserve: cash orders, checks, wires, instant payments, transfer files
- the credit bureaus, and the lists of blocked people and of people in the military (made-up names)
- the offices that get reports and tax forms. The program makes the file. It sends nothing.
- text messages and email to customers. They show inside the program.

## What must happen outside the program

1. A safety test by people who did not build it.
2. A legal review of every limit, letter and report. Nobody with a law degree has read them.
3. Real links to the networks above.
4. A machine that is set up as [operations.md](operations.md) says: locked disk, backups each hour, a second machine. The scripts are here. They are not switched on for the copy with made-up data.
5. Turn off `demo` in the settings. In demo mode anyone can enter without a password.

There is no upgrade path for an existing database. A new version of the program needs a new database.

## License

Apache License 2.0. Decided December 26, 2026. See [LICENSE](../LICENSE) and [NOTICE](../NOTICE).
