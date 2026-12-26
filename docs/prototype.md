# The prototype

A working program for a small bank or credit union. We wrote it from nothing, in TypeScript, with PostgreSQL for the data and Python for the second check. All data in it is made up.

## Run it

You need Linux, Node 22.18 or newer, pnpm 10 and PostgreSQL 18. Your Linux user needs a PostgreSQL role that can create databases.

```
pnpm install
export CB_SECRET_KEY=$(openssl rand -hex 32)    # keep this key; it opens the tax numbers
pnpm practice                                    # makes four institutions and runs 90 days; about 3 minutes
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

To make the practice data fresh: stop the service, run `node src/seed.ts --replace 90` in `apps/server` with the key set, then start the service.

## Test it

| Command | What it tests |
|---|---|
| `pnpm typecheck` | Types |
| `pnpm test` | The engine and the mock-up |
| `pnpm test:server` | The server, with a real PostgreSQL |
| `uv run --project checker python checker/check_copy.py <copy>` | Python works out the ledger, every loan and the interest of every account again, from a full copy. It does not work out bonds, transfers or the parts of shared loans. |

## What it does

- Customers, accounts, savings interest, certificates, and holds on checks
- Loans: application, limits, a second person's yes, payout, payments, late fees, losses, undo
- Loans that several lenders share, each with its own books
- Transfer files in the form that US banks use (ACH), in and out
- Close of the day, with a check of every account
- Statements, a draft of the quarterly report, large cash, tax form list
- Sign-in with a password and a phone code, five jobs, and a record of every action
- A full copy in one open file, and a way to load it into an empty system

## Not done

- Debit cards, a phone app for customers, and links to real networks. We left these out on purpose.
- The report forms are drafts with the main lines only.
- Bonds can be bought only in the setup, not on a screen.
- A partner cannot agree to a new rate on a shared loan, so the program does not allow one.
- A certificate that ends starts again by itself. There is no screen to stop that.
- Tax on the owners' profit is not booked. Results are before tax.
- Cash in the vault can go below zero without a warning.
- Letters to customers, such as loan papers and privacy notices.

## Before a real bank can use it

1. A bank or credit union that wants to try it, and a company to run it day and night.
2. A security test by people who did not build it.
3. A legal review of every limit and report.
4. The program must use a database user that does not own the tables. Today it owns them, so a person with that password could switch off the protection.
5. Backups that someone tests, and a second machine.
6. Turn off `demo` in the settings. In demo mode anyone can enter without a password.

## License

Apache License 2.0. Decided December 26, 2026. See [LICENSE](../LICENSE) and [NOTICE](../NOTICE).
